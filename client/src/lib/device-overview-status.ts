import type { Register } from "@shared/schema";
import { CONTROL_DECISION_STALE_MS } from "@shared/control-decision";
import {
  S21_MANUAL_SPEED_MODE,
  isExtractFanPercentRegister,
  isFanStageRegister,
  isManualFanPercentRegister,
  isSupplyFanPercentRegister,
  parseNumericValue,
  type FanControlMode,
} from "@shared/fan-speed";

export type FilterCondition = "ok" | "blocked" | "unknown";

export interface ActualFanSpeed {
  supplyPercent: number | null;
  extractPercent: number | null;
}

export interface DeviceOverviewStatus {
  fanLevel: string | null;
  fanMode?: FanControlMode;
  actualFanSpeed?: ActualFanSpeed;
  mode: string | null;
  power: "on" | "off" | null;
  filter: {
    condition: FilterCondition;
    label: string;
  };
  dataIsLastKnown: boolean;
}

export interface DeriveDeviceOverviewOptions {
  now?: number;
  staleAfterMs?: number;
}

function byTag(registers: Register[] | undefined, tag: string): Register | undefined {
  return registers?.find((register) => (register.tags ?? []).includes(tag));
}

function boolValue(value: string | null | undefined): boolean | null {
  if (value === null || value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "on", "ein"].includes(normalized)) return true;
  if (["false", "0", "off", "aus"].includes(normalized)) return false;
  return null;
}

function parseTimestampMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function readFreshFanPercent(
  register: Register | undefined,
  isConnected: boolean,
  now: number,
  staleAfterMs: number,
): number | null {
  if (!isConnected || !register) return null;
  const parsed = parseNumericValue(register.lastValue);
  if (parsed === null || parsed < 0 || parsed > 100) return null;
  const updatedAtMs = parseTimestampMs(register.updatedAt);
  if (updatedAtMs === null) return null;
  if (now - updatedAtMs > staleAfterMs) return null;
  return Math.round(parsed);
}

export function formatActualFanSpeed(actualFanSpeed: ActualFanSpeed | undefined): {
  compact: string;
  full: string;
} | null {
  if (!actualFanSpeed) return null;
  const compactParts: string[] = [];
  const fullParts: string[] = [];
  if (actualFanSpeed.supplyPercent !== null) {
    compactParts.push(`Zu ${actualFanSpeed.supplyPercent} %`);
    fullParts.push(`Zuluft ${actualFanSpeed.supplyPercent} %`);
  }
  if (actualFanSpeed.extractPercent !== null) {
    compactParts.push(`Ab ${actualFanSpeed.extractPercent} %`);
    fullParts.push(`Abluft ${actualFanSpeed.extractPercent} %`);
  }
  if (compactParts.length === 0) return null;
  return {
    compact: compactParts.join(" · "),
    full: `Gemessene Leistung: ${fullParts.join(" · ")}`,
  };
}

export function deriveDeviceOverviewStatus(
  registers: Register[] | undefined,
  isConnected: boolean,
  options: DeriveDeviceOverviewOptions = {},
): DeviceOverviewStatus {
  const now = options.now ?? Date.now();
  const staleAfterMs = options.staleAfterMs ?? CONTROL_DECISION_STALE_MS;
  const fan = registers?.find(isFanStageRegister) ?? byTag(registers, "fan");
  const manualFan = registers?.find(isManualFanPercentRegister);
  const supplyFan = registers?.find(isSupplyFanPercentRegister);
  const extractFan = registers?.find(isExtractFanPercentRegister);
  const mode = byTag(registers, "mode");
  const power = byTag(registers, "power");
  const filter = byTag(registers, "filter");

  const fanValue = fan?.lastValue;
  const parsedFan = parseNumericValue(fanValue);
  let fanLevel: string | null = null;
  let fanMode: FanControlMode = "stages";

  if (parsedFan === S21_MANUAL_SPEED_MODE) {
    fanMode = "percent";
    const pct = parseNumericValue(manualFan?.lastValue) ?? parseNumericValue(supplyFan?.lastValue);
    fanLevel = pct !== null ? `${Math.round(pct)} %` : "Prozentmodus";
  } else if (fanValue != null && fanValue.trim() !== "") {
    fanLevel = `${fanValue}${fan?.unit ? ` ${fan.unit}` : ""}`;
  }

  const supplyPercent = readFreshFanPercent(supplyFan, isConnected, now, staleAfterMs);
  const extractPercent = readFreshFanPercent(extractFan, isConnected, now, staleAfterMs);
  const actualFanSpeed: ActualFanSpeed | undefined =
    supplyPercent !== null || extractPercent !== null
      ? { supplyPercent, extractPercent }
      : undefined;

  const modeValue = mode?.lastValue;
  const modeLabel = modeValue == null
    ? null
    : mode?.options && typeof mode.options === "object"
      ? (mode.options as Record<string, unknown>)[modeValue] ?? modeValue
      : modeValue;
  const filterValue = filter?.lastValue?.trim();

  let filterStatus: DeviceOverviewStatus["filter"];
  if (filterValue === "0") {
    filterStatus = { condition: "ok", label: "Filter ohne Meldung" };
  } else if (filterValue === "1") {
    filterStatus = { condition: "blocked", label: "Zuluftfilter verstopft" };
  } else if (filterValue === "2") {
    filterStatus = { condition: "blocked", label: "Abluftfilter verstopft" };
  } else if (filterValue === "3") {
    filterStatus = { condition: "blocked", label: "Beide Filter / Timer abgelaufen" };
  } else {
    filterStatus = { condition: "unknown", label: "Keine Filtermeldung verfügbar" };
  }

  return {
    fanLevel,
    ...(fanMode === "percent" ? { fanMode } : {}),
    ...(actualFanSpeed ? { actualFanSpeed } : {}),
    mode: modeLabel == null ? null : String(modeLabel),
    power: boolValue(power?.lastValue) === null
      ? null
      : boolValue(power?.lastValue) ? "on" : "off",
    filter: filterStatus,
    dataIsLastKnown: !isConnected,
  };
}
