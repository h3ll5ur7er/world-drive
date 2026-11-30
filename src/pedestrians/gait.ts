/**
 * Procedural walk cycle (pure maths, shared by the simulation and the figure
 * renderer). Reference body: 1.75 m tall, thigh 0.44 m, shin + foot 0.47 m.
 *
 * The cycle phase is advanced by the distance actually walked
 * (2π per stride), and the hip swing amplitude is derived from the stride so
 * the stance foot stays planted: during stance the foot moves backwards
 * linearly (in sin θ) by exactly one step length.
 */

export const THIGH = 0.44;
export const SHIN = 0.47;
/** hip joints sit this far below the hip centre (pelvis pivot) */
export const HIP_DROP = 0.02;
/** fraction of the cycle a foot is on the ground */
export const STANCE = 0.58;

/** Stride length (two steps), m, for walking speed v (m/s) and height scale h (1 = 1.75 m). */
export function strideLength(v: number, h: number): number {
  const vv = v < 0.3 ? 0.3 : v > 3.2 ? 3.2 : v;
  return h * 1.75 * (0.42 + 0.26 * vv);
}

/** Hip swing amplitude (rad) that matches the stride without foot sliding. */
export function swingAmplitude(v: number, h: number): number {
  const L = (THIGH + SHIN) * h;
  // during stance (STANCE of the cycle) the body moves stride·STANCE; the planted foot must
  // move back relative to the hip by the same amount: 2·L·sin(amp)
  const r = (strideLength(v, h) * STANCE) / (2 * L);
  return Math.asin(r > 0.62 ? 0.62 : r);
}

/** Peak knee flex in swing, rad. */
export function kneeFlex(v: number): number {
  const k = 0.95 + 0.3 * (v - 1.4);
  return k < 0.55 ? 0.55 : k > 1.45 ? 1.45 : k;
}

export interface LegPose {
  /** thigh angle, rad (> 0 = forward) */
  thigh: number;
  /** knee flex, rad (≥ 0) */
  knee: number;
}

/** Leg angles at cycle fraction u ∈ [0,1): stance first (foot planted, moving back), then swing. */
export function legPose(u: number, amp: number, knee: number, out: LegPose): LegPose {
  u -= Math.floor(u);
  const sa = Math.sin(amp);
  if (u < STANCE) {
    const t = u / STANCE;
    out.thigh = Math.asin(sa * (1 - 2 * t));
    out.knee = 0.1 * knee * Math.sin(Math.PI * t);
  } else {
    const t = (u - STANCE) / (1 - STANCE);
    const e = t * t * (3 - 2 * t);
    out.thigh = -amp + 2 * amp * e;
    const tk = t * 1.3;
    out.knee = tk < 1 ? knee * Math.sin(Math.PI * tk) : 0;
  }
  return out;
}

/** Vertical distance hip joint → sole for a leg pose (height scale h). */
export function legDrop(p: LegPose, h: number): number {
  return (THIGH * Math.cos(p.thigh) + SHIN * Math.cos(p.thigh - p.knee)) * h;
}
