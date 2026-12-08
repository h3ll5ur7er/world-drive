/**
 * Uniform-grid spatial indices over road segments and junction fill
 * triangles, and the three runtime queries built on them:
 *   sample()      – road surface under a point (vehicle physics, 120 Hz × wheels)
 *   deform()      – terrain height adjustment (once per terrain vertex at build)
 *   nearestRoad() – spawn / reset / HUD street name
 */
import { Surface, type GroundHit } from '../../core/types';
import * as THREE from 'three';
import { Grid } from './grid';
import { fadeW, inRings, type RoadNet } from './network';
import { drain, type Work } from './slice';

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
const DP = 20;
/** surfaces within this height of each other are one driving surface in sample() */
const LEVEL = 0.6;
/** height of the tunnel tube incl. its 0.4 m roof slab (4.5 m clear) */
export const TUBE_H = 4.9;
/** minimum ground above the tube roof for the lid to be put back */
const LID_MIN_COVER = 0.6;
/** under water the lid lies this far below the DEM (the water surface), below the carved bed: the water stays closed */
const LID_UNDER_WATER = 2.6;
/** surfaces at least this far apart are separate levels (a car fits between): below it, a car road wins over other ribbons on it */
const SEP = 2.2;
/** sample(): surfaces up to this far above yHint count as the one the wheel is on (kerbs, ramps) */
const CLIMB = 0.6;
/** sample(): a surface at most this far below yHint is the one the wheel is on (kept over one it would have to climb) */
const AT_WHEEL = 0.2;
/** share of the analytic sag / bend slack kept on the terrain lattice (the exact check catches the rest) */
const LATTICE_SLACK = 0;
/** fill above the DEM tolerated next to a ribbon before the shoulder starts to fall away */
const FILL_FREE = 0.5;
/** residual cross-slope above which terrain next to a ribbon keeps part of the natural slope */
const RELAX_FROM = 0.12;
/** max slope of that shoulder */
const FILL_SLOPE = 0.3;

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
  private readonly dSegK = new Int32Array(48);
  private readonly dCs = new Float64Array(48);
  private lastOwnCs = 0;
  private lastOwnSeg = -1;
  /** per segment: plain linear surface (no sag / bend slack, no junction blend) */
  private plainSeg = new Uint8Array(0);
  private dp!: Float64Array;
  private dEdgeOf!: Int32Array;
  private readonly gEdge = new Int32Array(32);
  private readonly gS = new Float64Array(32);
  private readonly gD = new Float64Array(32);
  private readonly gItem = new Int32Array(32);
  private readonly gH = new Float64Array(32);
  private readonly dS0 = new Float64Array(48);
  /** tolerance on caps from ribbons other than the vertex owner (trade-off poke ↔ edge step) */
  private lat: Float32Array | null = null;
  /** tunnel lid (world positions on the terrain lattice), or null */
  lid: THREE.BufferGeometry | null = null;
  private lidTris: Float64Array | null = null;
  private lidGrid: Grid | null = null;
  /** per tunnel edge: samples with a lid above */
  readonly covered = new Map<number, Uint8Array>();
  private latX0 = 0;
  private latZ0 = 0;
  private latW = 0;
  /** diagnostics of the lattice pass */
  latStats = { vertices: 0, msValues: 0, msCheck: 0, tests: 0 };
  private latD: Float32Array = new Float32Array(0);
  /** diagnostics: when set, deform() appends its candidates here */
  debug: [string, number, number, number][] | null = null;

  /** `deferred`: the caller runs packSteps() (a generator, slice.ts) to finish; otherwise done here */
  constructor(net: RoadNet, fills: FillTris, p: DeformParams, deferred = false) {
    this.net = net;
    this.fills = fills;
    this.nSeg = net.nSeg;
    this.cell = p.cell;
    this.apron = p.cell * Math.SQRT2 + 0.1;
    this.buildWetT();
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
    if (!deferred) drain(this.packSteps());
  }

  /** second part of the construction: packed per-segment deform data */
  *packSteps(): Work {
    const net = this.net, nS = net.nSeg;
    // packed per-segment data for deform(): x0 z0 dx dz L lim hw T0 T1 s0 kind ends (T = blended centreline height − depth)
    const dp = (this.dp = new Float64Array(nS * DP));
    const plain = (this.plainSeg = new Uint8Array(nS));
    this.dEdgeOf = net.sEdge;
    let yk = 0;
    for (const e of net.edges) {
      if (++yk % 64 === 0) yield 'queries:pack';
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
          const sl = Math.min(0.3, (kap * chord * chord) / 8);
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
        dp[o + 7] = hPrev - depth; dp[o + 8] = hNext - depth; dp[o + 9] = net.ss0[k]; dp[o + 10] = kind;
        dp[o + 15] = slack[i]; dp[o + 16] = slack[i + 1];
        dp[o + 17] = e.tilt ? e.tilt[i] : 0;
        dp[o + 18] = e.tilt ? e.tilt[i + 1] : 0;
        // residual cross-slope the flat (or tilted) cross-section cuts into
        // (car roads only relax from 16 % cross-slope on; paths / tracks from 12 % residual)
        dp[o + 19] = e.cs ? Math.max(0, Math.abs((e.cs[i] + e.cs[i + 1]) / 2 - (dp[o + 17] + dp[o + 18]) / 2) - (e.tilt || e.style.prio <= 1 ? 0 : 0.04)) : 0;
        const sm = net.ss0[k], se = sm + net.slen[k];
        const inBlend = (e.b0 !== null && sm < e.b0.reach + 1) || (e.b1 !== null && e.len - se < e.b1.reach + 1);
        plain[k] = slack[i] < 0.004 && slack[i + 1] < 0.004 && !inBlend && kind !== 2 ? 1 : 0;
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

  /** Surface selection of sample() without the normal: sets coreH / coreItem, returns the item or -1. */
  private core(x: number, z: number, lim: number): number {
    const g = this.sg;
    const c = g.cellOf(x, z);
    if (c < 0) return -1;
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
    // 2) one continuous driving surface: take the highest surface not above the hint as the
    //    level; every candidate within LEVEL of it is the same surface, and of those the most
    //    important ribbon wins (car roads over paths / rail beds / junction fills; then priority;
    //    then the ribbon whose centreline is nearest), never "whichever is a few cm higher".
    //    The level is the highest surface at most CLIMB above the hint (what the wheel is on, or
    //    a kerb it climbs); only if there is none, the lowest surface within reach (lim).
    const hh = this.gH;
    const reach = lim - 1.5 + CLIMB;
    // (a surface just at the hint, i.e. at the wheel, is kept over one it would have to climb
    //  onto: at a fork where a ramp rises over a tunnel or a lower branch, the wheel stays on its
    //  own branch instead of following the rising one. "At the wheel" = at most AT_WHEEL below the
    //  hint: a road further down is another level — a wheel on a bridge deck never takes the road
    //  under the bridge for its own.)
    const atHint = lim - 1.5, inLo = atHint - AT_WHEEL;
    let top = -Infinity, lowest = Infinity, topCar = -Infinity, lowCar = Infinity, topIn = -Infinity, topCarIn = -Infinity;
    for (let j = 0; j < m; j++) {
      const it = gI[j];
      const h = it < nSeg ? net.heightOnSeg(it, x, z) : this.itemHeight(it, x, z);
      hh[j] = h;
      if (h !== h || h > lim) continue;
      if (h <= reach && h > top) top = h;
      if (h <= atHint && h > inLo && h > topIn) topIn = h;
      if (h < lowest) lowest = h;
      if (it < nSeg) {
        const st = edges[sEdge[it]].style;
        if (st.kind === 'road' && st.drivable) {
          if (h <= reach && h > topCar) topCar = h;
          if (h <= atHint && h > inLo && h > topCarIn) topCarIn = h;
          if (h < lowCar) lowCar = h;
        }
      }
    }
    if (lim < Infinity && (top > topIn + LEVEL || topCar > topCarIn + LEVEL)) {
      // the level of the surface at the wheel: everything connected to it within LEVEL
      const capT = topIn > -Infinity && top > topIn + LEVEL ? topIn + LEVEL : Infinity;
      const capC = topCarIn > -Infinity && topCar > topCarIn + LEVEL ? topCarIn + LEVEL : Infinity;
      if (capT < Infinity) top = topIn;
      if (capC < Infinity) topCar = topCarIn;
      if (capT < Infinity || capC < Infinity)
        for (let j = 0; j < m; j++) {
          const h = hh[j];
          if (h !== h) continue;
          if (h <= capT && h > top) top = h;
          if (h <= capC && h > topCar) {
            const it = gI[j];
            if (it < nSeg) { const st = edges[sEdge[it]].style; if (st.kind === 'road' && st.drivable) topCar = h; }
          }
        }
    }
    if (top === -Infinity) top = lowest;
    // on a carriageway the car road is the surface: paths / rail / fills less than a separate
    // level (SEP) above it do not lift the wheel off it
    if (topCar === -Infinity) topCar = lowCar;
    if (topCar < Infinity && top > topCar + LEVEL && top - topCar < SEP) top = topCar;
    // class of the level: car roads if any covers the point, else everything at that level
    let carLevel = false;
    for (let j = 0; j < m; j++) {
      const h = hh[j];
      if (h !== h || h > top + 1e-9 || h < top - LEVEL) continue;
      const it = gI[j];
      const st = edges[it < nSeg ? sEdge[it] : this.fills.edge[it - nSeg]].style;
      if (st.kind === 'road' && st.drivable) { carLevel = true; break; }
    }
    // weighted blend of the ribbons of that class: weight = depth inside the ribbon (0 at its edge),
    // so entering / leaving / crossing ribbons is continuous; the dominant one gives surface + normal
    let sw = 0, swh = 0, bestW = -1, bestR = -Infinity, best = -1;
    for (let j = 0; j < m; j++) {
      const h = hh[j];
      if (h !== h || h > top + 1e-9 || h < top - LEVEL) continue;
      const it = gI[j];
      const st = edges[it < nSeg ? sEdge[it] : this.fills.edge[it - nSeg]].style;
      const car = st.kind === 'road' && st.drivable;
      if (carLevel && !car) continue;
      const w = it < nSeg ? Math.max(1e-4, st.hw - Math.sqrt(gD[j])) : 0.02;
      sw += w;
      swh += w * h;
      const r = st.prio * 10 + (it < nSeg ? 1 : 0);
      if (r > bestR || (r === bestR && w > bestW)) { bestR = r; bestW = w; best = it; }
    }
    const bestH = sw > 0 ? swh / sw : -Infinity;
    this.coreH = bestH;
    return best;
  }

  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean {
    const best = this.core(x, z, yHint === undefined ? Infinity : yHint + 1.5);
    const bestH = this.coreH;
    const edges = this.net.edges;
    // ground put back over a covered tunnel: a separate upper level (things on the hill above)
    if (this.lidTris) {
      const lh = this.lidAt(x, z, out);
      if (lh === lh && (yHint === undefined || (yHint + 1.5 >= lh && yHint > lh - 3)) && (best < 0 || lh > bestH)) {
        out.height = lh;
        out.surface = Surface.Grass;
        out.onRoad = false;
        return true;
      }
    }
    if (best < 0) return this.shT !== null && this.shoulderAt(x, z, out, yHint, -Infinity);
    const e = 0.25;
    const hx = this.itemHeightLoose(best, x + e, z) - this.itemHeightLoose(best, x - e, z);
    const hz = this.itemHeightLoose(best, x, z + e) - this.itemHeightLoose(best, x, z - e);
    let nx = -hx / (2 * e), nz = -hz / (2 * e);
    const inv = 1 / Math.sqrt(nx * nx + 1 + nz * nz);
    nx *= inv;
    nz *= inv;
    const st = edges[this.itemEdge(best)].style;
    // a shoulder above a lower minor ribbon (footway at the foot of an embankment) is the surface
    if (this.shT !== null && !(st.kind === 'road' && st.drivable) && this.shoulderAt(x, z, out, yHint, bestH + 0.05)) return true;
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
  /** The lattice / lid pass runs lazily on the first deform() (or lid access), off buildRoadChunk. */
  private latDone = false;
  ensureLattice(): void {
    drain(this.latticeSteps());
  }

  /** ensureLattice() as a generator (slice.ts): yields at cheap checkpoints, same result */
  *latticeSteps(): Work {
    if (this.latDone) return;
    this.latDone = true;
    yield* this.buildLattice();
    yield 'lattice';
    yield* this.buildLid();
    yield 'lid';
  }

  deform(x: number, z: number, raw: number): number {
    if (!this.latDone) this.ensureLattice();
    const lat = this.lat;
    if (lat) {
      const fi = (x - this.latX0) / this.cell, fj = (z - this.latZ0) / this.cell;
      const i = Math.round(fi), j = Math.round(fj);
      if (Math.abs(fi - i) < 1e-3 && Math.abs(fj - j) < 1e-3 && i >= 0 && j >= 0 && i < this.latW && j < this.latW) {
        const k = j * this.latW + i;
        const v = lat[k];
        if (v === v) {
          // fill (embankment / river bank): let the ground fall away from the ribbon edge (shoulder)
          // instead of building an apron more than FILL_FREE above the DEM (only lowers → no poke)
          const d = this.latD[k];
          const d0 = this.latCar[k] ? this.cell * Math.SQRT2 : 0.3;
          if (d > d0 && raw < v - FILL_FREE) return Math.min(v, Math.max(raw + FILL_FREE, v - FILL_SLOPE * (d - d0)));
          return v;
        }
      }
    }
    return this.deformAt(x, z, raw, 1);
  }

  /**
   * Water raster around the tunnels (4 m cells, scanline-filled from the tile's water polygons): a tube
   * under water cuts no trench into the bed and gets no lid; the water surface stays closed.
   */
  private wetT: { x0: number; z0: number; nx: number; nz: number; m: Uint8Array } | null = null;
  private isWetT(x: number, z: number): boolean {
    const w = this.wetT!;
    const i = Math.floor((x - w.x0) / 4), j = Math.floor((z - w.z0) / 4);
    return i >= 0 && j >= 0 && i < w.nx && j < w.nz && w.m[j * w.nx + i] === 1;
  }
  private buildWetT(): void {
    const net = this.net;
    if (!net.water.length) return;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const e of net.edges) {
      if (e.chain !== 'tunnel' || e.hidden) continue;
      for (let i = 0; i < e.n; i++) {
        x0 = Math.min(x0, e.x[i]); x1 = Math.max(x1, e.x[i]);
        z0 = Math.min(z0, e.z[i]); z1 = Math.max(z1, e.z[i]);
      }
    }
    if (!(x0 < x1 || z0 < z1)) return;
    const b = net.bounds;
    x0 = Math.max(x0 - 40, b.minX - 50); z0 = Math.max(z0 - 40, b.minZ - 50);
    x1 = Math.min(x1 + 40, b.maxX + 50); z1 = Math.min(z1 + 40, b.maxZ + 50);
    if (x1 <= x0 || z1 <= z0) return;
    x0 = Math.floor(x0 / 4) * 4; z0 = Math.floor(z0 / 4) * 4;
    const nx = Math.ceil((x1 - x0) / 4) + 1, nz = Math.ceil((z1 - z0) / 4) + 1;
    const m = new Uint8Array(nx * nz);
    const xs: number[] = [];
    let any = false;
    for (const rings of net.water) {
      for (let j = 0; j < nz; j++) {
        const zc = z0 + (j + 0.5) * 4;
        xs.length = 0;
        for (const r of rings) {
          const n = r.length / 2;
          for (let a = 0, bb = n - 1; a < n; bb = a++) {
            const za = r[2 * a + 1], zb = r[2 * bb + 1];
            if (za > zc !== zb > zc) xs.push(r[2 * a] + ((r[2 * bb] - r[2 * a]) * (zc - za)) / (zb - za));
          }
        }
        if (xs.length < 2) continue;
        xs.sort((p, q) => p - q);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const i0 = Math.max(0, Math.ceil((xs[k] - x0) / 4 - 0.5)), i1 = Math.min(nx - 1, Math.floor((xs[k + 1] - x0) / 4 - 0.5));
          for (let i = i0; i <= i1; i++) { m[j * nx + i] = 1; any = true; }
        }
      }
    }
    if (any) this.wetT = { x0, z0, nx, nz, m };
  }

  /** set by deformAt: the vertex is owned by a ribbon touching its triangle fan */
  private coreH = 0;
  private lastOwned = false;
  private lastOwnD = 0;
  /** set by deformAt: the owner is a car road with a flat cross-section (its edge is kept flush) */
  private lastOwnCar = false;
  /** per lattice vertex: owned by such a car road */
  private latCar: Uint8Array = new Uint8Array(0);

  /** Analytic deform; `sk` scales the sag / bend slack (1 off the known terrain lattice, 0 on it). */
  private deformAt(x: number, z: number, raw: number, sk: number, noTunnel = false): number {
    this.lastOwned = false;
    const wetT = this.wetT;
    const g = this.dg;
    const c = g.cellOf(x, z);
    if (c < 0) return raw;
    const P = this.dp;
    const dE = this.dEdge, dD = this.dDist, dT = this.dT, dS0 = this.dS0, dK = this.dKind, dF = this.dFan, dP = this.dPrio, dKs = this.dSegK, dCs = this.dCs;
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
      const T0 = P[o + 7] - sk * P[o + 15], dTdt = L > 0 ? (P[o + 8] - sk * P[o + 16] - T0) / L : 0;
      const kind = P[o + 10];
      if (kind === 1 && (noTunnel || (wetT !== null && this.isWetT(x, z)))) continue;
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
      const t0 = P[o + 17], t1 = P[o + 18];
      if (t0 !== 0 || t1 !== 0) Tn += (t0 + ((t1 - t0) * t) / (L || 1)) * (rz * ddx - rx * ddz);
      if (tp < 0 && (ext === 1 || ext === 3)) Tn += P[o + 12] * Math.max(tp, -hw - cell * 1.5);
      else if (tp > L && ext >= 2) Tn += P[o + 13] * Math.min(tp - L, hw + cell * 1.5);
      const steep = false; // (bend + sag slack in the packed targets make the plain cap safe)
      const ei = this.dEdgeOf[k];
      const d = Math.sqrt(d2) - hw;
      const sa = P[o + 9] + t;
      let j = 0;
      while (j < m && !(dE[j] === ei && Math.abs(dS0[j] - sa) < 25)) j++;
      if (j < m) {
        if (d < dD[j]) { dD[j] = d; dT[j] = Tn; dS0[j] = sa; dKs[j] = k; dCs[j] = P[o + 19]; }
        if (fanMin < Infinity) {
          if (steep && fanMin < dF[j]) dF[j] = fanMin;
          dK[j] = kind + 4;
        }
      } else if (m < dE.length) {
        dE[m] = ei; dD[m] = d; dT[m] = Tn; dS0[m] = sa; dP[m] = P[o + 14]; dKs[m] = k; dCs[m] = P[o + 19];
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
      this.lastOwned = true;
      this.lastOwnD = dD[own];
      this.lastOwnCs = dCs[own];
      // a single plain owner whose plane is not undercut by another ribbon's cap
      h = dT[own];
      for (let j = 0; j < m; j++) {
        if (dK[j] < 4) continue;
        const cj = Math.min(dT[j], dF[j]);
        if (cj < h) h = cj;
      }
      this.lastOwnSeg = h < dT[own] - 1e-6 ? -1 : dKs[own];
      const oe = this.net.edges[dE[own]];
      this.lastOwnCar = oe.style.kind === 'road' && oe.style.drivable && oe.tilt === null;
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

  /**
   * Exact terrain values on the terrain lattice (vertices at bounds.min + i·cell, triangles split
   * along +x+z as in terrain/grid.ts; the analysis holds for either split): owned vertices take the
   * exact road surface − EDGE_EPS (no slack), then every lattice triangle touching a ribbon is
   * checked at 10 points with sample(); where it would poke through a ribbon, its vertices are
   * lowered just enough (+2 cm). Two vertices beyond the chunk border are included, so both
   * chunks get the same values on shared border vertices.
   */
  private *buildLattice(): Work {
    const b = this.net.bounds;
    const size = b.maxX - b.minX;
    const N = Math.round(size / this.cell);
    if (N < 2 || Math.abs(size / N - this.cell) > 1e-3 * this.cell) return;
    const lo = 2, W = N + 1 + 2 * lo;
    const cell = this.cell;
    this.latX0 = b.minX - lo * cell;
    this.latZ0 = b.minZ - lo * cell;
    this.latW = W;
    const tl0 = performance.now();
    const u = new Float32Array(W * W).fill(NaN);
    const dd = (this.latD = new Float32Array(W * W));
    const carF = (this.latCar = new Uint8Array(W * W));
    const os = new Int32Array(W * W).fill(-1);
    const up = new Float32Array(W * W).fill(NaN); // plane values (before relaxing)
    for (let j = 0; j < W; j++) {
      for (let i = 0; i < W; i++) {
        const vx = this.latX0 + i * cell, vz = this.latZ0 + j * cell;
        const v = this.deformAt(vx, vz, 0, LATTICE_SLACK);
        if (this.lastOwned) {
          up[j * W + i] = v;
          // steep cross-slope: a vertex outside the ribbon keeps part of the natural slope (no
          // wide bench); the poke check below lowers it again only as far as a ribbon needs
          const rs = this.lastOwnCs, d = this.lastOwnD;
          let val = v;
          // (only vertices beyond the reach of terrain triangles touching the ribbon edge: the
          // terrain stays flush with the edge, the slope starts one triangle out)
          const d0 = this.lastOwnCar ? cell * Math.SQRT2 : 0;
          carF[j * W + i] = this.lastOwnCar ? 1 : 0;
          if (d > d0 && rs > RELAX_FROM) {
            const raw = this.net.es.sampleRaw(vx, vz);
            if (raw === raw) {
              const dev = (rs - RELAX_FROM) * 1.7 * (d - d0 + 0.5);
              val = v + Math.max(-dev, Math.min(dev, raw - v));
            }
          }
          u[j * W + i] = val;
          dd[j * W + i] = this.lastOwnD;
          os[j * W + i] = this.lastOwnSeg;
        }
      }
      if ((j & 7) === 7) yield 'lattice:values';
    }
    const tl1 = performance.now();
    let nTests = 0;
    const low = new Float32Array(W * W);
    const X0 = this.latX0, Z0 = this.latZ0;
    const plain = this.plainSeg;
    const sEdge = this.net.sEdge;
    // test a point on a ribbon: terrain of the lattice triangle under it (split as terrain/grid.ts)
    const WS = new Float64Array(3), VS = new Int32Array(3);
    const test = (x: number, z: number) => {
      const fi = (x - X0) / cell, fj = (z - Z0) / cell;
      const i = Math.floor(fi), j = Math.floor(fj);
      if (i < 0 || j < 0 || i + 1 >= W || j + 1 >= W) return;
      const uu = fi - i, vv = fj - j;
      const a = j * W + i, b = a + 1, c = a + W, d = c + 1;
      let ht: number, v1: number, v2: number;
      if (uu >= vv) {
        v1 = b; v2 = d;
        ht = u[a] * (1 - uu) + u[b] * (uu - vv) + u[d] * vv;
      } else {
        v1 = c; v2 = d;
        ht = u[a] * (1 - vv) + u[c] * (vv - uu) + u[d] * uu;
      }
      if (ht !== ht) return; // a vertex not owned: the triangle does not reach a ribbon
      const wa = uu >= vv ? 1 - uu : 1 - vv, w1 = uu >= vv ? uu - vv : vv - uu, w2 = uu >= vv ? vv : uu;
      // all three vertices on the same plain stretch of one road: exactly its plane − ε, no poke
      const sa = os[a], sb = os[v1], sc = os[v2];
      if (sa >= 0 && sb >= 0 && sc >= 0 && sEdge[sa] === sEdge[sb] && sEdge[sa] === sEdge[sc] &&
        u[a] === up[a] && u[v1] === up[v1] && u[v2] === up[v2]) {
        const k0 = Math.min(sa, sb, sc), k1 = Math.max(sa, sb, sc);
        let ok = k1 - k0 < 12;
        for (let k = k0; ok && k <= k1; k++) if (!plain[k]) ok = false;
        if (ok) return;
      }
      nTests++;
      if (this.core(x, z, ht + 1.5) < 0) return;
      const top = this.coreH;
      if (ht <= top - 0.02) return;
      let need = ht - top + 0.02;
      // first take back the relaxation of raised vertices (u above their plane), then lower all
      const ws = WS, vs = VS;
      ws[0] = wa; ws[1] = w1; ws[2] = w2;
      vs[0] = a; vs[1] = v1; vs[2] = v2;
      let sw = 0;
      for (let q = 0; q < 3; q++) if (u[vs[q]] - low[vs[q]] > up[vs[q]] + 1e-4 && ws[q] > 0.05) sw += ws[q];
      if (sw > 0) {
        for (let q = 0; q < 3; q++) {
          const vq = vs[q];
          const ex = u[vq] - low[vq] - up[vq];
          if (ex <= 1e-4 || ws[q] <= 0.05) continue;
          const x = Math.min(ex, need / sw);
          low[vq] += x;
        }
        // re-evaluate what is left
        const ht2 = (u[a] - low[a]) * wa + (u[v1] - low[v1]) * w1 + (u[v2] - low[v2]) * w2;
        need = ht2 - top + 0.02;
        if (need <= 0) return;
        low[a] += need; low[v1] += need; low[v2] += need;
        return;
      }
      if (need > low[a]) low[a] = need;
      if (need > low[v1]) low[v1] = need;
      if (need > low[v2]) low[v2] = need;
    };
    const net = this.net;
    // the terrain is linear inside each lattice triangle and a ribbon edge is a straight line per
    // segment, so (terrain − road) along it peaks where it crosses lattice lines (x = const,
    // z = const and the triangle diagonals x − z = const): test exactly there
    const ts: number[] = [];
    const lineTest = (ax: number, az: number, bx: number, bz: number) => {
      ts.length = 0;
      ts.push(0, 1);
      const dx = bx - ax, dz = bz - az;
      const fa = (ax - X0) / cell, fb = (bx - X0) / cell;
      const ga = (az - Z0) / cell, gb = (bz - Z0) / cell;
      if (Math.abs(dx) > 1e-9) for (let i = Math.ceil(Math.min(fa, fb)); i <= Math.max(fa, fb); i++) ts.push((i - fa) / (fb - fa));
      if (Math.abs(dz) > 1e-9) for (let j = Math.ceil(Math.min(ga, gb)); j <= Math.max(ga, gb); j++) ts.push((j - ga) / (gb - ga));
      const ha = fa - ga, hb = fb - gb;
      if (Math.abs(hb - ha) > 1e-9) for (let k = Math.ceil(Math.min(ha, hb)); k <= Math.max(ha, hb); k++) ts.push((k - ha) / (hb - ha));
      for (const t of ts) {
        if (t < 0 || t > 1) continue;
        const tt = Math.min(1 - 1e-6, Math.max(1e-6, t));
        test(ax + dx * tt, az + dz * tt);
      }
    };
    let ne = 0;
    for (const e of net.edges) {
      if (++ne % 24 === 0) yield 'lattice:check';
      if (e.hidden || e.n < 2) continue;
      const hw = Math.max(0, e.style.hw - 0.02);
      for (let k = e.seg0; k < e.seg0 + e.n - 1; k++) {
        const nx = -net.sdz[k], nz = net.sdx[k];
        const x0 = net.sx0[k], z0 = net.sz0[k], x1 = net.sx1[k], z1 = net.sz1[k];
        lineTest(x0 + nx * hw, z0 + nz * hw, x1 + nx * hw, z1 + nz * hw);
        lineTest(x0 - nx * hw, z0 - nz * hw, x1 - nx * hw, z1 - nz * hw);
        // flat cross-sections peak at the edges; tilted ones (and kinks) also get the centre / cross line
        if (e.tilt !== null) lineTest(x0, z0, x1, z1);
        lineTest(x0 + nx * hw, z0 + nz * hw, x0 - nx * hw, z0 - nz * hw); // cross-section (profile kink)
        const sm = net.ss0[k];
        if ((e.b0 !== null && sm < e.b0.reach + 2) || (e.b1 !== null && e.len - sm < e.b1.reach + 2)) {
          // junction blends are not linear: sample them densely as well
          const L = net.slen[k];
          const steps = Math.max(1, Math.ceil(L / 0.8));
          for (let q = 1; q < steps; q++) {
            const t = (q / steps) * L;
            const x = x0 + net.sdx[k] * t, z = z0 + net.sdz[k] * t;
            lineTest(x + nx * hw, z + nz * hw, x - nx * hw, z - nz * hw);
          }
        }
      }
      // round caps beyond the ends
      for (const [k, sgn] of [[e.seg0, -1], [e.seg0 + e.n - 2, 1]] as const) {
        const ex = sgn < 0 ? net.sx0[k] : net.sx1[k], ez = sgn < 0 ? net.sz0[k] : net.sz1[k];
        for (let a = 0; a < 8; a++) {
          const ang = (a / 8) * Math.PI * 2;
          test(ex + Math.cos(ang) * hw, ez + Math.sin(ang) * hw);
        }
      }
    }
    const fv = this.fills.v;
    for (let t = 0; t < this.fills.n * 3; t++) {
      // fillet vertices, pulled 2 cm towards the triangle centroid so they lie inside
      const o = Math.floor(t / 3) * 9;
      const cx = (fv[o] + fv[o + 3] + fv[o + 6]) / 3, cz = (fv[o + 1] + fv[o + 4] + fv[o + 7]) / 3;
      const x = fv[t * 3], z = fv[t * 3 + 1];
      const l = Math.hypot(cx - x, cz - z) || 1;
      test(x + ((cx - x) / l) * 0.02, z + ((cz - z) / l) * 0.02);
    }
    for (let k = 0; k < u.length; k++) if (u[k] === u[k]) u[k] -= low[k];
    this.latStats = { vertices: W * W, msValues: tl1 - tl0, msCheck: performance.now() - tl1, tests: nTests };
    this.lat = u;
  }

  /** Lid height at (x,z), NaN if none (public, no normal). */
  lidHeight(x: number, z: number): number {
    return this.lidTris ? this.lidAt(x, z, this.lidScratch) : NaN;
  }
  private readonly lidScratch = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false } as GroundHit;

  /** Lid height at (x,z) (normal into out), NaN if no lid there. */
  private lidAt(x: number, z: number, out: GroundHit): number {
    const g = this.lidGrid!;
    const c = g.cellOf(x, z);
    if (c < 0) return NaN;
    const v = this.lidTris!;
    for (let q = g.start[c]; q < g.start[c + 1]; q++) {
      const o = g.items[q] * 9;
      const x0 = v[o], z0 = v[o + 2], x1 = v[o + 3], z1 = v[o + 5], x2 = v[o + 6], z2 = v[o + 8];
      const d = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
      if (d === 0) continue;
      const a = ((z1 - z2) * (x - x2) + (x2 - x1) * (z - z2)) / d;
      const b = ((z2 - z0) * (x - x2) + (x0 - x2) * (z - z2)) / d;
      const cc = 1 - a - b;
      if (a < -1e-6 || b < -1e-6 || cc < -1e-6) continue;
      const y0 = v[o + 1], y1 = v[o + 4], y2 = v[o + 7];
      // plane normal
      const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0, wx = x2 - x0, wy = y2 - y0, wz = z2 - z0;
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
      const l = Math.hypot(nx, ny, nz) || 1;
      out.nx = nx / l; out.ny = ny / l; out.nz = nz / l;
      return a * y0 + b * y1 + cc * y2;
    }
    return NaN;
  }

  /**
   * Tunnel lids: the lattice cells of this chunk around vertices lowered by a car-tunnel cut, with
   * the heights the terrain would have without that cut, where the cover over the tube is at least
   * LID_MIN_COVER (near the portals the cutting stays open; mesh.ts closes it with a portal wall).
   * Also records, per tunnel edge sample, whether it is covered (for the portal walls).
   */
  private *buildLid(): Work {
    const net = this.net, edges = net.edges;
    const tunnels = edges.filter((e) => e.chain === 'tunnel' && !e.hidden && e.n >= 2);
    if (!tunnels.length || !this.lat) return;
    const b = net.bounds;
    const size = b.maxX - b.minX;
    const N = Math.round(size / this.cell);
    const cell = size / N;
    const tsegs: number[] = [];
    let hwT = 0;
    for (const e of tunnels) hwT = Math.max(hwT, e.style.hw);
    for (const e of tunnels) for (let i = 0; i < e.n - 1; i++) tsegs.push(e.seg0 + i);
    // floor height and lateral distance of the nearest tunnel centreline point
    // (the nearest tube of the last tun() call carries a drivable road / the point lies beyond a portal)
    let tunCar = false, tunOut = false;
    const portalSeg = new Map<number, number>(); // seg → 1: portal at its start, 2: at its end
    for (const e of tunnels)
      for (const end of [0, 1]) {
        const nd = net.nodes[end ? e.n1 : e.n0];
        const inner = nd.ends.length > 1 && nd.ends.every((q) => { const f = edges[q >> 1]; return f.hidden || f.chain === 'tunnel'; });
        if (inner || net.joined.has(end ? e.n1 : e.n0)) continue;
        const k = end ? e.seg0 + e.n - 2 : e.seg0;
        portalSeg.set(k, (portalSeg.get(k) ?? 0) | (end ? 2 : 1));
      }
    const tun = (x: number, z: number): [number, number] => {
      let bd = Infinity, bh = NaN, bk = -1, bt = 0.5;
      for (const k of tsegs) {
        const L = net.slen[k];
        let t = ((x - net.sx0[k]) * net.sdx[k] + (z - net.sz0[k]) * net.sdz[k]) / (L || 1);
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const px = net.sx0[k] + (net.sx1[k] - net.sx0[k]) * t - x, pz = net.sz0[k] + (net.sz1[k] - net.sz0[k]) * t - z;
        const d = px * px + pz * pz;
        if (d < bd) { bd = d; bh = net.sh0[k] + (net.sh1[k] - net.sh0[k]) * t; bk = k; bt = t; }
      }
      const st = bk >= 0 ? edges[net.sEdge[bk]].style : null;
      tunCar = st !== null && st.kind === 'road' && st.drivable;
      const ps = bk >= 0 ? portalSeg.get(bk) ?? 0 : 0;
      tunOut = (bt <= 0 && (ps & 1) !== 0) || (bt >= 1 && (ps & 2) !== 0);
      return [Math.sqrt(bd), bh];
    };
    const V = N + 1;
    const noT = new Float32Array(V * V);
    const cut = new Uint8Array(V * V); // 1 = lowered by a tunnel, 2 = lowered but not enough cover
    const thin: number[] = []; // [vertex, floor height] of lowered vertices with too little cover
    const es = net.es;
    let any = false;
    // water polygons near the tunnels (bounding boxes)
    const wpolys = net.water.map((rings) => {
      const r = rings[0];
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (let i = 0; i < r.length; i += 2) {
        x0 = Math.min(x0, r[i]); x1 = Math.max(x1, r[i]);
        z0 = Math.min(z0, r[i + 1]); z1 = Math.max(z1, r[i + 1]);
      }
      return { rings, x0, z0, x1, z1 };
    });
    const wet = (x: number, z: number) => {
      for (const w of wpolys) if (x >= w.x0 && x <= w.x1 && z >= w.z0 && z <= w.z1 && inRings(w.rings, x, z)) return true;
      return false;
    };
    for (let j = 0; j <= N; j++) {
      if ((j & 7) === 7) yield 'lid';
      for (let i = 0; i <= N; i++) {
        const x = i === N ? b.maxX : b.minX + i * cell, z = j === N ? b.maxZ : b.minZ + j * cell;
        const raw = es.sampleRaw(x, z);
        const fin = this.deform(x, z, raw);
        const k = j * V + i;
        noT[k] = fin;
        const [d, fh] = tun(x, z);
        if (d > 40) continue;
        let nt = this.deformAt(x, z, raw === raw ? raw : fin, 1, true);
        // a tube under water: the lid stays below the water surface (no dam across the river)
        if (nt - fin > 0.05 && wpolys.length && wet(x, z)) nt = Math.max(fin, nt - LID_UNDER_WATER);
        if (nt - fin > 0.05) {
          noT[k] = nt;
          cut[k] = nt >= fh + TUBE_H + LID_MIN_COVER ? 1 : 2;
          if (cut[k] === 2 && tunCar && !tunOut) thin.push(k, fh);
          any = true;
        } else if (d < hwT + cell * 1.5 && fin < fh + TUBE_H) {
          // next to the tube but low (the open cutting / approach road at a portal): no lid cell may
          // use it, or the lid would slope down onto the road as a ramp
          cut[k] = 2;
          if (tunCar && !tunOut) thin.push(k, fh);
        }
      }
    }
    if (!any) return;
    // an at-grade road crossing over the tube where the cover is thin (typically right at a portal)
    // stands on a lid, not over the open cutting (else its verges drop into the cutting as a wall
    // across the tube)
    if (thin.length) {
      const thinAt = new Map<number, number>();
      for (let q = 0; q < thin.length; q += 2) thinAt.set(thin[q], thin[q + 1]);
      let tx0 = Infinity, tz0 = Infinity, tx1 = -Infinity, tz1 = -Infinity;
      for (const k of thinAt.keys()) {
        const i = k % V, j = (k - i) / V;
        const x = b.minX + i * cell, z = b.minZ + j * cell;
        tx0 = Math.min(tx0, x); tx1 = Math.max(tx1, x); tz0 = Math.min(tz0, z); tz1 = Math.max(tz1, z);
      }
      const hi = new Map<number, number>(), lo = new Set<number>(); // hi: vertex → lowest road over it
      for (const e of edges) {
        if (e.hidden || e.chain || e.n < 2) continue;
        const r = e.style.hw + cell * 1.5;
        const carX = e.style.kind === 'road' && e.style.drivable;
        for (let p = 0; p + 1 < e.n; p++) {
          const ax = e.x[p], az = e.z[p], bx = e.x[p + 1], bz = e.z[p + 1];
          if (Math.max(ax, bx) < tx0 - r || Math.min(ax, bx) > tx1 + r || Math.max(az, bz) < tz0 - r || Math.min(az, bz) > tz1 + r) continue;
          const L = Math.hypot(bx - ax, bz - az);
          const m = Math.max(1, Math.ceil(L / (cell * 0.5)));
          for (let t = 0; t <= m; t++) {
            const x = ax + ((bx - ax) * t) / m, z = az + ((bz - az) * t) / m, h = e.h[p] + ((e.h[p + 1] - e.h[p]) * t) / m;
            const i0 = Math.max(0, Math.floor((x - r - b.minX) / cell)), i1 = Math.min(N, Math.ceil((x + r - b.minX) / cell));
            const j0 = Math.max(0, Math.floor((z - r - b.minZ) / cell)), j1 = Math.min(N, Math.ceil((z + r - b.minZ) / cell));
            for (let j = j0; j <= j1; j++)
              for (let i = i0; i <= i1; i++) {
                const k = j * V + i;
                const fh = thinAt.get(k);
                if (fh === undefined) continue;
                const d = Math.hypot(b.minX + i * cell - x, b.minZ + j * cell - z);
                // (only a car road over a car tunnel, and the lid never above the road it carries)
                if (h >= fh + TUBE_H - 0.5 && carX && noT[k] <= h + 0.05) { if (d <= r) hi.set(k, Math.min(hi.get(k) ?? Infinity, h)); }
                else if (d <= e.style.hw + 0.5) lo.add(k); // under a low road (an approach): keep it open
              }
          }
        }
      }
      for (const [k, rh] of hi) {
        if (lo.has(k)) continue;
        cut[k] = 1;
        // up to the tube roof where the ground beside the portal is low, never above the road
        noT[k] = Math.max(noT[k], Math.min(rh - 0.05, thinAt.get(k)! + TUBE_H));
      }
    }
    const pos: number[] = [];
    const tris: number[] = [];
    const P = (i: number, j: number) => {
      const k = j * V + i;
      pos.push(i === N ? b.maxX : b.minX + i * cell, noT[k], j === N ? b.maxZ : b.minZ + j * cell);
    };
    for (let j = 0; j < N; j++)
      for (let i = 0; i < N; i++) {
        const a = j * V + i, bb = a + 1, c = a + V, d = c + 1;
        const cs = [cut[a], cut[bb], cut[c], cut[d]];
        if (!cs.some((v) => v > 0) || cs.some((v) => v === 2)) continue;
        // (a,d,b) and (a,c,d), counter-clockwise seen from +Y
        P(i, j); P(i + 1, j + 1); P(i + 1, j);
        P(i, j); P(i, j + 1); P(i + 1, j + 1);
      }
    if (!pos.length) return;
    // fix winding to face up
    for (let t = 0; t < pos.length; t += 9) {
      const ux = pos[t + 3] - pos[t], uz = pos[t + 5] - pos[t + 2], wx = pos[t + 6] - pos[t], wz = pos[t + 8] - pos[t + 2];
      if (uz * wx - ux * wz < 0) {
        for (let q = 0; q < 3; q++) { const tmp = pos[t + 3 + q]; pos[t + 3 + q] = pos[t + 6 + q]; pos[t + 6 + q] = tmp; }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeBoundingSphere();
    this.lid = g;
    const lt = (this.lidTris = Float64Array.from(pos));
    const nT = lt.length / 9;
    const boxes = new Float64Array(nT * 4);
    for (let t = 0; t < nT; t++) {
      const o = t * 9;
      boxes[t * 4] = Math.min(lt[o], lt[o + 3], lt[o + 6]);
      boxes[t * 4 + 1] = Math.min(lt[o + 2], lt[o + 5], lt[o + 8]);
      boxes[t * 4 + 2] = Math.max(lt[o], lt[o + 3], lt[o + 6]);
      boxes[t * 4 + 3] = Math.max(lt[o + 2], lt[o + 5], lt[o + 8]);
    }
    this.lidGrid = new Grid(b.minX - 10, b.minZ - 10, b.maxX + 10, b.maxZ + 10, 16);
    this.lidGrid.build(boxes, nT);
    void tris;
    // covered samples per tunnel edge (lid present above the centreline)
    for (const e of tunnels) {
      const cov = new Uint8Array(e.n);
      for (let i = 0; i < e.n; i++) cov[i] = Number.isNaN(this.lidAt(e.x[i], e.z[i], { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false } as GroundHit)) ? 0 : 1;
      this.covered.set(e.id, cov);
    }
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

  // ───────────── shoulders (verge strips beside car roads, built by shoulders.ts) ─────────────

  /** shoulder triangles x,z,h × 3 (null = none) */
  private shT: Float32Array | null = null;
  private shGrid: Grid | null = null;

  /** Register the shoulder triangles (world x,z,h per vertex, 3 vertices per triangle) for sample(). */
  setShoulders(tris: Float32Array, n: number): void {
    if (n === 0) { this.shT = null; this.shGrid = null; return; }
    const b = this.net.bounds;
    const g = new Grid(b.minX - 1, b.minZ - 1, b.maxX + 1, b.maxZ + 1, 8);
    const boxes = new Float64Array(n * 4);
    for (let t = 0; t < n; t++) {
      const o = t * 9, q = t * 4;
      boxes[q] = Math.min(tris[o], tris[o + 3], tris[o + 6]);
      boxes[q + 1] = Math.min(tris[o + 1], tris[o + 4], tris[o + 7]);
      boxes[q + 2] = Math.max(tris[o], tris[o + 3], tris[o + 6]);
      boxes[q + 3] = Math.max(tris[o + 1], tris[o + 4], tris[o + 7]);
    }
    g.build(boxes, n);
    this.shT = tris;
    this.shGrid = g;
  }

  /**
   * Shoulder surface at (x,z) (same stacking rule as sample(): the highest one at most CLIMB above
   * yHint, else the lowest within yHint + 1.5; topmost without a hint), only if it is higher than
   * `above`. Fills `out` (Gravel, onRoad = false) and returns true when found.
   */
  private shoulderAt(x: number, z: number, out: GroundHit, yHint: number | undefined, above: number): boolean {
    const g = this.shGrid!, T = this.shT!;
    const c = g.cellOf(x, z);
    if (c < 0) return false;
    const hiLim = yHint === undefined ? Infinity : yHint + CLIMB, loLim = yHint === undefined ? Infinity : yHint + 1.5;
    let bestHi = -Infinity, tHi = -1, bestLo = Infinity, tLo = -1;
    for (let q = g.start[c], q1 = g.start[c + 1]; q < q1; q++) {
      const t = g.items[q], o = t * 9;
      const x0 = T[o], z0 = T[o + 1], x1 = T[o + 3], z1 = T[o + 4], x2 = T[o + 6], z2 = T[o + 7];
      const d = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
      if (d === 0) continue;
      const a = ((z1 - z2) * (x - x2) + (x2 - x1) * (z - z2)) / d;
      if (a < -1e-7) continue;
      const bb = ((z2 - z0) * (x - x2) + (x0 - x2) * (z - z2)) / d;
      if (bb < -1e-7 || a + bb > 1 + 1e-7) continue;
      const h = a * T[o + 2] + bb * T[o + 5] + (1 - a - bb) * T[o + 8];
      if (h <= hiLim) { if (h > bestHi) { bestHi = h; tHi = t; } }
      else if (h <= loLim && h < bestLo) { bestLo = h; tLo = t; }
    }
    const t = tHi >= 0 ? tHi : tLo;
    if (t < 0) return false;
    const o = t * 9;
    const h = tHi >= 0 ? bestHi : bestLo;
    if (h <= above) return false;
    // plane normal
    const ux = T[o + 3] - T[o], uy = T[o + 5] - T[o + 2], uz = T[o + 4] - T[o + 1];
    const vx = T[o + 6] - T[o], vy = T[o + 8] - T[o + 2], vz = T[o + 7] - T[o + 1];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
    const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
    out.height = h;
    out.nx = nx * inv;
    out.ny = ny * inv;
    out.nz = nz * inv;
    out.surface = Surface.Gravel;
    out.onRoad = false;
    return true;
  }

  /** final terrain values on the lattice (deform of the raw DEM), filled on demand */
  private gLat: Float32Array | null = null;

  /**
   * Height of the terrain surface the terrain module builds from deform() (same lattice, same
   * triangle split), without the water module's carving; NaN outside the lattice.
   */
  groundAt(x: number, z: number): number {
    this.ensureLattice();
    const W = this.latW;
    if (W === 0) return this.net.es.sampleRaw(x, z);
    if (!this.gLat) this.gLat = new Float32Array(W * W).fill(NaN);
    const cell = this.cell;
    const fi = (x - this.latX0) / cell, fj = (z - this.latZ0) / cell;
    const i = Math.floor(fi), j = Math.floor(fj);
    if (i < 0 || j < 0 || i + 1 >= W || j + 1 >= W) return NaN;
    const uu = fi - i, vv = fj - j;
    const a = j * W + i;
    const ha = this.gv(a), hd = this.gv(a + W + 1);
    if (uu >= vv) { const hb = this.gv(a + 1); return ha + (hb - ha) * uu + (hd - hb) * vv; }
    const hc = this.gv(a + W);
    return ha + (hc - ha) * vv + (hd - hc) * uu;
  }

  private gv(k: number): number {
    const G = this.gLat!;
    let v = G[k];
    if (v !== v) {
      const W = this.latW, i = k % W, j = (k - i) / W;
      const b = this.net.bounds, N = W - 5;
      // terrain vertices on the chunk border use the exact bounds (terrain/nearChunk.ts)
      const ii = i - 2, jj = j - 2;
      const x = ii === 0 ? b.minX : ii === N ? b.maxX : this.latX0 + i * this.cell;
      const z = jj === 0 ? b.minZ : jj === N ? b.maxZ : this.latZ0 + j * this.cell;
      let raw = this.net.es.sampleRaw(x, z);
      if (raw !== raw) raw = 0;
      v = G[k] = this.deform(x, z, raw);
    }
    return v;
  }
}

