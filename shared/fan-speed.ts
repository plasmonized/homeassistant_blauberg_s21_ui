export const S21_MANUAL_SPEED_MODE = 255;
export const DEFAULT_MIN_FAN_PERCENT = 30;
export const DEFAULT_MAX_FAN_PERCENT = 100;

export type FanControlMode = "stages" | "percent";

export interface FanPercentBounds {
  min: number;
  max: number;
}

export interface RegisterLike {
  name: string;
  type: string;
  address: number;
  isWritable?: boolean | null;
  lastValue?: string | number | boolean | null;
  tags?: string[] | null;
  unit?: string | null;
  updatedAt?: Date | string | null;
}

export function isFanStageRegister(reg: RegisterLike): boolean {
  return (reg.type === "holding" && reg.address === 2) || reg.name === "Fan Speed";
}

export function isManualFanPercentRegister(reg: RegisterLike): boolean {
  return (reg.type === "holding" && reg.address === 17) || reg.name === "Manual Fan Speed";
}

export function isMinFanLimitRegister(reg: RegisterLike): boolean {
  return (reg.type === "holding" && reg.address === 3) || reg.name === "Min Fan Speed";
}

export function isMaxFanLimitRegister(reg: RegisterLike): boolean {
  return (reg.type === "holding" && reg.address === 4) || reg.name === "Max Fan Speed";
}

export function isSupplyFanPercentRegister(reg: RegisterLike): boolean {
  return (reg.type === "input" && reg.address === 52) || reg.name === "Supply Fan Speed";
}

export function isExtractFanPercentRegister(reg: RegisterLike): boolean {
  return (reg.type === "input" && reg.address === 53) || reg.name === "Extract Fan Speed";
}

export function parseNumericValue(value: string | number | boolean | null | undefined): number | null {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  const trimmed = String(value).trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Resolves the safe percentage bounds for HR 17 (Manual Fan Speed) from the
 * device's HR 3 (Min Fan Speed) and HR 4 (Max Fan Speed) registers.
 * Always enforces min >= 1 so percentage control can never shut off the unit
 * (standby/shutdown is exclusively controlled via System State Coil 0).
 */
export function getFanPercentBounds(registers: RegisterLike[] | undefined): FanPercentBounds {
  const minReg = registers?.find(isMinFanLimitRegister);
  const maxReg = registers?.find(isMaxFanLimitRegister);
  const rawMin = parseNumericValue(minReg?.lastValue);
  const rawMax = parseNumericValue(maxReg?.lastValue);

  const min = rawMin !== null && Number.isInteger(rawMin) && rawMin >= 1 && rawMin <= 99
    ? rawMin
    : DEFAULT_MIN_FAN_PERCENT;
  const max = rawMax !== null && Number.isInteger(rawMax) && rawMax >= 2 && rawMax <= 100
    ? rawMax
    : DEFAULT_MAX_FAN_PERCENT;

  if (min >= max) {
    return { min: DEFAULT_MIN_FAN_PERCENT, max: DEFAULT_MAX_FAN_PERCENT };
  }
  return { min, max };
}

export function clampFanStage(value: number): number {
  return Math.max(1, Math.min(3, Math.round(value)));
}

export function clampFanPercent(value: number, bounds: FanPercentBounds = { min: DEFAULT_MIN_FAN_PERCENT, max: DEFAULT_MAX_FAN_PERCENT }): number {
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(value)));
}

export function formatFanValue(value: number, unit: FanControlMode = "stages"): string {
  return unit === "percent" ? `${value} %` : `Stufe ${value}`;
}

export interface LiveFanState {
  mode: FanControlMode;
  stage: number | null;
  percent: number | null;
  actualSupplyPercent: number | null;
  actualExtractPercent: number | null;
}

export function readLiveFanState(registers: RegisterLike[] | undefined): LiveFanState {
  const stageReg = registers?.find(isFanStageRegister);
  const manualReg = registers?.find(isManualFanPercentRegister);
  const supplyReg = registers?.find(isSupplyFanPercentRegister);
  const extractReg = registers?.find(isExtractFanPercentRegister);

  const rawStage = parseNumericValue(stageReg?.lastValue);
  const rawManual = parseNumericValue(manualReg?.lastValue);
  const actualSupplyPercent = parseNumericValue(supplyReg?.lastValue);
  const actualExtractPercent = parseNumericValue(extractReg?.lastValue);

  const isPercentMode = rawStage === S21_MANUAL_SPEED_MODE;
  const percent = rawManual !== null && rawManual >= 0 && rawManual <= 100
    ? Math.round(rawManual)
    : actualSupplyPercent !== null && actualSupplyPercent >= 0 && actualSupplyPercent <= 100
      ? Math.round(actualSupplyPercent)
      : null;

  return {
    mode: isPercentMode ? "percent" : "stages",
    stage: rawStage !== null && [1, 2, 3].includes(rawStage) ? rawStage : null,
    percent,
    actualSupplyPercent,
    actualExtractPercent,
  };
}
