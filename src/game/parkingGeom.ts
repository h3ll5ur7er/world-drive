/**
 * Pure geometry + scoring for the parking practice (no three.js, no DOM), so
 * it can be unit-tested. World frame: +X east, +Z south, compass heading h:
 * forward = (sin h, -cos h) in XZ, right = (cos h, sin h).
 */

export const DEG = Math.PI / 180;

/** Smallest signed difference a - b in (-π, π]. */
export function angDiff(a: number, b: number): number {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b));
}

/** Compass heading of an XZ direction vector. */
export function headingOf(fx: number, fz: number): number {
  return Math.atan2(fx, -fz);
}

// ───────────────────────────── bay frame ─────────────────────────────

/**
 * A rectangular bay along a straight kerb. Local coordinates:
 *   along `a` (m, + = direction of travel, 0 = bay centre),
 *   `u` (m, distance from the kerb line into the road; < 0 = beyond the kerb).
 */
export interface BayFrame {
  /** bay centre on the kerb line */
  cx: number;
  cz: number;
  /** unit direction of travel along the kerb */
  fx: number;
  fz: number;
  /** unit vector from the kerb into the road */
  ix: number;
  iz: number;
  /** bay length along the kerb and depth from the kerb (m) */
  length: number;
  width: number;
}

export function makeBay(cx: number, cz: number, heading: number, kerbRight: boolean, length: number, width: number): BayFrame {
  const fx = Math.sin(heading), fz = -Math.cos(heading);
  // right = (cos h, sin h); inward is away from the kerb
  const rx = Math.cos(heading), rz = Math.sin(heading);
  const ix = kerbRight ? -rx : rx, iz = kerbRight ? -rz : rz;
  return { cx, cz, fx, fz, ix, iz, length, width };
}

/** along-coordinate of a world point */
export function bayA(b: BayFrame, x: number, z: number): number {
  return (x - b.cx) * b.fx + (z - b.cz) * b.fz;
}
/** distance from the kerb line (into the road) of a world point */
export function bayU(b: BayFrame, x: number, z: number): number {
  return (x - b.cx) * b.ix + (z - b.cz) * b.iz;
}
/** world X/Z of a bay-local point */
export function bayX(b: BayFrame, a: number, u: number): number {
  return b.cx + b.fx * a + b.ix * u;
}
export function bayZ(b: BayFrame, a: number, u: number): number {
  return b.cz + b.fz * a + b.iz * u;
}

/**
 * Footprint corners of a car (x, z centre, compass heading, half length/width) into
 * `out` as [x0,z0, x1,z1, x2,z2, x3,z3] (front-left, front-right, rear-right, rear-left).
 */
export function carCorners(x: number, z: number, heading: number, halfL: number, halfW: number, out: Float64Array): Float64Array {
  const fx = Math.sin(heading), fz = -Math.cos(heading);
  const rx = Math.cos(heading), rz = Math.sin(heading);
  const s = [1, -1, 1, 1, -1, 1, -1, -1]; // (along, right) signs
  for (let i = 0; i < 4; i++) {
    const sa = s[i * 2] * halfL, sr = s[i * 2 + 1] * halfW;
    out[i * 2] = x + fx * sa + rx * sr;
    out[i * 2 + 1] = z + fz * sa + rz * sr;
  }
  return out;
}

/**
 * Footprint fully inside the bay? `kerbSlack` lets the footprint overhang the
 * kerb line a little (body overhang over a kerb is legal, scoring penalises it).
 */
export function footprintInBay(b: BayFrame, corners: Float64Array, kerbSlack = 0.3): boolean {
  const hl = b.length / 2;
  for (let i = 0; i < 4; i++) {
    const x = corners[i * 2], z = corners[i * 2 + 1];
    const a = bayA(b, x, z), u = bayU(b, x, z);
    if (a < -hl || a > hl || u < -kerbSlack || u > b.width) return false;
  }
  return true;
}

/** Min/max along-coordinate of a footprint (for centring / gaps). */
export function footprintRangeA(b: BayFrame, corners: Float64Array, out: { min: number; max: number }): void {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < 4; i++) {
    const a = bayA(b, corners[i * 2], corners[i * 2 + 1]);
    if (a < mn) mn = a;
    if (a > mx) mx = a;
  }
  out.min = mn;
  out.max = mx;
}

/**
 * Approximate clearance between two convex quads (corners as from carCorners):
 * the minimum over the separating axes of both rectangles of the gap along that
 * axis (≤ 0 means overlap). Exact for rectangles (SAT).
 */
export function rectGap(a: Float64Array, b: Float64Array): number {
  let best = -Infinity;
  for (let pass = 0; pass < 2; pass++) {
    const p = pass === 0 ? a : b;
    for (let e = 0; e < 2; e++) {
      // axes: edge 0→1 and 1→2
      const ex = p[(e + 1) * 2] - p[e * 2], ez = p[(e + 1) * 2 + 1] - p[e * 2 + 1];
      const l = Math.hypot(ex, ez) || 1;
      const nx = ex / l, nz = ez / l;
      let amin = Infinity, amax = -Infinity, bmin = Infinity, bmax = -Infinity;
      for (let i = 0; i < 4; i++) {
        const da = a[i * 2] * nx + a[i * 2 + 1] * nz;
        const db = b[i * 2] * nx + b[i * 2 + 1] * nz;
        if (da < amin) amin = da;
        if (da > amax) amax = da;
        if (db < bmin) bmin = db;
        if (db > bmax) bmax = db;
      }
      const gap = Math.max(bmin - amax, amin - bmax);
      if (gap > best) best = gap;
    }
  }
  return best;
}

// ───────────────────────────── finding a stretch of kerb ─────────────────────────────

/** One probe along the road ahead (every `step` metres). */
export interface Station {
  /** lane point */
  x: number;
  z: number;
  /** road height at the lane point */
  y: number;
  heading: number;
  /** distance lane point → kerb (m) along the kerb-side normal; NaN if unusable */
  kerb: number;
}

export interface Stretch {
  /** first / last station index (inclusive) */
  i0: number;
  i1: number;
  /** kerb point at the start, unit direction along the kerb and the kerb heading */
  kx: number;
  kz: number;
  fx: number;
  fz: number;
  heading: number;
  /** mean distance lane point → kerb over the stretch */
  kerb: number;
}

export interface StretchOptions {
  /** station spacing (m) */
  step: number;
  /** kerb on the right of the direction of travel */
  kerbRight: boolean;
  /** required straight length (m) */
  need: number;
  /** first / last allowed start distance (m from station 0) */
  minStart: number;
  maxStart: number;
  /** max heading deviation along the stretch (rad), default 3° */
  maxHeadingDev?: number;
  /** max deviation of the kerb points from a straight line (m), default 0.15 */
  maxKerbDev?: number;
  /** kerb distance limits (m) */
  minKerb?: number;
  maxKerb?: number;
  /** max mean gradient (rise / run), default 0.10 */
  maxGrade?: number;
}

function kerbPoint(s: Station, kerbRight: boolean, out: { x: number; z: number }): void {
  const sgn = kerbRight ? 1 : -1;
  out.x = s.x + Math.cos(s.heading) * s.kerb * sgn;
  out.z = s.z + Math.sin(s.heading) * s.kerb * sgn;
}

/** Search the stations for the first straight, uniform stretch of kerb. */
export function findStretch(st: Station[], o: StretchOptions): Stretch | null {
  const n = Math.ceil(o.need / o.step);
  const maxH = o.maxHeadingDev ?? 3 * DEG;
  const maxDev = o.maxKerbDev ?? 0.15;
  const minK = o.minKerb ?? 0.6, maxK = o.maxKerb ?? 4.2;
  const maxGrade = o.maxGrade ?? 0.1;
  const p = { x: 0, z: 0 }, q = { x: 0, z: 0 }, r = { x: 0, z: 0 };
  const first = Math.ceil(o.minStart / o.step);
  const last = Math.floor(o.maxStart / o.step);
  outer: for (let i0 = first; i0 <= last && i0 + n < st.length; i0++) {
    const i1 = i0 + n;
    const s0 = st[i0];
    let sumK = 0;
    for (let k = i0; k <= i1; k++) {
      const s = st[k];
      if (!(s.kerb >= minK && s.kerb <= maxK)) continue outer;
      if (Math.abs(angDiff(s.heading, s0.heading)) > maxH) continue outer;
      if (k > i0) {
        const pr = st[k - 1];
        if (Math.abs(s.kerb - pr.kerb) > 0.2) continue outer; // junction mouth / driveway / lane change
        if (Math.abs(s.y - pr.y) > 0.2 * o.step + 0.05) continue outer; // step / bump
      }
      sumK += s.kerb;
    }
    const meanK = sumK / (n + 1);
    for (let k = i0; k <= i1; k++) if (Math.abs(st[k].kerb - meanK) > 0.3) continue outer;
    kerbPoint(s0, o.kerbRight, p);
    kerbPoint(st[i1], o.kerbRight, q);
    const dx = q.x - p.x, dz = q.z - p.z;
    const len = Math.hypot(dx, dz);
    if (len < o.need * 0.9) continue;
    const fx = dx / len, fz = dz / len;
    for (let k = i0 + 1; k < i1; k++) {
      kerbPoint(st[k], o.kerbRight, r);
      const dev = Math.abs((r.x - p.x) * fz - (r.z - p.z) * fx);
      if (dev > maxDev) continue outer;
    }
    if (Math.abs(st[i1].y - s0.y) / len > maxGrade) continue;
    return { i0, i1, kx: p.x, kz: p.z, fx, fz, heading: headingOf(fx, fz), kerb: meanK };
  }
  return null;
}

// ───────────────────────────── scoring ─────────────────────────────

export interface AttemptResult {
  /** distance of the kerb-side tyres from the kerb (m, mean of front + rear); negative = on the kerb */
  kerbDist: number;
  /** a kerb-side wheel is up on the kerb at the end */
  mounted: boolean;
  /** times a wheel touched / mounted the kerb during the manoeuvre */
  kerbTouches: number;
  /** heading error to the kerb line (deg, absolute) */
  angleDeg: number;
  /** |front gap − rear gap| / 2 (m) */
  centreErr: number;
  /** maximum possible centring error for this bay (m), i.e. (bay length − car length) / 2 */
  centreMax: number;
  collisions: number;
  /** number of separate movements (forward / reverse segments) from the first reverse on */
  moves: number;
  /** seconds from the first reverse to the finish */
  time: number;
}

export interface ScoreBreakdown {
  total: number;
  kerb: number;
  angle: number;
  centre: number;
  collisions: number;
  moves: number;
  time: number;
  /** short tip for the weakest aspect ('' if all good) */
  tip: string;
}

export const SCORE_MAX = { kerb: 30, angle: 20, centre: 15, collisions: 15, moves: 10, time: 10 } as const;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function scoreAttempt(r: AttemptResult): ScoreBreakdown {
  const M = SCORE_MAX;
  // kerb: ideal 0.10–0.30 m
  let kerb: number;
  const d = r.kerbDist;
  if (r.mounted || d < 0) kerb = M.kerb * 0.15;
  else if (d < 0.1) kerb = M.kerb * (0.75 + 0.25 * (d / 0.1));
  else if (d <= 0.3) kerb = M.kerb;
  else kerb = M.kerb * clamp01(1 - (d - 0.3) / 0.7);
  kerb -= Math.min(r.kerbTouches, 3) * 3;
  kerb = Math.max(0, kerb);
  const angle = M.angle * clamp01(1 - (r.angleDeg - 1) / 9);
  const cMax = Math.max(0.3, r.centreMax);
  const centre = M.centre * clamp01(1 - (r.centreErr - 0.2) / Math.max(0.1, cMax - 0.2));
  const collisions = M.collisions * clamp01(1 - r.collisions / 2);
  const moves = M.moves * clamp01(1 - Math.max(0, r.moves - 2) * 0.3);
  const time = M.time * clamp01(1 - (r.time - 30) / 90);
  const total = Math.round(kerb + angle + centre + collisions + moves + time);
  // weakest aspect relative to its maximum
  const rel: [number, string][] = [
    [kerb / M.kerb, r.mounted || d < 0 || r.kerbTouches > 0
      ? 'Tip: approach the kerb more slowly and counter-steer earlier so the tyres stop short of it.'
      : 'Tip: start the swing-in a little later (rear axle level with the front car\'s bumper) to end closer to the kerb.'],
    [angle / M.angle, 'Tip: straighten the wheels as the car becomes parallel — use the kerb in the mirror as reference.'],
    [centre / M.centre, 'Tip: finish with a short move forward or back to leave equal space to both cars.'],
    [collisions / M.collisions, 'Tip: go slower and check the corners — creep at walking pace when close to the other cars.'],
    [moves / M.moves, 'Tip: aim for one smooth reverse: full lock in, straighten at 45°, opposite lock to tuck the front in.'],
    [time / M.time, 'Tip: with practice the whole manoeuvre takes under 30 s — keep the car rolling smoothly.'],
  ];
  let worst = 1, tip = '';
  for (const [v, t] of rel)
    if (v < worst - 1e-6) {
      worst = v;
      tip = t;
    }
  if (worst > 0.9) tip = '';
  return { total, kerb: Math.round(kerb), angle: Math.round(angle), centre: Math.round(centre), collisions: Math.round(collisions), moves: Math.round(moves), time: Math.round(time), tip };
}

/** One-line summary: "Parked! 86/100 — 24 cm from kerb · 2° off · 3 moves · 41 s" */
export function formatResult(r: AttemptResult, s: ScoreBreakdown): string {
  const kerb = r.mounted || r.kerbDist < 0 ? 'on the kerb' : `${Math.round(r.kerbDist * 100)} cm from kerb`;
  const parts = [kerb, `${r.angleDeg.toFixed(r.angleDeg < 9.5 ? 1 : 0)}° off`, `${r.moves} move${r.moves === 1 ? '' : 's'}`, `${Math.round(r.time)} s`];
  if (r.collisions > 0) parts.push(`${r.collisions} bump${r.collisions === 1 ? '' : 's'}`);
  return `Parked! ${s.total}/100 — ${parts.join(' · ')}`;
}
