import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  S21_MANUAL_SPEED_MODE,
  clampFanPercent,
  getFanPercentBounds,
  isExtractFanPercentRegister,
  isFanStageRegister,
  isManualFanPercentRegister,
  isMaxFanLimitRegister,
  isMinFanLimitRegister,
  isSupplyFanPercentRegister,
  readLiveFanState,
} from "../shared/fan-speed";
import { S21_REGISTERS } from "../server/lib/s21-register-map";
import { BASE_DEFAULTS, baseParametersSchema, runBaseProfile } from "../server/lib/base-profile";
import { ManualOverrideController } from "../server/lib/manual-override";
import { deriveDeviceOverviewStatus } from "../client/src/lib/device-overview-status";
import { presentControlDecision } from "../client/src/lib/control-decision-presentation";
import { writeFanPercent, writeFanStage } from "../server/lib/fan-control";
import { getModbusClient, closeConnection, withModbusWriteContext } from "../server/lib/modbus";
import { storage } from "../server/storage";
import { pool } from "../server/db";
import { createServer } from "node:net";
import { ModbusTCPServer } from "jsmodbus";
import type { Register } from "../shared/schema";
import type { ControlDecision } from "../shared/control-decision";

function reg(partial: Partial<Register> & Pick<Register, "name" | "type" | "address">): Register {
  return {
    id: partial.address + (partial.type === "holding" ? 100 : 200),
    deviceId: 1,
    name: partial.name,
    address: partial.address,
    type: partial.type,
    dataType: partial.dataType ?? "uint16",
    isWritable: partial.isWritable ?? false,
    unit: partial.unit ?? null,
    scale: partial.scale ?? 1,
    options: partial.options ?? null,
    tags: partial.tags ?? null,
    lastValue: partial.lastValue ?? null,
    updatedAt: partial.updatedAt ?? new Date(),
  };
}

async function run() {
  // 1. Register matchers do not collide on "Fan Speed" substring
  const rStage = reg({ name: "Fan Speed", type: "holding", address: 2, isWritable: true, tags: ["control", "fan"], lastValue: "2" });
  const rManual = reg({ name: "Manual Fan Speed", type: "holding", address: 17, isWritable: true, unit: "%", tags: ["control", "fan", "percent"], lastValue: "55" });
  const rMin = reg({ name: "Min Fan Speed", type: "holding", address: 3, unit: "%", tags: ["status", "fan", "limit"], lastValue: "35" });
  const rMax = reg({ name: "Max Fan Speed", type: "holding", address: 4, unit: "%", tags: ["status", "fan", "limit"], lastValue: "90" });
  const rSupply = reg({ name: "Supply Fan Speed", type: "input", address: 52, unit: "%", tags: ["status", "fan", "supply"], lastValue: "55" });
  const rExtract = reg({ name: "Extract Fan Speed", type: "input", address: 53, unit: "%", tags: ["status", "fan", "extract"], lastValue: "54" });

  assert.equal(isFanStageRegister(rStage), true);
  assert.equal(isFanStageRegister(rManual), false);
  assert.equal(isFanStageRegister(rSupply), false);
  assert.equal(isManualFanPercentRegister(rManual), true);
  assert.equal(isManualFanPercentRegister(rStage), false);
  assert.equal(isMinFanLimitRegister(rMin), true);
  assert.equal(isMaxFanLimitRegister(rMax), true);
  assert.equal(isSupplyFanPercentRegister(rSupply), true);
  assert.equal(isExtractFanPercentRegister(rExtract), true);

  // 2. Bounds & safety clamping (never 0%)
  const bounds = getFanPercentBounds([rStage, rManual, rMin, rMax]);
  assert.deepEqual(bounds, { min: 35, max: 90 });
  assert.equal(clampFanPercent(0, bounds), 35);
  assert.equal(clampFanPercent(20, bounds), 35);
  assert.equal(clampFanPercent(62.4, bounds), 62);
  assert.equal(clampFanPercent(120, bounds), 90);

  // Fallback when HR 3 = 0 (must still enforce safe min >= 1)
  const fallbackBounds = getFanPercentBounds([reg({ name: "Min Fan Speed", type: "holding", address: 3, lastValue: "0" })]);
  assert.deepEqual(fallbackBounds, { min: 30, max: 100 });

  // 3. Live fan state parsing
  const stageState = readLiveFanState([rStage, rManual, rSupply, rExtract]);
  assert.equal(stageState.mode, "stages");
  assert.equal(stageState.stage, 2);

  const percentStageReg = { ...rStage, lastValue: String(S21_MANUAL_SPEED_MODE) };
  const pctState = readLiveFanState([percentStageReg, rManual, rSupply, rExtract]);
  assert.equal(pctState.mode, "percent");
  assert.equal(pctState.percent, 55);
  assert.equal(pctState.stage, null);

  // 4. Grundprofil defaults to stages mode (backwards compatibility)
  const parsedDefault = baseParametersSchema.parse({});
  assert.equal(parsedDefault.fanControlMode, "stages");
  assert.equal(parsedDefault.baseFanSpeed, 1);

  const stageRes = await runBaseProfile(1, 1, BASE_DEFAULTS, 21.0, 18.0, 600, 45);
  assert.equal(stageRes.result.actionType, "fan_speed");
  assert.equal(stageRes.result.fanUnit, "stages");
  assert.equal(stageRes.result.value, 1);

  // 5. Grundprofil in percent mode
  const pctParams = {
    ...BASE_DEFAULTS,
    fanControlMode: "percent" as const,
    baseFanPercent: 35,
    activeFanPercent: 65,
    maxFanPercent: 95,
  };
  const pctQuiet = await runBaseProfile(1, 1, pctParams, 21.0, 18.0, 600, 45);
  assert.equal(pctQuiet.result.actionType, "fan_speed");
  assert.equal(pctQuiet.result.fanUnit, "percent");
  assert.equal(pctQuiet.result.value, 35);
  assert.match(pctQuiet.result.reason, /35 %/);

  const pctCo2Active = await runBaseProfile(1, 1, pctParams, 21.0, 18.0, 1100, 45);
  assert.equal(pctCo2Active.result.actionType, "fan_speed");
  assert.equal(pctCo2Active.result.fanUnit, "percent");
  assert.equal(pctCo2Active.result.value, 65);

  const pctCo2Boost = await runBaseProfile(1, 1, pctParams, 21.0, 18.0, 1600, 45);
  assert.equal(pctCo2Boost.result.actionType, "fan_speed");
  assert.equal(pctCo2Boost.result.fanUnit, "percent");
  assert.equal(pctCo2Boost.result.value, 95);

  // Heat protection standby + CO2 override in percent mode
  const pctStandby = await runBaseProfile(1, 1, pctParams, 24.0, 34.0, 600, 45);
  assert.equal(pctStandby.result.actionType, "standby");

  const pctStandbyOverride = await runBaseProfile(1, 1, pctParams, 24.0, 34.0, 1200, 45);
  assert.equal(pctStandbyOverride.result.actionType, "fan_speed");
  assert.equal(pctStandbyOverride.result.fanUnit, "percent");
  assert.equal(pctStandbyOverride.result.value, 65);

  // Reject invalid non-ascending percent settings
  assert.throws(() => baseParametersSchema.parse({
    ...pctParams,
    baseFanPercent: 70,
    activeFanPercent: 50,
    maxFanPercent: 90,
  }));

  // 6. ManualOverrideController in percent mode
  const events: string[] = [];
  const ctrl = new ManualOverrideController(async () => {}, async (_id, ev) => {
    events.push(`${ev.controlType}:${ev.actionTaken}:${ev.message}`);
  });
  const t0 = 1_700_000_000_000;
  await ctrl.manual(1, 60, "app", t0, "percent");
  const st1 = ctrl.status(1, t0 + 1000);
  assert.equal(st1.active, true);
  assert.equal(st1.manualMode, "percent");
  assert.equal(st1.manualPercent, 60);
  assert.equal(st1.manualStage, null);
  assert.ok(events.some(e => e.includes("60 %")));

  // Observing HR 2 = 255 and same HR 17 = 60 does NOT trigger a console override
  const rev1 = ctrl.revision(1);
  await ctrl.observe(1, "Fan Speed", S21_MANUAL_SPEED_MODE, rev1, t0 + 2000);
  await ctrl.observe(1, "Manual Fan Speed", 60, rev1, t0 + 2100);
  assert.equal(ctrl.status(1, t0 + 3000).source, "app");

  // Observing external change HR 17 = 75 DOES trigger console percent override
  await ctrl.observe(1, "Manual Fan Speed", 75, rev1, t0 + 4000);
  const st2 = ctrl.status(1, t0 + 5000);
  assert.equal(st2.source, "console");
  assert.equal(st2.manualMode, "percent");
  assert.equal(st2.manualPercent, 75);

  // 7. Overview status & decision presentation in percent mode
  const rPower = reg({ name: "System State", type: "coil", address: 0, dataType: "bool", isWritable: true, tags: ["control", "power"], lastValue: "true" });
  const overviewPct = deriveDeviceOverviewStatus([percentStageReg, rManual, rPower], true);
  assert.equal(overviewPct.fanMode, "percent");
  assert.equal(overviewPct.fanLevel, "55 %");

  const decisionPct: ControlDecision = {
    deviceId: 1,
    profileId: 1,
    profileName: "Grundprofil",
    actionType: "fan_speed",
    requestedValue: 55,
    effectiveValue: 55,
    fanUnit: "percent",
    reason: "Grundprofil: 55 %",
    outcome: "applied",
    detail: null,
    evaluatedAt: new Date(t0).toISOString(),
  };
  assert.equal(presentControlDecision(decisionPct, 90_000, t0 + 1000, true, overviewPct)?.actualMismatch, false);
  assert.equal(
    presentControlDecision(decisionPct, 90_000, t0 + 1000, true, { fanLevel: "2 Stufe", power: "on" })?.actualMismatch,
    true,
  );
  assert.equal(
    presentControlDecision(decisionPct, 90_000, t0 + 1000, true, { fanLevel: "70 %", power: "on" })?.actualMismatch,
    true,
  );

  // 8. Register map & native HA component sync check
  for (const required of ["Manual Fan Speed", "Min Fan Speed", "Max Fan Speed", "Supply Fan Speed", "Extract Fan Speed"]) {
    assert.ok(S21_REGISTERS.some(r => r.name === required), `S21_REGISTERS missing ${required}`);
  }
  const haNumber = await readFile("custom_components/blauberg_s21/number.py", "utf8");
  const haSensor = await readFile("custom_components/blauberg_s21/sensor.py", "utf8");
  assert.match(haNumber, /Manual Fan Speed/);
  assert.match(haSensor, /Supply Fan Speed/);
  assert.match(haSensor, /Extract Fan Speed/);
  assert.match(haSensor, /Min Fan Speed/);
  assert.match(haSensor, /Max Fan Speed/);

  // 9. writeFanPercent / writeFanStage Modbus sequencing, single afterWrite, and outer allowed guard preservation
  const modbusServerNet = createServer();
  const holding = Buffer.alloc(200);
  new ModbusTCPServer(modbusServerNet, { holding, coils: Buffer.alloc(100), input: Buffer.alloc(200), discrete: Buffer.alloc(100) });
  await new Promise<void>(resolve => modbusServerNet.listen(0, "127.0.0.1", resolve));
  const simPort = (modbusServerNet.address() as any).port;
  const testDeviceId = -77755;
  const origUpdate = storage.updateRegisterValue;
  const dbWrites: Array<{ id: number; val: string }> = [];
  (storage as any).updateRegisterValue = async (id: number, val: string) => {
    dbWrites.push({ id, val: String(val) });
  };

  try {
    const client = await getModbusClient(testDeviceId, "127.0.0.1", simPort, 1);

    // 9a. writeFanPercent fires afterWrite ONCE (not twice) and writes HR 17 (clamped) + HR 2 = 255
    let afterWriteCount = 0;
    let afterWriteValue = -1;
    await writeFanPercent(client, testDeviceId, [rStage, rManual, rMin, rMax], 20, {
      afterWrite: (pct) => {
        afterWriteCount++;
        afterWriteValue = pct;
      },
    });
    assert.equal(afterWriteCount, 1, "writeFanPercent must fire afterWrite exactly once");
    assert.equal(afterWriteValue, 35, "writeFanPercent must clamp 20% up to HR 3 min (35%)");
    assert.equal(holding.readUInt16BE(17 * 2), 35, "HR 17 holds 35");
    assert.equal(holding.readUInt16BE(2 * 2), S21_MANUAL_SPEED_MODE, "HR 2 holds 255");

    // 9b. Outer withModbusWriteContext({ allowed: () => false }) is NOT overwritten by writeFanStage / writeFanPercent
    let blockedAfterWrite = 0;
    await assert.rejects(
      () => withModbusWriteContext({ allowed: () => false }, () =>
        writeFanStage(client, testDeviceId, [rStage, rManual, rMin, rMax], 2, {
          afterWrite: () => { blockedAfterWrite++; },
        })
      ),
      /Automatik pausiert/,
    );
    assert.equal(blockedAfterWrite, 0, "blocked writeFanStage must not fire afterWrite");
    assert.equal(holding.readUInt16BE(2 * 2), S21_MANUAL_SPEED_MODE, "blocked writeFanStage must not modify HR 2");

    await assert.rejects(
      () => withModbusWriteContext({ allowed: () => false }, () =>
        writeFanPercent(client, testDeviceId, [rStage, rManual, rMin, rMax], 80, {
          afterWrite: () => { blockedAfterWrite++; },
        })
      ),
      /Automatik pausiert/,
    );
    assert.equal(blockedAfterWrite, 0, "blocked writeFanPercent must not fire afterWrite");
    assert.equal(holding.readUInt16BE(17 * 2), 35, "blocked writeFanPercent must not modify HR 17");
  } finally {
    (storage as any).updateRegisterValue = origUpdate;
    closeConnection(testDeviceId);
    modbusServerNet.close();
    await pool.end();
  }

  console.log("test-fan-percent: all assertions passed");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
