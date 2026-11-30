/**
 * Pure geometry + scoring for the perpendicular (reverse bay) parking exercise.
 * World frame as in parkingGeom.ts: compass heading h, forward = (sin h, -cos h).
 */
import { DEG } from './parkingGeom';

/**
 * A perpendicular bay. Local coordinates:
 *   x across the bay (+ = road direction of travel, 0 = bay centre line),
 *   y depth (+ towards the back line, 0 = bay centre); the mouth (road side) is at y = -depth/2.
 */
export interface PerpBay {
  cx: number;
  cz: number;
  /** unit vector across the bay (= road direction of travel) */
  ax: number;
  az: number;
  /** unit vector from the mouth towards the back line */
  dx: number;
  dz: number;
  width: number;
  depth: number;
}

/** Bay whose mouth centre is at (mx, mz) at the side of a road with compass heading `roadHeading`. */
export function makePerpBay(mx: number, mz: number, roadHeading: number, kerbRight: boolean, width: number, depth: number): PerpBay {
  const ax = Math.sin(roadHeading), az = -Math.cos(roadHeading);
  const rx = Math.cos(roadHeading), rz = Math.sin(roadHeading); // right of travel
  const dx = kerbRight ? rx : -rx, dz = kerbRight ? rz : -rz;
  return { cx: mx + dx * depth / 2, cz: mz + dz * depth / 2, ax, az, dx, dz, width, depth };
}

export function perpX(b: PerpBay, x: number, z: number): number {
  return (x - b.cx) * b.ax + (z - b.cz) * b.az;
}
export function perpY(b: PerpBay, x: number, z: number): number {
  return (x - b.cx) * b.dx + (z - b.cz) * b.dz;
}
export function perpWX(b: PerpBay, x: number, y: number): number {
  return b.cx + b.ax * x + b.dx * y;
}
export function perpWZ(b: PerpBay, x: number, y: number): number {
  return b.cz + b.az * x + b.dz * y;
}
/** compass heading of a car parked straight in the bay: reversed in (facing the road) or forward in */
export function perpHeading(b: PerpBay, reversed: boolean): number {
  return reversed ? Math.atan2(-b.dx, b.dz) : Math.atan2(b.dx, -b.dz);
}

/** Clearances of a car footprint (corners from carCorners) to the bay lines (m; negative = over the line). */
export interface BayGaps {
  /** to the side line at x = -width/2 */
  left: number;
  /** to the side line at x = +width/2 */
  right: number;
  /** to the back line */
  back: number;
  /** how far the footprint stays inside the mouth line (negative = sticking out into the road) */
  mouth: number;
}

export function bayGaps(b: PerpBay, corners: Float64Array, out: BayGaps): BayGaps {
  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  for (let i = 0; i < 4; i++) {
    const x = perpX(b, corners[i * 2], corners[i * 2 + 1]);
    const y = perpY(b, corners[i * 2], corners[i * 2 + 1]);
    if (x < xmin) xmin = x;
    if (x > xmax) xmax = x;
    if (y < ymin) ymin = y;
    if (y > ymax) ymax = y;
  }
  out.left = xmin + b.width / 2;
  out.right = b.width / 2 - xmax;
  out.back = b.depth / 2 - ymax;
  out.mouth = ymin + b.depth / 2;
  return out;
}

/** Inside the bay: not over the side or back lines (by more than `lineSlack`), not more than `mouthSlack` out of the mouth. */
export function gapsInside(g: BayGaps, lineSlack = 0.05, mouthSlack = 0.3): boolean {
  return g.left >= -lineSlack && g.right >= -lineSlack && g.back >= -lineSlack && g.mouth >= -mouthSlack;
}

/** Angle (deg, 0..90) between the car axis and the bay's depth axis, and whether the car faces out of the bay. */
export function bayAlignment(b: PerpBay, heading: number, out: { angleDeg: number; reversed: boolean }): void {
  const fx = Math.sin(heading), fz = -Math.cos(heading);
  const along = fx * b.dx + fz * b.dz; // cos of angle to the depth axis (+ = nose towards the back line)
  const across = fx * b.ax + fz * b.az;
  out.reversed = along < 0;
  out.angleDeg = Math.atan2(Math.abs(across), Math.abs(along)) / DEG;
}

/** Bay centre offsets along the row (x of each bay relative to the target bay). */
export function rowOffsets(n: number, target: number, width: number): number[] {
  const o: number[] = [];
  for (let i = 0; i < n; i++) o.push((i - target) * width);
  return o;
}

/**
 * Verge suitability from a sampled grid: `h` measured heights, `expect` the
 * road-edge height at the same along-position, `bad` 1 where a sample is
 * unusable (no data, water, another road ribbon). Flat enough = the residuals
 * h − expect stay within ±maxDev and span less than maxRange.
 */
export function vergeOk(h: Float64Array, expect: Float64Array, bad: Uint8Array, maxRange = 0.35, maxDev = 0.3): boolean {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < h.length; i++) {
    if (bad[i]) return false;
    const r = h[i] - expect[i];
    if (Math.abs(r) > maxDev) return false;
    if (r < mn) mn = r;
    if (r > mx) mx = r;
  }
  return mx - mn < maxRange;
}

// ───────────────────────────── scoring ─────────────────────────────

export interface BayAttempt {
  /** |left gap − right gap| / 2 (m) */
  centreErr: number;
  /** (bay width − car width) / 2 */
  centreMax: number;
  /** angle to the bay lines (deg) */
  angleDeg: number;
  /** clearance to the back line (m, negative = over it) */
  back: number;
  /** clearance inside the mouth line (m, negative = sticking out into the road) */
  mouth: number;
  /** smallest side-line clearance (m, negative = on/over a line) */
  lineGap: number;
  collisions: number;
  moves: number;
  time: number;
  /** reversed in (true) or drove in forwards (false) */
  reversed: boolean;
}

export interface BayScore {
  total: number;
  centre: number;
  angle: number;
  depth: number;
  lines: number;
  collisions: number;
  moves: number;
  time: number;
  /** points taken off for driving in forwards */
  forwardPenalty: number;
  tip: string;
}

export const BAY_SCORE_MAX = { centre: 25, angle: 20, depth: 15, lines: 10, collisions: 15, moves: 10, time: 5 } as const;
export const FORWARD_PENALTY = 20;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function scoreBay(r: BayAttempt): BayScore {
  const M = BAY_SCORE_MAX;
  const cMax = Math.max(0.25, r.centreMax);
  const centre = M.centre * clamp01(1 - (r.centreErr - 0.08) / Math.max(0.1, cMax - 0.08));
  const angle = M.angle * clamp01(1 - (r.angleDeg - 1.5) / 10.5);
  let depth: number;
  if (r.mouth < 0) depth = M.depth * 0.6 * clamp01(1 + r.mouth / 0.6); // sticking out into the road
  else if (r.back < 0) depth = M.depth * 0.2; // over the back line
  else if (r.back < 0.1) depth = M.depth * (0.8 + 2 * r.back);
  else if (r.back <= 0.6) depth = M.depth;
  else depth = M.depth * clamp01(1 - (r.back - 0.6) / 0.6);
  const lines = r.lineGap < 0 ? 0 : r.lineGap >= 0.15 ? M.lines : M.lines * (0.5 + r.lineGap / 0.3);
  const collisions = M.collisions * clamp01(1 - r.collisions / 2);
  const moves = M.moves * clamp01(1 - Math.max(0, r.moves - 2) * 0.3);
  const time = M.time * clamp01(1 - (r.time - 40) / 110);
  const forwardPenalty = r.reversed ? 0 : FORWARD_PENALTY;
  const total = Math.max(0, Math.round(centre + angle + depth + lines + collisions + moves + time - forwardPenalty));
  const rel: [number, string][] = [
    [r.reversed ? 1 : 0, 'Tip: reverse in — it is easier to steer the rear into a tight bay and you can drive out forwards safely.'],
    [collisions / M.collisions, 'Tip: creep at walking pace and check both mirrors; stop and correct as soon as a corner gets close.'],
    [lines / M.lines, 'Tip: check both lines in the mirrors as you reverse — equal space on each side, no tyre on a line.'],
    [centre / M.centre, 'Tip: straighten up when you are centred between the lines; pull forward and reverse again to fix the offset.'],
    [angle / M.angle, 'Tip: straighten the wheels when the car is parallel with the bay lines, then reverse straight back.'],
    [depth / M.depth, r.mouth < 0 || r.back > 0.6
      ? 'Tip: reverse further in — the back should be about 30 cm from the back line.'
      : 'Tip: stop a little earlier — about 30 cm before the back line.'],
    [moves / M.moves, 'Tip: start the turn from the right spot (rear bumper level with the middle of the next bay) to get in in one go.'],
    [time / M.time, 'Tip: with practice it takes under 40 s — keep the car rolling slowly but steadily.'],
  ];
  let worst = 1, tip = '';
  for (const [v, t] of rel)
    if (v < worst - 1e-6) {
      worst = v;
      tip = t;
    }
  if (worst > 0.9) tip = '';
  const R = Math.round;
  return { total, centre: R(centre), angle: R(angle), depth: R(depth), lines: R(lines), collisions: R(collisions), moves: R(moves), time: R(time), forwardPenalty, tip };
}

/** "Parked! 88/100 — 6 cm off centre · 1.2° off · 32 cm to back line · 2 moves · 35 s" */
export function formatBayResult(r: BayAttempt, s: BayScore): string {
  const parts = [`${Math.round(r.centreErr * 100)} cm off centre`, `${r.angleDeg.toFixed(r.angleDeg < 9.5 ? 1 : 0)}° off`];
  if (r.mouth < 0) parts.push(`${Math.round(-r.mouth * 100)} cm sticking out`);
  else if (r.back < 0) parts.push('over the back line');
  else parts.push(`${Math.round(r.back * 100)} cm to back line`);
  if (r.lineGap < 0) parts.push('on a line');
  parts.push(`${r.moves} move${r.moves === 1 ? '' : 's'}`, `${Math.round(r.time)} s`);
  if (r.collisions > 0) parts.push(`${r.collisions} bump${r.collisions === 1 ? '' : 's'}`);
  if (!r.reversed) parts.push('forwards in');
  return `Parked! ${s.total}/100 — ${parts.join(' · ')}`;
}
