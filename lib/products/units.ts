/**
 * Unit conversion for product specifications.
 *
 * A compatibility engine without real unit handling is a trap: a pump rated 500 L/min compared
 * against a requirement of 30 m³/h looks like a five-hundred-to-thirty mismatch and is in fact an
 * exact match. The comparison must happen in one canonical unit per dimension, and the conversion
 * must be exact where the definition is exact.
 *
 * Two details that are usually got wrong:
 *
 *   1. **Temperature is affine, not linear.** Celsius to Fahrenheit has an offset, so scaling by a
 *      factor silently misconverts everything except zero. Offsets are modelled explicitly.
 *   2. **Exact definitions are used as exact.** An inch is defined as 25.4 mm and a pound as
 *      0.45359237 kg — these are definitions, not measurements, so no rounding is introduced.
 *
 * An unknown unit is an error rather than a pass-through. Quietly comparing "500" with "30" because
 * neither unit was recognised is precisely the failure this exists to prevent.
 */

export type Dimension =
  | "length"
  | "mass"
  | "volume"
  | "pressure"
  | "flow"
  | "temperature"
  | "power"
  | "voltage"
  | "current"
  | "frequency"
  | "time"
  | "angle"
  | "count";

interface UnitDefinition {
  dimension: Dimension;
  /** Multiply by this to reach the canonical unit. */
  factor: number;
  /** Added after scaling. Non-zero only for temperature. */
  offset?: number;
}

/** One canonical unit per dimension; everything converts through it. */
export const CANONICAL_UNIT: Record<Dimension, string> = {
  length: "mm",
  mass: "kg",
  volume: "l",
  pressure: "kpa",
  flow: "l/min",
  temperature: "c",
  power: "w",
  voltage: "v",
  current: "a",
  frequency: "hz",
  time: "s",
  angle: "deg",
  count: "each",
};

const UNITS: Record<string, UnitDefinition> = {
  // Length — the inch is defined as exactly 25.4 mm.
  mm: { dimension: "length", factor: 1 },
  cm: { dimension: "length", factor: 10 },
  m: { dimension: "length", factor: 1000 },
  km: { dimension: "length", factor: 1_000_000 },
  in: { dimension: "length", factor: 25.4 },
  inch: { dimension: "length", factor: 25.4 },
  ft: { dimension: "length", factor: 304.8 },
  yd: { dimension: "length", factor: 914.4 },
  mil: { dimension: "length", factor: 0.0254 },

  // Mass — the pound is defined as exactly 0.45359237 kg.
  g: { dimension: "mass", factor: 0.001 },
  kg: { dimension: "mass", factor: 1 },
  t: { dimension: "mass", factor: 1000 },
  mt: { dimension: "mass", factor: 1000 },
  lb: { dimension: "mass", factor: 0.45359237 },
  oz: { dimension: "mass", factor: 0.028349523125 },

  // Volume
  ml: { dimension: "volume", factor: 0.001 },
  l: { dimension: "volume", factor: 1 },
  m3: { dimension: "volume", factor: 1000 },
  gal: { dimension: "volume", factor: 3.785411784 }, // US liquid gallon
  impgal: { dimension: "volume", factor: 4.54609 },

  // Pressure
  pa: { dimension: "pressure", factor: 0.001 },
  kpa: { dimension: "pressure", factor: 1 },
  mpa: { dimension: "pressure", factor: 1000 },
  bar: { dimension: "pressure", factor: 100 },
  psi: { dimension: "pressure", factor: 6.894757293168361 },
  atm: { dimension: "pressure", factor: 101.325 },

  // Flow
  "l/min": { dimension: "flow", factor: 1 },
  lpm: { dimension: "flow", factor: 1 },
  "l/s": { dimension: "flow", factor: 60 },
  "m3/h": { dimension: "flow", factor: 1000 / 60 },
  cmh: { dimension: "flow", factor: 1000 / 60 },
  gpm: { dimension: "flow", factor: 3.785411784 },
  cfm: { dimension: "flow", factor: 28.316846592 },

  // Temperature — affine.
  c: { dimension: "temperature", factor: 1, offset: 0 },
  k: { dimension: "temperature", factor: 1, offset: -273.15 },
  f: { dimension: "temperature", factor: 5 / 9, offset: -32 * (5 / 9) },

  // Electrical and power
  w: { dimension: "power", factor: 1 },
  kw: { dimension: "power", factor: 1000 },
  mw: { dimension: "power", factor: 1_000_000 },
  hp: { dimension: "power", factor: 745.6998715822702 },
  v: { dimension: "voltage", factor: 1 },
  kv: { dimension: "voltage", factor: 1000 },
  mv: { dimension: "voltage", factor: 0.001 },
  a: { dimension: "current", factor: 1 },
  ma: { dimension: "current", factor: 0.001 },
  ka: { dimension: "current", factor: 1000 },
  hz: { dimension: "frequency", factor: 1 },
  khz: { dimension: "frequency", factor: 1000 },

  // Time
  s: { dimension: "time", factor: 1 },
  min: { dimension: "time", factor: 60 },
  h: { dimension: "time", factor: 3600 },
  day: { dimension: "time", factor: 86_400 },

  angle: { dimension: "angle", factor: 1 },
  deg: { dimension: "angle", factor: 1 },
  rad: { dimension: "angle", factor: 180 / Math.PI },

  each: { dimension: "count", factor: 1 },
  pcs: { dimension: "count", factor: 1 },
};

export class UnknownUnitError extends Error {
  constructor(unit: string) {
    super(
      `'${unit}' is not a known unit. Add it rather than comparing unconverted numbers — that is how a ` +
        `500 L/min pump gets rejected for a 30 m³/h duty it exactly meets.`,
    );
    this.name = "UnknownUnitError";
  }
}

export class DimensionMismatchError extends Error {
  constructor(from: string, to: string) {
    super(`Cannot convert ${from} to ${to}: they measure different things.`);
    this.name = "DimensionMismatchError";
  }
}

function normaliseUnit(unit: string): string {
  return unit.trim().toLowerCase().replace(/\s+/g, "").replace("³", "3").replace("°", "");
}

export function unitDimension(unit: string): Dimension {
  const definition = UNITS[normaliseUnit(unit)];
  if (definition === undefined) throw new UnknownUnitError(unit);
  return definition.dimension;
}

export function isKnownUnit(unit: string): boolean {
  return UNITS[normaliseUnit(unit)] !== undefined;
}

/** Convert to the canonical unit for the dimension. Affine where the unit demands it. */
export function toCanonical(value: number, unit: string): { value: number; unit: string; dimension: Dimension } {
  const key = normaliseUnit(unit);
  const definition = UNITS[key];
  if (definition === undefined) throw new UnknownUnitError(unit);
  return {
    value: value * definition.factor + (definition.offset ?? 0),
    unit: CANONICAL_UNIT[definition.dimension],
    dimension: definition.dimension,
  };
}

/** Convert between any two units of the same dimension. */
export function convert(value: number, from: string, to: string): number {
  const source = UNITS[normaliseUnit(from)];
  const target = UNITS[normaliseUnit(to)];
  if (source === undefined) throw new UnknownUnitError(from);
  if (target === undefined) throw new UnknownUnitError(to);
  if (source.dimension !== target.dimension) throw new DimensionMismatchError(from, to);

  const canonical = value * source.factor + (source.offset ?? 0);
  return (canonical - (target.offset ?? 0)) / target.factor;
}
