/**
 * Far ends of bridges and tunnels.
 *
 * A chunk builds its roads from its own tile plus ROAD_CONTEXT metres of the neighbouring tiles, so
 * it only knows the ends (abutments, portals) of a bridge / tunnel that lie in that box. Deck and
 * floor heights are interpolated between those ends (network.ts chains()), so a structure longer
 * than the box would get a different profile in every chunk it passes through.
 *
 * traceChainHints() runs before a chunk's road build (async: it may load further vector tiles and
 * DEM tiles). It follows every bridge / tunnel of the chunk's context across tile borders until it
 * ends (capped), and returns plain data for the build:
 *   - `fixed`: points with a fixed height — the real ends (anchors, height estimated exactly as the
 *     chunk containing the end computes it: the smoothed DEM at the node, for a tunnel portal the
 *     lowest point of the approach road within 12 m) and clearance pins (tunnels kept under terrain
 *     and water, long bridges kept clear above water; computed on the whole structure);
 *   - `ends`: every point where a structure leaves the context box, with the graph distance to each
 *     fixed point reachable from there without passing another one.
 * Heights and pins depend only on the structure (cached per session), so every chunk computes the
 * same profile for the same point. The build uses the hint heights for all anchors it matches.
 */
import type { Bounds2, GeoFrame } from '../../core/geo';
import type { RoadFeature, VectorChunk } from '../../core/types';
import type { ElevationSource } from '../../data/elevation';
import { styleFor } from './classes';
import { HeightField, ROAD_SIGMA_PX } from './heightField';
import { ROAD_CONTEXT } from './stitch';

export interface ChainFixed {
  x: number;
  z: number;
  h: number;
  /** a clearance pin on the structure (else an anchor: a real end at an ordinary road) */
  pin: boolean;
}

export interface ChainEnd {
  /** where the structure crosses the context box (a clip node of the chunk's network) */
  x: number;
  z: number;
  /** fixed point index → graph distance (m) */
  links: { k: number; d: number }[];
}

export interface ChainHints {
  fixed: ChainFixed[];
  ends: ChainEnd[];
  /** diagnostics */
  stats?: { tiles: number; extraTiles: number; components: number; capped: number; ms: number };
}

export type TileLoader = (tx: number, ty: number) => Promise<VectorChunk | null>;

/** tiles loaded beyond the 3×3 for one chunk, and the longest structure followed (m) */
export const TRACE_MAX_TILES = 48;
export const TRACE_MAX_LEN = 45000;
/** cut points of two tiles on their shared border closer than this are one point (m; the tiles' geometry differs slightly, see stitch.ts PAIR) */
const WELD = 1.0;
/** a dangling end of a bridge / tunnel this close to another one of the same kind continues it (split ways) */
export const CHAIN_JOIN = 6;
/** tunnels: rock / soil above the tube roof, bed of water assumed this far below its surface, max grade */
const TUNNEL_COVER = 1.5;
const TUBE = 4.9; // = spatial.ts TUBE_H
const WATER_BED = 8;
const TUNNEL_G = 0.08;
/** bridges over water: clearance over the drawn water level = min(45, 1.5 + Lw² / 8000) for Lw m over water
 *  (a 40 m river bridge 1.7 m, Westminster ~ 230 m: 8 m, a 500 m harbour span 33 m), from this much water on; max grade */
const BRIDGE_MIN_WATER = 8;
const clearanceOver = (lw: number) => Math.min(45, 1.5 + (lw * lw) / 8000);
const BRIDGE_G = 0.05;
/** profile sample spacing and the minimum deviation that makes a pin (m) */
const SAMPLE = 10;
const PIN_EPS = 0.3;

type CType = 'bridge' | 'tunnel';

/** structure type of a feature as the network sees it (null: ordinary road; undefined: not built at all) */
function featType(f: RoadFeature): CType | 'pier' | null | undefined {
  const st = styleFor(f);
  if (!st) return undefined;
  if (st.kind === 'pier') return 'pier';
  if (f.brunnel === 'tunnel') return st.kind === 'path' ? undefined : 'tunnel'; // foot / cycle tunnels are not built
  if (f.brunnel === 'bridge') return 'bridge';
  return null;
}

interface PVert {
  x: number;
  z: number;
  /** cut by the tile border (continues in the neighbour tile) */
  border: boolean;
  key: string;
  isEnd: boolean;
}

interface Piece {
  type: CType;
  verts: PVert[];
}

interface WaterPoly {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  rings: Float32Array[];
}

interface Touch {
  /** structure types of all features with a vertex here, null = ordinary road */
  types: (CType | 'pier' | null)[];
  /** incidence count (end 1, interior 2) */
  count: number;
}

class TileData {
  readonly pieces: Piece[] = [];
  readonly water: WaterPoly[] = [];
  /** chain vertex key → features meeting there */
  readonly touch = new Map<string, Touch>();
  private approachIdx: Map<string, [number, number][]> | null = null;
  private readonly plain: RoadFeature[] = [];

  constructor(readonly vc: VectorChunk) {
    const b = vc.bounds;
    const keys = new Set<string>();
    for (const f of vc.roads) {
      const t = featType(f);
      if (t === null) this.plain.push(f);
      if (t !== 'bridge' && t !== 'tunnel') continue;
      const p = f.points;
      const m = p.length / 2;
      if (m < 2) continue;
      for (let i = 0; i < m; i++) keys.add(p[2 * i] + ',' + p[2 * i + 1]);
      // clip to the tile proper (every tile owns the part inside its bounds)
      let cur: PVert[] | null = null;
      const inside = (x: number, z: number) => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
      const flush = () => {
        if (cur && cur.length >= 2) this.pieces.push({ type: t, verts: cur });
        cur = null;
      };
      for (let i = 0; i + 1 < m; i++) {
        const ax = p[2 * i], az = p[2 * i + 1], bx = p[2 * i + 2], bz = p[2 * i + 3];
        const c = clipSeg(ax, az, bx, bz, b);
        if (!c) {
          flush();
          continue;
        }
        const [t0, t1] = c;
        const x0 = ax + (bx - ax) * t0, z0 = az + (bz - az) * t0, x1 = ax + (bx - ax) * t1, z1 = az + (bz - az) * t1;
        if (t1 - t0 < 1e-9 && cur === null) continue;
        if (!cur) {
          const real = t0 === 0 && inside(ax, az);
          cur = [{ x: x0, z: z0, border: !real, key: real ? ax + ',' + az : '', isEnd: real && i === 0 }];
        }
        const real1 = t1 === 1 && inside(bx, bz);
        cur.push({ x: x1, z: z1, border: !real1, key: real1 ? bx + ',' + bz : '', isEnd: real1 && i + 1 === m - 1 });
        if (!real1) flush();
      }
      flush();
    }
    // what meets at the structures' vertices (all built features of the tile)
    for (const f of vc.roads) {
      const t = featType(f);
      if (t === undefined) continue;
      const p = f.points;
      const m = p.length / 2;
      for (let i = 0; i < m; i++) {
        const k = p[2 * i] + ',' + p[2 * i + 1];
        if (!keys.has(k)) continue;
        let tc = this.touch.get(k);
        if (!tc) this.touch.set(k, (tc = { types: [], count: 0 }));
        tc.types.push(t);
        tc.count += i === 0 || i === m - 1 ? 1 : 2;
      }
    }
    for (const a of vc.water) {
      if (a.cls === 'swimming_pool') continue;
      for (const rings of a.polygons) {
        const r0 = rings[0];
        if (!r0 || r0.length < 6) continue;
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (let i = 0; i < r0.length; i += 2) {
          minX = Math.min(minX, r0[i]); maxX = Math.max(maxX, r0[i]);
          minZ = Math.min(minZ, r0[i + 1]); maxZ = Math.max(maxZ, r0[i + 1]);
        }
        this.water.push({ minX, minZ, maxX, maxZ, rings });
      }
    }
  }

  isWater(x: number, z: number): boolean {
    for (const w of this.water) {
      if (x < w.minX || x > w.maxX || z < w.minZ || z > w.maxZ) continue;
      let inside = false;
      for (const r of w.rings) {
        const n = r.length / 2;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const xi = r[2 * i], zi = r[2 * i + 1], xj = r[2 * j], zj = r[2 * j + 1];
          if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
        }
      }
      if (inside) return true;
    }
    return false;
  }

  /**
   * Points on the ordinary roads leaving vertex `key`, 2..12 m out (as network.ts portalH reads the
   * approach profile); continues through a vertex where exactly one other ordinary road goes on.
   */
  approach(key: string): [number, number][] {
    if (!this.approachIdx) {
      const idx = (this.approachIdx = new Map());
      this.plain.forEach((f, fi) => {
        const p = f.points;
        for (let i = 0; i < p.length; i += 2) {
          const k = p[i] + ',' + p[i + 1];
          let l = idx.get(k);
          if (!l) idx.set(k, (l = []));
          l.push([fi, i / 2]);
        }
      });
    }
    const idx = this.approachIdx!;
    const out: [number, number][] = [];
    const walk = (fi: number, vi: number, dir: number, d0: number, depth: number) => {
      const p = this.plain[fi].points;
      const m = p.length / 2;
      let d = d0;
      let next = d0 === 0 ? 2 : Math.ceil(d0 / 2) * 2;
      let i = vi;
      while (next <= 12) {
        const j = i + dir;
        if (j < 0 || j >= m) {
          // end of this feature: continue if exactly one other plain road goes on from here
          const k = p[2 * i] + ',' + p[2 * i + 1];
          const l = (idx.get(k) ?? []).filter(([g]) => g !== fi);
          if (l.length === 1 && depth < 4) {
            const [g, gv] = l[0];
            const gm = this.plain[g].points.length / 2;
            if (gv === 0) walk(g, 0, 1, d, depth + 1);
            else if (gv === gm - 1) walk(g, gv, -1, d, depth + 1);
          }
          return;
        }
        const ax = p[2 * i], az = p[2 * i + 1], bx = p[2 * j], bz = p[2 * j + 1];
        const L = Math.hypot(bx - ax, bz - az);
        while (next <= 12 && next <= d + L) {
          const t = L > 0 ? (next - d) / L : 0;
          out.push([ax + (bx - ax) * t, az + (bz - az) * t]);
          next += 2;
        }
        d += L;
        i = j;
      }
    };
    for (const [fi, vi] of idx.get(key) ?? []) {
      walk(fi, vi, 1, 0, 0);
      walk(fi, vi, -1, 0, 0);
    }
    return out;
  }
}

/** parameter range [t0, t1] of segment a→b inside the box, or null */
function clipSeg(ax: number, az: number, bx: number, bz: number, b: Bounds2): [number, number] | null {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dz = bz - az;
  const ps = [-dx, dx, -dz, dz];
  const qs = [ax - b.minX, b.maxX - ax, az - b.minZ, b.maxZ - az];
  for (let k = 0; k < 4; k++) {
    const p = ps[k], q = qs[k];
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
    else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return t0 <= t1 ? [t0, t1] : null;
}

// ───────────────────────────── graph ─────────────────────────────

class Graph {
  x: number[] = [];
  z: number[] = [];
  /** node is an anchor (real end of a structure at an ordinary road / other structure / open end of a bridge) */
  anchor: boolean[] = [];
  /** node touches a tunnel (anchor height = portal rule) */
  tunnel: boolean[] = [];
  border: boolean[] = [];
  dangling: boolean[] = [];
  type: CType[] = [];
  /** the tile + vertex key of a real vertex ('' for border points) */
  tile: (TileData | null)[] = [];
  key: string[] = [];
  adj: number[][] = [];
  ea: number[] = [];
  eb: number[] = [];
  elen: number[] = [];
  etype: CType[] = [];
  private cells = new Map<string, number[]>();

  private exact = new Map<string, number>();

  /** a real vertex (exact position) or a border cut point (welded to the nearest cut point of the same kind within WELD) */
  node(x: number, z: number, type: CType, border: boolean): number {
    const ek = x + ',' + z;
    if (!border) {
      const id = this.exact.get(ek);
      if (id !== undefined) return id;
    } else {
      const cx = Math.floor(x), cz = Math.floor(z);
      let best = -1, bd = WELD;
      for (let i = -1; i <= 1; i++)
        for (let j = -1; j <= 1; j++) {
          const l = this.cells.get(cx + i + ',' + (cz + j));
          if (l)
            for (const id of l) {
              if (!this.border[id] || this.type[id] !== type) continue;
              const d = Math.hypot(this.x[id] - x, this.z[id] - z);
              if (d <= bd) { bd = d; best = id; }
            }
        }
      if (best >= 0) return best;
    }
    const id = this.x.length;
    if (!border) this.exact.set(ek, id);
    this.x.push(x); this.z.push(z);
    this.anchor.push(false); this.tunnel.push(false); this.border.push(border); this.dangling.push(false);
    this.type.push(type); this.tile.push(null); this.key.push(''); this.adj.push([]);
    const k = Math.floor(x) + ',' + Math.floor(z);
    const l = this.cells.get(k);
    if (l) l.push(id); else this.cells.set(k, [id]);
    return id;
  }

  edge(a: number, b: number, len: number, type: CType): number {
    const id = this.ea.length;
    this.ea.push(a); this.eb.push(b); this.elen.push(len); this.etype.push(type);
    this.adj[a].push(id);
    this.adj[b].push(id);
    return id;
  }

  other(e: number, n: number): number {
    return this.ea[e] === n ? this.eb[e] : this.ea[e];
  }

  near(x: number, z: number, r: number, fn: (id: number) => void): void {
    const c0x = Math.floor(x - r), c1x = Math.floor(x + r), c0z = Math.floor(z - r), c1z = Math.floor(z + r);
    for (let cz = c0z; cz <= c1z; cz++)
      for (let cx = c0x; cx <= c1x; cx++) {
        const l = this.cells.get(cx + ',' + cz);
        if (l) for (const id of l) fn(id);
      }
  }

  /** split edge e at parameter t (from ea), returns the new node */
  split(e: number, t: number): number {
    const a = this.ea[e], b = this.eb[e];
    const x = this.x[a] + (this.x[b] - this.x[a]) * t, z = this.z[a] + (this.z[b] - this.z[a]) * t;
    const id = this.x.length;
    this.x.push(x); this.z.push(z);
    this.anchor.push(false); this.tunnel.push(false); this.border.push(false); this.dangling.push(false);
    this.type.push(this.etype[e]); this.tile.push(null); this.key.push(''); this.adj.push([]);
    const L = this.elen[e];
    this.eb[e] = id;
    this.elen[e] = L * t;
    this.adj[id].push(e);
    const e2 = this.ea.length;
    this.ea.push(id); this.eb.push(b); this.elen.push(L * (1 - t)); this.etype.push(this.etype[e]);
    this.adj[id].push(e2);
    const ab = this.adj[b];
    ab[ab.indexOf(e)] = e2;
    return id;
  }
}

function buildGraph(tiles: TileData[]): Graph {
  const g = new Graph();
  // vertices that are nodes of the road network too (way ends, shared vertices): the only join targets,
  // as in RoadNet.chainJoins (a mere interior vertex of another way is no node there)
  const junc: boolean[] = [];
  for (const t of tiles)
    for (const pc of t.pieces) {
      let prev = -1;
      for (const v of pc.verts) {
        const id = g.node(v.x, v.z, pc.type, v.border);
        if (v.isEnd) junc[id] = true;
        if (!v.border) {
          g.border[id] = false;
          g.tile[id] = t;
          g.key[id] = v.key;
          const tc = t.touch.get(v.key);
          if (tc) {
            if (tc.types.some((ty) => ty !== pc.type)) g.anchor[id] = true;
            if (tc.types.includes('tunnel')) g.tunnel[id] = true;
            if (v.isEnd && tc.count === 1) g.dangling[id] = true;
            if (tc.types.length >= 2 || tc.count >= 3) junc[id] = true;
          }
        }
        if (prev >= 0 && prev !== id) {
          const L = Math.hypot(g.x[id] - g.x[prev], g.z[id] - g.z[prev]);
          g.edge(prev, id, L, pc.type);
        }
        prev = id;
      }
    }
  // split ways: a dangling end close to another node of the same kind of structure continues it
  const n = g.x.length;
  const joined = new Uint8Array(n);
  for (let id = 0; id < n; id++) {
    if (!g.dangling[id] || joined[id]) continue;
    let best = -1, bd = CHAIN_JOIN;
    // (not a node of its own way within the join distance: walk its own chain a little)
    const own = new Set<number>([id]);
    let cur = id, prevE = -1;
    for (let s = 0, k = 0; k < 64 && s < CHAIN_JOIN * 2; k++) {
      const e = g.adj[cur].find((q) => q !== prevE);
      if (e === undefined) break;
      s += g.elen[e];
      cur = g.other(e, cur);
      prevE = e;
      own.add(cur);
      if (g.adj[cur].length !== 2) break;
    }
    g.near(g.x[id], g.z[id], CHAIN_JOIN, (o) => {
      if (own.has(o) || !junc[o] || g.border[o] || g.type[o] !== g.type[id] || g.anchor[o] && !g.dangling[o]) return;
      const d = Math.hypot(g.x[o] - g.x[id], g.z[o] - g.z[id]);
      if (d < bd || (d === bd && o < best)) { bd = d; best = o; }
    });
    if (best < 0) continue;
    g.edge(id, best, bd, g.type[id]);
    joined[id] = 1;
    if (g.dangling[best]) joined[best] = 1;
  }
  for (let id = 0; id < n; id++) {
    // a bridge's open end is an abutment; a tunnel's dangling end is no portal; joined ends are neither
    if (g.dangling[id] && !joined[id] && g.type[id] === 'bridge') g.anchor[id] = true;
    if (joined[id]) g.dangling[id] = false;
  }
  return g;
}

// ───────────────────────────── tracer ─────────────────────────────

interface Session {
  tiles: Map<string, TileData | null>;
  heights: Map<string, number>;
  pins: Map<string, ChainFixed[]>;
}

const sessions = new WeakMap<ElevationSource, Session>();

function session(es: ElevationSource): Session {
  let s = sessions.get(es);
  if (!s || s.tiles.size > 400) {
    s = { tiles: new Map(), heights: new Map(), pins: new Map() };
    sessions.set(es, s);
  }
  return s;
}

/**
 * The hints for chunk `vc` (see the file header). `neighbours`: the 8 tiles around it (already
 * loaded); `load` fetches further vector tiles. Never throws for missing data: structures whose far
 * parts cannot be loaded just get the ends that were found.
 */
export async function traceChainHints(
  vc: VectorChunk,
  neighbours: VectorChunk[],
  es: ElevationSource,
  load: TileLoader,
): Promise<ChainHints> {
  const t0 = performance.now();
  // (runs on the main thread while the game is driven: give a frame back every few ms)
  let tSlice = performance.now();
  const breathe = async () => {
    if (performance.now() - tSlice < 6) return;
    await new Promise((r) => setTimeout(r, 0));
    tSlice = performance.now();
  };
  const S = session(es);
  const Z = vc.z;
  const frame: GeoFrame = es.frame;
  const tkey = (tx: number, ty: number) => tx + '/' + ty;
  const tileOf = (c: VectorChunk): TileData => {
    const k = tkey(c.tx, c.ty);
    let t = S.tiles.get(k);
    if (!t) S.tiles.set(k, (t = new TileData(c)));
    return t;
  };
  const used = new Map<string, TileData | null>();
  for (const c of [vc, ...neighbours]) used.set(tkey(c.tx, c.ty), tileOf(c));
  const kb = vc.bounds, C = ROAD_CONTEXT;
  const keep: Bounds2 = { minX: kb.minX - C, minZ: kb.minZ - C, maxX: kb.maxX + C, maxZ: kb.maxZ + C };
  const fixedOut: ChainFixed[] = [];
  const endsOut: ChainEnd[] = [];
  let extra = 0, capped = 0;

  let g!: Graph;
  let comps: { edges: number[]; nodes: number[]; len: number }[] = [];
  for (let round = 0; round < 64; round++) {
    const tl = [...used.values()].filter((t): t is TileData => !!t);
    tl.sort((a, b) => a.vc.ty - b.vc.ty || a.vc.tx - b.vc.tx);
    await breathe();
    g = buildGraph(tl);
    // seeds: structure edges inside the context box
    const ecomp = new Int32Array(g.ea.length).fill(-1);
    comps = [];
    for (let e = 0; e < g.ea.length; e++) {
      if (ecomp[e] >= 0) continue;
      const a = g.ea[e], b = g.eb[e];
      if (!clipSeg(g.x[a], g.z[a], g.x[b], g.z[b], keep)) continue;
      // flood fill, not expanding through anchors
      const comp = { edges: [] as number[], nodes: [] as number[], len: 0 };
      const ci = comps.length;
      const seenN = new Set<number>();
      const stack = [e];
      ecomp[e] = ci;
      while (stack.length) {
        const q = stack.pop()!;
        comp.edges.push(q);
        comp.len += g.elen[q];
        for (const nd of [g.ea[q], g.eb[q]]) {
          if (!seenN.has(nd)) { seenN.add(nd); comp.nodes.push(nd); }
          if (g.anchor[nd]) continue;
          for (const q2 of g.adj[nd]) if (ecomp[q2] < 0) { ecomp[q2] = ci; stack.push(q2); }
        }
      }
      comps.push(comp);
    }
    // open ends: border points without a continuation, in a tile not loaded yet
    const need = new Set<string>();
    for (const c of comps) {
      if (c.len > TRACE_MAX_LEN) continue;
      for (const nd of c.nodes) {
        if (!g.border[nd] || g.adj[nd].length !== 1) continue;
        for (const [ox, oz] of [[0.5, 0.5], [-0.5, 0.5], [0.5, -0.5], [-0.5, -0.5]]) {
          const t = frame.tileAt(g.x[nd] + ox, g.z[nd] + oz, Z);
          const k = tkey(t.x, t.y);
          if (!used.has(k)) need.add(k);
        }
      }
    }
    if (!need.size) break;
    if (extra >= TRACE_MAX_TILES) { capped++; break; }
    const list = [...need].sort().slice(0, TRACE_MAX_TILES - extra);
    extra += list.length;
    const got = await Promise.all(
      list.map(async (k) => {
        if (S.tiles.has(k)) return S.tiles.get(k)!;
        const [tx, ty] = k.split('/').map(Number);
        let c: VectorChunk | null = null;
        try { c = await load(tx, ty); } catch { c = null; }
        const t = c ? new TileData(c) : null;
        S.tiles.set(k, t);
        return t;
      }),
    );
    list.forEach((k, i) => used.set(k, got[i]));
  }

  // ── fixed heights: anchors (smoothed DEM at the node; tunnel portals: lowest approach point) ──
  const hKey = (nd: number) => (g.tile[nd] ? tkey(g.tile[nd]!.vc.tx, g.tile[nd]!.vc.ty) : '') + '|' + g.key[nd];
  const fixIdx = new Map<number, number>();
  const anchorJobs: Promise<void>[] = [];
  for (const c of comps)
    for (const nd of c.nodes) {
      if (!g.anchor[nd] || fixIdx.has(nd)) continue;
      fixIdx.set(nd, fixedOut.length);
      const f: ChainFixed = { x: g.x[nd], z: g.z[nd], h: NaN, pin: false };
      fixedOut.push(f);
      const hk = hKey(nd);
      const have = S.heights.get(hk);
      if (have !== undefined) { f.h = have; continue; }
      anchorJobs.push(
        (async () => {
          const x = f.x, z = f.z;
          await es.ensureArea(x - 60, z - 60, x + 60, z + 60);
          await breathe();
          const hf = new HeightField(es, x - 40, z - 40, x + 40, z + 40, ROAD_SIGMA_PX);
          let h = hf.at(x, z);
          if (g.tunnel[nd] && g.tile[nd]) for (const [px, pz] of g.tile[nd]!.approach(g.key[nd])) h = Math.min(h, hf.at(px, pz));
          f.h = h;
          S.heights.set(hk, h);
        })(),
      );
    }
  await Promise.all(anchorJobs);
  // (anchors without DEM: drop them, the build falls back as without hints)
  for (const [nd, k] of fixIdx) if (!(fixedOut[k].h === fixedOut[k].h)) { fixIdx.delete(nd); fixedOut[k].h = NaN; }

  // ── clearance pins on simple spans between two anchors ──
  const ownerOf = (x: number, z: number): TileData | null => {
    const t = frame.tileAt(x, z, Z);
    return used.get(tkey(t.x, t.y)) ?? null;
  };
  const isWater = (x: number, z: number) => ownerOf(x, z)?.isWater(x, z) ?? false;
  const pinsAt: { x: number; z: number; h: number; edges: number[] }[] = [];
  for (const c of comps)
    for (const nd of c.nodes) {
      if (!fixIdx.has(nd)) continue;
      await breathe();
      for (const e0 of g.adj[nd]) {
        // walk the span
        const seq: number[] = [nd];
        const es0: number[] = [];
        let cur = nd, e = e0, ok = true;
        const type = g.etype[e0];
        for (let guard = 0; guard < 100000; guard++) {
          if (g.etype[e] !== type) { ok = false; break; }
          es0.push(e);
          cur = g.other(e, cur);
          seq.push(cur);
          if (fixIdx.has(cur) || g.adj[cur].length !== 2) break;
          e = g.adj[cur][0] === e ? g.adj[cur][1] : g.adj[cur][0];
        }
        const end = seq[seq.length - 1];
        if (!ok || !fixIdx.has(end) || end === nd || hKey(end) < hKey(nd)) continue;
        const pk = type + '|' + hKey(nd) + '|' + hKey(end) + '|' + seq.length;
        let pins = S.pins.get(pk);
        if (!pins) {
          pins = await spanPins(seq, es0, type, fixedOut[fixIdx.get(nd)!].h, fixedOut[fixIdx.get(end)!].h);
          S.pins.set(pk, pins);
        }
        for (const p of pins) pinsAt.push({ ...p, edges: es0 });
      }
    }

  async function spanPins(seq: number[], edges: number[], type: CType, hA: number, hB: number): Promise<ChainFixed[]> {
    // samples every ≤ SAMPLE m
    const sx: number[] = [], sz: number[] = [], ss: number[] = [];
    let s0 = 0;
    for (let i = 0; i < edges.length; i++) {
      const a = seq[i], b = seq[i + 1], L = g.elen[edges[i]];
      const n = Math.max(1, Math.ceil(L / SAMPLE));
      for (let k = i === 0 ? 0 : 1; k <= n; k++) {
        sx.push(g.x[a] + ((g.x[b] - g.x[a]) * k) / n);
        sz.push(g.z[a] + ((g.z[b] - g.z[a]) * k) / n);
        ss.push(s0 + (L * k) / n);
      }
      s0 += L;
    }
    const L = s0, n = ss.length;
    if (L < 2 * SAMPLE) return [];
    const wet = ss.map((_, i) => isWater(sx[i], sz[i]));
    if (type === 'bridge') {
      let Lw = 0;
      for (let i = 1; i < n; i++) if (wet[i] && wet[i - 1]) Lw += ss[i] - ss[i - 1];
      if (Lw < BRIDGE_MIN_WATER) return [];
      await ensureDem(sx.filter((_, i) => wet[i]), sz.filter((_, i) => wet[i]), 20);
      // the level the water is drawn at (scenery/water.ts: the DEM eroded over ±16 m of water, smoothed):
      // the highest such level under the bridge
      let ws = -Infinity;
      for (let i = 0; i < n; i++) if (wet[i]) ws = Math.max(ws, waterLevel(sx[i], sz[i]));
      if (!(ws > -Infinity)) return [];
      // the width of the water crossed: per wet sample the shorter of the wet run along the bridge and
      // the water's extent across it (a viaduct running along a river spans only the river's width)
      let W = 0;
      for (let i = 0; i < n; ) {
        if (!wet[i]) { i++; continue; }
        let j = i;
        while (j + 1 < n && wet[j + 1]) j++;
        const run = ss[j] - ss[i] + SAMPLE;
        for (let k = i; k <= j; k += 3) {
          const a = Math.max(0, k - 1), c = Math.min(n - 1, k + 1);
          let tx = sx[c] - sx[a], tz = sz[c] - sz[a];
          const tl = Math.hypot(tx, tz) || 1;
          tx /= tl; tz /= tl;
          let across = 0;
          for (const sd of [-1, 1])
            for (let d = 10; d <= 600 && across < run && isWater(sx[k] - tz * d * sd, sz[k] + tx * d * sd); d += 10) across += 10;
          W = Math.max(W, Math.min(run, across + 10));
        }
        i = j + 1;
      }
      const clr = clearanceOver(W);
      const pts: [number, number][] = [];
      let any = false;
      for (let i = 0; i < n; i++) {
        const s = ss[i], lin = hA + ((hB - hA) * s) / L;
        let fl = wet[i] ? ws + clr : -Infinity;
        fl = Math.min(fl, hA + BRIDGE_G * s, hB + BRIDGE_G * (L - s));
        if (fl > lin + PIN_EPS) any = true;
        pts.push([s, Math.max(lin, fl)]);
      }
      if (!any) return [];
      return hullPins(pts, sx, sz, ss, true);
    }
    await ensureDem(sx, sz, 20);
    const pts: [number, number][] = [];
    let any = false;
    for (let i = 0; i < n; i++) {
      const s = ss[i], lin = hA + ((hB - hA) * s) / L;
      const t = es.sampleSmooth(sx[i], sz[i]);
      let cap = t === t ? t - Math.min(TUBE + TUNNEL_COVER, 0.3 * Math.min(s, L - s)) : Infinity;
      if (wet[i]) {
        const ws = waterLevel(sx[i], sz[i]);
        cap = Math.min(cap, (ws > -Infinity ? ws : 0) - WATER_BED - TUBE);
      }
      cap = Math.max(cap, hA - TUNNEL_G * s, hB - TUNNEL_G * (L - s));
      if (cap < lin - PIN_EPS) any = true;
      pts.push([s, Math.min(lin, cap)]);
    }
    if (!any) return [];
    return hullPins(pts, sx, sz, ss, false);
  }

  /** approximation of the drawn water level at a wet point: min of the DEM over the wet points of ±16 m (8 m grid) */
  function waterLevel(x: number, z: number): number {
    let m = Infinity;
    for (let j = -2; j <= 2; j++)
      for (let i = -2; i <= 2; i++) {
        const px = x + i * 8, pz = z + j * 8;
        if ((i || j) && !isWater(px, pz)) continue;
        const r = es.sampleRaw(px, pz);
        if (r === r && r < m) m = r;
      }
    return m === Infinity ? -Infinity : m;
  }

  async function ensureDem(xs: number[], zs: number[], r: number): Promise<void> {
    const need = new Map<string, [number, number]>();
    for (let i = 0; i < xs.length; i++)
      for (const [ox, oz] of [[-r, -r], [r, -r], [-r, r], [r, r]]) {
        const t = frame.tileAt(xs[i] + ox, zs[i] + oz, es.zoom);
        need.set(t.x + '/' + t.y, [t.x, t.y]);
      }
    await Promise.all([...need.values()].map(([x, y]) => es.ensureTile(x, y)));
  }

  // insert the pins into the graph (split edges) so distances run through them
  for (const p of pinsAt) {
    let be = -1, bt = 0, bd = 1;
    for (const e of p.edges) {
      const a = g.ea[e], b = g.eb[e];
      const dx = g.x[b] - g.x[a], dz = g.z[b] - g.z[a], L2 = dx * dx + dz * dz;
      if (L2 === 0) continue;
      let t = ((p.x - g.x[a]) * dx + (p.z - g.z[a]) * dz) / L2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = Math.hypot(g.x[a] + dx * t - p.x, g.z[a] + dz * t - p.z);
      if (d < bd) { bd = d; be = e; bt = t; }
    }
    if (be < 0) continue;
    const L = g.elen[be];
    let nd: number;
    if (bt * L < 0.05) nd = g.ea[be];
    else if ((1 - bt) * L < 0.05) nd = g.eb[be];
    else {
      nd = g.split(be, bt);
      p.edges.push(g.ea.length - 1); // (the span's edge list is shared by its pins)
      for (const c of comps) if (c.edges.includes(be)) { c.edges.push(g.ea.length - 1); c.nodes.push(nd); break; }
    }
    if (fixIdx.has(nd)) continue;
    fixIdx.set(nd, fixedOut.length);
    fixedOut.push({ x: g.x[nd], z: g.z[nd], h: p.h, pin: true });
  }

  // ── where the structures leave the context box: distances to the fixed points ──
  for (const c of comps) {
    await breathe();
    for (const e of c.edges) {
      const a = g.ea[e], b = g.eb[e];
      const ax = g.x[a], az = g.z[a], bx = g.x[b], bz = g.z[b];
      const dx = bx - ax, dz = bz - az;
      const ts: number[] = [];
      for (const [L, isX] of [[keep.minX, true], [keep.maxX, true], [keep.minZ, false], [keep.maxZ, false]] as const) {
        const den = isX ? dx : dz;
        if (Math.abs(den) < 1e-12) continue;
        const t = ((isX ? L - ax : L - az)) / den;
        if (t < 0 || t > 1) continue;
        const ox = ax + dx * t, oz = az + dz * t;
        const e2 = 1e-6;
        if (isX ? oz < keep.minZ - e2 || oz > keep.maxZ + e2 : ox < keep.minX - e2 || ox > keep.maxX + e2) continue;
        ts.push(t);
      }
      for (const t of ts) {
        const links = dijkstra(a, b, t * g.elen[e], (1 - t) * g.elen[e]);
        if (links.length) endsOut.push({ x: ax + dx * t, z: az + dz * t, links });
      }
    }
  }

  function dijkstra(a: number, b: number, da: number, db: number): { k: number; d: number }[] {
    const dist = new Map<number, number>([[a, da]]);
    if (db < (dist.get(b) ?? Infinity)) dist.set(b, db);
    const heap: [number, number][] = [];
    const push = (d: number, nd: number) => {
      heap.push([d, nd]);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };
    const pop = (): [number, number] => {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]];
          i = m;
        }
      }
      return top;
    };
    for (const [nd, d] of dist) push(d, nd);
    const done = new Set<number>();
    const out: { k: number; d: number }[] = [];
    while (heap.length) {
      const [d, u] = pop();
      if (done.has(u) || d > dist.get(u)!) continue;
      done.add(u);
      const k = fixIdx.get(u);
      if (k !== undefined) {
        out.push({ k, d });
        continue; // not through another fixed point
      }
      for (const e of g.adj[u]) {
        const v = g.other(e, u);
        const nd = d + g.elen[e];
        if (nd < (dist.get(v) ?? Infinity)) {
          dist.set(v, nd);
          push(nd, v);
        }
      }
    }
    return out.sort((p, q) => p.k - q.k);
  }

  return {
    fixed: fixedOut,
    ends: endsOut,
    stats: { tiles: used.size, extraTiles: extra, components: comps.length, capped, ms: performance.now() - t0 },
  };

  function hullPins(pts: [number, number][], sx: number[], sz: number[], ss: number[], upper: boolean): ChainFixed[] {
    // lower (tunnels) / upper (bridges) convex hull from the first to the last point: the taut profile
    const h: number[] = [];
    const cross = (o: number, a: number, b: number) =>
      (pts[a][0] - pts[o][0]) * (pts[b][1] - pts[o][1]) - (pts[a][1] - pts[o][1]) * (pts[b][0] - pts[o][0]);
    for (let i = 0; i < pts.length; i++) {
      while (h.length >= 2 && (upper ? cross(h[h.length - 2], h[h.length - 1], i) >= 0 : cross(h[h.length - 2], h[h.length - 1], i) <= 0)) h.pop();
      h.push(i);
    }
    const out: ChainFixed[] = [];
    const L = ss[ss.length - 1], h0 = pts[0][1], h1 = pts[pts.length - 1][1];
    for (let k = 1; k + 1 < h.length; k++) {
      const i = h[k];
      const lin = h0 + ((h1 - h0) * ss[i]) / L;
      if (Math.abs(pts[i][1] - lin) < PIN_EPS) continue;
      out.push({ x: sx[i], z: sz[i], h: pts[i][1], pin: true });
    }
    return out;
  }
}
