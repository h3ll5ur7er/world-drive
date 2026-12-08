/**
 * Low-pass filtered DEM on the global DEM pixel lattice, for road profiles.
 *
 * The value at global DEM pixel (gi, gj) is a separable Gaussian of the raw
 * DEM pixels around it. Because the lattice and the kernel are global, two
 * chunks that build overlapping height fields get bit-identical node values
 * (as long as the same DEM tiles are loaded), and `at(x, z)` (bilinear) is a
 * pure function of position → road heights are seamless across chunk borders.
 */
import type { ElevationSource } from '../../data/elevation';

/** Std-dev of the 2D DEM low-pass for road profiles, in DEM pixels (~3.3 m at z14, 47°N); profiles are additionally smoothed along the road (±8 m). */
export const ROAD_SIGMA_PX = 0.9;

export class HeightField {
  private readonly data: Float32Array;
  private readonly gi0: number;
  private readonly gj0: number;
  private readonly nx: number;
  private readonly nz: number;
  private readonly pxPerMerc: number;
  private readonly es: ElevationSource;
  /**
   * Optional correction of the ground a road sees, applied to every lookup: (x, z, smoothed DEM) → ground.
   * Must itself be a pure function of position (airport pavement: a road on an apron lies on the apron).
   */
  conform: ((x: number, z: number, h: number) => number) | null = null;

  constructor(es: ElevationSource, minX: number, minZ: number, maxX: number, maxZ: number, sigmaPx: number) {
    this.es = es;
    const f = es.frame;
    const ts = es.tileSize;
    this.pxPerMerc = 2 ** es.zoom * ts;
    const gi0 = Math.floor(f.xToMerc(minX) * this.pxPerMerc - 0.5) - 1;
    const gj0 = Math.floor(f.zToMerc(minZ) * this.pxPerMerc - 0.5) - 1;
    const gi1 = Math.ceil(f.xToMerc(maxX) * this.pxPerMerc - 0.5) + 1;
    const gj1 = Math.ceil(f.zToMerc(maxZ) * this.pxPerMerc - 0.5) + 1;
    this.gi0 = gi0;
    this.gj0 = gj0;
    const nx = (this.nx = gi1 - gi0 + 1);
    const nz = (this.nz = gj1 - gj0 + 1);
    const K = Math.max(1, Math.ceil(sigmaPx * 2.5));
    const W = nx + 2 * K;
    const H = nz + 2 * K;
    // raw block [gi0-K, gi1+K] x [gj0-K, gj1+K]
    const raw = new Float32Array(W * H).fill(NaN);
    const ri0 = gi0 - K;
    const rj0 = gj0 - K;
    const tx0 = Math.floor(ri0 / ts), tx1 = Math.floor((ri0 + W - 1) / ts);
    const ty0 = Math.floor(rj0 / ts), ty1 = Math.floor((rj0 + H - 1) / ts);
    let any = false;
    for (let ty = ty0; ty <= ty1; ty++)
      for (let tx = tx0; tx <= tx1; tx++) {
        const t = es.getTile(tx, ty);
        if (!t) continue;
        any = true;
        const a0 = Math.max(ri0, tx * ts), a1 = Math.min(ri0 + W - 1, tx * ts + ts - 1);
        const b0 = Math.max(rj0, ty * ts), b1 = Math.min(rj0 + H - 1, ty * ts + ts - 1);
        for (let gj = b0; gj <= b1; gj++) {
          const src = (gj - ty * ts) * ts - tx * ts;
          const dst = (gj - rj0) * W - ri0;
          for (let gi = a0; gi <= a1; gi++) raw[dst + gi] = t.data[src + gi];
        }
      }
    if (!any) raw.fill(0);
    fillHoles(raw, W, H);
    // Gaussian weights
    const w = new Float32Array(2 * K + 1);
    let ws = 0;
    for (let k = -K; k <= K; k++) ws += w[k + K] = Math.exp(-(k * k) / (2 * sigmaPx * sigmaPx));
    for (let k = 0; k < w.length; k++) w[k] /= ws;
    // horizontal pass: rows of the full raw block, columns of the output
    const tmp = new Float32Array(nx * H);
    const out = (this.data = new Float32Array(nx * nz));
    if (K === 4) {
      // unrolled symmetric 9-tap kernel (the common case)
      const w0 = w[4], w1 = w[5], w2 = w[6], w3 = w[7], w4 = w[8];
      for (let r = 0; r < H; r++) {
        let o = r * W + 4;
        const to = r * nx;
        for (let c = 0; c < nx; c++, o++)
          tmp[to + c] = w0 * raw[o] + w1 * (raw[o - 1] + raw[o + 1]) + w2 * (raw[o - 2] + raw[o + 2]) +
            w3 * (raw[o - 3] + raw[o + 3]) + w4 * (raw[o - 4] + raw[o + 4]);
      }
      const n1 = nx, n2 = 2 * nx, n3 = 3 * nx, n4 = 4 * nx;
      for (let r = 0; r < nz; r++) {
        let o = (r + 4) * nx;
        const oo = r * nx;
        for (let c = 0; c < nx; c++, o++)
          out[oo + c] = w0 * tmp[o] + w1 * (tmp[o - n1] + tmp[o + n1]) + w2 * (tmp[o - n2] + tmp[o + n2]) +
            w3 * (tmp[o - n3] + tmp[o + n3]) + w4 * (tmp[o - n4] + tmp[o + n4]);
      }
    } else {
      for (let r = 0; r < H; r++) {
        const ro = r * W;
        const to = r * nx;
        for (let c = 0; c < nx; c++) {
          let s = 0;
          const o = ro + c;
          for (let k = 0; k <= 2 * K; k++) s += w[k] * raw[o + k];
          tmp[to + c] = s;
        }
      }
      for (let r = 0; r < nz; r++) {
        const oo = r * nx;
        for (let c = 0; c < nx; c++) {
          let s = 0;
          let o = r * nx + c;
          for (let k = 0; k <= 2 * K; k++, o += nx) s += w[k] * tmp[o];
          out[oo + c] = s;
        }
      }
    }
  }

  /** Smoothed height at a world position (bilinear on the global DEM lattice). */
  at(x: number, z: number): number {
    const f = this.es.frame;
    let fx = f.xToMerc(x) * this.pxPerMerc - 0.5 - this.gi0;
    let fz = f.zToMerc(z) * this.pxPerMerc - 0.5 - this.gj0;
    const mx = this.nx - 1.001, mz = this.nz - 1.001;
    fx = fx < 0 ? 0 : fx > mx ? mx : fx;
    fz = fz < 0 ? 0 : fz > mz ? mz : fz;
    const i = Math.floor(fx), j = Math.floor(fz);
    const u = fx - i, v = fz - j;
    const d = this.data, o = j * this.nx + i;
    const h = (d[o] * (1 - u) + d[o + 1] * u) * (1 - v) + (d[o + this.nx] * (1 - u) + d[o + this.nx + 1] * u) * v;
    return this.conform ? this.conform(x, z, h) : h;
  }
}

/** Replace NaNs (missing DEM tiles) by the nearest valid value along rows, then columns. */
function fillHoles(a: Float32Array, W: number, H: number): void {
  let has = false;
  for (let i = 0; i < a.length; i++) if (a[i] !== a[i]) { has = true; break; }
  if (!has) return;
  for (let r = 0; r < H; r++) {
    const o = r * W;
    let last = NaN;
    for (let c = 0; c < W; c++) { const v = a[o + c]; if (v === v) last = v; else if (last === last) a[o + c] = last; }
    last = NaN;
    for (let c = W - 1; c >= 0; c--) { const v = a[o + c]; if (v === v) last = v; else if (last === last) a[o + c] = last; }
  }
  for (let c = 0; c < W; c++) {
    let last = NaN;
    for (let r = 0; r < H; r++) { const v = a[r * W + c]; if (v === v) last = v; else if (last === last) a[r * W + c] = last; }
    last = NaN;
    for (let r = H - 1; r >= 0; r--) { const v = a[r * W + c]; if (v === v) last = v; else if (last === last) a[r * W + c] = last; }
  }
  for (let i = 0; i < a.length; i++) if (a[i] !== a[i]) a[i] = 0;
}
