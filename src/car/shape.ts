/**
 * Procedural body shape of the compact hatchback.
 *
 * The body is described as a family of cross-sections ("rings") along the car.
 * `d` is the distance from the front tip (0) to the rear tip (L), `Y` is the
 * height above the ground at rest, `x` the lateral offset (+ = right). Every
 * station uses the same number of ring points, each with a fixed semantic
 * (roof / pillar arc / side glass / shoulder / door panel), so the lofted mesh
 * can assign glass, pillars and paint per quad, and patches (lamps, plates,
 * seams) can be projected onto the analytic surface.
 */
import type { CarSpec } from '../core/types';

export type Fn = (x: number) => number;

/** Monotone piecewise-cubic (Fritsch–Carlson) interpolation through [x, y] keys. */
export function pchip(keys: ReadonlyArray<readonly [number, number]>): Fn {
  const n = keys.length;
  const xs = keys.map((k) => k[0]);
  const ys = keys.map((k) => k[1]);
  const h: number[] = [];
  const del: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    h[i] = xs[i + 1] - xs[i];
    del[i] = (ys[i + 1] - ys[i]) / h[i];
  }
  const m: number[] = new Array(n).fill(0);
  if (n === 2) {
    m[0] = m[1] = del[0];
  } else {
    for (let i = 1; i < n - 1; i++) {
      if (del[i - 1] * del[i] <= 0) m[i] = 0;
      else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / del[i - 1] + w2 / del[i]);
      }
    }
    const end = (h0: number, h1: number, d0: number, d1: number) => {
      let d = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
      if (Math.sign(d) !== Math.sign(d0)) d = 0;
      else if (Math.sign(d0) !== Math.sign(d1) && Math.abs(d) > Math.abs(3 * d0)) d = 3 * d0;
      return d;
    };
    m[0] = end(h[0], h[1], del[0], del[1]);
    m[n - 1] = end(h[n - 2], h[n - 3], del[n - 2], del[n - 3]);
  }
  return (x: number) => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] > x) hi = mid;
      else lo = mid;
    }
    const hh = h[lo];
    const t = (x - xs[lo]) / hh;
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      (2 * t3 - 3 * t2 + 1) * ys[lo] +
      (t3 - 2 * t2 + t) * hh * m[lo] +
      (-2 * t3 + 3 * t2) * ys[lo + 1] +
      (t3 - t2) * hh * m[lo + 1]
    );
  };
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Ring point counts per semantic segment (half ring, top centre → panel bottom). */
export const RING = { roof: 7, corner: 5, side: 6, belt: 2, panel: 12 } as const;
/** number of points of a half ring */
export const HALF = RING.roof + RING.corner + RING.side + RING.belt + RING.panel;
/** segment index ranges (segment k joins half-ring points k and k+1) */
export const SEG = {
  roof0: 0,
  roof1: RING.roof - 2, // last roof segment (frit)
  corner0: RING.roof - 1,
  corner1: RING.roof - 1 + RING.corner - 1,
  side0: RING.roof + RING.corner - 1,
  side1: RING.roof + RING.corner + RING.side - 2,
  belt0: RING.roof + RING.corner + RING.side - 1,
  belt1: RING.roof + RING.corner + RING.side + RING.belt - 2,
  panel0: RING.roof + RING.corner + RING.side + RING.belt - 1,
  panel1: HALF - 2,
} as const;

/** Reference dimensions the keyframes below were authored for. */
const REF_L = 4.25;
const REF_W = 1.78;
const REF_TOP = 1.276; // ground → top of the chassis box for DEFAULT_CAR

/**
 * Longitudinal landmarks (authored for a 4.25 m car, scaled with spec.length).
 * Windscreen, side windows, pillars, rear window.
 */
const LM = {
  wsBase: 1.17,
  wsTop: 2.03,
  sg0: 1.3,
  sg1: 2.4,
  sg2: 2.5,
  sg3: 3.43,
  qDiv: 3.22,
  rwTop: 3.84,
  rwBot: 4.065,
  cabin0: 1.15,
  cabin1: 4.16,
};

export class BodyShape {
  readonly L: number;
  readonly sL: number;
  readonly sW: number;
  readonly sH: number;
  /** local Y of the ground at rest (chassis-box centre frame) */
  readonly groundY: number;
  /** local Z of the front tip */
  readonly zFront: number;
  readonly axleD: [number, number];
  readonly wheelR: number;
  readonly archR: number;
  readonly lm: typeof LM;

  private yTopEdgeK: Fn;
  private crownK: Fn;
  private hwTopK: Fn;
  private yBeltK: Fn;
  private hwMaxK: Fn;
  private yLowK: Fn;
  private cornerRK: Fn;
  private readonly frontRw = 0.4;
  private readonly frontRh = 0.085;
  private readonly rearRw = 0.27;
  private readonly rearRh = 0.075;
  private readonly frontYc = 0.52;
  private readonly rearYc = 0.64;
  private tmp = new Float64Array(HALF * 2);
  private tmpC = new Float64Array((HALF + 4) * 2);

  constructor(readonly spec: CarSpec) {
    this.L = spec.length;
    this.sL = spec.length / REF_L;
    this.sW = spec.width / REF_W;
    const clearance = spec.wheelRadius - spec.rideHeight;
    this.sH = (clearance + spec.height) / REF_TOP;
    this.groundY = -spec.height / 2 - clearance;
    this.zFront = -spec.length / 2;
    this.axleD = [spec.length / 2 - spec.wheelbase / 2, spec.length / 2 + spec.wheelbase / 2];
    this.wheelR = spec.wheelRadius;
    this.archR = spec.wheelRadius + 0.065;
    const s = this.sL;
    const lm = { ...LM };
    for (const k of Object.keys(lm) as (keyof typeof LM)[]) lm[k] *= s;
    this.lm = lm;

    this.yTopEdgeK = pchip([
      [0, 0.775], [0.25, 0.8], [0.6, 0.84], [1.0, 0.885], [1.17, 0.915],
      [1.3, 0.985], [1.6, 1.145], [1.88, 1.3], [2.03, 1.36], [2.2, 1.385],
      [2.8, 1.393], [3.4, 1.382], [3.72, 1.362], [3.82, 1.335], [3.9, 1.255],
      [4.065, 1.015], [4.13, 0.995], [4.2, 0.988], [4.25, 0.978],
    ]);
    this.crownK = pchip([
      [0, 0.02], [0.5, 0.035], [1.1, 0.03], [1.5, 0.04], [2.2, 0.052], [3.5, 0.048], [3.9, 0.03], [4.25, 0.018],
    ]);
    this.hwTopK = pchip([
      [0, 0.82], [0.9, 0.845], [1.05, 0.83], [1.2, 0.765], [1.6, 0.725], [2.05, 0.672],
      [2.6, 0.668], [3.4, 0.658], [3.8, 0.64], [4.05, 0.69], [4.25, 0.78],
    ]);
    this.yBeltK = pchip([
      [0, 0.76], [0.2, 0.775], [1.15, 0.9], [2.0, 0.94], [3.0, 0.972], [3.7, 0.995], [4.25, 0.985],
    ]);
    this.hwMaxK = pchip([
      [0, 0.86], [0.4, 0.885], [0.8, 0.89], [3.5, 0.89], [4.0, 0.88], [4.25, 0.86],
    ]);
    this.yLowK = pchip([
      [0, 0.27], [0.15, 0.235], [0.5, 0.215], [1.2, 0.205], [3.0, 0.205], [3.7, 0.225], [4.05, 0.26], [4.25, 0.29],
    ]);
    this.cornerRK = pchip([
      [0, 0.03], [1.0, 0.03], [1.25, 0.035], [1.85, 0.045], [2.1, 0.07], [3.7, 0.075], [3.95, 0.05], [4.25, 0.035],
    ]);
  }

  // ── keyframed quantities in real units ──
  yTopEdge(d: number) { return this.yTopEdgeK(d / this.sL) * this.sH; }
  crown(d: number) { return this.crownK(d / this.sL) * this.sH; }
  yBelt(d: number) { return this.yBeltK(d / this.sL) * this.sH; }
  hwMax(d: number) { return this.hwMaxK(d / this.sL) * this.sW; }
  hwBelt(d: number) {
    const dn = d / this.sL;
    // door tops roll in more along the cabin than along the bonnet
    const inset = 0.03 + 0.017 * smooth(0.9, 1.3, dn) * (1 - smooth(3.9, 4.2, dn));
    return (this.hwMaxK(dn) - inset) * this.sW;
  }
  hwTop(d: number) { return Math.min(this.hwTopK(d / this.sL) * this.sW, this.hwBelt(d) - 0.006); }
  yLowBase(d: number) { return this.yLowK(d / this.sL) * this.sH; }
  /** height of the bottom edge of the side panel: sill, or the wheel-arch lip */
  yLow(d: number) {
    let y = this.yLowBase(d);
    for (const a of this.axleD) {
      const dz = d - a;
      if (Math.abs(dz) < this.archR) y = Math.max(y, this.wheelR + Math.sqrt(this.archR * this.archR - dz * dz));
    }
    return y;
  }
  yShoulder(d: number) { return this.yBelt(d) - 0.068 * this.sH; }

  /** plan-view rounding factor at the ends (multiplies x) */
  ew(d: number) {
    const ef = d / this.frontRw;
    const er = (this.L - d) / this.rearRw;
    let f = 1;
    if (ef < 1) f *= se(ef, 2.4);
    if (er < 1) f *= se(er, 2.6);
    return f;
  }
  /** side-view rounding at the ends: returns [factor, centre Y] */
  ehF(d: number) {
    const ef = d / this.frontRh;
    if (ef < 1) return se(ef, 3.0);
    const er = (this.L - d) / this.rearRh;
    if (er < 1) return se(er, 3.2);
    return 1;
  }
  yc(d: number) { return (d < this.L / 2 ? this.frontYc : this.rearYc) * this.sH; }

  /** door panel x at height Y (before end rounding) */
  sideX(d: number, Y: number) {
    const yS = this.yShoulder(d);
    let x = this.hwMax(d) - 0.1 * (yS - Y) * (yS - Y);
    const rs = 0.055;
    const ySill = this.yLowBase(d) + rs;
    if (Y < ySill) {
      const q = Math.min(rs, ySill - Y);
      x -= rs - Math.sqrt(rs * rs - q * q);
    }
    // subtle fender flare around the wheel arches
    for (const a of this.axleD) {
      const r = Math.hypot(d - a, Y - this.wheelR);
      const t = (r - this.archR - 0.035) / 0.07;
      x += 0.014 * Math.exp(-t * t) * smooth(0.15, 0.3, Y);
    }
    return x;
  }

  /**
   * Fill `out` with the half ring at station d: HALF points (x ≥ 0, Y), from
   * the top centre over the roof edge, down the side to the panel bottom.
   * Already includes end rounding.
   */
  half(d: number, out: Float64Array = this.tmp): Float64Array {
    const yBelt = this.yBelt(d);
    const hwB = this.hwBelt(d);
    let yTE = this.yTopEdge(d);
    yTE = Math.max(yTE, yBelt + 0.022);
    const hwT = this.hwTop(d);
    const crown = this.crown(d);
    // fillet between the crowned top (tangent at P) and the straight side P→B
    const Px = hwT;
    const Py = yTE;
    let u1x = -1;
    let u1y = (2 * crown) / hwT;
    let l = Math.hypot(u1x, u1y);
    u1x /= l;
    u1y /= l;
    let u2x = hwB - Px;
    let u2y = yBelt - Py;
    const lenPB = Math.hypot(u2x, u2y);
    u2x /= lenPB;
    u2y /= lenPB;
    const cosPhi = clamp(u1x * u2x + u1y * u2y, -0.9999, 0.9999);
    const phi = Math.acos(cosPhi);
    const tanH = Math.tan(phi / 2);
    let t = (this.cornerRK(d / this.sL) * Math.min(this.sW, this.sH)) / tanH;
    t = Math.min(t, 0.45 * lenPB, 0.3 * hwT);
    const rc = t * tanH;
    const T1x = Px + u1x * t;
    const T2x = Px + u2x * t;
    const T2y = Py + u2y * t;
    let bx = u1x + u2x;
    let by = u1y + u2y;
    l = Math.hypot(bx, by);
    bx /= l;
    by /= l;
    const cd = rc / Math.sin(phi / 2);
    const Cx = Px + bx * cd;
    const Cy = Py + by * cd;
    const crownY = (x: number) => yTE + crown * (1 - (x / hwT) * (x / hwT));
    const T1y = crownY(T1x);
    let k = 0;
    const put = (x: number, y: number) => {
      out[k * 2] = x;
      out[k * 2 + 1] = y;
      k++;
    };
    // roof (top centre → T1)
    const frit = Math.min(0.035, T1x * 0.2);
    for (let i = 0; i < RING.roof; i++) {
      const x = i === RING.roof - 1 ? T1x : ((T1x - frit) * i) / (RING.roof - 2);
      put(x, crownY(x));
    }
    // corner arc (after T1 → T2)
    let a1 = Math.atan2(T1y - Cy, T1x - Cx);
    let a2 = Math.atan2(T2y - Cy, T2x - Cx);
    if (a2 - a1 > Math.PI) a2 -= Math.PI * 2;
    if (a1 - a2 > Math.PI) a2 += Math.PI * 2;
    for (let i = 1; i <= RING.corner; i++) {
      const a = a1 + ((a2 - a1) * i) / RING.corner;
      put(Cx + Math.cos(a) * rc, Cy + Math.sin(a) * rc);
    }
    // side (after T2 → B)
    const sideLen = Math.hypot(hwB - T2x, yBelt - T2y);
    const edge = Math.min(0.028 / Math.max(sideLen, 1e-6), 0.2);
    for (let i = 1; i <= RING.side; i++) {
      const f = i === 1 ? edge : i === RING.side ? 1 : edge + ((1 - 2 * edge) * (i - 1)) / (RING.side - 2);
      put(T2x + (hwB - T2x) * f, T2y + (yBelt - T2y) * f);
    }
    // shoulder ledge (B → S)
    const yS = this.yShoulder(d);
    const xS = this.sideX(d, yS);
    put(hwB + (xS - hwB) * 0.7, yBelt + (yS - yBelt) * 0.45);
    put(xS, yS);
    // door panel (after S → yLow)
    const yLow = this.yLow(d);
    for (let i = 1; i <= RING.panel; i++) {
      const f = i / RING.panel;
      const Y = yS + (yLow - yS) * f;
      put(this.sideX(d, Y), Y);
    }
    // end rounding
    const ew = this.ew(d);
    const eh = this.ehF(d);
    const yc = this.yc(d);
    if (ew !== 1 || eh !== 1) {
      for (let i = 0; i < HALF; i++) {
        out[i * 2] *= ew;
        out[i * 2 + 1] = yc + (out[i * 2 + 1] - yc) * eh;
      }
    }
    return out;
  }

  /** inner x of the wheel-well liner (before end rounding) */
  readonly xInner = 0.6;

  /** Underbody points following the half ring (panel bottom → wheel-well → floor centre). */
  under(d: number, out: Float64Array, halfRing: Float64Array): number {
    const ew = this.ew(d);
    const eh = this.ehF(d);
    const yc = this.yc(d);
    const yLow = this.yLow(d);
    const yFloor = Math.min(yLow, this.yLowBase(d));
    const xi = Math.min(this.xInner * this.sW * ew, halfRing[(HALF - 1) * 2] - 0.002);
    const yL = yc + (yLow - yc) * eh;
    const yF = yc + (yFloor - yc) * eh;
    out[0] = xi; out[1] = yL;
    out[2] = xi; out[3] = yF;
    out[4] = 0; out[5] = yF;
    return 3;
  }

  private closed(d: number): { pts: Float64Array; n: number } {
    const h = this.half(d);
    const c = this.tmpC;
    c.set(h.subarray(0, HALF * 2));
    const u = new Float64Array(6);
    this.under(d, u, h);
    c.set(u, HALF * 2);
    return { pts: c, n: HALF + 3 };
  }

  /** point-in-closed-half-section test (x ≥ 0) */
  inside(d: number, x: number, Y: number): boolean {
    x = Math.max(Math.abs(x), 1e-4);
    const { pts, n } = this.closed(d);
    let c = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = pts[i * 2], yi = pts[i * 2 + 1];
      const xj = pts[j * 2], yj = pts[j * 2 + 1];
      if (yi > Y !== yj > Y && x < ((xj - xi) * (Y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  }

  /** d of the front surface at (x, Y) (front projection). */
  frontD(x: number, Y: number): number {
    return this.endD(x, Y, 0, 1);
  }
  /** d of the rear surface at (x, Y) (rear projection). */
  rearD(x: number, Y: number): number {
    return this.endD(x, Y, this.L, -1);
  }
  /** march inwards from an end until the point is inside the section, then bisect */
  private endD(x: number, Y: number, d0: number, dir: number): number {
    x = Math.max(Math.abs(x), 1e-4);
    const step = 0.03;
    let lo = d0;
    let hi = NaN;
    for (let k = 1; k * step < 1.3 * this.sL; k++) {
      const d = d0 + dir * k * step;
      if (this.inside(d, x, Y)) {
        hi = d;
        break;
      }
      lo = d;
    }
    if (!isFinite(hi)) return lo;
    for (let i = 0; i < 14; i++) {
      const m = (lo + hi) / 2;
      if (this.inside(m, x, Y)) hi = m;
      else lo = m;
    }
    return (lo + hi) / 2;
  }
  /** outermost |x| of the body surface at height Y on station d (side projection), NaN if none */
  outerX(d: number, Y: number): number {
    const h = this.half(d);
    let best = NaN;
    for (let i = 0; i < HALF - 1; i++) {
      const y0 = h[i * 2 + 1], y1 = h[i * 2 + 3];
      if (y0 > Y === y1 > Y) continue;
      const t = (Y - y0) / (y1 - y0);
      const x = h[i * 2] + (h[i * 2 + 2] - h[i * 2]) * t;
      if (!(x <= best)) best = x;
    }
    return best;
  }
  /** top surface Y at |x| on station d (top projection), NaN if none */
  topY(d: number, x: number): number {
    x = Math.abs(x);
    const h = this.half(d);
    let best = NaN;
    for (let i = 0; i < HALF - 1; i++) {
      const x0 = h[i * 2], x1 = h[i * 2 + 2];
      if (x0 > x === x1 > x) continue;
      const t = (x - x0) / (x1 - x0);
      const y = h[i * 2 + 1] + (h[i * 2 + 3] - h[i * 2 + 1]) * t;
      if (!(y <= best)) best = y;
    }
    return best;
  }

  /** stations along the car: dense at the ends and around the arches, with landmarks exact */
  stations(): number[] {
    const L = this.L;
    const set: number[] = [];
    for (let d = 0; d <= L; d += 0.06) set.push(d);
    for (let i = 0; i <= 18; i++) set.push(this.frontRw * Math.pow(i / 18, 1.7));
    for (let i = 0; i <= 14; i++) set.push(L - this.rearRw * Math.pow(i / 14, 1.7));
    for (const a of this.axleD) for (let i = -18; i <= 18; i++) set.push(a + (this.archR * 1.05 * i) / 18);
    const marks = [0, L, ...Object.values(this.lm)];
    for (const a of this.axleD) {
      // where the arch meets the sill
      const dy = this.yLowBase(a) - this.wheelR;
      const half = Math.sqrt(Math.max(0, this.archR * this.archR - dy * dy));
      marks.push(a - half, a + half);
    }
    const out: number[] = [];
    const sorted = set.filter((d) => d >= 0 && d <= L && marks.every((m) => Math.abs(m - d) > 0.012)).concat(marks);
    sorted.sort((a, b) => a - b);
    for (const d of sorted) if (!out.length || d - out[out.length - 1] > 0.004) out.push(d);
    return out;
  }
}

/** superellipse ramp: 0 at s=0, 1 at s=1, vertical tangent at 0 */
function se(s: number, n: number) {
  s = clamp(s, 0, 1);
  return Math.pow(1 - Math.pow(1 - s, n), 1 / n);
}

/**
 * Camera anchor points in the car frame (chassis-box centre, -Z forward),
 * shared by the cabin model and the camera rig.
 */
export function carAnchors(spec: CarSpec): { eye: { x: number; y: number; z: number }; hood: { x: number; y: number; z: number }; groundY: number } {
  const sW = spec.width / REF_W;
  const sL = spec.length / REF_L;
  const clearance = spec.wheelRadius - spec.rideHeight;
  const sH = (clearance + spec.height) / REF_TOP;
  const gY = -spec.height / 2 - clearance;
  const zF = -spec.length / 2;
  return {
    eye: { x: -0.37 * sW, y: 1.15 * sH + gY, z: zF + 2.33 * sL },
    hood: { x: 0, y: 1.0 * sH + gY, z: zF + 0.42 * sL },
    groundY: gY,
  };
}
