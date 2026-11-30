/**
 * Uniform-grid spatial indices over road segments and junction fill
 * triangles, and the three runtime queries built on them:
 *   sample()      – road surface under a point (vehicle physics, 120 Hz × wheels)
 *   deform()      – terrain height adjustment (once per terrain vertex at build)
 *   nearestRoad() – spawn / reset / HUD street name
 */
import type { GroundHit } from '../../core/types';
import { Grid } from './grid';
import { fadeW, type RoadNet } from './network';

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
}

/** terrain vertices near a ribbon sit this far below the road surface extended to them */
const EDGE_EPS = 0.03;
/** stride of the packed deform segment array */
const DP = 15;

export class RoadQueries {
  readonly net: RoadNet;
  readonly sg: Grid;
  readonly dg: Grid;
  readonly fills: FillTris;
  private readonly nSeg: number;
  /** exact zone beyond the ribbon edge: every terrain triangle touching a ribbon has its vertices in it */
  private readonly apron: number;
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
  private readonly dFan = new Float64Array(48);
  private readonly dPrio = new Float64Array(48);
  private dp!: Float64Array;
  private dEdgeOf!: Int32Array;
  private readonly gEdge = new Int32Array(32);
  private readonly gS = new Float64Array(32);
  private readonly gD = new Float64Array(32);
  private readonly gItem = new Int32Array(32);
  private readonly dS0 = new Float64Array(48);
  /** tolerance on caps from ribbons other than the vertex owner (trade-off poke ↔ edge step) */
  capTol = 0;
  /** scale of the sag slack (diagnostics) */
  slackK = (globalThis as any).__roadSlackK ?? 1;
  /** diagnostics: when set, deform() appends its candidates here */
  debug: [string, number, number, number][] | null = null;

  constructor(net: RoadNet, fills: FillTris, p: DeformParams) {
    this.net = net;
    this.fills = fills;
    this.nSeg = net.nSeg;
    this.cell = p.cell;
    this.apron = p.cell * Math.SQRT2 + 0.1;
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
      const blend = e.chain ? 0.5 : 8;
      this.eInf[e.id] = this.cell * 1.42 + blend;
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
    // packed per-segment data for deform(): x0 z0 dx dz L lim hw T0 T1 s0 kind ends (T = blended centreline height − depth)
    const dp = (this.dp = new Float64Array(nS * DP));
    this.dEdgeOf = net.sEdge;
    for (const e of net.edges) {
      if (e.n < 2) continue;
      const ch = e.chain;
      const kind = ch === 'bridge' || ch === 'pier' ? 2 : ch === 'tunnel' ? 1 : 0;
      const depth = ch === 'bridge' ? 0.35 : ch === 'pier' ? 0.8 : EDGE_EPS;
      // blended centreline heights + slack for sags: a terrain triangle (chord ≤ cell·√2)
      // spanning a concave profile lies above the curve by ≈ κ·chord²/8
      const n = e.n;
      const hb = new Float64Array(n);
      for (let i = 0; i < n; i++) hb[i] = net.heightOnSeg(e.seg0 + Math.min(i, n - 2), e.x[i], e.z[i]);
      const slack = new Float64Array(n);
      const chord = this.cell * Math.SQRT2;
      if (kind !== 2)
        for (let i = 1; i < n - 1; i++) {
          const l0 = e.s[i] - e.s[i - 1], l1 = e.s[i + 1] - e.s[i];
          if (l0 < 1e-6 || l1 < 1e-6) continue;
          const kap = ((hb[i + 1] - hb[i]) / l1 - (hb[i] - hb[i - 1]) / l0) / ((l0 + l1) / 2);
          if (kap <= 0) continue;
          const sl = Math.min(0.3, (kap * chord * chord) / 8) * this.slackK;
          for (let j = i; j >= 0 && e.s[i] - e.s[j] <= chord; j--) if (sl > slack[j]) slack[j] = sl;
          for (let j = i + 1; j < n && e.s[j] - e.s[i] <= chord; j++) if (sl > slack[j]) slack[j] = sl;
        }
      // bends on grades: the along-road position of points in a terrain triangle is not linear in
      // their position when the road turns, so the extended plane misses by ≈ |g|·chord²/(8·R)
      // (doubled for the inside of the bend)
      if (kind !== 2)
        for (let i = 1; i < n - 1; i++) {
          const l0 = e.s[i] - e.s[i - 1], l1 = e.s[i + 1] - e.s[i];
          if (l0 < 1e-6 || l1 < 1e-6) continue;
          const ax = (e.x[i] - e.x[i - 1]) / l0, az = (e.z[i] - e.z[i - 1]) / l0;
          const bx = (e.x[i + 1] - e.x[i]) / l1, bz = (e.z[i + 1] - e.z[i]) / l1;
          const ang = Math.acos(Math.max(-1, Math.min(1, ax * bx + az * bz)));
          if (ang < 1e-3) continue;
          const g = Math.max(Math.abs(hb[i] - hb[i - 1]) / l0, Math.abs(hb[i + 1] - hb[i]) / l1);
          const Rh = Math.max(e.style.hw + 1, (l0 + l1) / 2 / ang);
          const sl = Math.min(0.6, (g * chord * chord) / (8 * Rh));
          for (let j = i; j >= 0 && e.s[i] - e.s[j] <= chord; j--) if (sl > slack[j]) slack[j] = sl;
          for (let j = i + 1; j < n && e.s[j] - e.s[i] <= chord; j++) if (sl > slack[j]) slack[j] = sl;
        }
      for (let i = 0; i < n - 1; i++) {
        const k = e.seg0 + i;
        const o = k * DP;
        const hPrev = hb[i], hNext = hb[i + 1];
        dp[o] = net.sx0[k]; dp[o + 1] = net.sz0[k]; dp[o + 2] = net.sdx[k]; dp[o + 3] = net.sdz[k]; dp[o + 4] = net.slen[k];
        dp[o + 5] = e.style.hw + this.eInf[e.id]; dp[o + 6] = e.style.hw;
        dp[o + 7] = hPrev - depth - slack[i]; dp[o + 8] = hNext - depth - slack[i + 1]; dp[o + 9] = net.ss0[k]; dp[o + 10] = kind;
        dp[o + 11] = (i === 0 ? 1 : 0) + (i === n - 2 ? 2 : 0);
        dp[o + 12] = e.g0;
        dp[o + 13] = e.g1;
        dp[o + 14] = e.style.prio;
      }
    }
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

  /**
   * Terrain height for a terrain vertex.
   * A ribbon "touches" the vertex when it intersects the vertex's triangle fan (for any diagonal
   * split, inside the square ±cell around it). Among the ribbons touching it, the most important
   * one owns the vertex: the vertex goes to that road's surface extended to it (height at the
   * nearest centreline point, flat cross-section) minus EDGE_EPS, so terrain triangles that span
   * a ribbon edge lie on the road's own, locally linear surface and meet the edge within a few cm.
   * Ribbons of equal or higher priority touching the vertex cap it (no poke-through); on steep
   * segments (> 12 %) the cap is the minimum of the road over the fan (robust on bends). Vertices
   * touched by no ribbon blend back to the DEM over 3–8 m beyond (car tunnels: no blend at all).
   * Bridge decks and piers only cap the terrain below them.
   */
  deform(x: number, z: number, raw: number): number {
    const g = this.dg;
    const c = g.cellOf(x, z);
    if (c < 0) return raw;
    const P = this.dp;
    const dE = this.dEdge, dD = this.dDist, dT = this.dT, dS0 = this.dS0, dK = this.dKind, dF = this.dFan, dP = this.dPrio;
    const R0 = this.cell + 0.05;
    const cell = this.cell;
    let m = 0;
    let deckCap = Infinity;
    for (let q = g.start[c], q1 = g.start[c + 1]; q < q1; q++) {
      const k = g.items[q];
      const o = k * DP;
      const rx = x - P[o], rz = z - P[o + 1];
      const ddx = P[o + 2], ddz = P[o + 3], L = P[o + 4];
      const tp = rx * ddx + rz * ddz;
      const t = tp < 0 ? 0 : tp > L ? L : tp;
      const px = rx - ddx * t, pz = rz - ddz * t;
      const d2 = px * px + pz * pz;
      const lim = P[o + 5];
      if (d2 > lim * lim) continue;
      const hw = P[o + 6];
      const T0 = P[o + 7], dTdt = L > 0 ? (P[o + 8] - T0) / L : 0;
      const kind = P[o + 10];
      // part of this segment whose ribbon may touch the fan: clip to the square ±(cell + hw)
      let fanMin = Infinity;
      const R = R0 + hw;
      if (d2 < 2 * R * R) {
        let ta = 0, tb = L;
        const ext = P[o + 11];
        if (ext === 1 || ext === 3) ta = -hw;
        if (ext >= 2) tb = L + hw;
        if (ddx > 1e-12 || ddx < -1e-12) {
          let a = (rx - R) / ddx, b = (rx + R) / ddx;
          if (a > b) { const tt = a; a = b; b = tt; }
          if (a > ta) ta = a;
          if (b < tb) tb = b;
        } else if (rx > R || rx < -R) tb = -1e9;
        if (ddz > 1e-12 || ddz < -1e-12) {
          let a = (rz - R) / ddz, b = (rz + R) / ddz;
          if (a > b) { const tt = a; a = b; b = tt; }
          if (a > ta) ta = a;
          if (b < tb) tb = b;
        } else if (rz > R || rz < -R) tb = -1e9;
        if (ta <= tb) {
          const hA = ta < 0 ? T0 + P[o + 12] * ta : T0 + dTdt * Math.min(ta, L);
          const hB = tb > L ? T0 + dTdt * L + P[o + 13] * (tb - L) : T0 + dTdt * Math.max(tb, 0);
          fanMin = hA < hB ? hA : hB;
        }
      }
      if (kind === 2) {
        if (fanMin < deckCap) deckCap = fanMin;
        continue;
      }
      // profile at the foot point; beyond the ends of an edge (round caps) the end grade continues
      const ext = P[o + 11];
      let Tn = T0 + dTdt * t;
      if (tp < 0 && (ext === 1 || ext === 3)) Tn += P[o + 12] * Math.max(tp, -hw - cell * 1.5);
      else if (tp > L && ext >= 2) Tn += P[o + 13] * Math.min(tp - L, hw + cell * 1.5);
      const steep = false; // (bend + sag slack in the packed targets make the plain cap safe)
      const ei = this.dEdgeOf[k];
      const d = Math.sqrt(d2) - hw;
      const sa = P[o + 9] + t;
      let j = 0;
      while (j < m && !(dE[j] === ei && Math.abs(dS0[j] - sa) < 25)) j++;
      if (j < m) {
        if (d < dD[j]) { dD[j] = d; dT[j] = Tn; dS0[j] = sa; }
        if (fanMin < Infinity) {
          if (steep && fanMin < dF[j]) dF[j] = fanMin;
          dK[j] = kind + 4;
        }
      } else if (m < dE.length) {
        dE[m] = ei; dD[m] = d; dT[m] = Tn; dS0[m] = sa; dP[m] = P[o + 14];
        dF[m] = fanMin < Infinity && steep ? fanMin : Infinity;
        dK[m] = kind + (fanMin < Infinity ? 4 : 0);
        m++;
      }
    }
    if (this.debug) for (let j = 0; j < m; j++) this.debug.push([this.net.edges[dE[j]].style.key, dE[j], dD[j], dT[j]]);
    let h = raw;
    // owner: nearest ribbon touching the fan (more important one on near-ties); all touching ribbons cap
    let own = -1;
    for (let j = 0; j < m; j++) {
      if (dK[j] < 4) continue;
      if (own < 0 || dD[j] < dD[own] - 0.5 || (dD[j] < dD[own] + 0.5 && dP[j] > dP[own])) own = j;
    }
    if (own >= 0) {
      h = dT[own];
      for (let j = 0; j < m; j++) {
        if (dK[j] < 4) continue;
        const cj = Math.min(dT[j] + (j === own ? 0 : this.capTol), dF[j]);
        if (cj < h) h = cj;
      }
    } else if (m > 0) {
      let sw = 0, swt = 0;
      for (let j = 0; j < m; j++) {
        if (dK[j] % 4 === 1) continue; // car tunnel: no blend outside the cut
        const T = dT[j];
        const w = fadeW(dD[j], cell, Math.min(8, Math.max(3, Math.abs(raw - T) * 0.6 + 3)));
        sw += w;
        swt += w * (T - raw);
      }
      h = raw + (sw > 1 ? swt / sw : swt);
    }
    return h > deckCap ? deckCap : h;
  }

  nearestRoad(
    x: number,
    z: number,
    maxDist: number,
    streetsOnly = false,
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
          if (!e.style.drivable || (streetsOnly && e.style.prio < 3)) continue;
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

