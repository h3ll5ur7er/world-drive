/**
 * The height of airport pavement: one position-based function h(x, z) shared by every runway,
 * taxiway and apron, computed identically by every chunk that sees a point.
 *
 *  1. H(x, z): a heavily low-passed DEM. Raw DEM samples on a world-aligned 20 m lattice are
 *     averaged with a separable Gaussian (σ = 130 m, normalised convolution; samples near dataset
 *     runways weigh 1, others 0.15 so hills beside an airport do not lift its runways) onto a
 *     world-aligned 40 m node lattice, which is evaluated as a uniform cubic B-spline (C², with
 *     analytic gradient). A node only depends on DEM samples within 3σ = 390 m of it, always in
 *     a fixed order, so two chunks compute bit-identical nodes wherever both have them (each
 *     chunk has the DEM of itself ± 1 tile, far more than the ~600 m it needs).
 *  2. Runways: h = H(projection of the point onto the runway centreline): the longitudinal
 *     profile is the smooth field along the axis, the cross-section exactly level. Near a runway
 *     (within RUNWAY_BLEND of its rectangle) h blends from H to that runway plane (smoothstep in
 *     the distance), applied shortest runway first so the longest runway wins at crossings.
 *     Taxiways / aprons joining a runway therefore meet it without a step.
 */
import type { ElevationSource } from '../../data/elevation';
import type { RunwayGeo } from './runways';

export const NODE = 40;
const DS = 20;
const SIGMA = 130;
const K = Math.ceil((3 * SIGMA) / DS);
const KER = (() => {
  const k = new Float64Array(2 * K + 1);
  for (let i = -K; i <= K; i++) k[i + K] = Math.exp(-0.5 * ((i * DS) / SIGMA) ** 2);
  return k;
})();
/** distance from a runway rectangle over which pavement blends into the runway plane */
export const RUNWAY_BLEND = 35;
/** how far (beyond the node region) DEM samples are read */
export const FIELD_DEM_REACH = K * DS + NODE * 2;
const W_RUNWAY = 1, W_OTHER = 0.15;

export class AirportField {
  private I0 = 0;
  private J0 = 0;
  private nI = 0;
  private nJ = 0;
  private nodes: Float64Array;
  /** runways in blend order (shortest first) */
  readonly runways: RunwayGeo[];
  // results of eval()
  h = 0;
  gx = 0;
  gz = 0;
  private bH = 0;
  private bX = 0;
  private bZ = 0;
  /** diagnostics */
  readonly stats = { samples: 0, nodes: 0, ms: 0, nanNodes: 0 };

  /**
   * @param runways dataset runways near the region (used for the DEM weights and the runway planes);
   *   must contain every runway within ~FIELD_DEM_REACH of the region
   * @param fallback height used if no DEM is available at all
   */
  constructor(es: ElevationSource, runways: RunwayGeo[], minX: number, minZ: number, maxX: number, maxZ: number, fallback: number) {
    const t0 = performance.now();
    this.runways = runways.slice().sort((a, b) => a.L - b.L || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const I0 = Math.floor(minX / NODE) - 2, I1 = Math.ceil(maxX / NODE) + 2;
    const J0 = Math.floor(minZ / NODE) - 2, J1 = Math.ceil(maxZ / NODE) + 2;
    const nI = I1 - I0 + 1, nJ = J1 - J0 + 1;
    this.I0 = I0; this.J0 = J0; this.nI = nI; this.nJ = nJ;
    const R = NODE / DS; // 2
    const P0 = I0 * R - K, Q0 = J0 * R - K;
    const nP = (nI - 1) * R + 2 * K + 1, nQ = (nJ - 1) * R + 2 * K + 1;
    const WH = new Float64Array(nP * nQ), W = new Float64Array(nP * nQ);
    // weights: samples on / near dataset runways count more
    const rws = this.runways;
    for (let q = 0; q < nQ; q++) {
      const z = (Q0 + q) * DS;
      for (let p = 0; p < nP; p++) {
        const x = (P0 + p) * DS;
        const v = es.sampleRaw(x, z);
        if (v !== v) continue;
        let w = W_OTHER;
        for (let r = 0; r < rws.length; r++) {
          const g = rws[r];
          const px = x - g.cx, pz = z - g.cz;
          if (Math.abs(px * g.ux + pz * g.uz) <= g.hl + 100 && Math.abs(px * g.rx + pz * g.rz) <= g.half + 60) { w = W_RUNWAY; break; }
        }
        const k = q * nP + p;
        WH[k] = v * w;
        W[k] = w;
      }
    }
    this.stats.samples = nP * nQ;
    // rows → node columns
    const rWH = new Float64Array(nQ * nI), rW = new Float64Array(nQ * nI);
    for (let q = 0; q < nQ; q++) {
      const row = q * nP;
      for (let i = 0; i < nI; i++) {
        const c = row + i * R; // first tap (node column i*R + K − K)
        let a = 0, b = 0;
        for (let k = 0; k <= 2 * K; k++) {
          a += KER[k] * WH[c + k];
          b += KER[k] * W[c + k];
        }
        rWH[q * nI + i] = a;
        rW[q * nI + i] = b;
      }
    }
    const nodes = (this.nodes = new Float64Array(nI * nJ));
    let sum = 0, cnt = 0;
    for (let j = 0; j < nJ; j++)
      for (let i = 0; i < nI; i++) {
        let a = 0, b = 0;
        for (let k = 0; k <= 2 * K; k++) {
          const q = j * R + k;
          a += KER[k] * rWH[q * nI + i];
          b += KER[k] * rW[q * nI + i];
        }
        const v = b > 1e-9 ? a / b : NaN;
        nodes[j * nI + i] = v;
        if (v === v) { sum += v; cnt++; }
      }
    const fill = cnt ? sum / cnt : fallback;
    for (let k = 0; k < nodes.length; k++) if (nodes[k] !== nodes[k]) { nodes[k] = fill; this.stats.nanNodes++; }
    this.stats.nodes = nI * nJ;
    this.stats.ms = performance.now() - t0;
  }

  /** B-spline of the node lattice → bH, bX, bZ */
  private base(x: number, z: number): void {
    const tx = x / NODE - this.I0, tz = z / NODE - this.J0;
    let i = Math.floor(tx), j = Math.floor(tz);
    const fx = tx - i, fz = tz - j;
    const nI = this.nI, nJ = this.nJ, N = this.nodes;
    // clamp to the lattice (callers stay inside; this only guards against misuse)
    if (i < 1) i = 1; else if (i > nI - 3) i = nI - 3;
    if (j < 1) j = 1; else if (j > nJ - 3) j = nJ - 3;
    const ux = 1 - fx, uz = 1 - fz;
    const fx2 = fx * fx, fz2 = fz * fz;
    const ax0 = (ux * ux * ux) / 6, ax1 = (3 * fx2 * fx - 6 * fx2 + 4) / 6, ax2 = (-3 * fx2 * fx + 3 * fx2 + 3 * fx + 1) / 6, ax3 = (fx2 * fx) / 6;
    const dx0 = -0.5 * ux * ux, dx1 = 0.5 * (3 * fx2 - 4 * fx), dx2 = 0.5 * (-3 * fx2 + 2 * fx + 1), dx3 = 0.5 * fx2;
    const az0 = (uz * uz * uz) / 6, az1 = (3 * fz2 * fz - 6 * fz2 + 4) / 6, az2 = (-3 * fz2 * fz + 3 * fz2 + 3 * fz + 1) / 6, az3 = (fz2 * fz) / 6;
    const dz0 = -0.5 * uz * uz, dz1 = 0.5 * (3 * fz2 - 4 * fz), dz2 = 0.5 * (-3 * fz2 + 2 * fz + 1), dz3 = 0.5 * fz2;
    let h = 0, gx = 0, gz = 0;
    let o = (j - 1) * nI + i - 1;
    for (let r = 0; r < 4; r++, o += nI) {
      const n0 = N[o], n1 = N[o + 1], n2 = N[o + 2], n3 = N[o + 3];
      const vx = ax0 * n0 + ax1 * n1 + ax2 * n2 + ax3 * n3;
      const vd = dx0 * n0 + dx1 * n1 + dx2 * n2 + dx3 * n3;
      const az = r === 0 ? az0 : r === 1 ? az1 : r === 2 ? az2 : az3;
      const dz = r === 0 ? dz0 : r === 1 ? dz1 : r === 2 ? dz2 : dz3;
      h += az * vx;
      gx += az * vd;
      gz += dz * vx;
    }
    this.bH = h;
    this.bX = gx / NODE;
    this.bZ = gz / NODE;
  }

  /** Smoothed field only (no runway planes). */
  baseHeight(x: number, z: number): number {
    this.base(x, z);
    return this.bH;
  }

  /** Pavement height h(x,z) and its gradient → this.h, this.gx, this.gz. */
  eval(x: number, z: number): void {
    this.base(x, z);
    let h = this.bH, gx = this.bX, gz = this.bZ;
    const rws = this.runways;
    const B = RUNWAY_BLEND;
    for (let r = 0; r < rws.length; r++) {
      const g = rws[r];
      const px = x - g.cx, pz = z - g.cz;
      const a = px * g.ux + pz * g.uz;
      const b = px * g.rx + pz * g.rz;
      const qa = (a < 0 ? -a : a) - g.hl, qb = (b < 0 ? -b : b) - g.half;
      if (qa >= B || qb >= B) continue;
      const ea = qa > 0 ? qa : 0, eb = qb > 0 ? qb : 0;
      const d2 = ea * ea + eb * eb;
      if (d2 >= B * B) continue;
      const d = Math.sqrt(d2);
      const t = d / B;
      const w = 1 - t * t * (3 - 2 * t);
      this.base(g.cx + a * g.ux, g.cz + a * g.uz);
      const Hr = this.bH;
      const s = this.bX * g.ux + this.bZ * g.uz;
      let ngx = gx + w * (s * g.ux - gx);
      let ngz = gz + w * (s * g.uz - gz);
      if (d > 1e-9) {
        const dw = (-6 * t * (1 - t)) / B;
        const sa = a < 0 ? -1 : 1, sb = b < 0 ? -1 : 1;
        const ddx = (ea * sa * g.ux + eb * sb * g.rx) / d, ddz = (ea * sa * g.uz + eb * sb * g.rz) / d;
        const k = (Hr - h) * dw;
        ngx += k * ddx;
        ngz += k * ddz;
      }
      h += w * (Hr - h);
      gx = ngx;
      gz = ngz;
    }
    this.h = h;
    this.gx = gx;
    this.gz = gz;
  }

  height(x: number, z: number): number {
    this.eval(x, z);
    return this.h;
  }
}
