/**
 * Measured performance of every car and upgrade combination (from the headless vehicle
 * simulation, see perf.data.ts / perf.test.ts) and the shop's 0..1 stats bars built from it.
 */
import { CARS, MAX_LEVEL, type CarModel } from './catalog';
import type { UpgradeLevels } from './build';
import { buildModifiers } from './build';
import { PERF } from './perf.data';

export interface AccelPerf {
  /** s, 0 → 100 km/h (automatic, full throttle) */
  t100: number;
  /** s, 0 → 160 km/h */
  t160: number;
  /** km/h */
  vmax: number;
}

/**
 * Per car: accel[engine], brake[tyres][brakes] (m, 100 → 0 km/h),
 * lat[tyres][suspension] (g, steady cornering, ESC off).
 */
export interface CarPerf {
  accel: AccelPerf[];
  brake: number[][];
  lat: number[][];
}

export type PerfTable = Record<string, CarPerf>;

const lv = (n: number): number => Math.max(0, Math.min(MAX_LEVEL, Math.floor(n) || 0));

export interface CarFigures extends AccelPerf {
  brake100: number;
  latG: number;
  comfort: number;
}

/** Measured figures of a car with the given upgrades (undefined if not in the table). */
export function figures(car: CarModel, up: UpgradeLevels, table: PerfTable = PERF): CarFigures | undefined {
  const p = table[car.id];
  if (!p) return undefined;
  // more power never makes the car slower: the small launch losses the traction control produces
  // with a stronger engine are noise, so each figure is the best of this and the lower levels
  const e = lv(up.engine);
  const row = p.accel.slice(0, e + 1).filter(Boolean);
  const a = row.length
    ? {
        t100: Math.min(...row.map((x) => x.t100)),
        t160: Math.min(...row.map((x) => (x.t160 > 0 ? x.t160 : Infinity))),
        vmax: Math.max(...row.map((x) => x.vmax)),
      }
    : undefined;
  if (a && !Number.isFinite(a.t160)) a.t160 = -1;
  // better tyres never lengthen a stop (with torque-limited brakes the ABS interplay moves it by a few dm)
  const bl = lv(up.brakes);
  const bs = p.brake.slice(0, lv(up.tyres) + 1).map((r) => r?.[bl]).filter((x): x is number => x !== undefined);
  const b = bs.length ? Math.min(...bs) : undefined;
  const l = p.lat[lv(up.tyres)]?.[lv(up.suspension)];
  if (!a || b === undefined || l === undefined) return undefined;
  return { ...a, brake100: b, latG: l, comfort: buildModifiers(car, up).comfort };
}

interface Range {
  lo: number;
  hi: number;
}

function range(vals: number[], pad = 0.04): Range {
  const ok = vals.filter((v) => Number.isFinite(v) && v > 0);
  if (!ok.length) return { lo: 0, hi: 1 };
  let lo = Math.min(...ok), hi = Math.max(...ok);
  if (hi - lo < 1e-6) hi = lo + 1;
  const d = (hi - lo) * pad;
  return { lo: lo - d, hi: hi + d };
}

export interface StatRanges {
  vmax: Range;
  t100: Range;
  t160: Range;
  brake: Range;
  lat: Range;
  comfort: Range;
}

/** Ranges over the whole catalogue including every upgrade level (so bars compare across cars). */
export function statRanges(table: PerfTable = PERF): StatRanges {
  const vmax: number[] = [], t100: number[] = [], t160: number[] = [], brake: number[] = [], lat: number[] = [], comfort: number[] = [];
  for (const car of CARS) {
    const p = table[car.id];
    if (!p) continue;
    for (const a of p.accel) {
      vmax.push(a.vmax);
      t100.push(a.t100);
      t160.push(a.t160);
    }
    for (const row of p.brake) brake.push(...row);
    for (const row of p.lat) lat.push(...row);
    for (let s = 0; s <= MAX_LEVEL; s++) comfort.push(buildModifiers(car, { engine: 0, tyres: 0, brakes: 0, suspension: s, equipment: 0 }).comfort);
  }
  return { vmax: range(vmax), t100: range(t100), t160: range(t160), brake: range(brake), lat: range(lat, 0.08), comfort: range(comfort, 0.08) };
}

/** 0.08 … 1 (a bar is never empty) */
function bar(v: number, r: Range, invert = false): number {
  if (!(v > 0)) return 0.08;
  let x = (v - r.lo) / (r.hi - r.lo);
  if (invert) x = 1 - x;
  x = Math.max(0, Math.min(1, x));
  return Math.round((0.08 + 0.92 * x) * 1000) / 1000;
}

export type StatLabel = 'Speed' | 'Acceleration' | 'Braking' | 'Handling' | 'Comfort';
export const CAR_STAT_LABELS: StatLabel[] = ['Speed', 'Acceleration', 'Braking', 'Handling', 'Comfort'];

export function carStats(f: CarFigures | undefined, r: StatRanges): Record<StatLabel, number> {
  if (!f) return { Speed: 0.08, Acceleration: 0.08, Braking: 0.08, Handling: 0.08, Comfort: 0.08 };
  // in-gear pull (0–160) matters more on the road than the traction-limited launch
  const accel = f.t160 > 0 ? 0.35 * bar(f.t100, r.t100, true) + 0.65 * bar(f.t160, r.t160, true) : bar(f.t100, r.t100, true);
  return {
    Speed: bar(f.vmax, r.vmax),
    Acceleration: Math.round(accel * 1000) / 1000,
    Braking: bar(f.brake100, r.brake, true),
    Handling: bar(f.latG, r.lat),
    Comfort: bar(f.comfort, r.comfort),
  };
}
