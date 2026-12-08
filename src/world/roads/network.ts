/**
 * Road network preprocessing for one chunk:
 *   features → ways → split at shared vertices → edges (merged through
 *   degree-2 nodes) → rounded + resampled centrelines → height profile
 *   (smoothed DEM, bridge/tunnel/pier chains, junction blends).
 *
 * Everything that influences heights is a function of position / local
 * geometry only, so the same road built by two neighbouring chunks (which
 * both see it inside their ~26 m buffer) gets the same heights.
 */
import type { Bounds2 } from '../../core/geo';
import type { Brunnel, Quality, RoadFeature, VectorChunk } from '../../core/types';
import type { ElevationSource } from '../../data/elevation';
import { styleFor, type RoadStyle } from './classes';
import { Grid } from './grid';
import type { StitchedRoad } from './stitch';
import type { HeightField } from './heightField';
import { drain, type Work } from './slice';
import { CHAIN_JOIN, type ChainHints } from './chainTrace';

export type ChainType = 'bridge' | 'tunnel' | 'pier' | null;

export interface Blend {
  /** along-distance from the node at which the branch leaves the master road's footprint */
  dExit: number;
  /** height offset applied to the branch near the node (faded out over `fade`) */
  delta: number;
  fade: number;
  /** fade length of the master-surface weight beyond dExit */
  wf: number;
  /** along-distance beyond which the blend has no effect */
  reach: number;
  /** global segment ids of the master road near the node */
  master: Int32Array;
  /** baked into the branch profile (bakeBlends): the master weight only carries the master's
   *  lateral surface offset from the branch centreline (the centreline is the profile itself) */
  lat?: boolean;
  /** with `lat`: the master surface gradient (dh/dx, dh/dz) at the node */
  gx?: number;
  gz?: number;
}

export interface Edge {
  id: number;
  style: RoadStyle;
  brunnel: Brunnel;
  chain: ChainType;
  oneway: 0 | 1;
  name: string;
  layer: number;
  pts: number[];
  n0: number;
  n1: number;
  // samples
  n: number;
  x: Float64Array;
  z: Float64Array;
  s: Float64Array;
  h: Float64Array;
  border: Uint8Array;
  inside: Uint8Array;
  len: number;
  /** first global segment id; segments seg0 .. seg0+n-2 */
  seg0: number;
  b0: Blend | null;
  b1: Blend | null;
  trim0: number;
  trim1: number;
  /** colour multiplier (slight per-street variation) */
  tint: number;
  /** per-sample flag: ribbon overlaps a higher-priority ribbon here */
  sink: Uint8Array | null;
  /** not built at all (e.g. deep pedestrian tunnels) */
  hidden?: boolean;
  /** edge end (edgeId*2+end) continuing straight on at the start / end node, or -1: rows there share a mitred tangent */
  p0: number;
  p1: number;
  /** OSM metadata of the source way (graph export) */
  sub: string;
  ramp: boolean;
  /** built from a closed one-way ring (roundabout) */
  ring: boolean;
  /** edge end continuing this one through the node (straight pair or master pair), or -1: the round cap follows its grade */
  c0: number;
  c1: number;
  /** profile grade (dh/ds) at the start / end, used to continue the profile over round caps */
  g0: number;
  g1: number;
  /** terrain cross-slope (dh per metre to the left of travel) per sample, at-grade edges */
  cs: Float64Array | null;
  /** cross-section tilt per sample (steep paths / tracks follow the terrain), or null = flat */
  tilt: Float64Array | null;
  /** an end held on a more important surface by the contact pass: that surface's rank (else -1) */
  pin0: number;
  pin1: number;
  /** position-based identity (the same in every chunk that sees the edge), for deterministic tie-breaks */
  gk1: number;
  gk2: number;
}

/** deterministic order of two edges independent of their ids (which differ between chunks) */
export function cmpEdge(a: Edge, b: Edge): number {
  return a.gk1 - b.gk1 || a.gk2 - b.gk2 || a.style.prio - b.style.prio;
}

export interface NetNode {
  x: number;
  z: number;
  clip: boolean;
  /** raw vertex incidence count (interior vertex = 2, endpoint = 1) */
  count: number;
  /** edge ends: edgeId*2 + (0 start | 1 end) */
  ends: number[];
}

export interface Fillet {
  node: number;
  /** branch A (edge end) and branch B, counter-clockwise from A */
  ea: number;
  eb: number;
  r: number;
}

export interface Branch {
  end: number; // edgeId*2+end
  dx: number;
  dz: number;
  ang: number;
}

export interface BuildOpts {
  terrainCellSize: number;
  quality: Quality;
  /** far anchors / clearance pins of the structures in the context (chainTrace.ts) */
  chainHints?: ChainHints;
  /** roadway width of a feature measured from its street corridor (corridor.ts), 0 = class width */
  roadWidth?: (f: RoadFeature) => number;
}

const SMALL = 0.05;
/** half-width of the along-road low-pass for car-road vertical curves (m) */
const SMOOTH_W = 14;
/** car tunnels deeper than this below the DEM are not carved (dropped or routed over the surface) */
export const TUNNEL_MAX_COVER = 7;
/** max grade for routing a deep tunnel's road over the surface instead */
const SURFACE_MAX_GRADE = 0.18;
/** where the ground is a coarse surface model (roofs, canopy): the steepest a car road follows it */
const DSM_MAX_GRADE = 0.25;
/** paths etc. meeting a lowered road node follow it down over this length (m) */
const DSM_FADE = 30;
/** junction-blend bake: target max vertical curvature (grade change per metre) and spline length scale (m) */
const BLEND_KMAX = 0.012;
const BLEND_ELL = 5;
/** junction-blend bake: how far beyond the master footprint the branch profile may be refitted (m) */
const RUN_L = 40;
/** baked blends: length over which the master's lateral surface plane fades out along the branch (m) */
const BLEND_WF = 10;
/** through-chain profiles: max vertical curvature (grade change per metre) */
const CHAIN_KMAX = 0.01;
/** a tunnel that reaches no anchor at all (data missing): floor this far below the smoothed DEM, never on it */
const TUNNEL_FALLBACK_DEPTH = 25;
/** foot / cycle bridge ways beside a road bridge take its deck height, faded in over this graph distance from their anchors (m) */
const DECK_SHARE_FADE = 25;
/** car-road sample spacing (max chord, m) within DENSE_R of a junction / end node */
const DENSE_L = 2;
const DENSE_R = 16;

export class RoadNet {
  readonly bounds: Bounds2;
  readonly hf: HeightField;
  readonly es: ElevationSource;
  nodes: NetNode[] = [];
  edges: Edge[] = [];
  fillets: Fillet[] = [];
  /** ms of the contact + node agreement passes (part of the chains timing) */
  msContacts = 0;
  msContactDetect = 0;
  nContacts = 0;
  /** build timings (ms): graph, geometry, segments+grid, chains, junctions */
  timing: number[] = [];
  /** coarse grid over segments (build-time queries) */
  grid!: Grid;
  /** edge ends of nodes that need a round cap (all non-clip ends) */
  // segments
  nSeg = 0;
  sx0!: Float64Array;
  sz0!: Float64Array;
  sx1!: Float64Array;
  sz1!: Float64Array;
  sh0!: Float64Array;
  sh1!: Float64Array;
  ss0!: Float64Array;
  slen!: Float64Array;
  sdx!: Float64Array;
  sdz!: Float64Array;
  sEdge!: Int32Array;
  /** row tangents (mitre bisector normals) at segment start / end, for a joint-continuous parameterization */
  stx0!: Float64Array;
  stz0!: Float64Array;
  stx1!: Float64Array;
  stz1!: Float64Array;
  /** cross-section tilt at segment start / end (0 for flat ribbons) */
  st0!: Float64Array;
  st1!: Float64Array;

  /** extent of the road data beyond the chunk bounds (neighbour context) */
  readonly margin: number;
  /** far anchors of the structures (see chainTrace.ts), or null */
  hints: ChainHints | null = null;
  /** water polygons of the tile (rings), for covered tunnels under water (spatial.ts buildLid) */
  water: Float32Array[][] = [];
  /** diagnostics: chain anchors at network nodes → height (set by chains()) */
  anchorDebug: Map<number, number> | null = null;
  /** dangling bridge / tunnel ends joined to another structure node (split ways, see chainJoins) */
  joined = new Set<number>();
  /** how far a node was lowered below the smoothed DEM by gradeLimit() (≤ 0), or null: nothing was */
  nodeDrop: Float64Array | null = null;

  /**
   * `stitched`: the chunk's roads merged with its neighbours' (see stitch.ts), with explicit cut
   * flags at the ends; `margin` = how far that data reaches beyond the bounds.
   */
  /**
   * `deferred`: only set up the fields; the caller runs `build()` (a generator, see slice.ts) to
   * construct the network, e.g. time-sliced. Otherwise it is built right here.
   */
  constructor(vc: VectorChunk, es: ElevationSource, hf: HeightField, opts: BuildOpts, stitched?: StitchedRoad[], margin = 0, deferred = false) {
    this.bounds = vc.bounds;
    this.hf = hf;
    this.es = es;
    this.margin = margin;
    if (!deferred) drain(this.build(vc, opts, stitched));
  }

  /** the network build, as a generator yielding at cheap checkpoints (drain() runs it at once) */
  *build(vc: VectorChunk, opts: BuildOpts, stitched?: StitchedRoad[]): Work {
    const t: number[] = [performance.now()];
    this.hints = opts.chainHints ?? null;
    this.water = [];
    for (const a of vc.water ?? []) if (a.cls !== 'swimming_pool') for (const p of a.polygons) if (p[0]?.length >= 6) this.water.push(p);
    this.buildGraph(stitched ?? vc.roads, opts, !!stitched);
    yield 'net:graph';
    // pedestrian / cycle tunnels: not built, no terrain effect, not exported
    for (const e of this.edges) if (e.chain === 'tunnel' && e.style.kind === 'path') this.hide(e);
    t.push(performance.now());
    let k = 0;
    for (const e of this.edges) {
      this.processGeometry(e, opts);
      if (++k % 16 === 0) yield 'net:geometry';
    }
    for (const e of this.edges) this.posKey(e);
    t.push(performance.now());
    yield 'net:poskey';
    k = 0;
    for (const e of this.edges) {
      if (!e.chain) smoothProfile(e, 8);
      if (++k % 64 === 0) yield 'net:profiles';
    }
    if (!((globalThis as { __roadsSkip?: string }).__roadsSkip ?? '').includes('grade')) yield* this.gradeLimit();
    this.buildSegments();
    this.grid = this.segGrid();
    t.push(performance.now());
    yield 'net:segments';
    // (diagnostics: globalThis.__roadsSkip = 'comp,cont,agree' leaves passes out)
    const skip = (globalThis as { __roadsSkip?: string }).__roadsSkip ?? '';
    yield* this.chains();
    yield 'net:chains';
    if (!skip.includes('comp')) yield* this.companions();
    yield 'net:companions';
    const tc0 = performance.now();
    // ribbons overlapping without a shared node become one surface, then (last, so it always holds)
    // every node gets one height shared by all its edges
    if (!skip.includes('cont')) yield* this.contacts();
    yield 'net:contacts';
    if (!skip.includes('agree')) this.agreeNodes();
    yield 'net:agree';
    // curvature limit: car-road profiles smoothed as through-chains across nodes, then the nodes
    // agreed again (branches follow the smoothed through-road with their ramps)
    if (!skip.includes('smooth')) {
      this.smoothChains(SMOOTH_W);
      yield 'net:smooth';
      this.agreeNodes();
    }
    this.msContacts = performance.now() - tc0;
    this.syncSegHeights();
    t.push(performance.now());
    yield 'net:sync';
    yield* this.junctions();
    yield 'net:junctions';
    this.crossSlopes();
    t.push(performance.now());
    yield 'net:crossSlopes';
    this.timing = t.slice(1).map((v, i) => +(v - t[i]).toFixed(1));
    // end grades for the round caps (over ≥ 3 m, robust against sliver end segments): the cap
    // beyond an edge end lies on the ribbon of the edge continuing straight on there (its paired
    // partner), so it continues with the partner's grade away from the node; at a dead end with
    // the edge's own end grade; flat elsewhere (junction ends with a blend lie on the master's
    // surface; other junction ends are covered by the master / fills)
    const tmp = { x: 0, z: 0, h: 0, i: 0 };
    const outGrade = (endRef: number): number => {
      const f = this.edges[endRef >> 1];
      if (f.n < 2 || f.len <= 0) return 0;
      const d = Math.min(3, f.len);
      const atEnd = (endRef & 1) === 1;
      this.pointAt(f, atEnd ? f.len - d : d, tmp);
      return (tmp.h - (atEnd ? f.h[f.n - 1] : f.h[0])) / d;
    };
    for (const e of this.edges) {
      if (e.n < 2 || e.len <= 0) continue;
      for (const end of [0, 1]) {
        const nd = this.nodes[end ? e.n1 : e.n0];
        let g = 0;
        const partner = end ? e.c1 : e.c0;
        if (nd.clip || (end ? e.b1 : e.b0)) g = 0;
        else if (partner >= 0 && !this.edges[partner >> 1].hidden) g = outGrade(partner);
        else if (nd.ends.length <= 1) g = -outGrade(e.id * 2 + end);
        // g = grade along e's direction beyond the end: beyond the start that is backwards
        if (end) e.g1 = g; else e.g0 = -g;
      }
    }
  }

  // ───────────────────────────── graph ─────────────────────────────

  private buildGraph(roads: (RoadFeature | StitchedRoad)[], opts: BuildOpts, cutFlags: boolean): void {
    const b = this.bounds;
    const over = (x: number, z: number) => Math.max(b.minX - x, x - b.maxX, b.minZ - z, z - b.maxZ);
    let maxOver = 0;
    for (const f of roads) {
      const p = f.points;
      for (let i = 0; i < p.length; i += 2) {
        const o = over(p[i], p[i + 1]);
        if (o > maxOver) maxOver = o;
      }
    }
    const clipThr = maxOver > 3 ? maxOver - 1.5 : Infinity;

    interface Way { style: RoadStyle; f: RoadFeature; pts: number[]; oneway: 0 | 1; keys: number[]; ring: boolean }
    const ways: Way[] = [];
    const nodeMap = new Map<string, number>();
    const nodes = this.nodes;
    const nodeAt = (x: number, z: number, clip: boolean): number => {
      if (clip) {
        nodes.push({ x, z, clip: true, count: 0, ends: [] });
        return nodes.length - 1;
      }
      const k = x + ',' + z;
      let id = nodeMap.get(k);
      if (id === undefined) {
        id = nodes.length;
        nodes.push({ x, z, clip: false, count: 0, ends: [] });
        nodeMap.set(k, id);
      }
      return id;
    };
    for (const f0 of roads) {
      let f = f0;
      const p = f.points;
      const np = p.length;
      const closed = np >= 8 && p[0] === p[np - 2] && p[1] === p[np - 1];
      // roundabouts come as closed two-way rings: make them counter-clockwise one-way loops
      if (np >= 16 && p[0] === p[np - 2] && p[1] === p[np - 1] && f.oneway === 0 && f.brunnel === 'none' &&
        f.cls !== 'path' && f.cls !== 'rail' && f.cls !== 'transit' && f.cls !== 'pier' && f.cls !== 'track') {
        let area = 0; // map orientation: x east, n = -z north
        for (let i = 0; i + 2 < np; i += 2) area += p[i] * -p[i + 3] - p[i + 2] * -p[i + 1];
        f = { ...f, oneway: area >= 0 ? 1 : -1 };
      }
      const style = styleFor(f, opts.roadWidth?.(f) ?? 0);
      if (!style) continue;
      const pts: number[] = [];
      for (let i = 0; i < p.length; i += 2) {
        const x = p[i], z = p[i + 1];
        const m = pts.length;
        if (m >= 2 && Math.abs(pts[m - 2] - x) < SMALL && Math.abs(pts[m - 1] - z) < SMALL) continue;
        pts.push(x, z);
      }
      if (pts.length < 4) continue;
      let oneway: 0 | 1 = 0;
      if (f.oneway !== 0) {
        oneway = 1;
        if (f.oneway < 0) reversePts(pts);
      }
      const m = pts.length / 2;
      const keys: number[] = [];
      for (let i = 0; i < m; i++) {
        const x = pts[2 * i], z = pts[2 * i + 1];
        const end = i === 0 || i === m - 1;
        const first = (i === 0) !== (f.oneway < 0); // points reversed for f.oneway < 0
        const clip = end && (cutFlags ? (first ? (f as StitchedRoad).cut0 : (f as StitchedRoad).cut1) : over(x, z) >= clipThr);
        const id = nodeAt(x, z, clip);
        keys.push(id);
        nodes[id].count += end ? 1 : 2;
      }
      ways.push({ style, f, pts, oneway, keys, ring: closed && oneway === 1 && style.kind === 'road' });
    }
    // split at shared interior vertices
    interface Piece { w: Way; pts: number[]; n0: number; n1: number }
    const pieces: Piece[] = [];
    for (const w of ways) {
      const m = w.keys.length;
      let start = 0;
      for (let i = 1; i < m; i++) {
        if (i === m - 1 || nodes[w.keys[i]].count > 2) {
          pieces.push({ w, pts: w.pts.slice(start * 2, i * 2 + 2), n0: w.keys[start], n1: w.keys[i] });
          start = i;
        }
      }
    }
    for (let i = 0; i < pieces.length; i++) {
      const pc = pieces[i];
      nodes[pc.n0].ends.push(i * 2);
      nodes[pc.n1].ends.push(i * 2 + 1);
    }
    // merge chains through compatible degree-2 nodes
    const compatible = (a: Piece, b: Piece) =>
      a.w.style === b.w.style &&
      a.w.f.brunnel === b.w.f.brunnel &&
      a.w.oneway === b.w.oneway &&
      a.w.f.name === b.w.f.name &&
      a.w.f.layer === b.w.f.layer;
    const mergeable = (nid: number): boolean => {
      const n = nodes[nid];
      if (n.clip || n.ends.length !== 2) return false;
      const ea = n.ends[0], eb = n.ends[1];
      if (ea >> 1 === eb >> 1) return false;
      const a = pieces[ea >> 1], b = pieces[eb >> 1];
      if (!compatible(a, b)) return false;
      if (a.w.oneway && (ea & 1) === (eb & 1)) return false;
      return true;
    };
    const other = (nid: number, endRef: number) => {
      const n = nodes[nid];
      return n.ends[0] === endRef ? n.ends[1] : n.ends[0];
    };
    const visited = new Uint8Array(pieces.length);
    const edges = this.edges;
    for (let i = 0; i < pieces.length; i++) {
      if (visited[i]) continue;
      // walk backwards to the chain start
      let cur = i;
      let rev = false;
      for (let guard = 0; guard < 10000; guard++) {
        const pc = pieces[cur];
        const sn = rev ? pc.n1 : pc.n0;
        if (!mergeable(sn)) break;
        const o = other(sn, cur * 2 + (rev ? 1 : 0));
        const e2 = o >> 1;
        if (e2 === i) break; // closed loop
        cur = e2;
        rev = (o & 1) === 0; // other must END at sn
      }
      // forward
      const list: [number, boolean][] = [];
      let c = cur, r = rev;
      for (let guard = 0; guard < 10000; guard++) {
        list.push([c, r]);
        visited[c] = 1;
        const pc = pieces[c];
        const en = r ? pc.n0 : pc.n1;
        if (!mergeable(en)) break;
        const o = other(en, c * 2 + (r ? 0 : 1));
        const e2 = o >> 1;
        if (visited[e2]) break;
        c = e2;
        r = (o & 1) === 1;
      }
      const pts: number[] = [];
      for (const [pi, rv] of list) {
        const p = pieces[pi].pts.slice();
        if (rv) reversePts(p);
        if (pts.length) p.splice(0, 2);
        for (const v of p) pts.push(v);
      }
      const first = pieces[list[0][0]], last = pieces[list[list.length - 1][0]];
      const n0 = list[0][1] ? first.n1 : first.n0;
      const n1 = list[list.length - 1][1] ? last.n0 : last.n1;
      const w = first.w;
      const brunnel = w.f.brunnel;
      const chain: ChainType =
        w.style.kind === 'pier' ? 'pier' : brunnel === 'bridge' ? 'bridge' : brunnel === 'tunnel' ? 'tunnel' : null;
      edges.push({
        id: edges.length,
        style: w.style,
        brunnel,
        chain,
        oneway: w.oneway,
        name: w.f.name,
        layer: w.f.layer,
        pts,
        n0,
        n1,
        n: 0,
        x: EMPTY, z: EMPTY, s: EMPTY, h: EMPTY,
        border: EMPTY8, inside: EMPTY8,
        len: 0,
        seg0: 0,
        b0: null,
        b1: null,
        trim0: 0,
        trim1: 0,
        tint: 1,
        sink: null,
        p0: -1,
        p1: -1,
        c0: -1,
        c1: -1,
        sub: w.f.subclass,
        ramp: w.f.ramp,
        ring: w.ring,
        g0: 0,
        g1: 0,
        cs: null,
        tilt: null,
        gk1: 0,
        gk2: 0,
        pin0: -1,
        pin1: -1,
      });
    }
    // rebuild node ends for edges
    for (const n of nodes) n.ends = [];
    for (const e of edges) {
      nodes[e.n0].ends.push(e.id * 2);
      nodes[e.n1].ends.push(e.id * 2 + 1);
    }
    // tint: hash of name + style (identical in every chunk)
    for (const e of edges) {
      let hsh = 2166136261;
      const str = e.name + '|' + e.style.key;
      for (let i = 0; i < str.length; i++) hsh = Math.imul(hsh ^ str.charCodeAt(i), 16777619);
      e.tint = 0.9 + ((hsh >>> 0) % 1000) / 1000 * 0.2;
    }
  }

  // ───────────────────────────── geometry ─────────────────────────────

  /**
   * Car roads on a coarse surface model do not climb its roofs.
   *
   * Where the server has no terrain model at this depth, the ground is made from a ~30 m surface model
   * (elevation.ts): tower blocks and tree canopy survive as lumps, and a street beside one would climb
   * tens of metres within a few car lengths. Such a road is real ground at its low points and too high
   * on the lumps — a surface model errs upwards, never downwards — so every at-grade car-road vertex on
   * such ground is held to  min over road points u of  h(u) + DSM_MAX_GRADE · distance along the roads(u, v):
   * the road cuts through the lump (the terrain follows roads anyway). Real terrain data is never
   * touched. Two chunks agree on it at their border as far as the lump lies within the road context
   * (a lump over 0.25 × 100 m high right at a border can leave a step there — still far better than
   * the cliff it replaces).
   * Bridges and tunnels pass the bound on from end to end; paths meeting a lowered node follow it down.
   */
  private *gradeLimit(): Work {
    const es = this.es, f = es.frame, edges = this.edges, nodes = this.nodes;
    // DEM tiles made from a coarser level, around the chunk
    const b = this.bounds;
    const tc = f.tileAt((b.minX + b.maxX) / 2, (b.minZ + b.maxZ) / 2, es.zoom);
    const boxes: Bounds2[] = [];
    for (let ty = tc.y - 1; ty <= tc.y + 1; ty++)
      for (let tx = tc.x - 1; tx <= tc.x + 1; tx++) {
        const t = es.getTile(tx, ty);
        if (t && t.from !== undefined && t.from >= 0 && t.from < es.zoom) boxes.push(f.tileBounds(es.zoom, tx, ty));
      }
    if (!boxes.length) return;
    const coarse = (x: number, z: number): boolean => {
      for (const q of boxes) if (x >= q.minX && x < q.maxX && z >= q.minZ && z < q.maxZ) return true;
      return false;
    };
    // (car roads, and rails: a tram runs in its street and must come down with it)
    const car = (e: Edge) => !e.hidden && ((e.style.kind === 'road' && e.style.drivable) || e.style.kind === 'rail') && e.n >= 2;
    // vertices: the nodes, then the interior vertices of at-grade car edges
    const off = new Int32Array(edges.length);
    let nv = nodes.length;
    for (const e of edges) {
      off[e.id] = nv - 1;
      if (car(e) && !e.chain) nv += Math.max(0, e.n - 2);
    }
    const vid = (e: Edge, i: number) => (i === 0 ? e.n0 : i === e.n - 1 ? e.n1 : off[e.id] + i);
    const H0 = new Float64Array(nv).fill(NaN);
    const ok = new Uint8Array(nv); // may be lowered (on coarse ground)
    const deg = new Int32Array(nv + 1);
    for (const e of edges) {
      if (!car(e)) continue;
      if (e.chain) { deg[e.n0]++; deg[e.n1]++; continue; }
      for (let i = 0; i < e.n; i++) {
        const v = vid(e, i);
        H0[v] = e.h[i];
        ok[v] = coarse(e.x[i], e.z[i]) ? 1 : 0;
        if (i > 0) deg[v]++;
        if (i < e.n - 1) deg[v]++;
      }
    }
    // (a node only structures meet at: its anchor is the smoothed DEM there)
    for (const e of edges) {
      if (!car(e) || !e.chain) continue;
      for (const nid of [e.n0, e.n1]) if (H0[nid] !== H0[nid]) H0[nid] = this.hf.at(nodes[nid].x, nodes[nid].z);
    }
    const start = new Int32Array(nv + 1);
    for (let v = 0; v < nv; v++) start[v + 1] = start[v] + deg[v];
    const fill = start.slice(0, nv);
    const to = new Int32Array(start[nv]), len = new Float64Array(start[nv]);
    const link = (a: number, c: number, l: number) => { to[fill[a]] = c; len[fill[a]++] = l; to[fill[c]] = a; len[fill[c]++] = l; };
    for (const e of edges) {
      if (!car(e)) continue;
      if (e.chain) { link(e.n0, e.n1, e.len); continue; }
      for (let i = 0; i + 1 < e.n; i++) link(vid(e, i), vid(e, i + 1), e.s[i + 1] - e.s[i]);
    }
    yield 'net:grade';
    const G = DSM_MAX_GRADE;
    const H = H0.slice();
    // min-plus closure: every vertex, lowest first, holds its neighbours down (multi-source Dijkstra)
    // (binary heap of (height, vertex) pairs; a vertex may be in it more than once, the stale ones are skipped)
    const hk: number[] = [], hv: number[] = [];
    const push = (key: number, v: number) => {
      let i = hk.length;
      hk.push(key);
      hv.push(v);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (hk[p] <= key) break;
        hk[i] = hk[p];
        hv[i] = hv[p];
        i = p;
      }
      hk[i] = key;
      hv[i] = v;
    };
    let topK = 0, topV = 0;
    const pop = () => {
      topK = hk[0];
      topV = hv[0];
      const lk = hk.pop()!, lv = hv.pop()!;
      const n = hk.length;
      if (!n) return;
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && hk[c + 1] < hk[c]) c++;
        if (hk[c] >= lk) break;
        hk[i] = hk[c];
        hv[i] = hv[c];
        i = c;
      }
      hk[i] = lk;
      hv[i] = lv;
    };
    // (only vertices that hold a neighbour down start; the others come in when they are lowered)
    for (let u = 0; u < nv; u++) {
      const hu = H0[u];
      if (hu !== hu) continue;
      for (let k = start[u]; k < start[u + 1]; k++)
        if (ok[to[k]] && H0[to[k]] > hu + G * len[k] + 0.02) { push(hu, u); break; }
    }
    let lowered = false, steps = 0;
    while (hk.length) {
      pop();
      const v = topV;
      if (topK > H[v]) continue; // stale
      if ((++steps & 4095) === 0) yield 'net:grade';
      for (let k = start[v]; k < start[v + 1]; k++) {
        const w = to[k], c = topK + G * len[k];
        if (ok[w] && c < H[w] - 0.02) { H[w] = c; lowered = true; push(c, w); }
      }
    }
    if (!lowered) return;
    yield 'net:grade';
    const drop = (this.nodeDrop = new Float64Array(nodes.length));
    for (let n = 0; n < nodes.length; n++) if (H0[n] === H0[n]) drop[n] = H[n] - H0[n];
    for (const e of edges) {
      if (e.chain || e.n < 2) continue;
      if (car(e)) {
        let any = false;
        for (let i = 0; i < e.n; i++) {
          const h = H[vid(e, i)];
          if (h < e.h[i] - 1e-6) { e.h[i] = h; any = true; }
        }
        // (the cones meet in kinks: rounded like any at-grade profile, the ends stay on their nodes)
        if (any) smoothProfile(e, 8);
        continue;
      }
      // a path / rail / footway meeting lowered road nodes follows them down near its ends
      const d0 = drop[e.n0], d1 = drop[e.n1];
      if (d0 > -1e-6 && d1 > -1e-6) continue;
      const L = Math.min(DSM_FADE, e.len) || 1;
      for (let i = 0; i < e.n; i++) e.h[i] += d0 * Math.max(0, 1 - e.s[i] / L) + d1 * Math.max(0, 1 - (e.len - e.s[i]) / L);
    }
  }

  private processGeometry(e: Edge, opts: BuildOpts): void {
    const nodes = this.nodes;
    const clip0 = nodes[e.n0].clip, clip1 = nodes[e.n1].clip;
    const src = e.pts;
    const m = src.length / 2;
    const maxStep = ((opts.quality === 'high' ? 7 : opts.quality === 'medium' ? 11 : 17) * Math.PI) / 180;
    const R = Math.max(e.style.cornerR, e.style.hw * 1.4);
    // 1) round interior corners
    const rp: number[] = [src[0], src[1]];
    for (let i = 1; i < m - 1; i++) {
      const px = src[2 * i - 2], pz = src[2 * i - 1];
      const vx = src[2 * i], vz = src[2 * i + 1];
      const qx = src[2 * i + 2], qz = src[2 * i + 3];
      let ux = vx - px, uz = vz - pz;
      let wx = qx - vx, wz = qz - vz;
      const l1 = Math.hypot(ux, uz), l2 = Math.hypot(wx, wz);
      ux /= l1; uz /= l1; wx /= l2; wz /= l2;
      const dot = Math.max(-1, Math.min(1, ux * wx + uz * wz));
      const th = Math.acos(dot);
      if (th < 0.03) {
        rp.push(vx, vz);
        continue;
      }
      const tanh = Math.tan(th / 2);
      const lim1 = i === 1 && clip0 ? Infinity : l1 * 0.5;
      const lim2 = i === m - 2 && clip1 ? Infinity : l2 * 0.5;
      let t = R * tanh;
      t = Math.min(t, lim1, lim2);
      if (th > 2.6) t = Math.min(t, 0.5); // hairpin spikes in data: keep sharp
      const r = t / tanh;
      const ax = vx - ux * t, az = vz - uz * t;
      // centre on the turning side
      let nx = -uz, nz = ux;
      if (nx * wx + nz * wz < 0) { nx = -nx; nz = -nz; }
      const cx = ax + nx * r, cz = az + nz * r;
      const a0x = ax - cx, a0z = az - cz;
      const bx = vx + wx * t - cx, bz = vz + wz * t - cz;
      const sgn = a0x * bz - a0z * bx >= 0 ? 1 : -1;
      const steps = Math.max(1, Math.ceil(th / maxStep));
      for (let k = 0; k <= steps; k++) {
        const a = (sgn * th * k) / steps;
        const ca = Math.cos(a), sa = Math.sin(a);
        rp.push(cx + a0x * ca - a0z * sa, cz + a0x * sa + a0z * ca);
      }
    }
    rp.push(src[2 * m - 2], src[2 * m - 1]);
    // 2) resample: border crossings + max spacing
    const b = this.bounds;
    // Sample positions are position-deterministic (so the same road gets identical samples in
    // neighbouring chunks): rounded vertices + crossings with a global grid of lines
    // x = k·G, z = k·G + chunk-border crossings, refined by midpoint subdivision where the
    // smoothed profile is not linear.
    const G = e.style.spacing * (opts.quality === 'low' ? 1.8 : 1.4);
    const spMin = e.style.spacing * 0.4;
    const hf = this.hf;
    const X: number[] = [], Z: number[] = [], B: number[] = [], Hs: number[] = [];
    const push = (x: number, z: number, br: number, h: number) => {
      const k = X.length;
      if (k && Math.abs(X[k - 1] - x) < 1e-3 && Math.abs(Z[k - 1] - z) < 1e-3) {
        if (br) B[k - 1] = 1;
        return;
      }
      X.push(x); Z.push(z); B.push(br); Hs.push(h);
    };
    // car roads: denser samples near junction / end nodes, where the junction blend bends the
    // profile into the master surface (vertical curves need short chords there)
    const dense = e.style.kind === 'road' && e.style.drivable && !e.chain && !((globalThis as { __roadsSkip?: string }).__roadsSkip ?? '').includes('dense');
    const ex0 = src[0], ez0 = src[1], ex1 = src[2 * m - 2], ez1 = src[2 * m - 1];
    // (not at nodes of bridges / tunnels: their clearance passes keep their own sampling)
    const plainNode = (nid: number) => !nodes[nid].clip && nodes[nid].ends.every((r) => this.edges[r >> 1].brunnel === 'none');
    const d0 = dense && plainNode(e.n0), d1 = dense && plainNode(e.n1);
    const nearEnd = (x: number, z: number) => (d0 && Math.hypot(x - ex0, z - ez0) < DENSE_R) || (d1 && Math.hypot(x - ex1, z - ez1) < DENSE_R);
    const subdiv = (ax: number, az: number, ah: number, bx: number, bz: number, bh: number, depth: number) => {
      const L = Math.hypot(bx - ax, bz - az);
      if (L <= spMin || depth > 6) return;
      const mx = (ax + bx) / 2, mz = (az + bz) / 2;
      const mh = hf.at(mx, mz);
      if (L <= G * 1.5 && Math.abs(mh - (ah + bh) / 2) < 0.01 && (L <= DENSE_L || !nearEnd(mx, mz))) return;
      subdiv(ax, az, ah, mx, mz, mh, depth + 1);
      push(mx, mz, 0, mh);
      subdiv(mx, mz, mh, bx, bz, bh, depth + 1);
    };
    push(rp[0], rp[1], 0, hf.at(rp[0], rp[1]));
    const cuts: number[] = []; // triples (t, kind, value): kind 0 = x-line, 1 = z-line; +2 = chunk border
    const order: number[] = [];
    for (let i = 2; i < rp.length; i += 2) {
      const x0 = rp[i - 2], z0 = rp[i - 1], x1 = rp[i], z1 = rp[i + 1];
      cuts.length = 0;
      const dx = x1 - x0, dz = z1 - z0;
      for (const bx of [b.minX, b.maxX]) if ((x0 - bx) * (x1 - bx) < 0) cuts.push((bx - x0) / dx, 2, bx);
      for (const bz of [b.minZ, b.maxZ]) if ((z0 - bz) * (z1 - bz) < 0) cuts.push((bz - z0) / dz, 3, bz);
      // with neighbour context: samples at every tile border line too (so a road seen by two
      // chunks gets the same sample positions in both)
      if (this.margin > 0) {
        const T = b.maxX - b.minX;
        if (Math.abs(dx) > 1e-9)
          for (let k = Math.ceil((Math.min(x0, x1) - b.minX) / T); b.minX + k * T < Math.max(x0, x1); k++) {
            const bx = b.minX + k * T;
            if (bx !== b.minX && bx !== b.maxX && (x0 - bx) * (x1 - bx) < 0) cuts.push((bx - x0) / dx, 0, bx);
          }
        if (Math.abs(dz) > 1e-9)
          for (let k = Math.ceil((Math.min(z0, z1) - b.minZ) / T); b.minZ + k * T < Math.max(z0, z1); k++) {
            const bz = b.minZ + k * T;
            if (bz !== b.minZ && bz !== b.maxZ && (z0 - bz) * (z1 - bz) < 0) cuts.push((bz - z0) / dz, 1, bz);
          }
      }
      if (Math.abs(dx) > 1e-9)
        for (let k = Math.floor(Math.min(x0, x1) / G) + 1; k * G < Math.max(x0, x1); k++) cuts.push((k * G - x0) / dx, 0, k * G);
      if (Math.abs(dz) > 1e-9)
        for (let k = Math.floor(Math.min(z0, z1) / G) + 1; k * G < Math.max(z0, z1); k++) cuts.push((k * G - z0) / dz, 1, k * G);
      order.length = 0;
      for (let c = 0; c < cuts.length; c += 3) order.push(c);
      order.sort((p, q) => cuts[p] - cuts[q]);
      let ppx = x0, ppz = z0, pph = hf.at(x0, z0);
      const emit = (tx: number, tz: number, br: number) => {
        const th = hf.at(tx, tz);
        subdiv(ppx, ppz, pph, tx, tz, th, 0);
        push(tx, tz, br, th);
        ppx = tx; ppz = tz; pph = th;
      };
      for (const c of order) {
        const t = cuts[c];
        if (t <= 0 || t >= 1) continue;
        let cx = x0 + dx * t, cz = z0 + dz * t;
        const kind = cuts[c + 1];
        if (kind === 0 || kind === 2) cx = cuts[c + 2];
        else cz = cuts[c + 2];
        emit(cx, cz, kind >= 2 ? 1 : 0);
      }
      emit(x1, z1, 0);
    }
    const n = X.length;
    e.n = n;
    e.x = Float64Array.from(X);
    e.z = Float64Array.from(Z);
    e.border = Uint8Array.from(B);
    e.s = new Float64Array(n);
    e.h = Float64Array.from(Hs);
    e.inside = new Uint8Array(n);
    for (let i = 1; i < n; i++) e.s[i] = e.s[i - 1] + Math.hypot(X[i] - X[i - 1], Z[i] - Z[i - 1]);
    e.len = e.s[n - 1];
    const eps = 1e-6;
    for (let i = 0; i < n; i++) {
      const x = X[i], z = Z[i];
      e.inside[i] = x >= b.minX - eps && x <= b.maxX + eps && z >= b.minZ - eps && z <= b.maxZ + eps ? 1 : 0;
    }
  }

  /** position keys: the (lexicographically first) non-clipped end node, plus the direction there */
  private posKey(e: Edge): void {
    if (e.n < 2) return;
    const nd0 = this.nodes[e.n0], nd1 = this.nodes[e.n1];
    const q = (x: number, z: number) => Math.round(x * 16) * 4e8 + Math.round(z * 16);
    let atEnd: boolean;
    if (!nd0.clip && !nd1.clip) atEnd = q(nd1.x, nd1.z) < q(nd0.x, nd0.z);
    else if (!nd0.clip) atEnd = false;
    else if (!nd1.clip) atEnd = true;
    else {
      // both ends clipped (a long road through the context): its sample nearest the global origin
      let bi = 0, bd = Infinity;
      for (let i = 0; i < e.n; i++) { const d = Math.round(e.x[i] * 16) + Math.round(e.z[i] * 16) * 1e-7; if (d < bd) { bd = d; bi = i; } }
      e.gk1 = q(e.x[bi], e.z[bi]);
      e.gk2 = 1e9;
      return;
    }
    const i = atEnd ? e.n - 1 : 0, j = atEnd ? Math.max(0, e.n - 2) : Math.min(e.n - 1, 1);
    e.gk1 = q(e.x[i], e.z[i]);
    e.gk2 = Math.round(Math.atan2(e.z[j] - e.z[i], e.x[j] - e.x[i]) * 1000);
  }

  private buildSegments(): void {
    let total = 0;
    for (const e of this.edges) {
      e.seg0 = total;
      total += Math.max(0, e.n - 1);
    }
    this.nSeg = total;
    this.sx0 = new Float64Array(total);
    this.sz0 = new Float64Array(total);
    this.sx1 = new Float64Array(total);
    this.sz1 = new Float64Array(total);
    this.sh0 = new Float64Array(total);
    this.sh1 = new Float64Array(total);
    this.ss0 = new Float64Array(total);
    this.slen = new Float64Array(total);
    this.sdx = new Float64Array(total);
    this.sdz = new Float64Array(total);
    this.sEdge = new Int32Array(total);
    this.stx0 = new Float64Array(total);
    this.stz0 = new Float64Array(total);
    this.stx1 = new Float64Array(total);
    this.stz1 = new Float64Array(total);
    for (const e of this.edges) {
      // tangent at each sample = mean of the adjacent segment directions (as the mesh rows)
      const n = e.n;
      const tx = new Float64Array(n), tz = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        let ax = 0, az = 0;
        if (i > 0) { const l = Math.hypot(e.x[i] - e.x[i - 1], e.z[i] - e.z[i - 1]) || 1; ax += (e.x[i] - e.x[i - 1]) / l; az += (e.z[i] - e.z[i - 1]) / l; }
        if (i < n - 1) { const l = Math.hypot(e.x[i + 1] - e.x[i], e.z[i + 1] - e.z[i]) || 1; ax += (e.x[i + 1] - e.x[i]) / l; az += (e.z[i + 1] - e.z[i]) / l; }
        const l = Math.hypot(ax, az) || 1;
        tx[i] = ax / l; tz[i] = az / l;
      }
      for (let i = 0; i < n - 1; i++) {
        const k = e.seg0 + i;
        this.stx0[k] = tx[i]; this.stz0[k] = tz[i];
        this.stx1[k] = tx[i + 1]; this.stz1[k] = tz[i + 1];
      }
    }
    for (const e of this.edges) {
      for (let i = 0; i < e.n - 1; i++) {
        const k = e.seg0 + i;
        this.sx0[k] = e.x[i];
        this.sz0[k] = e.z[i];
        this.sx1[k] = e.x[i + 1];
        this.sz1[k] = e.z[i + 1];
        this.ss0[k] = e.s[i];
        const L = e.s[i + 1] - e.s[i];
        this.slen[k] = L;
        this.sdx[k] = L > 0 ? (e.x[i + 1] - e.x[i]) / L : 1;
        this.sdz[k] = L > 0 ? (e.z[i + 1] - e.z[i]) / L : 0;
        this.sEdge[k] = e.id;
      }
    }
    this.syncSegHeights();
  }

  /** copy one edge's sample heights into the segment arrays */
  syncEdge(e: Edge): void {
    for (let i = 0; i < e.n - 1; i++) {
      this.sh0[e.seg0 + i] = e.h[i];
      this.sh1[e.seg0 + i] = e.h[i + 1];
    }
  }

  /** copy edge sample heights into the segment arrays */
  syncSegHeights(): void {
    for (const e of this.edges)
      for (let i = 0; i < e.n - 1; i++) {
        this.sh0[e.seg0 + i] = e.h[i];
        this.sh1[e.seg0 + i] = e.h[i + 1];
      }
  }

  // ───────────────────────────── heights ─────────────────────────────

  /** Position on an edge at arc length s (clamped). */
  pointAt(e: Edge, s: number, out: { x: number; z: number; h: number; i: number }): void {
    if (s <= 0) { out.x = e.x[0]; out.z = e.z[0]; out.h = e.h[0]; out.i = 0; return; }
    if (s >= e.len) { const k = e.n - 1; out.x = e.x[k]; out.z = e.z[k]; out.h = e.h[k]; out.i = Math.max(0, k - 1); return; }
    let lo = 0, hi = e.n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (e.s[mid] <= s) lo = mid; else hi = mid;
    }
    const L = e.s[hi] - e.s[lo];
    const t = L > 0 ? (s - e.s[lo]) / L : 0;
    out.x = e.x[lo] + (e.x[hi] - e.x[lo]) * t;
    out.z = e.z[lo] + (e.z[hi] - e.z[lo]) * t;
    out.h = e.h[lo] + (e.h[hi] - e.h[lo]) * t;
    out.i = lo;
  }

  /** Bridges / tunnels / piers: deck heights interpolated between anchors. */
  private *chains(): Work {
    const nodes = this.nodes, edges = this.edges, hf = this.hf;
    const chainEdges = edges.filter((e) => e.chain && !e.hidden);
    if (!chainEdges.length) {
      yield* this.separate();
      return;
    }
    // graph vertices: network node ids, plus virtual ids for border crossings
    type Stop = { v: number; s: number };
    const anchorH = new Map<number, number>();
    const stopsOf = new Map<number, Stop[]>();
    let virt = nodes.length;
    // split ways: a dangling bridge / tunnel end close to another node of the same kind of structure
    // continues it (two OSM ways whose ends do not quite meet inside a tube): linked, not an end
    const joins = this.chainJoins(chainEdges);
    this.joined = new Set(joins.keys());
    for (const j of joins.values()) this.joined.add(j.to);
    const isAnchorNode = (nid: number, type: ChainType): boolean => {
      const nd = nodes[nid];
      if (nd.clip || joins.has(nid)) return false;
      if (nd.ends.length === 1) return type !== 'tunnel'; // dangling end (a tunnel's inner end is no portal)
      for (const r of nd.ends) if (edges[r >> 1].chain !== type) return true;
      return false;
    };
    const tmp = { x: 0, z: 0, h: 0, i: 0 };
    // A tunnel portal sits in the approach cutting: anchor it no higher than the approach just
    // outside (the smoothed DEM at the portal node is pulled up by the embankment / hill above).
    const portalDrop = new Map<number, number>();
    const portalH = (nid: number, type: ChainType): number => {
      const nd = nodes[nid];
      const h0 = hf.at(nd.x, nd.z) + (this.nodeDrop ? this.nodeDrop[nid] : 0);
      if (type !== 'tunnel') return h0;
      let lo = h0;
      for (const r of nd.ends) {
        const f = edges[r >> 1];
        if (f.chain || f.hidden) continue;
        for (let d = 2; d <= 12; d += 2) {
          if (d > f.len) break;
          this.pointAt(f, r & 1 ? f.len - d : d, tmp);
          if (tmp.h < lo) lo = tmp.h;
        }
      }
      if (h0 - lo > 0.1) portalDrop.set(nid, h0 - lo);
      return lo;
    };
    let yk814 = 0;
    for (const e of chainEdges) {
      if (++yk814 % 8 === 0) yield 'net:chains';
      const stops: Stop[] = [{ v: e.n0, s: 0 }];
      if (isAnchorNode(e.n0, e.chain)) anchorH.set(e.n0, portalH(e.n0, e.chain));
      for (let i = 1; i < e.n - 1; i++) {
        // (with neighbour context the deck is known beyond the border: no border guess)
        if (!e.border[i] || this.margin > 0) continue;
        // border-crossing anchor: max (bridge/pier) or min (tunnel) of the smoothed DEM over ±24 m of this edge
        const sP = e.s[i];
        let best = e.chain === 'tunnel' ? Infinity : -Infinity;
        for (let k = -12; k <= 12; k++) {
          const s = sP + k * 2;
          if (s < 0 || s > e.len) continue;
          this.pointAt(e, s, tmp);
          const hh = hf.at(tmp.x, tmp.z);
          best = e.chain === 'tunnel' ? Math.min(best, hh) : Math.max(best, hh);
        }
        for (const [nid, s] of [[e.n0, 0], [e.n1, e.len]] as const) {
          if (Math.abs(s - sP) <= 24 && isAnchorNode(nid, e.chain)) {
            const hh = hf.at(nodes[nid].x, nodes[nid].z);
            best = e.chain === 'tunnel' ? Math.min(best, hh) : Math.max(best, hh);
          }
        }
        const v = virt++;
        anchorH.set(v, best);
        stops.push({ v, s: sP });
      }
      stops.push({ v: e.n1, s: e.len });
      if (isAnchorNode(e.n1, e.chain)) anchorH.set(e.n1, portalH(e.n1, e.chain));
      stopsOf.set(e.id, stops);
    }
    // far anchors (chainTrace.ts): hint heights for the anchors it knows, clearance pins as extra
    // stops, and every clip node linked to the fixed points beyond it by the remaining graph length
    const extra: [number, number, number][] = [];
    for (const [a, j] of joins) if (a < j.to || !joins.has(j.to)) extra.push([a, j.to, j.d]);
    if (this.hints && this.hints.fixed.length) virt = this.applyHints(this.hints, chainEdges, stopsOf, anchorH, extra, virt);
    // (diagnostics: the anchors at network nodes and their heights)
    this.anchorDebug = new Map([...anchorH].filter(([v]) => v < nodes.length));
    // adjacency
    const adj = new Map<number, { to: number; w: number }[]>();
    const link = (a: number, b: number, w: number) => {
      let l = adj.get(a);
      if (!l) adj.set(a, (l = []));
      l.push({ to: b, w });
    };
    for (const [a, b, w] of extra) {
      link(a, b, w);
      link(b, a, w);
    }
    let yk851 = 0;
    for (const e of chainEdges) {
      if (++yk851 % 16 === 0) yield 'net:chains';
      const st = stopsOf.get(e.id)!;
      for (let k = 0; k + 1 < st.length; k++) {
        link(st[k].v, st[k + 1].v, st[k + 1].s - st[k].s);
        link(st[k + 1].v, st[k].v, st[k + 1].s - st[k].s);
      }
    }
    // Dijkstra from every anchor, not expanding through other anchors
    const dist = new Map<number, Map<number, number>>();
    let yk860 = 0;
    for (const a of anchorH.keys()) {
      if (++yk860 % 4 === 0) yield 'net:chains:dist';
      const d = new Map<number, number>([[a, 0]]);
      const open: number[] = [a];
      while (open.length) {
        let bi = 0;
        for (let i = 1; i < open.length; i++) if (d.get(open[i])! < d.get(open[bi])!) bi = i;
        const u = open[bi];
        open.splice(bi, 1);
        if (u !== a && anchorH.has(u)) continue;
        const du = d.get(u)!;
        for (const { to, w } of adj.get(u) ?? []) {
          const nd = du + w;
          if (nd < (d.get(to) ?? Infinity)) {
            if (!d.has(to)) open.push(to);
            d.set(to, nd);
          }
        }
      }
      dist.set(a, d);
    }
    let yk880 = 0;
    const anchorDist = new Map<Edge, Float64Array>();
    for (const e of chainEdges) {
      if (++yk880 % 8 === 0) yield 'net:chains';
      const st = stopsOf.get(e.id)!;
      let k = 0;
      let minRaw = Infinity;
      const surfaceH = e.chain === 'tunnel' ? e.h.slice() : null; // smoothed-DEM profile (for surface routing)
      const nearD = e.chain === 'bridge' ? new Float64Array(e.n) : null;
      if (nearD) anchorDist.set(e, nearD);
      for (let i = 0; i < e.n; i++) {
        const s = e.s[i];
        while (k + 2 < st.length && st[k + 1].s <= s) k++;
        const u = st[k].v, v = st[k + 1].v;
        const su = s - st[k].s, sv = st[k + 1].s - s;
        let num = 0, den = 0, exact = NaN, nearest = Infinity;
        for (const [a, ha] of anchorH) {
          const d = dist.get(a)!;
          let best = Infinity;
          const du = d.get(u), dv = d.get(v);
          if (du !== undefined && (u === a || !anchorH.has(u))) best = du + su;
          if (dv !== undefined && (v === a || !anchorH.has(v))) best = Math.min(best, dv + sv);
          if (best === Infinity) continue;
          if (best < nearest) nearest = best;
          if (best < 1e-6) { exact = ha; continue; }
          num += ha / best;
          den += 1 / best;
        }
        e.h[i] = exact === exact ? exact : den > 0 ? num / den : hf.at(e.x[i], e.z[i]) - (e.chain === 'tunnel' ? TUNNEL_FALLBACK_DEPTH : 0);
        if (nearD) nearD[i] = nearest;
        if (e.chain === 'pier') {
          const r = this.es.sampleRaw(e.x[i], e.z[i]);
          if (r === r && r < minRaw) minRaw = r;
        }
      }
      if (e.chain === 'pier' && minRaw < Infinity)
        for (let i = 0; i < e.n; i++) e.h[i] = Math.max(e.h[i], minRaw + 0.8);
      // The DEM is a bare-earth model: the abutments / portals already sit at the right height,
      // so decks and tunnel floors are plain interpolations. Only when a car would otherwise be
      // caught by the other surface (sample() picks the highest surface ≤ wheel + 1.5 m) is the
      // profile bent, inside the span only.
      if (e.chain === 'tunnel' && surfaceH && this.deepTunnel(e, surfaceH)) continue;
    }
    {
      // deck sharing / stacking bend single edges; make the bends agree at every node (a ramp or a
      // continuing edge follows, an anchor stays put) so they never leave a step at a junction
      const before = new Map<Edge, Float64Array>();
      for (const e of chainEdges) before.set(e, Float64Array.from(e.h));
      this.shareDecks(chainEdges, anchorDist);
      this.stackDecks(chainEdges, anchorDist);
      this.nodeConsistent(chainEdges, before, anchorH);
    }
    yield 'net:chains';
    // ramp the approaches down to the lowered portal anchors (graph distance, ≤ 10 %)
    if (portalDrop.size) {
      const m = new Map<Edge, Float64Array>();
      const arr = (mm: Map<Edge, Float64Array>, e: Edge) => {
        let a = mm.get(e);
        if (!a) mm.set(e, (a = new Float64Array(e.n)));
        return a;
      };
      for (const [nid, depth] of portalDrop) this.rampFrom([[nid, 0]], depth, (1.5 * depth) / 0.1, (f) => f.chain === 'tunnel', arr, m);
      for (const [e, o] of m) for (let i = 0; i < e.n; i++) e.h[i] -= o[i];
    }
    this.syncSegHeights();
    yield* this.separate();
  }

  /**
   * Split ways: a dangling (non-clip, single-edge) bridge / tunnel end with another node of the same
   * kind of structure within CHAIN_JOIN (not along its own edge) is linked to the nearest one.
   * Mirrors chainTrace.ts buildGraph. Returns dangling node → { joined node, distance }.
   */
  private chainJoins(chainEdges: Edge[]): Map<number, { to: number; d: number }> {
    const nodes = this.nodes, edges = this.edges;
    const out = new Map<number, { to: number; d: number }>();
    const typeAt = new Map<number, ChainType | 'mixed'>();
    for (const nid of new Set(chainEdges.flatMap((e) => [e.n0, e.n1]))) {
      const nd = nodes[nid];
      if (nd.clip) continue;
      let t: ChainType | 'mixed' | undefined;
      for (const r of nd.ends) {
        const f = edges[r >> 1];
        if (f.hidden) continue;
        const c = f.chain === 'bridge' || f.chain === 'tunnel' ? f.chain : 'mixed';
        t = t === undefined || t === c ? c : 'mixed';
      }
      if (t) typeAt.set(nid, t);
    }
    const cells = new Map<string, number[]>();
    const C = CHAIN_JOIN;
    for (const nid of typeAt.keys()) {
      const k = Math.floor(nodes[nid].x / C) + ',' + Math.floor(nodes[nid].z / C);
      const l = cells.get(k);
      if (l) l.push(nid); else cells.set(k, [nid]);
    }
    for (const [nid, t] of typeAt) {
      const nd = nodes[nid];
      if (t === 'mixed' || nd.ends.length !== 1) continue;
      const own = edges[nd.ends[0] >> 1];
      const far = own.n0 === nid ? own.n1 : own.n0;
      let best = -1, bd = C;
      const cx = Math.floor(nd.x / C), cz = Math.floor(nd.z / C);
      for (let i = -1; i <= 1; i++)
        for (let j = -1; j <= 1; j++)
          for (const o of cells.get(cx + i + ',' + (cz + j)) ?? []) {
            if (o === nid || typeAt.get(o) !== t || (o === far && own.len < 2 * C)) continue;
            const d = Math.hypot(nodes[o].x - nd.x, nodes[o].z - nd.z);
            if (d < bd || (d === bd && best >= 0 && (nodes[o].x < nodes[best].x || (nodes[o].x === nodes[best].x && nodes[o].z < nodes[best].z)))) {
              bd = d;
              best = o;
            }
          }
      if (best >= 0) out.set(nid, { to: best, d: bd });
    }
    return out;
  }

  /**
   * Far anchors (chainTrace.ts) into the chain graph of chains(): hint heights override the anchors
   * they match (so every chunk uses the same value), pins become stops on the edges they lie on, and
   * clip nodes are linked to the fixed points beyond them. Returns the next free virtual vertex id.
   */
  private applyHints(
    hints: ChainHints,
    chainEdges: Edge[],
    stopsOf: Map<number, { v: number; s: number }[]>,
    anchorH: Map<number, number>,
    extra: [number, number, number][],
    virt: number,
  ): number {
    const nodes = this.nodes;
    const G = 4;
    const cells = new Map<string, number[]>();
    const add = (k: string, id: number) => {
      const l = cells.get(k);
      if (l) { if (!l.includes(id)) l.push(id); } else cells.set(k, [id]);
    };
    const ck = (x: number, z: number) => Math.floor(x / G) + ',' + Math.floor(z / G);
    for (const e of chainEdges) for (const nid of [e.n0, e.n1]) add(ck(nodes[nid].x, nodes[nid].z), nid);
    const nearNode = (x: number, z: number, r: number, clip: boolean): number => {
      let best = -1, bd = r;
      const cx = Math.floor(x / G), cz = Math.floor(z / G);
      for (let i = -1; i <= 1; i++)
        for (let j = -1; j <= 1; j++)
          for (const nid of cells.get(cx + i + ',' + (cz + j)) ?? []) {
            if (nodes[nid].clip !== clip) continue;
            const d = Math.hypot(nodes[nid].x - x, nodes[nid].z - z);
            if (d < bd) { bd = d; best = nid; }
          }
      return best;
    };
    const box = chainEdges.map((e) => {
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (let i = 0; i < e.n; i++) {
        x0 = Math.min(x0, e.x[i]); x1 = Math.max(x1, e.x[i]);
        z0 = Math.min(z0, e.z[i]); z1 = Math.max(z1, e.z[i]);
      }
      return [x0 - 1, z0 - 1, x1 + 1, z1 + 1];
    });
    const vid = new Map<number, number>();
    hints.fixed.forEach((f, k) => {
      if (!(f.h === f.h)) return;
      if (!f.pin) {
        const nid = nearNode(f.x, f.z, 0.5, false);
        if (nid >= 0) {
          // (an end whose street was lowered off a roof of the surface model, gradeLimit(), comes down with it)
          const own = anchorH.get(nid);
          const low = this.nodeDrop !== null && this.nodeDrop[nid] < -0.05;
          anchorH.set(nid, low ? Math.min(f.h, own ?? f.h + this.nodeDrop![nid]) : f.h);
          vid.set(k, nid);
        }
        return;
      }
      let be = -1, bs = 0, bd = 1;
      chainEdges.forEach((e, ei) => {
        const b = box[ei];
        if (f.x < b[0] || f.x > b[2] || f.z < b[1] || f.z > b[3]) return;
        for (let i = 0; i + 1 < e.n; i++) {
          const dx = e.x[i + 1] - e.x[i], dz = e.z[i + 1] - e.z[i], L2 = dx * dx + dz * dz;
          if (L2 === 0) continue;
          let t = ((f.x - e.x[i]) * dx + (f.z - e.z[i]) * dz) / L2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const d = Math.hypot(e.x[i] + dx * t - f.x, e.z[i] + dz * t - f.z);
          if (d < bd) { bd = d; be = ei; bs = e.s[i] + (e.s[i + 1] - e.s[i]) * t; }
        }
      });
      if (be < 0) return;
      const e = chainEdges[be];
      let v: number;
      if (bs < 0.5 && !nodes[e.n0].clip) v = e.n0;
      else if (e.len - bs < 0.5 && !nodes[e.n1].clip) v = e.n1;
      else {
        v = virt++;
        const st = stopsOf.get(e.id)!;
        let q = 1;
        while (q < st.length - 1 && st[q].s < bs) q++;
        st.splice(q, 0, { v, s: Math.min(Math.max(bs, 1e-3), e.len - 1e-3) });
      }
      anchorH.set(v, f.h);
      vid.set(k, v);
    });
    // clip nodes: links to the fixed points beyond them
    const ends = new Map<string, number[]>();
    hints.ends.forEach((en, i) => {
      const k = ck(en.x, en.z);
      const l = ends.get(k);
      if (l) l.push(i); else ends.set(k, [i]);
    });
    const done = new Set<number>();
    for (const e of chainEdges)
      for (const nid of [e.n0, e.n1]) {
        const nd = nodes[nid];
        if (!nd.clip || done.has(nid)) continue;
        done.add(nid);
        let best = -1, bd = 1.5;
        const cx = Math.floor(nd.x / G), cz = Math.floor(nd.z / G);
        for (let i = -1; i <= 1; i++)
          for (let j = -1; j <= 1; j++)
            for (const q of ends.get(cx + i + ',' + (cz + j)) ?? []) {
              const d = Math.hypot(hints.ends[q].x - nd.x, hints.ends[q].z - nd.z);
              if (d < bd) { bd = d; best = q; }
            }
        if (best < 0) continue;
        for (const { k, d } of hints.ends[best].links) {
          const f = hints.fixed[k];
          if (!f || !(f.h === f.h)) continue;
          let v = vid.get(k);
          if (v === undefined) {
            v = virt++;
            anchorH.set(v, f.h);
            vid.set(k, v);
          }
          extra.push([nid, v, Math.max(d, 1e-3)]);
        }
      }
    return virt;
  }

  /**
   * Double-deck bridges: a bridge edge lying on top of a lower-layer bridge edge (overlapping in plan,
   * roughly parallel, higher OSM layer) is kept at least STACK_GAP above it, faded in over
   * STACK_FADE of graph distance from its own anchors. The lower deck is never moved.
   */
  /**
   * Edge-local height changes (e.h − before) made consistent at the nodes: the change at a node is the
   * largest change of a structure edge ending there (0 at anchors, at nodes with an ordinary road and
   * where no edge changed), and every edge blends from its own change to the node's over
   * NODE_BLEND (at most half its length) from that end. Edges without a change of their own follow
   * too, so ramps rise / fall with the deck they join.
   */
  private nodeConsistent(chainEdges: Edge[], before: Map<Edge, Float64Array>, anchorH: Map<number, number>): void {
    const NODE_BLEND = 100;
    const nodes = this.nodes, edges = this.edges;
    const delta = new Map<Edge, Float64Array>();
    let any = false;
    for (const e of chainEdges) {
      const b = before.get(e)!;
      const d = new Float64Array(e.n);
      for (let i = 0; i < e.n; i++) { d[i] = e.h[i] - b[i]; if (Math.abs(d[i]) > 1e-6) any = true; }
      delta.set(e, d);
    }
    if (!any) return;
    const nodeD = new Map<number, number>();
    const at = (nid: number): number => {
      let v = nodeD.get(nid);
      if (v !== undefined) return v;
      const nd = nodes[nid];
      let best = 0, fixed = anchorH.has(nid);
      if (!fixed)
        for (const r of nd.ends) {
          const f = edges[r >> 1];
          if (f.hidden) continue;
          const df = delta.get(f);
          if (!df) { fixed = true; break; } // an ordinary road (or a pier) meets here
          const x = r & 1 ? df[f.n - 1] : df[0];
          if (Math.abs(x) > Math.abs(best)) best = x;
        }
      v = fixed ? 0 : best;
      nodeD.set(nid, v);
      return v;
    };
    for (const e of chainEdges) {
      const d = delta.get(e)!;
      const b = before.get(e)!;
      const F = Math.max(1e-3, Math.min(NODE_BLEND, e.len / 2));
      const n0 = nodes[e.n0].clip ? d[0] : at(e.n0), n1 = nodes[e.n1].clip ? d[e.n - 1] : at(e.n1);
      const c0 = n0 - d[0], c1 = n1 - d[e.n - 1];
      if (Math.abs(c0) < 1e-6 && Math.abs(c1) < 1e-6) continue;
      for (let i = 0; i < e.n; i++) {
        const w = (q: number) => { if (q >= F) return 0; const t = 1 - q / F; return t * t * (3 - 2 * t); };
        e.h[i] = b[i] + d[i] + c0 * w(e.s[i]) + c1 * w(e.len - e.s[i]);
      }
    }
  }

  private stackDecks(chainEdges: Edge[], anchorDist: Map<Edge, Float64Array>): void {
    const edges = this.edges, grid = this.grid;
    const STACK_GAP = 5.5, STACK_FADE = 140, STACK_G = 0.05;
    const ups = chainEdges.filter((e) => e.chain === 'bridge' && e.style.kind !== 'path' && e.n >= 2).sort((a, b) => a.layer - b.layer || cmpEdge(a, b));
    if (ups.length < 2 || ups[0].layer === ups[ups.length - 1].layer) return;
    const seen = new Int32Array(this.nSeg);
    let stamp = 0;
    for (const e of ups) {
      const nearD = anchorDist.get(e);
      const lift = new Float64Array(e.n);
      for (let i = 0; i < e.n; i++) {
        const x = e.x[i], z = e.z[i];
        let j0 = i, j1 = i;
        while (j0 > 0 && e.s[i] - e.s[j0] < 2) j0--;
        while (j1 < e.n - 1 && e.s[j1] - e.s[i] < 2) j1++;
        let tx = e.x[j1] - e.x[j0], tz = e.z[j1] - e.z[j0];
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl; tz /= tl;
        let need = -Infinity;
        const r = e.style.hw + 12;
        stamp++;
        grid.forBox(x - r, z - r, x + r, z + r, (k) => {
          if (seen[k] === stamp) return;
          seen[k] = stamp;
          const f = edges[this.sEdge[k]];
          if (f.chain !== 'bridge' || f.hidden || f.layer >= e.layer || f.style.kind === 'path') return;
          if (Math.abs(tx * this.sdx[k] + tz * this.sdz[k]) < 0.8) return;
          const L = this.slen[k];
          let tp = (x - this.sx0[k]) * this.sdx[k] + (z - this.sz0[k]) * this.sdz[k];
          if (tp < 0 || tp > L) return;
          const px = this.sx0[k] + this.sdx[k] * tp - x, pz = this.sz0[k] + this.sdz[k] * tp - z;
          if (Math.sqrt(px * px + pz * pz) > Math.max(e.style.hw, f.style.hw)) return; // not on top of it
          const q = k - f.seg0;
          const hh = f.h[q] + ((f.h[q + 1] - f.h[q]) * tp) / (L || 1);
          if (hh + STACK_GAP > need) need = hh + STACK_GAP;
        });
        if (need <= e.h[i]) continue;
        const t = Math.min(1, (nearD ? nearD[i] : Infinity) / STACK_FADE);
        lift[i] = (need - e.h[i]) * t * t * (3 - 2 * t);
      }
      // grade-limited envelope along the edge: where the lower deck starts below, the lift ramps in
      // (≤ STACK_G) instead of jumping
      for (let i = 1; i < e.n; i++) lift[i] = Math.max(lift[i], lift[i - 1] - STACK_G * (e.s[i] - e.s[i - 1]));
      for (let i = e.n - 2; i >= 0; i--) lift[i] = Math.max(lift[i], lift[i + 1] - STACK_G * (e.s[i + 1] - e.s[i]));
      for (let i = 0; i < e.n; i++) e.h[i] += lift[i];
    }
  }

  /**
   * Parallel ways of one bridge: foot / cycle bridge edges running right beside a road bridge edge
   * (gap ≤ 2.5 m, faded out to 5 m; roughly parallel) take the road deck's height, faded in over
   * DECK_SHARE_FADE of graph distance from their own anchors (so their ends still meet the paths).
   */
  private shareDecks(chainEdges: Edge[], anchorDist: Map<Edge, Float64Array>): void {
    const edges = this.edges, grid = this.grid;
    const walks = chainEdges.filter((e) => e.chain === 'bridge' && e.style.kind === 'path' && e.n >= 2);
    if (!walks.length || !chainEdges.some((e) => e.chain === 'bridge' && e.style.kind === 'road')) return;
    const seen = new Int32Array(this.nSeg);
    let stamp = 0;
    for (const e of walks) {
      const nearD = anchorDist.get(e);
      const hw = e.style.hw;
      const nh = e.h.slice();
      for (let i = 0; i < e.n; i++) {
        const x = e.x[i], z = e.z[i];
        let j0 = i, j1 = i;
        while (j0 > 0 && e.s[i] - e.s[j0] < 2) j0--;
        while (j1 < e.n - 1 && e.s[j1] - e.s[i] < 2) j1++;
        let tx = e.x[j1] - e.x[j0], tz = e.z[j1] - e.z[j0];
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl; tz /= tl;
        let bestW = 0, sw = 0, swh = 0;
        const r = hw + 5 + 12;
        stamp++;
        grid.forBox(x - r, z - r, x + r, z + r, (k) => {
          if (seen[k] === stamp) return;
          seen[k] = stamp;
          const f = edges[this.sEdge[k]];
          if (f.chain !== 'bridge' || f.style.kind !== 'road' || f.hidden) return;
          const par = Math.abs(tx * this.sdx[k] + tz * this.sdz[k]);
          if (par < 0.8) return;
          const L = this.slen[k];
          let tp = (x - this.sx0[k]) * this.sdx[k] + (z - this.sz0[k]) * this.sdz[k];
          tp = tp < 0 ? 0 : tp > L ? L : tp;
          const px = this.sx0[k] + this.sdx[k] * tp - x, pz = this.sz0[k] + this.sdz[k] * tp - z;
          const gap = Math.sqrt(px * px + pz * pz) - hw - f.style.hw;
          const q = k - f.seg0;
          const hh = f.h[q] + ((f.h[q + 1] - f.h[q]) * tp) / (L || 1);
          const w = fadeW(gap, 2.5, 2.5) * fadeW(0.9 - par, 0, 0.1) * fadeW(Math.abs(hh - e.h[i]), 12, 3);
          if (w > 0) {
            if (w > bestW) bestW = w;
            sw += w;
            swh += w * hh;
          }
        });
        if (bestW <= 0) continue;
        const dA = nearD ? nearD[i] : Infinity;
        const t = Math.min(1, dA / DECK_SHARE_FADE);
        nh[i] = e.h[i] + (swh / sw - e.h[i]) * bestW * t * t * (3 - 2 * t);
      }
      e.h.set(nh);
    }
  }

  /**
   * Car tunnels under more than TUNNEL_MAX_COVER of ground are not carved (that would be a
   * canyon). Service / dead-end tunnels are dropped (the approach ends at the portal); through
   * roads are routed over the surface along the tunnel polyline if that stays drivable
   * (grade ≤ SURFACE_MAX_GRADE after along-road smoothing), otherwise dropped too.
   * Returns true if the edge was converted or hidden.
   */
  private deepTunnel(e: Edge, surfaceH: Float64Array): boolean {
    // every car tunnel is built as a covered tunnel (tube + lid) except dead-end stubs into a hill
    void surfaceH;
    const nodes = this.nodes;
    const others = (nid: number) => nodes[nid].ends.filter((r) => (r >> 1) !== e.id && !this.edges[r >> 1].hidden).length;
    const open = (nid: number) => !nodes[nid].clip && !this.joined.has(nid) && others(nid) === 0;
    const deadEnd = open(e.n0) || open(e.n1);
    if (!deadEnd) return false;
    let cover = 0;
    for (let i = 0; i < e.n; i++) {
      const r = this.es.sampleRaw(e.x[i], e.z[i]);
      if (r === r) cover = Math.max(cover, r - e.h[i]);
    }
    if (cover <= TUNNEL_MAX_COVER) return false;
    this.hide(e);
    return true;
  }

  /** Remove an edge from the network (no ribbon, no deform, not exported, not a junction branch). */
  hide(e: Edge): void {
    e.hidden = true;
    for (const nid of [e.n0, e.n1]) {
      const nd = this.nodes[nid];
      nd.ends = nd.ends.filter((r) => (r >> 1) !== e.id);
    }
  }

  /**
   * Minimal clearance where a bridge spans a car road (or a car tunnel passes under a car
   * road / rail): if the vertical gap is < CLEAR_MIN, bend the deck (floor) by a smooth crest
   * (dip) confined to this edge's span, zero at both ends, so the approaches are untouched.
   * If that would need a grade above `gMax`, or an end of the span is not known in this chunk
   * (clipped), the profile is left alone.
   */
  private clearance(e: Edge): void {
    const grid = this.grid, edges = this.edges, nodes = this.nodes;
    if (nodes[e.n0].clip || nodes[e.n1].clip || e.len < 1) return;
    const bridge = e.chain === 'bridge';
    if (!bridge && e.style.kind !== 'road') return;
    const CLEAR_MIN = 2.2, CLEAR_SET = 2.4;
    const gMax = bridge ? (e.style.kind === 'road' ? 0.12 : 0.25) : 0.25;
    const tmp = { x: 0, z: 0, h: 0, i: 0 };
    let best = 0, sA = Infinity, sB = -Infinity; // largest required |offset|, span of deficient crossings
    for (let i = 0; i < e.n - 1; i++) {
      const k = e.seg0 + i;
      const ax = this.sx0[k], az = this.sz0[k], bx = this.sx1[k], bz = this.sz1[k];
      const seen = new Set<number>();
      grid.forBox(Math.min(ax, bx), Math.min(az, bz), Math.max(ax, bx), Math.max(az, bz), (k2) => {
        if (seen.has(k2)) return;
        seen.add(k2);
        const f = edges[this.sEdge[k2]];
        if (f.chain || f === e || f.hidden) return;
        if (bridge ? !(f.style.kind === 'road' && f.style.drivable) : !(f.style.kind === 'road' || f.style.kind === 'rail')) return;
        const cx = this.sx0[k2], cz = this.sz0[k2], dx = this.sx1[k2], dz = this.sz1[k2];
        const r1x = bx - ax, r1z = bz - az, r2x = dx - cx, r2z = dz - cz;
        const den = r1x * r2z - r1z * r2x;
        if (Math.abs(den) < 1e-9) return;
        const t = ((cx - ax) * r2z - (cz - az) * r2x) / den;
        const u = ((cx - ax) * r1z - (cz - az) * r1x) / den;
        if (t < 0 || t > 1 || u < 0 || u > 1) return;
        // a road attached to the bridge / tunnel end touches it at their shared node: not a crossing
        for (const nid of [e.n0, e.n1]) {
          if (f.n0 !== nid && f.n1 !== nid) continue;
          const nd = nodes[nid];
          if (Math.hypot(ax + r1x * t - nd.x, az + r1z * t - nd.z) < 0.05) return;
        }
        const hc = this.sh0[k2] + (this.sh1[k2] - this.sh0[k2]) * u;
        const sc = this.ss0[k] + t * this.slen[k];
        this.pointAt(e, sc, tmp);
        const gap = bridge ? tmp.h - hc : hc - tmp.h;
        if (gap >= CLEAR_MIN || gap < -1) return; // clear, or not really stacked (data noise)
        const need = CLEAR_SET - gap;
        if (need > best) best = need;
        if (sc < sA) sA = sc;
        if (sc > sB) sB = sc;
      });
    }
    if (best <= 0) return;
    // plateau over all deficient crossings, smooth ramps to the span ends
    const a = sA, b = e.len - sB;
    if (Math.min(a, b) < 1) return;
    if ((1.5 * best) / Math.min(a, b) > gMax) {
      if (bridge) return; // a deck that cannot crest gently is left as it is
      best = (gMax * Math.min(a, b)) / 1.5; // tunnels: as much as the ramps allow (drivability)
    }
    const sign = bridge ? 1 : -1;
    for (let i = 0; i < e.n; i++) {
      const s = e.s[i];
      const t = s < sA ? s / a : s > sB ? (e.len - s) / b : 1;
      e.h[i] += sign * best * t * t * (3 - 2 * t);
    }
  }

  /**
   * Lower-priority ribbons running right alongside a more important one (sidewalks, cycle
   * tracks, service lanes; gap ≤ 2.5 m, roughly parallel) take over its surface height: on a
   * cross-slope their own flat cross-section would otherwise sit a few cm higher / lower, and the
   * terrain strip between the two could not meet both edges. Faded out between 2.5 and 5 m gap.
   * Processed in descending priority, so companions of companions are consistent.
   */
  private *companions(): Work {
    const edges = this.edges, grid = this.grid;
    const order = edges.filter((e) => !e.chain && !e.hidden && e.n >= 2 && e.style.prio < 5).sort((a, b) => b.style.prio - a.style.prio || cmpEdge(a, b));
    const seen = new Int32Array(this.nSeg);
    let stamp = 0;
    let yk1042 = 0;
    for (const e of order) {
      if (++yk1042 % 16 === 0) yield 'net:companions';
      let changed = false;
      const hw = e.style.hw;
      for (let i = 0; i < e.n; i++) {
        const x = e.x[i], z = e.z[i];
        // direction over ≥ ±2 m of samples (robust against sliver segments)
        let j0 = i, j1 = i;
        while (j0 > 0 && e.s[i] - e.s[j0] < 2) j0--;
        while (j1 < e.n - 1 && e.s[j1] - e.s[i] < 2) j1++;
        let tx = e.x[j1] - e.x[j0], tz = e.z[j1] - e.z[j0];
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl; tz /= tl;
        let bestW = 0, sw = 0, swh = 0;
        const r = hw + 5 + 5.3;
        stamp++;
        grid.forBox(x - r, z - r, x + r, z + r, (k) => {
          // (a segment is listed in every grid cell it overlaps: count it once, or the weights would
          // depend on the chunk's grid origin)
          if (seen[k] === stamp) return;
          seen[k] = stamp;
          const f = edges[this.sEdge[k]];
          if (f === e || f.chain || f.hidden || f.style.prio <= e.style.prio) return;
          const par = Math.abs(tx * this.sdx[k] + tz * this.sdz[k]);
          if (par < 0.8) return;
          const L = this.slen[k];
          let tp = (x - this.sx0[k]) * this.sdx[k] + (z - this.sz0[k]) * this.sdz[k];
          tp = tp < 0 ? 0 : tp > L ? L : tp; // (clamped: continuous across the dominant's joints)
          const px = this.sx0[k] + this.sdx[k] * tp - x, pz = this.sz0[k] + this.sdz[k] * tp - z;
          const gap = Math.sqrt(px * px + pz * pz) - hw - f.style.hw;
          const hh = this.sh0[k] + ((this.sh1[k] - this.sh0[k]) * tp) / (L || 1);
          // a road on another level is not a companion (faded, not cut off: no step where it starts)
          const w = fadeW(gap, 2.5, 2.5) * fadeW(Math.abs(hh - e.h[i]), 0.25, 0.15) * fadeW(0.9 - par, 0, 0.1);
          if (w > 0) {
            // all companions count, weighted (a hand-over between two of them is continuous)
            if (w > bestW) bestW = w;
            sw += w;
            swh += w * hh;
          }
        });
        if (bestW > 0) {
          const bestH = swh / sw;
          // keep node heights shared with bridges / tunnels / other roads: fade out within 6 m of the ends
          const endW = Math.min(1, Math.min(e.s[i], e.len - e.s[i]) / 6);
          e.h[i] += (bestH - e.h[i]) * bestW * endW;
          changed = true;
        }
      }
      if (changed)
        for (let i = 0; i < e.n - 1; i++) {
          this.sh0[e.seg0 + i] = e.h[i];
          this.sh1[e.seg0 + i] = e.h[i + 1];
        }
    }
  }

  /**
   * Terrain cross-slope along at-grade edges; paths and tracks on steep ground (> ~20 %) get a
   * cross-section tilted with the terrain instead of a flat bench cut into the slope (they are not
   * driven by cars; tilt from ~10 %, full from 20 %). The tilt fades out near junction ends.
   */
  private crossSlopes(): void {
    const hf = this.hf;
    const n0 = this.nSeg;
    this.st0 = new Float64Array(n0);
    this.st1 = new Float64Array(n0);
    for (const e of this.edges) {
      if (e.chain || e.hidden || e.n < 2) continue;
      const n = e.n;
      const cs = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const j0 = Math.max(0, i - 1), j1 = Math.min(n - 1, i + 1);
        let tx = e.x[j1] - e.x[j0], tz = e.z[j1] - e.z[j0];
        const l = Math.hypot(tx, tz) || 1;
        tx /= l; tz /= l;
        const nx = -tz, nz = tx;
        cs[i] = (hf.at(e.x[i] + nx * 4, e.z[i] + nz * 4) - hf.at(e.x[i] - nx * 4, e.z[i] - nz * 4)) / 8;
      }
      e.cs = cs;
      const k = e.style.key;
      if (!(k.startsWith('path') || k.startsWith('track'))) continue;
      const tilt = new Float64Array(n);
      let any = false;
      for (let i = 0; i < n; i++) {
        const a = Math.abs(cs[i]);
        const w = a <= 0.1 ? 0 : a >= 0.2 ? 1 : ((a - 0.1) / 0.1) ** 2 * (3 - 2 * (a - 0.1) / 0.1);
        tilt[i] = Math.sign(cs[i]) * Math.min(0.8, a) * w;
        if (tilt[i] !== 0) any = true;
      }
      if (!any) continue;
      // smooth along the edge, fade near junction ends (blends) and dead-end / partner joins
      for (let pass = 0; pass < 2; pass++) {
        const c = tilt.slice();
        for (let i = 1; i < n - 1; i++) tilt[i] = 0.25 * c[i - 1] + 0.5 * c[i] + 0.25 * c[i + 1];
      }
      for (let i = 0; i < n; i++) {
        const d0 = e.s[i], d1 = e.len - e.s[i];
        let f = 1;
        if (!this.nodes[e.n0].clip) f = Math.min(f, d0 / 6);
        if (!this.nodes[e.n1].clip) f = Math.min(f, d1 / 6);
        tilt[i] *= Math.max(0, Math.min(1, f));
      }
      e.tilt = tilt;
      for (let i = 0; i < n - 1; i++) {
        this.st0[e.seg0 + i] = tilt[i];
        this.st1[e.seg0 + i] = tilt[i + 1];
      }
    }
  }

  /**
   * Vertical separation where a ribbon crosses a bridge or tunnel without a shared node.
   * Required gap: 4.5 m over a car road, 2.6 m over anything else. Remedies, in order: a crest on
   * the bridge inside its own span (cars ≤ 12 %, footbridges any grade); then a dip of the lower
   * road (or tunnel floor) whose depth is a function of the graph distance from the crossing, so
   * it carries smoothly across nodes onto the adjoining edges (C0 everywhere, grade-limited); a
   * very short car bridge that still cannot clear is made at-grade. Bridges / decks are never
   * lowered; rails are never dipped.
   */
  private *separate(): Work {
    const edges = this.edges, grid = this.grid, nodes = this.nodes;
    type X = { e: Edge; f: Edge; se: number; sf: number; he: number; hf: number; sin: number; key: number };
    const xs: X[] = [];
    let yk1164 = 0;
    for (const e of edges) {
      if (++yk1164 % 32 === 0) yield 'net:separate';
      if (e.hidden || e.n < 2 || e.chain === 'pier') continue;
      for (let i = 0; i < e.n - 1; i++) {
        const k = e.seg0 + i;
        const ax = this.sx0[k], az = this.sz0[k], bx = this.sx1[k], bz = this.sz1[k];
        grid.forBox(Math.min(ax, bx), Math.min(az, bz), Math.max(ax, bx), Math.max(az, bz), (k2) => {
          const f = edges[this.sEdge[k2]];
          if (f.id <= e.id || f.hidden || f.chain === 'pier') return;
          const cx = this.sx0[k2], cz = this.sz0[k2], dx = this.sx1[k2], dz = this.sz1[k2];
          const r1x = bx - ax, r1z = bz - az, r2x = dx - cx, r2z = dz - cz;
          const den = r1x * r2z - r1z * r2x;
          if (Math.abs(den) < 1e-9) return;
          const t = ((cx - ax) * r2z - (cz - az) * r2x) / den;
          const u = ((cx - ax) * r1z - (cz - az) * r1x) / den;
          if (t < 0 || t > 1 || u < 0 || u > 1) return;
          const px = ax + r1x * t, pz = az + r1z * t;
          for (const nid of [e.n0, e.n1]) {
            if (f.n0 !== nid && f.n1 !== nid) continue;
            if (Math.hypot(px - nodes[nid].x, pz - nodes[nid].z) < 0.5) return; // touching at their shared node
          }
          const sin = Math.abs(den) / (Math.hypot(r1x, r1z) * Math.hypot(r2x, r2z));
          xs.push({
            e, f, se: this.ss0[k] + t * this.slen[k], sf: this.ss0[k2] + u * this.slen[k2],
            he: this.sh0[k] + (this.sh1[k] - this.sh0[k]) * t, hf: this.sh0[k2] + (this.sh1[k2] - this.sh0[k2]) * u,
            sin, key: Math.round(px * 10) * 1e7 + Math.round(pz * 10),
          });
        });
      }
    }
    if (!xs.length) return;
    xs.sort((a, b) => a.key - b.key);
    const crest = new Map<Edge, Float64Array>();
    const dip = new Map<Edge, Float64Array>();
    const arr = (m: Map<Edge, Float64Array>, e: Edge) => {
      let a = m.get(e);
      if (!a) m.set(e, (a = new Float64Array(e.n)));
      return a;
    };
    const isCar = (e: Edge) => e.style.kind === 'road' && e.style.drivable;
    const rk = (x: Edge) => (isCar(x) ? 100 : x.style.kind === 'rail' ? 0 : 50) + x.style.prio;
    // 1) at-grade crossings without a node: one surface. Most important roads first, each
    //    adoption applied at once so that later (less important) ones follow the updated surface.
    const tmpP = { x: 0, z: 0, h: 0, i: 0 };
    const plain = xs.filter((c) => !c.e.chain && !c.f.chain);
    plain.sort((a, b) => Math.max(rk(b.e), rk(b.f)) - Math.max(rk(a.e), rk(a.f)) || Math.min(rk(b.e), rk(b.f)) - Math.min(rk(a.e), rk(a.f)) || a.key - b.key);
    let yk1209 = 0;
    for (const c of plain) {
      if (++yk1209 % 32 === 0) yield 'net:separate';
      this.pointAt(c.e, c.se, tmpP);
      const he = tmpP.h;
      this.pointAt(c.f, c.sf, tmpP);
      const g = tmpP.h - he;
      if (Math.abs(g) < 0.04 || Math.abs(g) >= 2) continue;
      const minor = rk(c.e) !== rk(c.f) ? (rk(c.e) < rk(c.f) ? c.e : c.f) : this.tieLess(c.e, c.se, c.f, c.sf) ? c.f : c.e;
      const dom = minor === c.e ? c.f : c.e;
      const cr = new Map<Edge, Float64Array>(), dp = new Map<Edge, Float64Array>();
      this.adopt(minor, minor === c.e ? c.se : c.sf, dom, minor === c.e ? c.sf : c.se, isCar(minor) ? 0.08 : 0.2, arr, cr, dp);
      for (const [e, o] of cr) { for (let i = 0; i < e.n; i++) e.h[i] += o[i]; this.syncEdge(e); }
      for (const [e, o] of dp) { for (let i = 0; i < e.n; i++) e.h[i] -= o[i]; this.syncEdge(e); }
    }
    // 2) bridges / tunnels (and plain roads stacked ≥ 2 m): clearance
    let yk1223 = 0;
    for (const c of xs) {
      if (++yk1223 % 16 === 0) yield 'net:separate';
      if (!c.e.chain && !c.f.chain) {
        this.pointAt(c.e, c.se, tmpP);
        c.he = tmpP.h;
        this.pointAt(c.f, c.sf, tmpP);
        c.hf = tmpP.h;
        if (Math.abs(c.hf - c.he) < 2) continue;
      }
      // which one is below
      let U: Edge, L: Edge, sU: number, sL: number, hU: number, hL: number;
      const eBelow = c.e.chain === 'tunnel' && c.f.chain !== 'tunnel' ? true
        : c.f.chain === 'tunnel' && c.e.chain !== 'tunnel' ? false
        : c.e.chain === 'bridge' && c.f.chain !== 'bridge' ? false
        : c.f.chain === 'bridge' && c.e.chain !== 'bridge' ? true
        : c.he < c.hf;
      if (eBelow) { L = c.e; U = c.f; sL = c.se; sU = c.sf; hL = c.he; hU = c.hf; }
      else { L = c.f; U = c.e; sL = c.sf; sU = c.se; hL = c.hf; hU = c.he; }
      // a car tunnel's tube (4.9 m incl. roof) must fit under what crosses it
      const S = L.chain === 'tunnel' && isCar(L) ? 5.1 : isCar(L) ? 4.5 : 2.6;
      const g = hU - hL;
      const wp = (U.style.hw + L.style.hw) / Math.max(0.3, c.sin) + 1;
      if (g >= S || g < -3) continue;
      // a very short car bridge that cannot clear the road under it: it is really at grade
      if (U.chain === 'bridge' && U.len < 12 && g < 1 && isCar(L) && isCar(U)) {
        U.chain = null;
        U.brunnel = 'none';
        for (let i = 0; i < U.n; i++) U.h[i] = this.hf.at(U.x[i], U.z[i]);
        smoothProfile(U, 8);
        continue;
      }
      let need = S - g;
      // 1) crest on the bridge within its span
      if (U.chain === 'bridge' && !nodes[U.n0].clip && !nodes[U.n1].clip) {
        const gU = U.style.kind === 'rail' ? 0.05 : isCar(U) ? 0.12 : 1.5;
        const a = sU - wp, b = U.len - sU - wp;
        const dmin = Math.min(a, b);
        if (dmin <= 0.5 && !isCar(U) && U.style.kind !== 'rail') {
          // a footbridge too short to rise over what it crosses: drop it rather than dig the road
          this.hide(U);
          continue;
        }
        if (dmin > 0.5) {
          const amp = Math.min(need, (gU * dmin) / 1.5);
          const o = arr(crest, U);
          for (let i = 0; i < U.n; i++) {
            const s = U.s[i];
            const t = s < sU - wp ? s / a : s > sU + wp ? (U.len - s) / b : 1;
            const v = amp * t * t * (3 - 2 * t);
            if (v > o[i]) o[i] = v;
          }
          need -= amp;
        }
      }
      if (need <= 0.02 || L.style.kind === 'rail' || L.chain === 'bridge') continue;
      // 2) dip of the lower road, by graph distance from the crossing (shared across nodes)
      const gL = isCar(L) ? 0.1 : 0.25;
      const R = (1.5 * need) / gL;
      this.dipAround(L, sL, wp, need, R, arr, dip);
    }
    for (const [e, o] of crest) for (let i = 0; i < e.n; i++) e.h[i] += o[i];
    for (const [e, o] of dip) for (let i = 0; i < e.n; i++) e.h[i] -= o[i];
    this.syncSegHeights();
  }

  /**
   * Make `minor` follow `dom`'s surface wherever its centreline lies on dom's ribbon around the
   * crossing (sample by sample: dom may slope along the overlap), and ramp the offset out beyond the
   * overlap with grade `g` — across nodes if needed.
   */
  private adopt(minor: Edge, sm: number, dom: Edge, sd: number, g: number,
    arr: (m: Map<Edge, Float64Array>, e: Edge) => Float64Array, crest: Map<Edge, Float64Array>, dip: Map<Edge, Float64Array>): [number, number] {
    // dom segments near the crossing
    const segs: number[] = [];
    // following itself (hairpin): only dom's stretch nearer to sd than to sm
    const win = minor === dom ? Math.min(40, Math.abs(sm - sd) / 2) : 40;
    for (let i = 0; i < dom.n - 1; i++) {
      const k = dom.seg0 + i;
      if (this.ss0[k] + this.slen[k] >= sd - win && this.ss0[k] <= sd + win) segs.push(k);
    }
    const mseg = Int32Array.from(segs);
    const lim = dom.style.hw + minor.style.hw + 0.3;
    const n = minor.n;
    const delta = new Float64Array(n).fill(NaN);
    // contiguous overlap around the crossing
    let ic = 0;
    while (ic + 1 < n && minor.s[ic + 1] <= sm) ic++;
    const on = (i: number) => {
      const x = minor.x[i], z = minor.z[i];
      let best = Infinity;
      for (let q = 0; q < mseg.length; q++) {
        const k = mseg[q];
        const d = distSeg(x, z, this.sx0[k], this.sz0[k], this.sx1[k], this.sz1[k]);
        if (d < best) best = d;
      }
      return best <= lim;
    };
    let i0 = ic + 1, i1 = ic;
    while (i0 - 1 >= 0 && on(i0 - 1)) i0--;
    while (i1 + 1 < n && on(i1 + 1)) i1++;
    if (i1 < i0) { i0 = ic; i1 = Math.min(n - 1, ic + 1); }
    for (let i = i0; i <= i1; i++) {
      const hm = this.masterH(mseg, minor.x[i], minor.z[i]);
      delta[i] = hm === hm ? hm - minor.h[i] : 0;
    }
    const put = (i: number, v: number) => {
      if (v > 0) { const o = arr(crest, minor); if (v > o[i]) o[i] = v; }
      else if (v < 0) { const o = arr(dip, minor); if (-v > o[i]) o[i] = -v; }
    };
    for (let i = i0; i <= i1; i++) put(i, delta[i]);
    const ramp = (dv: number, from: number, dir: number) => {
      if (Math.abs(dv) < 0.005) return;
      const R = (1.5 * Math.abs(dv)) / g;
      const sh = (d: number) => { if (d >= R) return 0; const t = 1 - d / R; return dv * t * t * (3 - 2 * t); };
      let i = from + dir;
      for (; i >= 0 && i < n; i += dir) {
        const d = Math.abs(minor.s[i] - minor.s[from]);
        if (d >= R) return;
        put(i, sh(d));
      }
      // continue past the edge end along the graph
      const dEnd = dir > 0 ? minor.len - minor.s[from] : minor.s[from];
      // (never into a more important edge: a minor road does not bend the roads it joins)
      const rm = this.surfRank(minor);
      if (dEnd < R) this.rampFrom([[dir > 0 ? minor.n1 : minor.n0, dEnd]], Math.abs(dv), R, (f) => f === minor || f === dom || this.surfRank(f) > rm, arr, dv > 0 ? crest : dip);
    };
    ramp(delta[i0], i0, -1);
    ramp(delta[i1], i1, +1);
    return [i0, i1];
  }

  /** Accumulate a dip of `depth` over [s0−wp, s0+wp] of edge L, ramping to 0 over graph distance R (max over dips). */
  private dipAround(L: Edge, s0: number, wp: number, depth: number, R: number,
    arr: (m: Map<Edge, Float64Array>, e: Edge) => Float64Array, dip: Map<Edge, Float64Array>): void {
    const nodes = this.nodes, edges = this.edges;
    const shape = (dist: number) => {
      if (dist <= 0) return depth;
      if (dist >= R) return 0;
      const t = 1 - dist / R;
      return depth * t * t * (3 - 2 * t);
    };
    // own edge
    const o = arr(dip, L);
    for (let i = 0; i < L.n; i++) o[i] = Math.max(o[i], shape(Math.abs(L.s[i] - s0) - wp));
    this.rampFrom([[L.n0, Math.max(0, s0 - wp)], [L.n1, Math.max(0, L.len - s0 - wp)]], depth, R, (f) => f === L, arr, dip);
  }

  /**
   * Accumulate (max) a ramp of `depth` at the seed nodes (with their start distances) falling to 0
   * over graph distance R, onto every edge reached except `skip`ped ones.
   */
  private rampFrom(seeds: [number, number][], depth: number, R: number, skip: (f: Edge) => boolean,
    arr: (m: Map<Edge, Float64Array>, e: Edge) => Float64Array, out: Map<Edge, Float64Array>): void {
    const nodes = this.nodes, edges = this.edges;
    const shape = (dist: number) => {
      if (dist <= 0) return depth;
      if (dist >= R) return 0;
      const t = 1 - dist / R;
      return depth * t * t * (3 - 2 * t);
    };
    const dist = new Map<number, number>();
    const open: number[] = [];
    const seed = (nid: number, d: number) => {
      if (nodes[nid].clip || d >= R) return;
      if (d < (dist.get(nid) ?? Infinity)) { if (!dist.has(nid)) open.push(nid); dist.set(nid, d); }
    };
    for (const [nid, d] of seeds) seed(nid, d);
    while (open.length) {
      let bi = 0;
      for (let i = 1; i < open.length; i++) if (dist.get(open[i])! < dist.get(open[bi])!) bi = i;
      const u = open[bi];
      open.splice(bi, 1);
      const du = dist.get(u)!;
      for (const r of nodes[u].ends) {
        const f = edges[r >> 1];
        if (f.hidden || skip(f)) continue;
        seed(r & 1 ? f.n0 : f.n1, du + f.len);
      }
    }
    for (const [nid, dn] of dist) {
      for (const r of nodes[nid].ends) {
        const f = edges[r >> 1];
        if (f.hidden || skip(f)) continue;
        const of = arr(out, f);
        const atStart = (r & 1) === 0;
        for (let i = 0; i < f.n; i++) {
          const dd = dn + (atStart ? f.s[i] : f.len - f.s[i]);
          if (dd >= R) continue;
          const v = shape(dd);
          if (v > of[i]) of[i] = v;
        }
      }
    }
  }

  /**
   * Deterministic tie-break between two equally important edges at a place where both are known
   * (a contact / crossing / node), from local geometry only (edge ids and extents differ between
   * chunks): style, width, then the direction (mod π) of each at the given arc lengths.
   */
  private tieLess(a: Edge, sa: number, b: Edge, sb: number): boolean {
    if (a.style.key !== b.style.key) return a.style.key < b.style.key;
    const ang = (e: Edge, s: number) => {
      const p = { x: 0, z: 0, h: 0, i: 0 };
      this.pointAt(e, s + 1, p);
      const x1 = p.x, z1 = p.z;
      this.pointAt(e, s - 1, p);
      let a = Math.atan2(z1 - p.z, x1 - p.x);
      if (a < 0) a += Math.PI;
      if (a >= Math.PI - 1e-9) a -= Math.PI;
      return Math.round(a * 1e4);
    };
    const qa = ang(a, sa), qb = ang(b, sb);
    if (qa !== qb) return qa < qb;
    return cmpEdge(a, b) < 0;
  }

  /** importance for surface ownership: bridges / tunnels / piers, then car roads, paths, rail; then priority */
  private surfRank(e: Edge): number {
    const car = e.style.kind === 'road' && e.style.drivable;
    return (e.chain === 'bridge' || e.chain === 'tunnel' ? 1000 : 0) + (car ? 100 : e.style.kind === 'rail' ? 0 : 50) + e.style.prio;
  }

  /**
   * Ribbons overlapping in plan (one's centreline inside the other's ribbon) whose surfaces are
   * less than SEP_MIN apart vertically are one driving surface: the less important one follows
   * the more important one through the overlap and ramps back out (≤ 8 % cars, ≤ 20 % others,
   * across nodes). Covers what the centreline-crossing pass in separate() cannot see: parallel /
   * merging carriageways, side-by-side ribbons, paths on a road, approaches next to portals and
   * decks. Surfaces SEP_MIN or more apart are separate levels and left alone.
   */
  private *contacts(): Work {
    const SEP_MIN = 2.2;
    const edges = this.edges, grid = this.grid;
    type C = { a: Edge; b: Edge; sa: number; sb: number; g: number; pk: number };
    const best = new Map<number, C>();
    const ne = edges.length;
    const tcd = performance.now();
    const ginv = 1 / grid.cell, gst = grid.start, git = grid.items;
    const { sEdge, slen, ss0, sx0, sz0, sx1, sz1, sdx, sdz, sh0, sh1 } = this;
    let yk1462 = 0;
    for (const e of edges) {
      if (++yk1462 % 32 === 0) yield 'net:contacts';
      if (e.hidden || e.n < 2) continue;
      const hw = e.style.hw;
      for (let i = 0; i < e.n; i++) {
        const x = e.x[i], z = e.z[i];
        // (the grid boxes already carry each segment's own half width)
        const r = hw + 0.01;
        const cx0 = Math.max(0, Math.floor((x - r - grid.minX) * ginv)), cz0 = Math.max(0, Math.floor((z - r - grid.minZ) * ginv));
        const cx1 = Math.min(grid.nx - 1, Math.floor((x + r - grid.minX) * ginv)), cz1 = Math.min(grid.nz - 1, Math.floor((z + r - grid.minZ) * ginv));
        const si = e.s[i], hi = e.h[i];
        for (let cz = cz0; cz <= cz1; cz++)
          for (let cx = cx0; cx <= cx1; cx++) {
            const c = cz * grid.nx + cx;
            for (let q = gst[c], q1 = gst[c + 1]; q < q1; q++) {
              const k = git[q];
              const fid = sEdge[k];
              const L = slen[k];
              // own nearby segments (the common case): skip before any projection
              if (fid === e.id && Math.max(Math.abs(ss0[k] - si), Math.abs(ss0[k] + L - si)) < 6 * hw + 4) continue;
              const f = edges[fid];
              if (f.hidden) continue;
              const lim = hw + f.style.hw;
              let t = L > 0 ? ((x - sx0[k]) * sdx[k] + (z - sz0[k]) * sdz[k]) / L : 0;
              t = t < 0 ? 0 : t > 1 ? 1 : t;
              const px = sx0[k] + (sx1[k] - sx0[k]) * t - x, pz = sz0[k] + (sz1[k] - sz0[k]) * t - z;
              if (px * px + pz * pz > lim * lim) continue;
              // the same edge folding back onto itself (hairpins): only stretches far apart along it
              if (f === e && Math.abs(ss0[k] + t * L - si) < 3 * lim + 4) continue;
              const g = Math.abs(sh0[k] + (sh1[k] - sh0[k]) * t - hi);
              // (a hairpin overlapping itself only when its two stretches are clearly apart: sample() blends
              // nearby levels continuously, and pulling one stretch onto the other near the tip kinks it)
              if (g < (f === e ? 0.4 : 0.03) || g >= SEP_MIN) continue;
              // one contact per (pair, 40 m cell of the plane), the worst one (ties: by position)
              const key = (Math.min(e.id, fid) * ne + Math.max(e.id, fid)) * 1e6 + (Math.floor(x / 40) & 1023) * 1024 + (Math.floor(z / 40) & 1023);
              const cc = best.get(key);
              const pk = Math.round(x * 16) * 4e8 + Math.round(z * 16);
              if (!cc || g > cc.g + 1e-9 || (Math.abs(g - cc.g) <= 1e-9 && pk < cc.pk)) best.set(key, { a: e, b: f, sa: si, sb: ss0[k] + t * L, g, pk });
            }
          }
      }
    }
    this.msContactDetect = performance.now() - tcd;
    if (!best.size) return;
    const list = [...best.values()];
    this.nContacts = list.length;
    const rk = (e: Edge) => this.surfRank(e);
    list.sort((p, q) => Math.max(rk(q.a), rk(q.b)) - Math.max(rk(p.a), rk(p.b)) || Math.min(rk(q.a), rk(q.b)) - Math.min(rk(p.a), rk(p.b)) || q.g - p.g || p.pk - q.pk);
    const arr = (m: Map<Edge, Float64Array>, e: Edge) => {
      let a = m.get(e);
      if (!a) m.set(e, (a = new Float64Array(e.n)));
      return a;
    };
    const tmp = { x: 0, z: 0, h: 0, i: 0 };
    const isCar = (e: Edge) => e.style.kind === 'road' && e.style.drivable;
    const locks = new Map<Edge, { r: number; w: Float64Array }[]>();
    /** rank of the most important surface holding edge e at arc length s (lock weight > 0.5), or -1 */
    const heldBy = (e: Edge, s: number): number => {
      const ls = locks.get(e);
      if (!ls) return -1;
      this.pointAt(e, s, tmp);
      const i = tmp.i, j = Math.min(e.n - 1, i + 1);
      let r = -1;
      for (const l of ls) if (Math.max(l.w[i], l.w[j]) > 0.5 && l.r > r) r = l.r;
      return r;
    };
    let yk1527 = 0;
    for (const c of list) {
      if (++yk1527 % 16 === 0) yield 'net:contacts';
      let minor = rk(c.a) !== rk(c.b) ? (rk(c.a) < rk(c.b) ? c.a : c.b) : this.tieLess(c.a, c.sa, c.b, c.sb) ? c.b : c.a;
      let dom = minor === c.a ? c.b : c.a;
      let sm = minor === c.a ? c.sa : c.sb, sd = minor === c.a ? c.sb : c.sa;
      // the minor already held there on a more important surface (e.g. a deck end): the other one
      // follows it instead (unless that one is held just as firmly)
      if (c.a !== c.b) {
        const hm0 = heldBy(minor, sm), hd0 = heldBy(dom, sd);
        if (hm0 > rk(dom) && hd0 < Math.max(hm0, rk(minor)) && dom.chain !== 'bridge') {
          const t = minor; minor = dom; dom = t;
          const u = sm; sm = sd; sd = u;
        }
      }
      if (c.a === c.b) { minor = c.a; sm = Math.max(c.sa, c.sb); sd = Math.min(c.sa, c.sb); } // self: the later stretch follows
      if (minor.chain === 'bridge' && dom.chain !== 'bridge') continue; // decks are never pulled down
      this.pointAt(minor, sm, tmp);
      const hm = tmp.h;
      this.pointAt(dom, sd, tmp);
      const g = Math.abs(tmp.h - hm);
      if (g < 0.03 || g >= SEP_MIN) continue;
      const cr = new Map<Edge, Float64Array>(), dp = new Map<Edge, Float64Array>();
      const [i0, i1] = this.adopt(minor, sm, dom, sd, isCar(minor) ? 0.08 : 0.2, arr, cr, dp);
      // an earlier (more important) adoption is not undone by a later one: its stretch is locked
      // (weight 1, fading out over 10 m), later offsets are scaled by 1 − lock there
      // (a lock only holds against a less important dom than the one that set it)
      const rd = rk(dom);
      const keepW = (e: Edge, i: number) => {
        const ls = locks.get(e);
        if (!ls) return 1;
        let w = 0;
        for (const l of ls) if (l.r > rd && l.w[i] > w) w = l.w[i];
        return 1 - w;
      };
      for (const [e, o] of cr) { for (let i = 0; i < e.n; i++) e.h[i] += o[i] * keepW(e, i); this.syncEdge(e); }
      for (const [e, o] of dp) { for (let i = 0; i < e.n; i++) e.h[i] -= o[i] * keepW(e, i); this.syncEdge(e); }
      if (i1 >= i0) {
        let ls = locks.get(minor);
        if (!ls) locks.set(minor, (ls = []));
        let l = ls.find((q) => q.r === rd);
        if (!l) ls.push((l = { r: rd, w: new Float64Array(minor.n) }));
        const a = minor.s[i0], b = minor.s[i1];
        for (let i = 0; i < minor.n; i++) {
          const d = Math.max(0, a - minor.s[i], minor.s[i] - b);
          const w = Math.max(0, 1 - d / 10);
          if (w > l.w[i]) l.w[i] = w;
        }
      }
    }
    for (const [e, ls] of locks)
      for (const l of ls) {
        if (l.w[0] > 0.5) e.pin0 = Math.max(e.pin0, l.r);
        if (l.w[e.n - 1] > 0.5) e.pin1 = Math.max(e.pin1, l.r);
      }
  }

  /**
   * Final guarantee: every edge meeting at a node has exactly the same height there. One height
   * per node (its master end: bridge / tunnel / pier first, then car roads, then priority); every
   * other edge gets a correction equal to its mismatch at the node, fading out smoothly along the
   * edge over max(12 m, 1.5·|mismatch| / 8 %) (clipped to the edge length, so a short edge between
   * two corrected nodes is carried by both ends' corrections and meets both exactly).
   */
  agreeNodes(): void {
    const nodes = this.nodes, edges = this.edges;
    const H = new Float64Array(nodes.length).fill(NaN);
    for (let nid = 0; nid < nodes.length; nid++) {
      const nd = nodes[nid];
      if (nd.clip) continue;
      let bestR = -Infinity, h = NaN, cnt = 0;
      let bestE: Edge | null = null, bestS = 0;
      for (const r of nd.ends) {
        const e = edges[r >> 1];
        if (e.hidden || e.n < 2) continue;
        cnt++;
        // an end the contact pass put onto a more important surface carries that surface's rank
        const rr = Math.max(this.surfRank(e), r & 1 ? e.pin1 : e.pin0) * 1000 + e.style.hw;
        const se = r & 1 ? e.len - 1 : 1;
        if (rr > bestR + 1e-9 || (Math.abs(rr - bestR) <= 1e-9 && this.tieLess(e, se, bestE!, bestS))) { bestR = rr; bestE = e; bestS = se; h = r & 1 ? e.h[e.n - 1] : e.h[0]; }
      }
      if (cnt >= 2) H[nid] = h;
    }
    for (const e of edges) {
      if (e.hidden || e.n < 2) continue;
      const d0 = H[e.n0] === H[e.n0] ? H[e.n0] - e.h[0] : 0;
      const d1 = H[e.n1] === H[e.n1] ? H[e.n1] - e.h[e.n - 1] : 0;
      if (Math.abs(d0) < 1e-9 && Math.abs(d1) < 1e-9) continue;
      const g = e.style.kind === 'road' && e.style.drivable ? 0.08 : 0.2;
      // (not clipped to the length at a clipped far end: the edge goes on beyond the known data)
      const R0 = Math.min(nodes[e.n1].clip ? Infinity : e.len, Math.max(12, (1.5 * Math.abs(d0)) / g));
      const R1 = Math.min(nodes[e.n0].clip ? Infinity : e.len, Math.max(12, (1.5 * Math.abs(d1)) / g));
      for (let i = 0; i < e.n; i++) {
        const s = e.s[i];
        let c = 0;
        if (d0 !== 0 && s < R0) { const t = 1 - s / R0; c += d0 * t * t * (3 - 2 * t); }
        if (d1 !== 0 && e.len - s < R1) { const t = 1 - (e.len - s) / R1; c += d1 * t * t * (3 - 2 * t); }
        e.h[i] += c;
      }
      // exact ends (float noise)
      if (H[e.n0] === H[e.n0]) e.h[0] = H[e.n0];
      if (H[e.n1] === H[e.n1]) e.h[e.n - 1] = H[e.n1];
    }
  }

  /**
   * Vertical curves for car roads: at every node the two most important, most collinear plain
   * car-road ends are linked; the profiles along each resulting chain are low-passed together
   * (triangle kernel of half-width W, chain ends kept exact), so grades carry on through nodes and
   * short edges instead of kinking. Decks / tunnels are not changed (chains end at them).
   */
  private smoothChains(W: number): void {
    const nodes = this.nodes, edges = this.edges;
    const ok = (e: Edge) => !e.hidden && !e.chain && e.n >= 2 && e.style.kind === 'road' && e.style.drivable;
    const link = new Map<number, number>(); // endRef → endRef continuing it
    for (const nd of nodes) {
      if (nd.clip) continue;
      const ends = nd.ends.filter((r) => ok(edges[r >> 1]));
      if (ends.length < 2) continue;
      // a deck / tunnel end at the node fixes its height: chains end there
      if (nd.ends.some((r) => { const f = edges[r >> 1]; return !f.hidden && (f.chain === 'bridge' || f.chain === 'tunnel'); })) continue;
      const dir = ends.map((r) => this.branchDir(r));
      let best = -Infinity, pa = -1, pb = -1;
      for (let i = 0; i < ends.length; i++)
        for (let j = i + 1; j < ends.length; j++) {
          const d = dir[i].dx * dir[j].dx + dir[i].dz * dir[j].dz;
          if (d > -0.6) continue;
          const ei = edges[ends[i] >> 1], ej = edges[ends[j] >> 1];
          const sc = Math.min(ei.style.prio, ej.style.prio) * 10 - d;
          if (sc > best) { best = sc; pa = ends[i]; pb = ends[j]; }
        }
      if (pa < 0 || (pa >> 1) === (pb >> 1)) continue;
      link.set(pa, pb);
      link.set(pb, pa);
    }
    const done = new Uint8Array(edges.length);
    for (const e0 of edges) {
      if (!ok(e0) || done[e0.id]) continue;
      // walk back to the chain start
      let cur = e0.id * 2; // start end of e0
      for (let guard = 0; guard < 1000 && link.has(cur); guard++) {
        const o = link.get(cur)!;
        const nxt = (o >> 1) * 2 + (1 - (o & 1)); // the far end of the linked edge
        if ((nxt >> 1) === e0.id) break; // loop
        cur = nxt;
      }
      // cur = an end where the chain starts; walk forward
      const seq: [Edge, boolean][] = [];
      let r = cur;
      for (let guard = 0; guard < 1000; guard++) {
        const e = edges[r >> 1];
        if (done[e.id]) break;
        done[e.id] = 1;
        const rev = (r & 1) === 1; // entering at its end: traverse reversed
        seq.push([e, rev]);
        const far = (e.id * 2) + (rev ? 0 : 1);
        const o = link.get(far);
        if (o === undefined) break;
        r = o;
      }
      // concatenated profile
      const S: number[] = [], Hh: number[] = [];
      let off = 0;
      for (const [e, rev] of seq) {
        for (let k = 0; k < e.n; k++) {
          const i = rev ? e.n - 1 - k : k;
          const sv = off + (rev ? e.len - e.s[i] : e.s[i]);
          if (k === 0 && S.length) continue; // shared node sample
          S.push(sv); Hh.push(e.h[i]);
        }
        off += e.len;
      }
      if (S.length < 3 || off < 2) continue;
      const fake = { n: S.length, s: Float64Array.from(S), h: Float64Array.from(Hh), len: off } as unknown as Edge;
      smoothProfile(fake, W);
      // then curvature-limited: what the low-pass leaves above CHAIN_KMAX (wavy DEM on steep
      // slopes, hairpins) is spread into longer vertical curves; chain ends (decks, tunnels,
      // clips, branch ends) keep height and grade
      const pin = new Uint8Array(fake.n);
      for (let i = 0; i < fake.n; i++) if (fake.s[i] <= 1 || fake.s[i] >= off - 1) pin[i] = 1;
      pin[0] = 1; pin[fake.n - 1] = 1;
      if (!((globalThis as { __roadsSkip?: string }).__roadsSkip ?? '').includes('cfit')) fitCurve(fake.s, Float64Array.from(fake.h), pin, fake.h, CHAIN_KMAX, BLEND_ELL);
      // write back
      let q = 0;
      for (const [e, rev] of seq) {
        for (let k = 0; k < e.n; k++) {
          const i = rev ? e.n - 1 - k : k;
          if (k === 0 && q > 0) { e.h[i] = fake.h[q - 1]; continue; }
          e.h[i] = fake.h[q++];
        }
      }
    }
    this.syncSegHeights();
  }

  /** Branch direction of an edge end, pointing away from the node (over the first ~5 m). */
  branchDir(endRef: number): Branch {
    const e = this.edges[endRef >> 1];
    const atEnd = (endRef & 1) === 1;
    const tmp = { x: 0, z: 0, h: 0, i: 0 };
    const d = Math.min(5, e.len);
    this.pointAt(e, atEnd ? e.len - d : d, tmp);
    const ox = atEnd ? e.x[e.n - 1] : e.x[0], oz = atEnd ? e.z[e.n - 1] : e.z[0];
    let dx = tmp.x - ox, dz = tmp.z - oz;
    const l = Math.hypot(dx, dz) || 1;
    dx /= l; dz /= l;
    return { end: endRef, dx, dz, ang: Math.atan2(dz, dx) };
  }

  private segGrid(): Grid {
    const b = this.bounds;
    const M = 60 + this.margin;
    const g = new Grid(b.minX - M, b.minZ - M, b.maxX + M, b.maxZ + M, 16);
    const n = this.nSeg;
    const boxes = new Float64Array(n * 4);
    for (let k = 0; k < n; k++) {
      const hw = this.edges[this.sEdge[k]].style.hw;
      boxes[k * 4] = Math.min(this.sx0[k], this.sx1[k]) - hw;
      boxes[k * 4 + 1] = Math.min(this.sz0[k], this.sz1[k]) - hw;
      boxes[k * 4 + 2] = Math.max(this.sx0[k], this.sx1[k]) + hw;
      boxes[k * 4 + 3] = Math.max(this.sz0[k], this.sz1[k]) + hw;
    }
    g.build(boxes, n);
    return g;
  }

  /** Segments of edge `e` within `r` of (x,z). */
  private segsNear(e: Edge, x: number, z: number, r: number, out: number[]): void {
    for (let i = 0; i < e.n - 1; i++) {
      const k = e.seg0 + i;
      if (distSeg(x, z, this.sx0[k], this.sz0[k], this.sx1[k], this.sz1[k]) < r) out.push(k);
    }
  }

  /** Two edge ends carrying on through a node (caps follow each other's grade). */
  private capPair(a: number, b: number): void {
    const ea = this.edges[a >> 1], eb = this.edges[b >> 1];
    if (ea === eb) return;
    if (a & 1) ea.c1 = b; else ea.c0 = b;
    if (b & 1) eb.c1 = a; else eb.c0 = a;
  }

  /** Mark two edge ends as continuing each other straight through a node. */
  private pair(a: number, b: number): void {
    const ea = this.edges[a >> 1], eb = this.edges[b >> 1];
    if (ea === eb || Math.abs(ea.style.hw - eb.style.hw) > 0.05) return;
    if (a & 1) ea.p1 = b; else ea.p0 = b;
    if (b & 1) eb.p1 = a; else eb.p0 = a;
  }

  /** Make branch `b` (non-master) adapt to the master road surface near its end. */
  private addBlend(b: Branch, mseg: Int32Array, mdx: number, mdz: number, hwM: number): void {
    const e = this.edges[b.end >> 1];
    const atEnd = (b.end & 1) === 1;
    const sinp = Math.max(0.3, Math.abs(b.dx * mdz - b.dz * mdx));
    const cosp = Math.abs(b.dx * mdx + b.dz * mdz);
    let dExit = (hwM + e.style.hw * cosp) / sinp + 0.5;
    dExit = Math.min(dExit, 12, e.len * 0.8);
    const tmp = { x: 0, z: 0, h: 0, i: 0 };
    // not beyond where the branch centreline actually leaves the master's ribbon (the angle at the
    // node can be much shallower than further out)
    for (let d = 0.5; d < dExit; d += 0.5) {
      this.pointAt(e, atEnd ? e.len - d : d, tmp);
      let near = Infinity;
      for (let q = 0; q < mseg.length; q++) {
        const k = mseg[q];
        near = Math.min(near, distSeg(tmp.x, tmp.z, this.sx0[k], this.sz0[k], this.sx1[k], this.sz1[k]));
      }
      if (near > hwM + 0.3) { dExit = Math.min(dExit, d + 0.5); break; }
    }
    this.pointAt(e, atEnd ? e.len - dExit : dExit, tmp);
    const hm = this.masterH(mseg, tmp.x, tmp.z);
    const delta = hm === hm ? hm - tmp.h : 0;
    const fade = Math.min(14, Math.max(6, Math.abs(delta) * 30));
    const bl: Blend = { dExit, delta, fade, wf: 4, reach: dExit + Math.max(fade, 4), master: mseg };
    if (atEnd) { e.b1 = bl; e.trim1 = Math.max(e.trim1, dExit + 0.3); }
    else { e.b0 = bl; e.trim0 = Math.max(e.trim0, dExit + 0.3); }
  }

  /**
   * A junction blend must have faded out completely before the other end of its edge (whose height
   * is shared with the edges there): on short edges the blend zones are shrunk to fit, both ends'
   * zones sharing the length (the master-surface part ≤ 70 % of it, the rest for the fades).
   */
  private fitBlends(): void {
    for (const e of this.edges) {
      const b0 = e.b0, b1 = e.b1;
      if (!b0 && !b1) continue;
      const L = e.len;
      let x0 = b0 ? b0.dExit : 0, x1 = b1 ? b1.dExit : 0;
      if (x0 + x1 > 0.7 * L) {
        const k = (0.7 * L) / (x0 + x1);
        x0 *= k; x1 *= k;
      }
      const free = L - x0 - x1;
      // the free length is shared by need: the larger height offset gets the longer fade
      const n0 = b0 ? Math.abs(b0.delta) + 0.1 : 0, n1 = b1 ? Math.abs(b1.delta) + 0.1 : 0;
      for (const [b, x, need] of [[b0, x0, n0], [b1, x1, n1]] as const) {
        if (!b) continue;
        const share = (free * need) / (n0 + n1);
        if (x < b.dExit) b.dExit = x;
        b.fade = Math.min(b.fade, share);
        b.wf = Math.min(4, share);
        b.reach = b.dExit + Math.max(b.fade, b.wf);
      }
    }
  }

  private *junctions(): Work {
    const nodes = this.nodes, edges = this.edges;
    const grid = this.grid;
    const rank = (e: Edge) => e.style.prio * 100 + e.style.hw - e.style.surface * 0.5;
    let yk1837 = 0;
    for (let nid = 0; nid < nodes.length; nid++) {
      if (++yk1837 % 32 === 0) yield 'net:junctions';
      const nd = nodes[nid];
      if (nd.clip || nd.ends.length < 1) continue;
      const br: Branch[] = [];
      let nChain = 0;
      for (const r of nd.ends) {
        const e = edges[r >> 1];
        if (e.hidden || e.len < 0.5 || e.chain === 'pier') continue;
        if (e.chain) nChain++;
        br.push(this.branchDir(r));
      }
      if (br.length - nChain === 0) continue;
      if (br.length === 1) {
        // a road ending at a bridge / tunnel end continues there: not a dead end
        if (nd.ends.some((r) => edges[r >> 1].chain && !edges[r >> 1].hidden)) continue;
        // dead end lying on another at-grade road (contact without a shared vertex): treat as a T junction
        const b = br[0];
        const e = edges[b.end >> 1];
        const c = grid.cellOf(nd.x, nd.z);
        if (c < 0) continue;
        let best = -1, bd = Infinity;
        for (let q = grid.start[c]; q < grid.start[c + 1]; q++) {
          const k = grid.items[q];
          const f = edges[this.sEdge[k]];
          if (f === e || f.chain || f.hidden || rank(f) < rank(e) - 1.01 || (f.style.kind === 'rail') !== (e.style.kind === 'rail')) continue;
          const d = distSeg(nd.x, nd.z, this.sx0[k], this.sz0[k], this.sx1[k], this.sz1[k]);
          if (d >= f.style.hw + 0.3 || d >= bd) continue;
          const hEnd = (b.end & 1) ? e.h[e.n - 1] : e.h[0];
          if (Math.abs(Math.min(this.sh0[k], this.sh1[k]) - hEnd) > 1.5 && Math.abs(Math.max(this.sh0[k], this.sh1[k]) - hEnd) > 1.5) continue; // other level
          bd = d; best = k;
        }
        if (best < 0) continue;
        const f = edges[this.sEdge[best]];
        const segs: number[] = [];
        this.segsNear(f, nd.x, nd.z, 22, segs);
        this.addBlend(b, Int32Array.from(segs), this.sdx[best], this.sdz[best], f.style.hw);
        continue;
      }
      if (br.length < 2) continue;
      // fillets between consecutive branches (sorted by angle)
      br.sort((a, b) => a.ang - b.ang);
      for (let i = 0; i < br.length; i++) {
        const a = br[i], b = br[(i + 1) % br.length];
        if (a.end >> 1 === b.end >> 1 && br.length === 2) continue;
        let gap = b.ang - a.ang;
        if (gap <= 0) gap += Math.PI * 2;
        const sa = edges[a.end >> 1].style, sb = edges[b.end >> 1].style;
        if (gap < 0.5 || gap > 2.97 || edges[a.end >> 1].chain || edges[b.end >> 1].chain) continue;
        const roadA = sa.kind === 'road', roadB = sb.kind === 'road';
        if (roadA !== roadB || sa.kind === 'rail' || sb.kind === 'rail') continue;
        const r = Math.min(sa.fillet, sb.fillet);
        if (r <= 0) continue;
        this.fillets.push({ node: nid, ea: a.end, eb: b.end, r });
      }
      if (br.length === 2) {
        const dot = br[0].dx * br[1].dx + br[0].dz * br[1].dz;
        if (dot < -0.85) {
          this.pair(br[0].end, br[1].end);
          this.capPair(br[0].end, br[1].end);
          continue; // straight continuation: no blend needed
        }
      }
      // master: highest priority, most collinear pair, deterministic tie-breaks
      let maxP = 0;
      for (const b of br) maxP = Math.max(maxP, rank(edges[b.end >> 1]));
      const cand = br.filter((b) => rank(edges[b.end >> 1]) >= maxP - 1.01);
      // pair score: collinearity, plus continuity of style / name (the road that carries on wins)
      let pa = -1, pb = -1, bestS = -Infinity;
      for (let i = 0; i < cand.length; i++)
        for (let j = i + 1; j < cand.length; j++) {
          const d = cand[i].dx * cand[j].dx + cand[i].dz * cand[j].dz;
          if (d > -0.5) continue;
          const ei = edges[cand[i].end >> 1], ej = edges[cand[j].end >> 1];
          const sc = -d + (ei.style === ej.style ? 0.6 : 0) + (ei.name && ei.name === ej.name ? 0.4 : 0) - (ei.style.surface + ej.style.surface) * 0.3;
          if (sc > bestS + 1e-9) { bestS = sc; pa = i; pb = j; }
        }
      const master: Branch[] = [];
      let mdx: number, mdz: number;
      if (pa >= 0) {
        master.push(cand[pa], cand[pb]);
        this.capPair(cand[pa].end, cand[pb].end);
        if (bestS > 0.85 + 1e-9 || cand[pa].dx * cand[pb].dx + cand[pa].dz * cand[pb].dz < -0.85) this.pair(cand[pa].end, cand[pb].end);
        mdx = cand[pa].dx - cand[pb].dx;
        mdz = cand[pa].dz - cand[pb].dz;
        const l = Math.hypot(mdx, mdz) || 1;
        mdx /= l; mdz /= l;
      } else {
        let m = cand[0];
        for (const c of cand) if (rank(edges[c.end >> 1]) > rank(edges[m.end >> 1]) + 1e-9) m = c;
        master.push(m);
        mdx = m.dx; mdz = m.dz;
      }
      let hwM = 0;
      const segs: number[] = [];
      for (const m of master) {
        const e = edges[m.end >> 1];
        hwM = Math.max(hwM, e.style.hw);
        this.segsNear(e, nd.x, nd.z, 22, segs);
      }
      const mseg = Int32Array.from(segs);
      for (const b of br) if (!master.includes(b) && !edges[b.end >> 1].chain) this.addBlend(b, mseg, mdx, mdz, hwM);
    }
    yield 'net:junctions';
    this.fitBlends();
    yield 'net:fitBlends';
    if (!((globalThis as { __roadsSkip?: string }).__roadsSkip ?? '').includes('bake')) this.bakeBlends();
    yield 'net:bake';
    this.markSinks(grid);
  }

  /**
   * Junction blends baked into the branch profiles: along the branch centreline the part on the
   * master's footprint (s ≤ dExit) becomes the master surface itself, and the rest of the branch is
   * refitted to its own profile with a curvature-limited smoothing spline (see fitCurve), so the
   * branch leaves the master tangentially and bends into its own grade as a vertical curve instead
   * of the sample-time height offset (delta) fade, which is then 0. Masters are baked before their
   * branches (a branch onto a branch meets the baked surface).
   */
  private bakeBlends(): void {
    const edges = this.edges, nodes = this.nodes;
    const rank = (e: Edge) => e.style.prio * 100 + e.style.hw - e.style.surface * 0.5;
    const plain = (e: Edge) => !e.hidden && !e.chain && e.n >= 2 && e.style.kind === 'road';
    // a master that turns back on itself near the node (hairpin): its nearest-segment surface is
    // not smooth along the branch, those branches keep the sample-time blend
    const hairpin = (b: Blend | null) => {
      if (b === null) return false;
      const m = b.master;
      for (let i = 0; i < m.length; i++)
        for (let j = i + 1; j < m.length; j++)
          if (this.sEdge[m[i]] === this.sEdge[m[j]] && this.sdx[m[i]] * this.sdx[m[j]] + this.sdz[m[i]] * this.sdz[m[j]] < -0.3) return true;
      return false;
    };
    const list = edges.filter((e) => (e.b0 !== null || e.b1 !== null) && plain(e) && !hairpin(e.b0) && !hairpin(e.b1));
    list.sort((a, b) => rank(b) - rank(a) || cmpEdge(a, b));
    const baked = new Uint8Array(edges.length), inList = new Uint8Array(edges.length);
    for (const e of list) inList[e.id] = 1;
    for (const e of list) {
      // the run: e, traversed away from its blended end, continued through nodes where it carries
      // straight on (cap pair) as long as the other ends there still follow the run's surface
      // (blends not baked yet): the vertical curve out of the junction may take the next edges too
      const run: [Edge, boolean][] = [[e, e.b0 === null]];
      const both = e.b0 !== null && e.b1 !== null;
      const exit0 = e.b0 ? e.b0.dExit : e.b1!.dExit;
      let acc = e.len;
      while (!both && acc < exit0 + RUN_L) {
        const [q, rev] = run[run.length - 1];
        const far = rev ? 0 : 1;
        if ((far ? q.b1 : q.b0) !== null) break;
        const nd = nodes[far ? q.n1 : q.n0];
        const pr = far ? q.c1 : q.c0;
        if (nd.clip || pr < 0) break;
        const f = edges[pr >> 1];
        if (!plain(f) || run.some(([g]) => g === f)) break;
        const my = q.id * 2 + far;
        if (!nd.ends.every((r) => {
          const g = edges[r >> 1];
          return r === my || r === pr || g.hidden || ((r & 1 ? g.b1 : g.b0) !== null && !baked[g.id] && inList[g.id]);
        })) break;
        run.push([f, (pr & 1) === 1]);
        acc += f.len;
      }
      if (!this.fitRun(run, both ? Infinity : exit0 + RUN_L)) continue;
      baked[e.id] = 1;
      for (const end of [0, 1]) {
        const b = end ? e.b1 : e.b0;
        if (b === null) continue;
        // the master surface as a plane at the node: its lateral offset from the branch centreline
        const nd = nodes[end ? e.n1 : e.n0];
        const hx0 = this.masterH(b.master, nd.x - 1, nd.z), hx1 = this.masterH(b.master, nd.x + 1, nd.z);
        const hz0 = this.masterH(b.master, nd.x, nd.z - 1), hz1 = this.masterH(b.master, nd.x, nd.z + 1);
        b.gx = hx0 === hx0 && hx1 === hx1 ? Math.max(-0.3, Math.min(0.3, (hx1 - hx0) / 2)) : 0;
        b.gz = hz0 === hz0 && hz1 === hz1 ? Math.max(-0.3, Math.min(0.3, (hz1 - hz0) / 2)) : 0;
        b.delta = 0; b.lat = true; b.wf = Math.min(b.reach - b.dExit, BLEND_WF);
      }
    }
    // a branch baked before a later run changed its master's surface: refit it alone
    for (let it = 0; it < 3; it++) {
      let changed = false;
      for (const e of list) {
        if (!baked[e.id]) continue;
        let off = 0;
        for (const end of [0, 1]) {
          const b = end ? e.b1 : e.b0;
          if (b === null) continue;
          for (let i = 0; i < e.n; i++) {
            if ((end ? e.len - e.s[i] : e.s[i]) > b.dExit + 1e-6) continue;
            const hm = this.masterH(b.master, e.x[i], e.z[i]);
            if (hm === hm) off = Math.max(off, Math.abs(hm - e.h[i]));
          }
        }
        if (off > 1e-3) { this.fitRun([[e, e.b0 === null]], Infinity); changed = true; }
      }
      if (!changed) break;
    }
    // blended ends left to the sample-time blend (not baked) still end on the master's node height
    for (const e of edges) {
      if (baked[e.id] || e.hidden || e.n < 2) continue;
      for (const end of [0, 1]) {
        const b = end ? e.b1 : e.b0;
        if (b === null) continue;
        const nd = nodes[end ? e.n1 : e.n0];
        const hm = this.masterH(b.master, nd.x, nd.z);
        const d = hm === hm ? hm - (end ? e.h[e.n - 1] : e.h[0]) : 0;
        if (Math.abs(d) < 1e-4) continue;
        const R = Math.min(e.len * 0.5, Math.max(12, (1.5 * Math.abs(d)) / 0.08));
        for (let i = 0; i < e.n; i++) {
          const x = end ? e.len - e.s[i] : e.s[i];
          if (x >= R) continue;
          const t = 1 - x / R;
          e.h[i] += d * t * t * (3 - 2 * t);
        }
        if (end) e.h[e.n - 1] = hm; else e.h[0] = hm;
        this.syncEdge(e);
      }
    }
  }

  /**
   * Refit the profile of a run of edges (edge, traversed reversed) with fitCurve: pinned to the
   * master surface on blended ends' master footprints, to its own height and grade over the last
   * 1.5 m at an unblended far end, and unchanged beyond `maxS` along the run.
   */
  private fitRun(run: [Edge, boolean][], maxS: number): boolean {
    const S: number[] = [], T: number[] = [], pin: number[] = [], ref: number[] = [];
    let off = 0;
    for (let k = 0; k < run.length; k++) {
      const [e, rev] = run[k];
      const bStart = rev ? e.b1 : e.b0, bEnd = rev ? e.b0 : e.b1;
      const last = k === run.length - 1;
      const farClip = this.nodes[rev ? e.n0 : e.n1].clip;
      for (let j = 0; j < e.n; j++) {
        const i = rev ? e.n - 1 - j : j;
        if (j === 0 && k > 0) continue; // shared node sample
        const d = rev ? e.len - e.s[i] : e.s[i];
        const sv = off + d;
        let t = e.h[i], p = sv > maxS ? 1 : 0;
        const b = d <= (bStart ? bStart.dExit : -1) + 1e-6 && k === 0 ? bStart : e.len - d <= (bEnd ? bEnd.dExit : -1) + 1e-6 && last ? bEnd : null;
        if (b !== null) {
          const hm = this.masterH(b.master, e.x[i], e.z[i]);
          if (hm === hm) { t = hm; p = 1; }
        } else if (last && (farClip ? e.len - d <= 1e-6 : e.len - d <= 1.5)) p = 1;
        else if (k === 0 && j === 0) p = 1;
        S.push(sv); T.push(t); pin.push(p); ref.push(e.id * 65536 + i);
      }
      off += e.len;
    }
    // the master surface along a pinned zone must itself be smooth (a hairpin master whose
    // nearest segment flips between its arms is not): otherwise leave the run to the old blend
    for (let q = 1; q < S.length - 1; q++) {
      if (!pin[q - 1] || !pin[q] || !pin[q + 1] || S[q + 1] > maxS) continue;
      const g0 = (T[q] - T[q - 1]) / Math.max(1e-3, S[q] - S[q - 1]), g1 = (T[q + 1] - T[q]) / Math.max(1e-3, S[q + 1] - S[q]);
      if (Math.abs(g1 - g0) > 0.1) return false;
    }
    const out = new Float64Array(S.length);
    fitCurve(S, T, pin, out, BLEND_KMAX, BLEND_ELL);
    for (let q = 0; q < S.length; q++) {
      const e = this.edges[Math.floor(ref[q] / 65536)], i = ref[q] % 65536;
      e.h[i] = out[q];
    }
    // shared node samples between consecutive run edges
    for (let k = 1; k < run.length; k++) {
      const [a, ra] = run[k - 1], [b, rb] = run[k];
      const h = ra ? a.h[0] : a.h[a.n - 1];
      if (rb) b.h[b.n - 1] = h; else b.h[0] = h;
    }
    for (const [e] of run) this.syncEdge(e);
    return true;
  }

  /**
   * Flag samples of lower-priority at-grade ribbons that overlap a higher-priority
   * ribbon (crossings without a shared vertex, junction mouths). The mesh builder
   * pushes those vertices just below the dominant surface so they never poke through.
   */
  private markSinks(grid: Grid): void {
    const edges = this.edges;
    for (const e of edges) {
      if (e.chain === 'bridge' || e.chain === 'pier' || e.style.prio >= 5) continue;
      for (let i = 0; i < e.n - 1; i++) {
        const k = e.seg0 + i;
        const x0 = this.sx0[k], z0 = this.sz0[k], x1 = this.sx1[k], z1 = this.sz1[k];
        const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
        const half = this.slen[k] / 2 + e.style.hw;
        let hitDom = false;
        grid.forBox(mx - half, mz - half, mx + half, mz + half, (k2) => {
          if (hitDom) return;
          const f = edges[this.sEdge[k2]];
          if (f.style.prio <= e.style.prio || f.chain === 'bridge' || f.chain === 'pier') return;
          if (distSeg(mx, mz, this.sx0[k2], this.sz0[k2], this.sx1[k2], this.sz1[k2]) > half + f.style.hw) return;
          hitDom = true;
        });
        if (hitDom) {
          if (!e.sink) e.sink = new Uint8Array(e.n);
          e.sink[i] = 1;
          e.sink[i + 1] = 1;
        }
      }
    }
  }

  /** Height of the master road surface (flat cross-section, no blends) at (x,z). NaN if none. */
  masterH(mseg: Int32Array, x: number, z: number, depth = 0): number {
    let best = Infinity, h = NaN, bk = -1, bpx = 0, bpz = 0;
    for (let q = 0; q < mseg.length; q++) {
      const k = mseg[q];
      const L = this.slen[k];
      let t = L > 0 ? ((x - this.sx0[k]) * this.sdx[k] + (z - this.sz0[k]) * this.sdz[k]) / L : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = this.sx0[k] + (this.sx1[k] - this.sx0[k]) * t, pz = this.sz0[k] + (this.sz1[k] - this.sz0[k]) * t;
      const d = (x - px) * (x - px) + (z - pz) * (z - pz);
      if (d < best) {
        best = d;
        h = this.sh0[k] + (this.sh1[k] - this.sh0[k]) * t;
        bk = k; bpx = px; bpz = pz;
      }
    }
    // the master's own surface there, incl. its junction blends (a branch onto a branch must meet
    // the surface that is actually built there, not the master's raw profile)
    if (bk >= 0 && depth < 3) {
      const e = this.edges[this.sEdge[bk]];
      if (e.b0 !== null || e.b1 !== null) return this.heightOnSeg(bk, bpx, bpz, depth + 1);
    }
    return h;
  }

  /**
   * Road surface height of segment `k`'s road at (x,z) — flat cross-section
   * through the centreline, with junction blends. Valid for points near the segment.
   */
  heightOnSeg(k: number, x: number, z: number, depth = 0): number {
    const L = this.slen[k];
    const e = this.edges[this.sEdge[k]];
    // position along the segment between the two row (mitre) lines: continuous across joints
    const d0 = (x - this.sx0[k]) * this.stx0[k] + (z - this.sz0[k]) * this.stz0[k];
    const d1 = (this.sx1[k] - x) * this.stx1[k] + (this.sz1[k] - z) * this.stz1[k];
    const tu = d0 + d1 > 1e-9 ? d0 / (d0 + d1) : L > 0 ? ((x - this.sx0[k]) * this.sdx[k] + (z - this.sz0[k]) * this.sdz[k]) / L : 0;
    const t = tu < 0 ? 0 : tu > 1 ? 1 : tu;
    let h = this.sh0[k] + (this.sh1[k] - this.sh0[k]) * t;
    // beyond the ends of the edge (round caps) the profile continues with the end grade
    if (tu < 0 && k === e.seg0) h += e.g0 * tu * L;
    else if (tu > 1 && k === e.seg0 + e.n - 2) h += e.g1 * (tu - 1) * L;
    if (e.tilt !== null) {
      const lat = (z - this.sz0[k]) * this.sdx[k] - (x - this.sx0[k]) * this.sdz[k];
      h += (this.st0[k] + (this.st1[k] - this.st0[k]) * t) * lat;
    }
    if (e.b0 === null && e.b1 === null) return h;
    const s = this.ss0[k] + t * L;
    const b0 = e.b0, b1 = e.b1;
    let w0 = 0, w1 = 0;
    if (b0 !== null && s < b0.reach) {
      h += b0.delta * fadeW(s, b0.dExit, b0.fade);
      w0 = fadeW(s, b0.dExit, b0.wf);
    }
    if (b1 !== null && e.len - s < b1.reach) {
      const d = e.len - s;
      h += b1.delta * fadeW(d, b1.dExit, b1.fade);
      w1 = fadeW(d, b1.dExit, b1.wf);
    }
    if (w0 > 0) {
      if (b0!.lat) h += (b0!.gx! * (x - this.sx0[k] - (this.sx1[k] - this.sx0[k]) * t) + b0!.gz! * (z - this.sz0[k] - (this.sz1[k] - this.sz0[k]) * t)) * w0;
      else {
        const hm = this.masterH(b0!.master, x, z, depth);
        if (hm === hm) h += (hm - h) * w0;
      }
    }
    if (w1 > 0) {
      if (b1!.lat) h += (b1!.gx! * (x - this.sx0[k] - (this.sx1[k] - this.sx0[k]) * t) + b1!.gz! * (z - this.sz0[k] - (this.sz1[k] - this.sz0[k]) * t)) * w1;
      else {
        const hm = this.masterH(b1!.master, x, z, depth);
        if (hm === hm) h += (hm - h) * w1;
      }
    }
    return h;
  }

  /** Nearest segment of edge `e` to (x,z), searching only segments [i0, i1). */
  nearestSegOfEdge(e: Edge, x: number, z: number, i0 = 0, i1 = e.n - 1): number {
    let best = Infinity, bk = e.seg0;
    for (let i = Math.max(0, i0); i < Math.min(e.n - 1, i1); i++) {
      const k = e.seg0 + i;
      const d = distSeg(x, z, this.sx0[k], this.sz0[k], this.sx1[k], this.sz1[k]);
      if (d < best) { best = d; bk = k; }
    }
    return bk;
  }
}

/** 1 for d ≤ d0, smooth falloff to 0 at d0 + w */
/** even-odd point in polygon (rings: outer + holes, flat x,z) */
export function inRings(rings: Float32Array[], x: number, z: number): boolean {
  let inside = false;
  for (const r of rings) {
    const n = r.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = r[2 * i], zi = r[2 * i + 1], xj = r[2 * j], zj = r[2 * j + 1];
      if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    }
  }
  return inside;
}

export function fadeW(d: number, d0: number, w: number): number {
  if (d <= d0) return 1;
  if (d >= d0 + w) return 0;
  const t = 1 - (d - d0) / w;
  return t * t * (3 - 2 * t);
}

export function distSeg(x: number, z: number, x0: number, z0: number, x1: number, z1: number): number {
  const dx = x1 - x0, dz = z1 - z0;
  const L2 = dx * dx + dz * dz;
  let t = L2 > 0 ? ((x - x0) * dx + (z - z0) * dz) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const px = x0 + dx * t - x, pz = z0 + dz * t - z;
  return Math.sqrt(px * px + pz * pz);
}

function reversePts(p: number[]): void {
  const m = p.length / 2;
  for (let i = 0; i < m >> 1; i++) {
    const j = m - 1 - i;
    const ax = p[2 * i], az = p[2 * i + 1];
    p[2 * i] = p[2 * j];
    p[2 * i + 1] = p[2 * j + 1];
    p[2 * j] = ax;
    p[2 * j + 1] = az;
  }
}

const EMPTY = new Float64Array(0);
const EMPTY8 = new Uint8Array(0);

/**
 * Along-road low-pass of an at-grade profile: triangle kernel of half-width W (exact integral of
 * the piecewise-linear profile, so it barely depends on where the samples are), with the end
 * heights kept exact (the correction fades out over W) so junction nodes stay shared.
 */
function smoothProfile(e: Edge, W: number): void {
  const n = e.n;
  if (n < 3 || e.len < 2) return;
  const s = e.s, h = e.h;
  // cumulative integrals for ∫h ds and ∫s·h ds on each segment (linear h)
  const I0 = new Float64Array(n), I1 = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const a = s[i - 1], b = s[i], ha = h[i - 1], hb = h[i];
    const L = b - a;
    I0[i] = I0[i - 1] + (L * (ha + hb)) / 2;
    // ∫ s·h ds over [a,b] with h linear
    I1[i] = I1[i - 1] + (L / 6) * (a * (2 * ha + hb) + b * (ha + 2 * hb));
  }
  // F0(x) = ∫_0^x h, F1(x) = ∫_0^x s·h  (piecewise exact)
  let seg = 0;
  const locate = (x: number) => {
    if (x <= 0) return 0;
    if (x >= e.len) return n - 2;
    while (seg > 0 && s[seg] > x) seg--;
    while (seg < n - 2 && s[seg + 1] < x) seg++;
    return seg;
  };
  const F = (x: number, out: number[]) => {
    x = x < 0 ? 0 : x > e.len ? e.len : x;
    const i = locate(x);
    const a = s[i], L = s[i + 1] - a, ha = h[i];
    const t = L > 0 ? (x - a) / L : 0;
    const hx = ha + (h[i + 1] - ha) * t;
    const d = x - a;
    out[0] = I0[i] + (d * (ha + hx)) / 2;
    out[1] = I1[i] + (d / 6) * (a * (2 * ha + hx) + x * (ha + 2 * hx));
  };
  const A = [0, 0], B = [0, 0], C = [0, 0];
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const c = s[i];
    const lo = Math.max(0, c - W), hi = Math.min(e.len, c + W);
    F(lo, A); F(c, B); F(hi, C);
    // weights w(s) = 1 - |s - c|/W on [lo, hi]
    const left = (B[0] - A[0]) * (1 - c / W) + (B[1] - A[1]) / W; // ∫ (1 - (c - s)/W) h
    const right = (C[0] - B[0]) * (1 + c / W) - (C[1] - B[1]) / W; // ∫ (1 - (s - c)/W) h
    const wl = (c - lo) - ((c - lo) * (c - lo)) / (2 * W);
    const wr = (hi - c) - ((hi - c) * (hi - c)) / (2 * W);
    out[i] = wl + wr > 1e-9 ? (left + right) / (wl + wr) : h[i];
  }
  const d0 = h[0] - out[0], d1 = h[n - 1] - out[n - 1];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, 1 - s[i] / W), b = Math.max(0, 1 - (e.len - s[i]) / W);
    h[i] = out[i] + d0 * a * a * (3 - 2 * a) + d1 * b * b * (3 - 2 * b);
  }
}

/**
 * Curvature-limited smoothing spline on a non-uniform profile: minimises
 *   Σ ds_i (h_i − T_i)² + Σ λ_j ds_j (h''_j)²     (pinned samples: h_i = T_i)
 * with λ = ell⁴, re-weighted where |h''| exceeds kmax (a few passes), so bends spread out until
 * they respect the limit where the pins allow. Pentadiagonal SPD system, O(n) per pass.
 */
export function fitCurve(s: ArrayLike<number>, T: ArrayLike<number>, pin: ArrayLike<number>, out: Float64Array, kmax: number, ell: number): void {
  const n = s.length;
  if (n < 3) { for (let i = 0; i < n; i++) out[i] = T[i]; return; }
  // nothing to do when the target already respects the limit and no pin contradicts it
  {
    let ok = true;
    for (let j = 1; j < n - 1 && ok; j++) {
      const h0 = Math.max(1e-3, s[j] - s[j - 1]), h1 = Math.max(1e-3, s[j + 1] - s[j]);
      if (Math.abs(((T[j + 1] - T[j]) / h1 - (T[j] - T[j - 1]) / h0) / ((h0 + h1) / 2)) > kmax) ok = false;
    }
    if (ok) { for (let i = 0; i < n; i++) out[i] = T[i]; return; }
  }
  const lam = new Float64Array(n).fill(ell ** 4);
  const A0 = new Float64Array(n), A1 = new Float64Array(n), A2 = new Float64Array(n), rhs = new Float64Array(n);
  const al = new Float64Array(n), be = new Float64Array(n), ga = new Float64Array(n), cw = new Float64Array(n);
  for (let j = 1; j < n - 1; j++) {
    const h0 = Math.max(1e-3, s[j] - s[j - 1]), h1 = Math.max(1e-3, s[j + 1] - s[j]), H = h0 + h1;
    al[j] = 2 / (H * h0); ga[j] = 2 / (H * h1); be[j] = -(al[j] + ga[j]); cw[j] = H / 2;
  }
  for (let pass = 0; pass < 6; pass++) {
    A0.fill(0); A1.fill(0); A2.fill(0);
    for (let i = 0; i < n; i++) {
      const ds = ((i > 0 ? s[i] - s[i - 1] : 0) + (i < n - 1 ? s[i + 1] - s[i] : 0)) / 2 + 1e-3;
      const a = pin[i] ? 1e9 : ds;
      A0[i] = a; rhs[i] = a * T[i];
    }
    for (let j = 1; j < n - 1; j++) {
      const w = lam[j] * cw[j], a = al[j], b = be[j], c = ga[j];
      A0[j - 1] += w * a * a; A0[j] += w * b * b; A0[j + 1] += w * c * c;
      A1[j - 1] += w * a * b; A1[j] += w * b * c; A2[j - 1] += w * a * c;
    }
    // LDLᵀ of the symmetric pentadiagonal matrix (diag A0, first / second off-diagonals A1 / A2)
    const D = A0, L1 = A1, L2 = A2;
    for (let i = 0; i < n; i++) {
      if (i >= 1) D[i] -= L1[i - 1] * L1[i - 1] * D[i - 1];
      if (i >= 2) D[i] -= L2[i - 2] * L2[i - 2] * D[i - 2];
      if (i < n - 1) {
        let v = A1[i];
        if (i >= 1) v -= L2[i - 1] * L1[i - 1] * D[i - 1];
        L1[i] = v / D[i];
      }
      if (i < n - 2) L2[i] = A2[i] / D[i];
    }
    for (let i = 0; i < n; i++) {
      if (i >= 1) rhs[i] -= L1[i - 1] * rhs[i - 1];
      if (i >= 2) rhs[i] -= L2[i - 2] * rhs[i - 2];
    }
    for (let i = 0; i < n; i++) rhs[i] /= D[i];
    for (let i = n - 1; i >= 0; i--) {
      if (i < n - 1) rhs[i] -= L1[i] * rhs[i + 1];
      if (i < n - 2) rhs[i] -= L2[i] * rhs[i + 2];
    }
    for (let i = 0; i < n; i++) out[i] = rhs[i];
    if (pass === 5) break;
    let worse = false;
    for (let j = 1; j < n - 1; j++) {
      const k = Math.abs(al[j] * out[j - 1] + be[j] * out[j] + ga[j] * out[j + 1]);
      if (k > kmax) { lam[j] *= Math.min(100, (k / kmax) ** 2 * 1.5); worse = true; }
    }
    if (!worse) break;
  }
  for (let i = 0; i < n; i++) if (pin[i]) out[i] = T[i];
}
