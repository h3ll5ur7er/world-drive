/**
 * Street widths from the free corridor between building fronts.
 *
 * The tiles carry no lane count, so `styleFor()` alone gives every road of a class the same width:
 * city avenues come out as thin strips in the middle of the wide asphalt of the aerial picture. In a
 * real street canyon (buildings on both sides along most of the feature) the roadway is measured
 * instead: perpendicular rays from samples along the centreline to the nearest building edge on each
 * side, minus a sidewalk per side, and on each side at most halfway to a roughly parallel drivable
 * centreline (the other half of a boulevard, a service lane beside the street). Everywhere else
 * (suburbs, villages, open land, a street along a park) the class width stays.
 *
 * Determinism across chunks: the width of a feature is a function of its own tile's data only (the
 * feature as it comes in that tile, the tile's buildings and roads), cached per tile object, so every
 * chunk that builds the feature (own tile or neighbour context) gets the same width.
 */
import type { RoadFeature, VectorChunk } from '../../core/types';
import { styleFor } from './classes';
import { drain, type Work } from './slice';

/** quantisation of widened roadways (m) */
export const WIDTH_STEP = 1.5;
/** ray length: buildings farther away do not bound the street (m) */
const CAP = 45;
/** sample spacing along the feature, and distance kept from its ends (junctions) (m) */
const SAMPLE = 12;
const END_GAP = 8;
/** share of samples that must see a building front on each side (a canyon) */
const MIN_FRAC = 0.8;
/** a parallel road limits the roadway when its direction is within this angle (cos) */
const PAR_COS = Math.cos((30 * Math.PI) / 180);
/** half median between two parallel roadways, and the clearance kept to a building front (m) */
const MEDIAN = 0.6;
const FRONT_CLEAR = 1.0;
/** robust low quantile of the per-sample half widths */
const QUANT = 0.25;
/** absolute caps of the roadway (m): streets, minor streets, roundabout rings */
const MAX_W = 24;
const MAX_W_RING = 33;
/** samples this close to a junction along the feature are left out of the canyon test (m) */
const JUNC_R = 14;
/** roundabout rings: radius range (m), outer ray length (m), share of outer hits, roadway / radius */
const RING_MIN_R = 40;
const RING_MAX_R = 160;
const RING_CAP = 90;
const RING_FRAC = 0.6;
const RING_K = 0.45;
const GRID = 12;
/** dual carriageways: the opposite carriageway is looked for this far (m); narrowest carriageway (m) */
const DUAL_MAX = 30;
const DUAL_MIN_W = 6.5;

/** classes whose width follows the corridor */
function eligible(f: RoadFeature): boolean {
  if (f.ramp || f.brunnel !== 'none') return false;
  switch (f.cls) {
    case 'trunk':
    case 'primary':
    case 'secondary':
    case 'tertiary':
      return true;
    case 'minor':
      return f.subclass !== 'living_street';
    default:
      return false;
  }
}

/** class width (m) and the roadway cap for a feature */
function limits(f: RoadFeature, cw: number, ring: boolean): number {
  if (ring) return Math.max(cw, Math.min(MAX_W_RING, cw * 6));
  // minor streets at most twice their class width (old-town lanes must not become boulevards)
  return Math.max(cw, Math.min(MAX_W, cw * (f.cls === 'minor' ? 2 : 3)));
}

/** segments in a uniform grid (CSR) */
class SegGrid {
  readonly ax: Float64Array;
  readonly az: Float64Array;
  readonly bx: Float64Array;
  readonly bz: Float64Array;
  /** per segment: owning feature (roads) or -1 */
  readonly owner: Int32Array;
  readonly x0: number;
  readonly z0: number;
  readonly nx: number;
  readonly nz: number;
  readonly start: Int32Array;
  readonly items: Int32Array;

  constructor(seg: Float64Array, n: number, owner: Int32Array | null, b: { minX: number; minZ: number; maxX: number; maxZ: number }) {
    this.ax = new Float64Array(n); this.az = new Float64Array(n); this.bx = new Float64Array(n); this.bz = new Float64Array(n);
    this.owner = owner ?? new Int32Array(n).fill(-1);
    const pad = RING_CAP + 30;
    this.x0 = b.minX - pad;
    this.z0 = b.minZ - pad;
    const nx = (this.nx = Math.max(1, Math.ceil((b.maxX - b.minX + 2 * pad) / GRID)));
    this.nz = Math.max(1, Math.ceil((b.maxZ - b.minZ + 2 * pad) / GRID));
    const cnt = new Int32Array(nx * this.nz + 1);
    const r = new Int32Array(4 * n);
    for (let i = 0; i < n; i++) {
      const ax = (this.ax[i] = seg[4 * i]), az = (this.az[i] = seg[4 * i + 1]);
      const bx = (this.bx[i] = seg[4 * i + 2]), bz = (this.bz[i] = seg[4 * i + 3]);
      const i0 = (r[4 * i] = this.cx(Math.min(ax, bx))), j0 = (r[4 * i + 1] = this.cz(Math.min(az, bz)));
      const i1 = (r[4 * i + 2] = this.cx(Math.max(ax, bx))), j1 = (r[4 * i + 3] = this.cz(Math.max(az, bz)));
      for (let j = j0; j <= j1; j++) for (let k = i0; k <= i1; k++) cnt[j * nx + k + 1]++;
    }
    for (let c = 1; c < cnt.length; c++) cnt[c] += cnt[c - 1];
    this.start = cnt.slice();
    this.items = new Int32Array(cnt[cnt.length - 1]);
    const fill = cnt;
    for (let i = 0; i < n; i++) {
      const i0 = r[4 * i], j0 = r[4 * i + 1], i1 = r[4 * i + 2], j1 = r[4 * i + 3];
      for (let j = j0; j <= j1; j++) for (let k = i0; k <= i1; k++) this.items[fill[j * nx + k]++] = i;
    }
  }

  cx(x: number): number { return Math.max(0, Math.min(this.nx - 1, Math.floor((x - this.x0) / GRID))); }
  cz(z: number): number { return Math.max(0, Math.min(this.nz - 1, Math.floor((z - this.z0) / GRID))); }

  /**
   * Distance along the ray (px,pz)+t(dx,dz), t in [tMin, cap], to the nearest segment accepted by
   * `ok` (Infinity if none). Cells are walked in ray order (DDA) and the walk stops once the best hit
   * lies before the current cell.
   */
  ray(px: number, pz: number, dx: number, dz: number, tMin: number, cap: number, ok: ((s: number) => boolean) | null): number {
    let best = Infinity;
    let i = this.cx(px), j = this.cz(pz);
    const si = dx > 0 ? 1 : -1, sj = dz > 0 ? 1 : -1;
    const tdx = dx !== 0 ? GRID / Math.abs(dx) : Infinity, tdz = dz !== 0 ? GRID / Math.abs(dz) : Infinity;
    const bx = this.x0 + (i + (dx > 0 ? 1 : 0)) * GRID, bz = this.z0 + (j + (dz > 0 ? 1 : 0)) * GRID;
    let tx = dx !== 0 ? (bx - px) / dx : Infinity, tz = dz !== 0 ? (bz - pz) / dz : Infinity;
    for (;;) {
      const c = j * this.nx + i;
      for (let q = this.start[c], e = this.start[c + 1]; q < e; q++) {
        const s = this.items[q];
        if (ok && !ok(s)) continue;
        const ex = this.bx[s] - this.ax[s], ez = this.bz[s] - this.az[s];
        const den = dx * ez - dz * ex;
        if (Math.abs(den) < 1e-12) continue;
        const wx = this.ax[s] - px, wz = this.az[s] - pz;
        const t = (wx * ez - wz * ex) / den;
        if (t < tMin || t >= best || t > cap) continue;
        const u = (wx * dz - wz * dx) / den;
        if (u < 0 || u > 1) continue;
        best = t;
      }
      const tNext = Math.min(tx, tz);
      if (best <= tNext || tNext > cap) break;
      if (tx < tz) { i += si; tx += tdx; if (i < 0 || i >= this.nx) break; }
      else { j += sj; tz += tdz; if (j < 0 || j >= this.nz) break; }
    }
    return best;
  }
}

/** positions along a ray where other features' segments cross it or end within `tol` of it */
function crossings(g: SegGrid, px: number, pz: number, dx: number, dz: number, len: number, tol: number, skip: number, s0: number, out: number[]): void {
  let i = g.cx(px), j = g.cz(pz);
  const si = dx > 0 ? 1 : -1, sj = dz > 0 ? 1 : -1;
  const tdx = dx !== 0 ? GRID / Math.abs(dx) : Infinity, tdz = dz !== 0 ? GRID / Math.abs(dz) : Infinity;
  const bx = g.x0 + (i + (dx > 0 ? 1 : 0)) * GRID, bz = g.z0 + (j + (dz > 0 ? 1 : 0)) * GRID;
  let tx = dx !== 0 ? (bx - px) / dx : Infinity, tz = dz !== 0 ? (bz - pz) / dz : Infinity;
  for (;;) {
    const c = j * g.nx + i;
    for (let q = g.start[c], e = g.start[c + 1]; q < e; q++) {
      const s = g.items[q];
      if (g.owner[s] === skip) continue;
      const ex = g.bx[s] - g.ax[s], ez = g.bz[s] - g.az[s];
      const den = dx * ez - dz * ex;
      const el = Math.hypot(ex, ez);
      if (Math.abs(den) < 0.3 * el) continue; // (roughly parallel: not a cross street)
      const wx = g.ax[s] - px, wz = g.az[s] - pz;
      const t = (wx * ez - wz * ex) / den;
      if (t < 0 || t > len) continue;
      const u = (wx * dz - wz * dx) / den;
      const ut = tol / el;
      if (u < -ut || u > 1 + ut) continue;
      out.push(s0 + t);
    }
    const tNext = Math.min(tx, tz);
    if (tNext > len) break;
    if (tx < tz) { i += si; tx += tdx; if (i < 0 || i >= g.nx) break; }
    else { j += sj; tz += tdz; if (j < 0 || j >= g.nz) break; }
  }
}

interface TileCtx {
  buildings: SegGrid;
  roads: SegGrid;
  /** unit direction of each road segment */
  rdx: Float64Array;
  rdz: Float64Array;
  widths: Map<number, number>;
  /** the feature being measured and its direction (for parOk) */
  fid: number;
  tdx: number;
  tdz: number;
  /** road segment filter: another feature, roughly parallel to (tdx, tdz) */
  parOk: (s: number) => boolean;
  /** road segment filter: the opposite carriageway (dual candidate travelling against (tdx, tdz)) */
  oppOk: (s: number) => boolean;
}

const cache = new WeakMap<VectorChunk, TileCtx>();

/** drivable road classes that share a street corridor (no tracks, no driveways) */
function corridorRoad(f: RoadFeature): boolean {
  if (f.brunnel !== 'none') return false;
  switch (f.cls) {
    case 'motorway': case 'trunk': case 'primary': case 'secondary': case 'tertiary': case 'minor': case 'busway':
      return true;
    case 'service':
      return f.subclass !== 'driveway';
    default:
      return false;
  }
}

/** the per-tile index (building fronts, road centrelines), built once per tile object */
function ctxOf(tile: VectorChunk): TileCtx {
  return cache.get(tile) ?? drain(ctxSteps(tile));
}

/** builds the tile's index if needed (a generator: yields between the passes of a large tile) */
export function* ctxSteps(tile: VectorChunk): Work<TileCtx> {
  const have = cache.get(tile);
  if (have) return have;
  let nb = 0;
  for (const b of tile.buildings) if (b.minHeight <= 2.5 && b.rings[0].length >= 6) nb += b.rings[0].length / 2;
  const bs = new Float64Array(4 * nb);
  let o = 0;
  for (const b of tile.buildings) {
    if (b.minHeight > 2.5) continue; // parts floating over the street (bridges between houses, overhangs)
    const r = b.rings[0];
    const n = r.length / 2;
    if (n < 3) continue;
    for (let i = 0; i < n; i++) {
      const k = i + 1 < n ? i + 1 : 0;
      bs[o++] = r[2 * i]; bs[o++] = r[2 * i + 1]; bs[o++] = r[2 * k]; bs[o++] = r[2 * k + 1];
    }
  }
  yield 'corridor:buildings';
  const buildings = new SegGrid(bs, nb, null, tile.bounds);
  yield 'corridor:grid';
  let nr = 0;
  for (const f of tile.roads) if (corridorRoad(f)) nr += f.points.length / 2 - 1;
  const rs = new Float64Array(4 * Math.max(0, nr));
  const own = new Int32Array(Math.max(0, nr));
  /** travel direction along the segment of a dual-carriageway candidate (±1), else 0 */
  const tsg = new Int8Array(Math.max(0, nr));
  nr = 0;
  for (const f of tile.roads) {
    if (!corridorRoad(f)) continue;
    const p = f.points;
    for (let i = 0; i + 3 < p.length; i += 2) {
      if (p[i] === p[i + 2] && p[i + 1] === p[i + 3]) continue;
      rs[4 * nr] = p[i]; rs[4 * nr + 1] = p[i + 1]; rs[4 * nr + 2] = p[i + 2]; rs[4 * nr + 3] = p[i + 3];
      tsg[nr] = dualCand(f) ? (f.oneway < 0 ? -1 : 1) : 0;
      own[nr++] = f.id;
    }
  }
  const roads = new SegGrid(rs, nr, own.subarray(0, nr), tile.bounds);
  const rdx = new Float64Array(nr), rdz = new Float64Array(nr);
  for (let s = 0; s < nr; s++) {
    const ex = roads.bx[s] - roads.ax[s], ez = roads.bz[s] - roads.az[s];
    const l = Math.hypot(ex, ez) || 1;
    rdx[s] = ex / l; rdz[s] = ez / l;
  }
  const cc: TileCtx = {
    buildings, roads, rdx, rdz, widths: new Map(), fid: -1, tdx: 0, tdz: 0,
    parOk: (q) => roads.owner[q] !== cc.fid && Math.abs(rdx[q] * cc.tdx + rdz[q] * cc.tdz) >= PAR_COS,
    oppOk: (q) => tsg[q] !== 0 && roads.owner[q] !== cc.fid && tsg[q] * (rdx[q] * cc.tdx + rdz[q] * cc.tdz) <= -PAR_COS,
  };
  cache.set(tile, cc);
  return cc;
}

function quantile(a: number[], q: number): number {
  const s = a.slice().sort((u, v) => u - v);
  return s[Math.floor(q * (s.length - 1))];
}

/**
 * Roadway width (m, a multiple of WIDTH_STEP) of feature `f` of `tile` measured from the corridor
 * between building fronts, or 0 where the class width applies. `f` must be the feature as it comes
 * in `tile` (id = index in tile.roads). Cached per tile.
 */
export function corridorWidth(tile: VectorChunk, f: RoadFeature): number {
  const el = eligible(f), dual = dualCand(f);
  if (!el && !dual) return 0;
  const c = ctxOf(tile);
  const have = c.widths.get(f.id);
  if (have !== undefined) return have;
  let w = el ? measure(c, f) : 0;
  if (w === 0 && dual) w = medianWidth(c, f);
  c.widths.set(f.id, w);
  return w;
}

/** one carriageway of a dual carriageway (motorway / trunk, not a ramp, at grade) */
function dualCand(f: RoadFeature): boolean {
  return (f.cls === 'motorway' || f.cls === 'trunk') && f.oneway !== 0 && !f.ramp && f.brunnel === 'none';
}

/**
 * Dual carriageways: where the opposite carriageway runs closer than the two class widths, each
 * carriageway ends MEDIAN short of the middle between the centrelines, so a median strip shows
 * between the two asphalt ribbons instead of one slab. Returns the narrowed width (m, < class
 * width, a multiple of 0.5 m) or 0.
 */
function medianWidth(c: TileCtx, f: RoadFeature): number {
  const st = styleFor(f);
  if (!st || st.kind !== 'road') return 0;
  const cw = 2 * st.hw;
  const p = f.points;
  const m = p.length / 2;
  const cum = [0];
  for (let i = 1; i < m; i++) cum.push(cum[i - 1] + Math.hypot(p[2 * i] - p[2 * i - 2], p[2 * i + 1] - p[2 * i - 1]));
  const L = cum[m - 1];
  if (L < 4) return 0;
  const ss: number[] = [];
  if (L <= 2 * END_GAP + SAMPLE) ss.push(L / 2);
  else {
    const k = Math.max(1, Math.round((L - 2 * END_GAP) / SAMPLE));
    for (let i = 0; i <= k; i++) ss.push(END_GAP + ((L - 2 * END_GAP) * i) / k);
  }
  const sg = f.oneway < 0 ? -1 : 1;
  c.fid = f.id;
  const ds: number[] = [];
  let seg = 0;
  for (const s of ss) {
    while (seg + 2 < m && cum[seg + 1] < s) seg++;
    const ax = p[2 * seg], az = p[2 * seg + 1], bx = p[2 * seg + 2], bz = p[2 * seg + 3];
    const l = cum[seg + 1] - cum[seg] || 1;
    const t = (s - cum[seg]) / l;
    const px = ax + (bx - ax) * t, pz = az + (bz - az) * t;
    const dx = (bx - ax) / l, dz = (bz - az) / l;
    c.tdx = dx * sg; c.tdz = dz * sg;
    let d = Infinity;
    for (const side of [1, -1]) d = Math.min(d, c.roads.ray(px, pz, dz * side, -dx * side, 1, DUAL_MAX, c.oppOk));
    if (d < Infinity) ds.push(d);
  }
  if (debugHook) debugHook({ id: f.id, dual: true, n: ss.length, ds });
  if (ds.length < Math.max(1, 0.7 * ss.length)) return 0;
  const d = quantile(ds, QUANT);
  // (carriageways mapped closer than that keep their class width: narrowing cannot open a median there)
  const w = Math.floor((d - 2 * MEDIAN) / 0.5) * 0.5;
  return w >= DUAL_MIN_W && w <= cw - 0.5 ? w : 0;
}

function measure(c: TileCtx, f: RoadFeature): number {
  const st = styleFor(f);
  if (!st || st.kind !== 'road') return 0;
  const cw = 2 * st.hw;
  const p = f.points;
  const m = p.length / 2;
  if (m < 2) return 0;
  const cum = [0];
  for (let i = 1; i < m; i++) cum.push(cum[i - 1] + Math.hypot(p[2 * i] - p[2 * i - 2], p[2 * i + 1] - p[2 * i - 1]));
  const L = cum[m - 1];
  if (L < 4) return 0;
  // samples
  const ss: number[] = [];
  if (L <= 2 * END_GAP + SAMPLE) ss.push(L / 2);
  else {
    const k = Math.max(1, Math.round((L - 2 * END_GAP) / SAMPLE));
    for (let i = 0; i <= k; i++) ss.push(END_GAP + ((L - 2 * END_GAP) * i) / k);
  }
  // junctions along the feature (vertices shared with other drivable roads): a ray there looks down
  // the cross street, so samples near them do not count against the canyon test
  const junc: number[] = [];
  for (let i = 0; i + 1 < m; i++) {
    const l = cum[i + 1] - cum[i];
    if (l < 1e-6) continue;
    crossings(c.roads, p[2 * i], p[2 * i + 1], (p[2 * i + 2] - p[2 * i]) / l, (p[2 * i + 3] - p[2 * i + 1]) / l, l, 3, f.id, cum[i], junc);
  }
  // turning in point order (turn > 0 turns right with x east, z south): roundabout rings
  const closed = m >= 8 && p[0] === p[2 * m - 2] && p[1] === p[2 * m - 1];
  let turn = 0;
  for (let i = 1; i + 1 < m; i++) {
    const ax = p[2 * i] - p[2 * i - 2], az = p[2 * i + 1] - p[2 * i - 1];
    const bx = p[2 * i + 2] - p[2 * i], bz = p[2 * i + 3] - p[2 * i + 1];
    turn += Math.atan2(ax * bz - az * bx, ax * bx + az * bz);
  }
  const R = closed ? L / (2 * Math.PI) : L / Math.max(1e-6, Math.abs(turn));
  const ringCand = (f.oneway !== 0 || closed) && f.cls !== 'minor' && Math.abs(turn) >= (12 * Math.PI) / 180 &&
    R >= RING_MIN_R && R <= RING_MAX_R;
  const insideLeft = turn < 0;
  c.fid = f.id;
  const bL: number[] = [], bR: number[] = [], rL: number[] = [], rR: number[] = [], near: boolean[] = [];
  let seg = 0;
  for (const s of ss) {
    while (seg + 2 < m && cum[seg + 1] < s) seg++;
    const ax = p[2 * seg], az = p[2 * seg + 1], bx = p[2 * seg + 2], bz = p[2 * seg + 3];
    const l = cum[seg + 1] - cum[seg] || 1;
    const t = (s - cum[seg]) / l;
    const px = ax + (bx - ax) * t, pz = az + (bz - az) * t;
    const dx = (bx - ax) / l, dz = (bz - az) / l;
    let nj = false;
    for (const sj of junc) if (Math.abs(sj - s) < JUNC_R) { nj = true; break; }
    near.push(nj);
    c.tdx = dx; c.tdz = dz;
    // left of the point order (x east, z south): (dz, -dx); right: (-dz, dx)
    for (const side of [1, -1]) {
      const nx = dz * side, nz = -dx * side;
      const outer = ringCand && (side > 0) !== insideLeft;
      const bd = c.buildings.ray(px, pz, nx, nz, 0, outer ? RING_CAP : CAP, null);
      const rd = c.roads.ray(px, pz, nx, nz, 3, CAP, c.parOk);
      (side > 0 ? bL : bR).push(bd);
      (side > 0 ? rL : rR).push(rd);
    }
  }
  const n = ss.length;
  let cnt = 0, hL = 0, hR = 0;
  for (let i = 0; i < n; i++) {
    if (near[i]) continue;
    cnt++;
    if (bL[i] <= CAP) hL++;
    if (bR[i] <= CAP) hR++;
  }
  const half: number[] = [];
  let ring = false;
  // (at least two samples clear of junctions: short pieces at a junction keep the class width)
  if (cnt >= 2 && hL >= MIN_FRAC * cnt && hR >= MIN_FRAC * cnt) {
    // street canyon: corridor between the fronts minus a sidewalk per side, never closer than
    // FRONT_CLEAR to a front on either side (an off-centre centreline), and halfway to parallel roads
    for (let i = 0; i < n; i++) {
      if (bL[i] > CAP || bR[i] > CAP || near[i]) continue;
      const C = bL[i] + bR[i];
      const sw = Math.min(6, Math.max(2.5, 0.15 * C));
      half.push(Math.min(C / 2 - sw, Math.min(bL[i], bR[i]) - FRONT_CLEAR, rL[i] / 2 - MEDIAN, rR[i] / 2 - MEDIAN));
    }
  } else if (ringCand) {
    // a large roundabout in town (the outer side lined with buildings farther out): the ring roadway
    // grows with its radius, kept clear of the buildings on both sides and of parallel roads
    let ho = 0;
    for (let i = 0; i < n; i++) if ((insideLeft ? bR[i] : bL[i]) <= RING_CAP) ho++;
    if (ho < RING_FRAC * n) return 0;
    ring = true;
    const target = RING_K * R / 2;
    for (let i = 0; i < n; i++) {
      const bo = insideLeft ? bR[i] : bL[i], bi = insideLeft ? bL[i] : bR[i];
      half.push(Math.min(target, bo - 6, bi - 3, rL[i] / 2 - MEDIAN, rR[i] / 2 - MEDIAN));
    }
  } else {
    if (debugHook) debugHook({ id: f.id, cls: f.cls, ow: f.oneway, L, n, cnt, hL, hR, R, turn, ringCand, bL, bR, rL, rR, near, half });
    return 0;
  }
  if (debugHook) debugHook({ id: f.id, cls: f.cls, ow: f.oneway, L, n, cnt, hL, hR, R, turn, ringCand, bL, bR, rL, rR, near, half });
  if (!half.length) return 0;
  const W = 2 * quantile(half, QUANT);
  const cap = limits(f, cw, ring);
  const wq = Math.floor(Math.min(W, cap) / WIDTH_STEP) * WIDTH_STEP;
  return wq >= cw + WIDTH_STEP - 1e-6 ? wq : 0;
}

let debugHook: ((info: Record<string, unknown>) => void) | null = null;
/** diagnostics: called with the measurements of every feature measured from now on */
export function setCorridorDebug(fn: ((info: Record<string, unknown>) => void) | null): void {
  debugHook = fn;
}

/** diagnostics: per-tile measured features */
export function corridorStats(tile: VectorChunk): { measured: number; widened: number } {
  const c = cache.get(tile);
  if (!c) return { measured: 0, widened: 0 };
  let w = 0;
  for (const v of c.widths.values()) if (v > 0) w++;
  return { measured: c.widths.size, widened: w };
}
