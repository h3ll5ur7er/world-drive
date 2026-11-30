/** Small allocation-free helpers for the drivetrain. */

export const RAD_TO_RPM = 60 / (2 * Math.PI);
export const RPM_TO_RAD = (2 * Math.PI) / 60;

/** Piecewise-linear full-load torque curve lookup (Nm), flat-extrapolated. */
export class TorqueCurve {
  private readonly rpm: Float64Array;
  private readonly nm: Float64Array;
  readonly peak: number;
  constructor(points: [number, number][]) {
    this.rpm = new Float64Array(points.map((p) => p[0]));
    this.nm = new Float64Array(points.map((p) => p[1]));
    this.peak = Math.max(...points.map((p) => p[1]));
  }
  at(rpm: number): number {
    const r = this.rpm, n = this.nm, last = r.length - 1;
    if (rpm <= r[0]) return n[0];
    if (rpm >= r[last]) return n[last];
    let i = 1;
    while (r[i] < rpm) i++;
    const t = (rpm - r[i - 1]) / (r[i] - r[i - 1]);
    return n[i - 1] + (n[i] - n[i - 1]) * t;
  }
}

export function clamp(x: number, a: number, b: number): number {
  return x < a ? a : x > b ? b : x;
}

export function smoothstep(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** move `x` towards `target` by at most `maxDelta` */
export function approach(x: number, target: number, maxDelta: number): number {
  if (x < target) return x + maxDelta >= target ? target : x + maxDelta;
  return x - maxDelta <= target ? target : x - maxDelta;
}
