import type { Register } from "@shared/schema";
import {
  S21_MANUAL_SPEED_MODE,
  clampFanPercent,
  clampFanStage,
  getFanPercentBounds,
  isFanStageRegister,
  isManualFanPercentRegister,
} from "@shared/fan-speed";
import { storage } from "../storage";
import { withModbusWriteContext } from "./modbus";

export interface FanWriteClient {
  writeSingleRegister(address: number, value: number): Promise<unknown>;
}

function buildContext(
  allowed?: () => boolean,
  afterWrite?: () => void | Promise<void>,
): { allowed?: () => boolean; afterWrite?: () => void | Promise<void> } {
  const ctx: { allowed?: () => boolean; afterWrite?: () => void | Promise<void> } = {};
  if (allowed !== undefined) ctx.allowed = allowed;
  if (afterWrite !== undefined) ctx.afterWrite = afterWrite;
  return ctx;
}

/**
 * Writes a 1–3 fan stage to HR 2 (HR_SPEED_MODE), switching the unit out of
 * manual percentage mode if it was previously set to 255.
 */
export async function writeFanStage(
  client: FanWriteClient,
  deviceId: number,
  registers: Register[],
  rawStage: number,
  options?: {
    allowed?: () => boolean;
    afterWrite?: (stage: number) => void | Promise<void>;
  },
): Promise<{ stage: number; stageRegister: Register }> {
  const stageRegister = registers.find(isFanStageRegister);
  if (!stageRegister) {
    throw new Error("Lüfterstufen-Register (HR 2) nicht gefunden");
  }
  const stage = clampFanStage(rawStage);
  const ctx = buildContext(
    options?.allowed,
    options?.afterWrite ? () => options.afterWrite!(stage) : undefined,
  );
  await withModbusWriteContext(ctx, () => client.writeSingleRegister(stageRegister.address, stage));
  await storage.updateRegisterValue(stageRegister.id, String(stage));
  return { stage, stageRegister };
}

/**
 * Writes a percentage fan speed to the S21:
 * 1. Clamps the requested percentage to the unit's HR 3 / HR 4 bounds (min >= 1, never 0%).
 * 2. Writes HR 17 (HR_ManualSPEED) FIRST without firing afterWrite, while preserving
 *    any outer or passed `allowed` guard.
 * 3. Writes HR 2 (HR_SPEED_MODE) = 255 SECOND with `afterWrite`, so `afterWrite`
 *    runs exactly once and only after percentage mode is actually activated.
 */
export async function writeFanPercent(
  client: FanWriteClient,
  deviceId: number,
  registers: Register[],
  rawPercent: number,
  options?: {
    allowed?: () => boolean;
    afterWrite?: (percent: number) => void | Promise<void>;
  },
): Promise<{ percent: number; bounds: { min: number; max: number }; manualRegister: Register; stageRegister: Register }> {
  const stageRegister = registers.find(isFanStageRegister);
  const manualRegister = registers.find(isManualFanPercentRegister);
  if (!stageRegister || !manualRegister) {
    throw new Error("Register für prozentuale Lüftersteuerung (HR 2 / HR 17) nicht gefunden");
  }
  const bounds = getFanPercentBounds(registers);
  const percent = clampFanPercent(rawPercent, bounds);

  // Step 1: write HR 17 without afterWrite so a partial failure never fires afterWrite
  // and a full success never invokes afterWrite twice.
  const firstCtx = buildContext(options?.allowed);
  await withModbusWriteContext(firstCtx, () =>
    client.writeSingleRegister(manualRegister.address, percent),
  );
  await storage.updateRegisterValue(manualRegister.id, String(percent));

  // Step 2: activate manual percentage mode on HR 2 = 255 and invoke afterWrite once.
  const secondCtx = buildContext(
    options?.allowed,
    options?.afterWrite ? () => options.afterWrite!(percent) : undefined,
  );
  await withModbusWriteContext(secondCtx, () =>
    client.writeSingleRegister(stageRegister.address, S21_MANUAL_SPEED_MODE),
  );
  await storage.updateRegisterValue(stageRegister.id, String(S21_MANUAL_SPEED_MODE));
  return { percent, bounds, manualRegister, stageRegister };
}
