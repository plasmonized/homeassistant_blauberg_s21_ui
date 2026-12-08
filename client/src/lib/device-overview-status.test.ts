import assert from "node:assert/strict";
import test from "node:test";
import type { Register } from "@shared/schema";
import { deriveDeviceOverviewStatus, formatActualFanSpeed } from "./device-overview-status";

function register(
  tags: string[],
  lastValue: string | null,
  options?: unknown,
  unit: string | null = null,
  overrides: Partial<Register> = {},
): Register {
  return {
    id: 1,
    deviceId: 1,
    name: tags.join(" "),
    address: 0,
    type: "holding",
    dataType: "uint16",
    unit,
    scale: 1,
    isWritable: false,
    lastValue,
    updatedAt: null,
    options: options as Register["options"],
    tags,
    ...overrides,
  };
}

test("derives active ventilation values and filter alert from tagged registers", () => {
  const result = deriveDeviceOverviewStatus([
    register(["fan"], "3", undefined, "Stufe"),
    register(["mode"], "1", { "1": "Automatik" }),
    register(["power"], "true"),
    register(["filter"], "2"),
  ], true);

  assert.deepEqual(result, {
    fanLevel: "3 Stufe",
    mode: "Automatik",
    power: "on",
    filter: { condition: "blocked", label: "Abluftfilter verstopft" },
    dataIsLastKnown: false,
  });
});

test("marks disconnected register readings as last known without inventing missing states", () => {
  const result = deriveDeviceOverviewStatus([
    register(["power"], "0"),
    register(["filter"], null),
  ], false);

  assert.equal(result.power, "off");
  assert.equal(result.fanLevel, null);
  assert.equal(result.mode, null);
  assert.deepEqual(result.filter, { condition: "unknown", label: "Keine Filtermeldung verfügbar" });
  assert.equal(result.dataIsLastKnown, true);
});

test("treats only filter code zero as no filter message and preserves unknown codes", () => {
  assert.equal(deriveDeviceOverviewStatus([register(["filter"], "0")], true).filter.condition, "ok");
  for (const code of ["1", "2", "3"]) {
    assert.equal(deriveDeviceOverviewStatus([register(["filter"], code)], true).filter.condition, "blocked");
  }
  for (const value of [null, "", "unknown"]) {
    assert.equal(deriveDeviceOverviewStatus([register(["filter"], value)], true).filter.condition, "unknown");
  }
  assert.deepEqual(deriveDeviceOverviewStatus([register(["filter"], "9")], true).filter, {
    condition: "unknown",
    label: "Keine Filtermeldung verfügbar",
  });
});

test("derives fresh supply and extract fan speeds from IR 52 and IR 53", () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const freshAt = new Date(now - 15_000);
  const result = deriveDeviceOverviewStatus([
    register(["fan"], "2", undefined, "Stufe", { name: "Fan Speed", address: 2, type: "holding" }),
    register(["fan"], "55", undefined, "%", { name: "Supply Fan Speed", address: 52, type: "input", updatedAt: freshAt }),
    register(["fan"], "48", undefined, "%", { name: "Extract Fan Speed", address: 53, type: "input", updatedAt: freshAt }),
  ], true, { now, staleAfterMs: 90_000 });

  assert.deepEqual(result.actualFanSpeed, { supplyPercent: 55, extractPercent: 48 });
  assert.deepEqual(formatActualFanSpeed(result.actualFanSpeed), {
    compact: "Zu 55 % · Ab 48 %",
    full: "Gemessene Leistung: Zuluft 55 % · Abluft 48 %",
  });
});

test("omits stale, missing, out-of-range, or offline IR 52 / IR 53 values", () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const freshAt = new Date(now - 10_000);
  const staleAt = new Date(now - 120_000);

  // Both stale
  const staleResult = deriveDeviceOverviewStatus([
    register(["fan"], "55", undefined, "%", { name: "Supply Fan Speed", address: 52, type: "input", updatedAt: staleAt }),
    register(["fan"], "48", undefined, "%", { name: "Extract Fan Speed", address: 53, type: "input", updatedAt: staleAt }),
  ], true, { now, staleAfterMs: 90_000 });
  assert.equal(staleResult.actualFanSpeed, undefined);
  assert.equal(formatActualFanSpeed(staleResult.actualFanSpeed), null);

  // Device disconnected
  const offlineResult = deriveDeviceOverviewStatus([
    register(["fan"], "55", undefined, "%", { name: "Supply Fan Speed", address: 52, type: "input", updatedAt: freshAt }),
    register(["fan"], "48", undefined, "%", { name: "Extract Fan Speed", address: 53, type: "input", updatedAt: freshAt }),
  ], false, { now, staleAfterMs: 90_000 });
  assert.equal(offlineResult.actualFanSpeed, undefined);

  // Missing updatedAt or out-of-range
  const invalidResult = deriveDeviceOverviewStatus([
    register(["fan"], "55", undefined, "%", { name: "Supply Fan Speed", address: 52, type: "input", updatedAt: null }),
    register(["fan"], "120", undefined, "%", { name: "Extract Fan Speed", address: 53, type: "input", updatedAt: freshAt }),
  ], true, { now, staleAfterMs: 90_000 });
  assert.equal(invalidResult.actualFanSpeed, undefined);

  // Only one fresh register available
  const partialResult = deriveDeviceOverviewStatus([
    register(["fan"], "62", undefined, "%", { name: "Supply Fan Speed", address: 52, type: "input", updatedAt: freshAt }),
    register(["fan"], "48", undefined, "%", { name: "Extract Fan Speed", address: 53, type: "input", updatedAt: staleAt }),
  ], true, { now, staleAfterMs: 90_000 });
  assert.deepEqual(partialResult.actualFanSpeed, { supplyPercent: 62, extractPercent: null });
  assert.deepEqual(formatActualFanSpeed(partialResult.actualFanSpeed), {
    compact: "Zu 62 %",
    full: "Gemessene Leistung: Zuluft 62 %",
  });
});
