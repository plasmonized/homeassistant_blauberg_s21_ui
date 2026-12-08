export function decodeRegisterValue(
  raw: unknown,
  dataType?: string | null,
  scale?: number | null,
): boolean | number {
  if (dataType === "bool") {
    return !!raw;
  }

  let value = Number(raw);
  if (!Number.isFinite(value)) {
    return value;
  }

  if (dataType === "int16" && value >= 0x8000 && value <= 0xffff) {
    value -= 0x10000;
  }

  if (scale && scale !== 1) {
    value = value / scale;
  }

  return value;
}

export function encodeRegisterValue(
  value: number,
  dataType?: string | null,
  scale?: number | null,
): number {
  let raw = scale && scale !== 1 ? value * scale : value;
  raw = Math.round(raw);
  if (dataType === "int16" && raw < 0) {
    raw = (raw + 0x10000) & 0xffff;
  }
  return raw;
}

export function repairUnsignedInt16Value(
  value: number,
  dataType?: string | null,
  scale?: number | null,
): number {
  if (dataType !== "int16" || !Number.isFinite(value)) {
    return value;
  }
  const effectiveScale = scale && scale > 0 ? scale : 1;
  const minCorrupt = 0x8000 / effectiveScale;
  const maxCorrupt = 0xffff / effectiveScale;
  if (value >= minCorrupt && value <= maxCorrupt) {
    return Math.round((value - 0x10000 / effectiveScale) * effectiveScale) / effectiveScale;
  }
  return value;
}
