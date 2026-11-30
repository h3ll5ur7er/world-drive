/**
 * Uniform-grid spatial indices over road segments and junction fill
 * triangles, and the three runtime queries built on them:
 *   sample()      – road surface under a point (vehicle physics, 120 Hz × wheels)
 *   deform()      – terrain height adjustment (once per terrain vertex at build)
 *   nearestRoad() – spawn / reset / HUD street name
 */
import type { GroundHit } from '../../core/types';
import { Grid } from './grid';
import { distSeg, fadeW, type RoadNet } from './network';

/** Junction fill triangles (flat arrays) used by sample(). */
export interface FillTris {
  /** x,z,h per vertex, 3 vertices per triangle */
  v: Float64Array;
  n: number;
  /** edge whose surface/priority the triangle uses */
  edge: Int32Array;
}

export interface DeformParams {
  /** terrain grid cell size */
  cell: number;
  /** hard zone beyond the ribbon edge (cut side) */
  mCut: number;
  /** fully-filled zone beyond the ribbon edge (fill side) */
  mFill: number;
}

/** terrain sits this far below road ribbons (roads have skirts) */
const ROAD_DEPTH = 0.2;
/** paths / tracks-less strips / rail beds have no skirts: keep the terrain just below */
const PATH_DEPTH = 0.07;
/** stride of the packed deform segment array */
const DP = 11;

export class RoadQueries {
  readonly net: RoadNet;
  readonly sg: Grid;
  readonly dg: Grid;
  readonly fills: FillTris;
  private readonly nSeg: number;
  private readonly mCut: number;
  private readonly mFill: number;
  private readonly cell: number;
  /** per-edge: deform influence beyond the ribbon edge */
  private readonly eInf: Float64Array;
  /** per-edge: hw + influence (max centreline distance with any effect) */
  private readonly eLim: Float64Array;
  // deform scratch (no per-call allocation)
  private readonly dEdge = new Int32Array(48);
  private readonly dDist = new Float64Array(48);
  private readonly dT = new Float64Array(48);
  private readonly dKind = new Float64Array(48);
  private dp!: Float64Array;
  private dEdgeOf!: Int32Array;
  private readonly gEdge = new Int32Array(32);
  private readonly gS = new Float64Array(32);
  private readonly gD = new Float64Array(32);
  private readonly gItem = new Int32Array(32);
  private readonly dS0 = new Float64Array(48);
  /** diagnostics: when set, deform() appends its candidates here */
  debug: [string, number, number, number][] | null = null;

  constructor(net: RoadNet, fills: FillTris, p: DeformParams) {
    this.net = net;
    this.fills = fills;
    this.nSeg = net.nSeg;
    this.mCut = p.mCut;
    this.mFill = p.mFill;
    this.cell = p.cell;
    const b = net.bounds;
    const M = 45;
    const nS = net.nSeg;
    // ── sample grid: segments (all kinds) + fill triangles
    this.sg = new Grid(b.minX - M, b.minZ - M, b.maxX + M, b.maxZ + M, 8);
    const boxes = new Float64Array((nS + fills.n) * 4);
    for (let k = 0; k < nS; k++) {
      const he = net.edges[net.sEdge[k]];
      if (he.hidden) { boxes[k * 4] = NaN; continue; }
      const hw = he.style.hw + 0.05;
      boxes[k * 4] = Math.min(net.sx0[k], net.sx1[k]) - hw;
      boxes[k * 4 + 1] = Math.min(net.sz0[k], net.sz1[k]) - hw;
      boxes[k * 4 + 2] = Math.max(net.sx0[k], net.sx1[k]) + hw;
      boxes[k * 4 + 3] = Math.max(net.sz0[k], net.sz1[k]) + hw;
    }
    for (let t = 0; t < fills.n; t++) {
      const v = fills.v, o = t * 9, q = (nS + t) * 4;
      boxes[q] = Math.min(v[o], v[o + 3], v[o + 6]);
      boxes[q + 1] = Math.min(v[o + 1], v[o + 4], v[o + 7]);
      boxes[q + 2] = Math.max(v[o], v[o + 3], v[o + 6]);
      boxes[q + 3] = Math.max(v[o + 1], v[o + 4], v[o + 7]);
    }
    this.sg.build(boxes, nS + fills.n);
    // ── deform grid: segments with their influence radius
    this.eInf = new Float64Array(net.edges.length);
    for (const e of net.edges) {
      const blend = e.chain === 'tunnel' ? 25 : e.chain ? 3 : 8;
      this.eInf[e.id] = Math.max(this.mCut, this.mFill, this.cell * 1.42) + blend;
    }
    this.eLim = new Float64Array(net.edges.length);
    for (const e of net.edges) this.eLim[e.id] = e.style.hw + this.eInf[e.id];
    this.dg = new Grid(b.minX - M, b.minZ - M, b.maxX + M, b.maxZ + M, 12);
    const db = new Float64Array(nS * 4);
    for (let k = 0; k < nS; k++) {
      const e = net.edges[net.sEdge[k]];
      if (e.hidden) { db[k * 4] = NaN; continue; }
      const r = e.style.hw + this.eInf[e.id];
      db[k * 4] = Math.min(net.sx0[k], net.sx1[k]) - r;
      db[k * 4 + 1] = Math.min(net.sz0[k], net.sz1[k]) - r;
      db[k * 4 + 2] = Math.max(net.sx0[k], net.sx1[k]) + r;
      db[k * 4 + 3] = Math.max(net.sz0[k], net.sz1[k]) + r;
    }
    this.dg.build(db, nS);
  }

  /** Height of road item `it` (segment or fill triangle) at (x,z); NaN if (x,z) is not on it. */
  private itemHeight(it: number, x: number, z: number): number {
    const net = this.net;
    if (it < this.nSeg) {
      const k = it;
      const L = net.slen[k];
      const dx = x - net.sx0[k], dz = z - net.sz0[k];
      let t = L > 0 ? (dx * net.sdx[k] + dz * net.sdz[k]) / L : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = dx - (net.sx1[k] - net.sx0[k]) * t, pz = dz - (net.sz1[k] - net.sz0[k]) * t;
      const hw = net.edges[net.sEdge[k]].style.hw;
      if (px * px + pz * pz > hw * hw) return NaN;
      return net.heightOnSeg(k, x, z);
    }
    const v = this.fills.v, o = (it - this.nSeg) * 9;
    const x0 = v[o], z0 = v[o + 1], x1 = v[o + 3], z1 = v[o + 4], x2 = v[o + 6], z2 = v[o + 7];
    const d = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
    if (d === 0) return NaN;
    const a = ((z1 - z2) * (x - x2) + (x2 - x1) * (z - z2)) / d;
    const b = ((z2 - z0) * (x - x2) + (x0 - x2) * (z - z2)) / d;
    const c = 1 - a - b;
    if (a < -1e-6 || b < -1e-6 || c < -1e-6) return NaN;
    return a * v[o + 2] + b * v[o + 5] + c * v[o + 8];
  }

  private itemEdge(it: number): number {
    return it < this.nSeg ? this.net.sEdge[it] : this.fills.edge[it - this.nSeg];
  }

  /** Height of item `it` extended slightly beyond its footprint (for normals). */
  private itemHeightLoose(it: number, x: number, z: number): number {
    if (it < this.nSeg) return this.net.heightOnSeg(it, x, z);
    const v = this.fills.v, o = (it - this.nSeg) * 9;
    const x0 = v[o], z0 = v[o + 1], x1 = v[o + 3], z1 = v[o + 4], x2 = v[o + 6], z2 = v[o + 7];
    const d = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
    const a = ((z1 - z2) * (x - x2) + (x2 - x1) * (z - z2)) / d;
    const b = ((z2 - z0) * (x - x2) + (x0 - x2) * (z - z2)) / d;
    return a * v[o + 2] + b * v[o + 5] + (1 - a - b) * v[o + 8];
  }

  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean {
    const g = this.sg;
    const c = g.cellOf(x, z);
    if (c < 0) return false;
    const net = this.net;
    const edges = net.edges;
    const sx0 = net.sx0, sz0 = net.sz0, sdx = net.sdx, sdz = net.sdz, slen = net.slen, sEdge = net.sEdge, ss0 = net.ss0;
    const nSeg = this.nSeg;
    // 1) candidates grouped per (edge, along-position): nearest segment of each group
    const gE = this.gEdge, gS = this.gS, gD = this.gD, gI = this.gItem;
    let m = 0;
    for (let q = g.start[c], q1 = g.start[c + 1]; q < q1; q++) {
      const it = g.items[q];
      if (it < nSeg) {
        const ei = sEdge[it];
        const rx = x - sx0[it], rz = z - sz0[it];
        let t = rx * sdx[it] + rz * sdz[it];
        const L = slen[it];
        t = t < 0 ? 0 : t > L ? L : t;
        const px = rx - sdx[it] * t, pz = rz - sdz[it] * t;
        const d2 = px * px + pz * pz;
        const hw = edges[ei].style.hw;
        if (d2 > hw * hw) continue;
        const sa = ss0[it] + t;
        let j = 0;
        while (j < m && !(gE[j] === ei && Math.abs(gS[j] - sa) < 15)) j++;
        if (j < m) {
          if (d2 < gD[j]) { gD[j] = d2; gI[j] = it; gS[j] = sa; }
        } else if (m < gE.length) {
          gE[m] = ei; gS[m] = sa; gD[m] = d2; gI[m] = it; m++;
        }
      } else if (m < gE.length) {
        gE[m] = -1; gS[m] = 0; gD[m] = 0; gI[m] = it; m++;
      }
    }
    // 2) pick: highest surface not above the hint; near-ties go to the more important road
    const lim = yHint === undefined ? Infinity : yHint + 1.5;
    let bestH = -Infinity, bestP = -1, best = -1;
    for (let j = 0; j < m; j++) {
      const it = gI[j];
      const h = it < nSeg ? net.heightOnSeg(it, x, z) : this.itemHeight(it, x, z);
      if (h !== h || h > lim) continue;
      const p = it < nSeg ? edges[sEdge[it]].style.prio : 0; // junction fills are drawn under every ribbon
      if (h > bestH + 0.3 || (h > bestH - 0.3 && p > bestP)) {
        bestH = h;
        bestP = p;
        best = it;
      }
    }
    if (best < 0) return false;
    const e = 0.25;
    const hx = this.itemHeightLoose(best, x + e, z) - this.itemHeightLoose(best, x - e, z);
    const hz = this.itemHeightLoose(best, x, z + e) - this.itemHeightLoose(best, x, z - e);
    let nx = -hx / (2 * e), nz = -hz / (2 * e);
    const inv = 1 / Math.sqrt(nx * nx + 1 + nz * nz);
    nx *= inv;
    nz *= inv;
    const st = edges[this.itemEdge(best)].style;
    out.height = bestH;
    out.nx = nx;
    out.ny = inv;
    out.nz = nz;
    out.surface = st.surface;
    out.onRoad = st.kind !== 'rail';
    return true;
  }

  /**
   * Height of the highest-priority at-grade ribbon with priority > `prio` covering (x,z)
   * whose height is within 0.8 m of `href`; NaN if none.
   */
  dominantHeight(x: number, z: number, prio: number, href: number): number {
    const g = this.sg;
    const c = g.cellOf(x, z);
    if (c < 0) return NaN;
    const edges = this.net.edges;
    let bestP = prio, bestH = NaN;
    for (let q = g.start[c], q1 = g.start[c + 1]; q < q1; q++) {
      const it = g.items[q];
      const e = edges[this.itemEdge(it)];
      if (e.style.prio <= bestP || e.chain === 'bridge' || e.chain === 'pier') continue;
      const h = this.itemHeight(it, x, z);
      if (h !== h || Math.abs(h - href) > 0.8) continue;
      bestP = e.style.prio;
      bestH = h;
    }
    return bestH;
  }

  /** Diagnostics: every item covering (x,z) as [styleKey, edgeId, height]. */
  debugAt(x: number, z: number): [string, number, number][] {
    const g = this.sg;
    const c = g.cellOf(x, z);
    const out: [string, number, number][] = [];
    if (c < 0) return out;
    for (let q = g.start[c]; q < g.start[c + 1]; q++) {
      const it = g.items[q];
      const h = this.itemHeight(it, x, z);
      if (h === h) out.push([this.net.edges[this.itemEdge(it)].style.key + (it >= this.nSeg ? ':fill' : ''), this.itemEdge(it), h]);
    }
    return out;
  }

  deform(x: number, z: number, raw: number): number {
    const g = this.dg;
    const c = g.cellOf(x, z);
    if (c < 0) return raw;
    const net = this.net;
    const edges = net.edges;
    
    let m = 0;
    let cap = Infinity;
    const mCut = this.mCut, mFill = this.mFill;
    const sx0 = net.sx0, sz0 = net.sz0, sdx = net.sdx, sdz = net.sdz, slen = net.slen, sEdge = net.sEdge, eLim = this.eLim;
    for (let q = g.start[c], q1 = g.start[c + 1]; q < q1; q++) {
      const k = g.items[q];
      const ei = sEdge[k];
      const rx = x - sx0[k], rz = z - sz0[k];
      const tp = rx * sdx[k] + rz * sdz[k];
      const L = slen[k];
      const t = tp < 0 ? 0 : tp > L ? L : tp;
      const px = rx - sdx[k] * t, pz = rz - sdz[k] * t;
      const d2 = px * px + pz * pz;
      const lim = eLim[ei];
      if (d2 > lim * lim) continue;
      const e = edges[ei];
      const hw = e.style.hw;
      // Hard cap: the vertex must stay below every ribbon point within mCut of it (any terrain
      // triangle overlapping the ribbon has all its vertices within that distance). Exact over
      // the part of this segment whose ribbon lies within the disc.
      // Square footprint (±cell, Chebyshev) = union of the terrain triangles touching this vertex
      // for any diagonal split, grown by the half width: clip the centreline segment to it.
      const R = this.cell + hw + 0.05;
      if (d2 < 2 * R * R) {
        let ta = 0, tb = L;
        const ddx = sdx[k], ddz = sdz[k];
        // Liang–Barsky against |rx - ddx·t| ≤ R, |rz - ddz·t| ≤ R
        if (Math.abs(ddx) < 1e-12) { if (Math.abs(rx) > R) tb = -1; }
        else {
          let a = (rx - R) / ddx, b = (rx + R) / ddx;
          if (a > b) { const tt = a; a = b; b = tt; }
          if (a > ta) ta = a;
          if (b < tb) tb = b;
        }
        if (Math.abs(ddz) < 1e-12) { if (Math.abs(rz) > R) tb = -1; }
        else {
          let a = (rz - R) / ddz, b = (rz + R) / ddz;
          if (a > b) { const tt = a; a = b; b = tt; }
          if (a > ta) ta = a;
          if (b < tb) tb = b;
        }
        if (ta <= tb) {
          let ha: number, hb: number;
          if (e.b0 === null && e.b1 === null) {
            const h0 = net.sh0[k], dh = (net.sh1[k] - h0) / (L || 1);
            ha = h0 + dh * ta;
            hb = h0 + dh * tb;
          } else {
            ha = net.heightOnSeg(k, sx0[k] + sdx[k] * ta, sz0[k] + sdz[k] * ta);
            hb = net.heightOnSeg(k, sx0[k] + sdx[k] * tb, sz0[k] + sdz[k] * tb);
          }
          const ch = e.chain;
          const depth = ch === 'bridge' ? 0.35 : ch === 'pier' ? 0.8 : e.style.kind === 'road' ? ROAD_DEPTH : PATH_DEPTH;
          const mh = (ha < hb ? ha : hb) - depth;
          if (mh < cap) cap = mh;
        }
      }
      const d = Math.sqrt(d2) - hw;
      const sa = net.ss0[k] + t;
      let j = 0;
      while (j < m && !(dE[j] === ei && Math.abs(dS0[j] - sa) < 25)) j++;
      if (j < m) {
        if (d < dD[j]) { dD[j] = d; dS[j] = k; dS0[j] = sa; }
      } else if (m < dE.length) {
        dE[m] = ei; dD[m] = d; dS[m] = k; dS0[m] = sa; m++;
      }
    }
    if (this.debug) for (let j = 0; j < m; j++) this.debug.push([edges[dE[j]].style.key, dE[j], dD[j], net.heightOnSeg(dS[j], x, z)]);
    if (m === 0) return raw;
    let sw = 0, swt = 0;
    for (let j = 0; j < m; j++) {
      const e = edges[dE[j]];
      const d = dD[j];
      const H = net.heightOnSeg(dS[j], x, z);
      const ch = e.chain;
      if (ch === 'bridge' || ch === 'pier') {
        continue; // bridges / piers: cap only (above)
      }
      const T = H - (e.style.kind === 'road' ? ROAD_DEPTH : PATH_DEPTH);
      const diff = raw - T;
      let w: number;
      if (diff > 0) {
        const B = ch === 'tunnel' ? Math.min(25, Math.max(4, diff * 0.8)) : Math.min(8, Math.max(3, diff * 0.6 + 3));
        w = fadeW(d, mCut, B);
      } else {
        const B = Math.min(8, Math.max(3, -diff * 0.6 + 3));
        w = fadeW(d, mFill, B);
      }
      sw += w;
      swt += w * (T - raw);
    }
    let h = raw + (sw > 1 ? swt / sw : swt);
    if (h > cap) h = cap;
    return h;
  }

  nearestRoad(
    x: number,
    z: number,
    maxDist: number,
  ): { k: number; t: number; d: number } | null {
    const g = this.sg;
    const net = this.net;
    const cx0 = Math.max(0, Math.floor((x - maxDist - g.minX) / g.cell));
    const cz0 = Math.max(0, Math.floor((z - maxDist - g.minZ) / g.cell));
    const cx1 = Math.min(g.nx - 1, Math.floor((x + maxDist - g.minX) / g.cell));
    const cz1 = Math.min(g.nz - 1, Math.floor((z + maxDist - g.minZ) / g.cell));
    let best = maxDist, bk = -1, bt = 0;
    for (let cz = cz0; cz <= cz1; cz++)
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = cz * g.nx + cx;
        for (let q = g.start[c], q1 = g.start[c + 1]; q < q1; q++) {
          const k = g.items[q];
          if (k >= this.nSeg) continue;
          const e = net.edges[net.sEdge[k]];
          if (!e.style.drivable) continue;
          const L = net.slen[k];
          let t = L > 0 ? ((x - net.sx0[k]) * net.sdx[k] + (z - net.sz0[k]) * net.sdz[k]) / L : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = net.sx0[k] + (net.sx1[k] - net.sx0[k]) * t - x;
          const pz = net.sz0[k] + (net.sz1[k] - net.sz0[k]) * t - z;
          const d = Math.sqrt(px * px + pz * pz);
          if (d < best) { best = d; bk = k; bt = t; }
        }
      }
    return bk < 0 ? null : { k: bk, t: bt, d: best };
  }
}

