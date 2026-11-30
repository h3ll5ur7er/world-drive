/**
 * Rule set of the loaded road graph: which control governs every junction
 * approach, stop-line distances, signal controllers and their phases,
 * pedestrian signals, speed limits per edge and direction, marked crossings —
 * plus the street furniture that shows them (posts with sign faces, signal
 * heads, road markings) as plain data for the renderer.
 *
 * Built in one pass from the WorldGraph and the OpenStreetMap data available
 * for the loaded chunks; graph-only fallback rules where there is none.
 * Pure (no three.js), so it is unit-testable.
 */
import type { Control } from '../sim/rules';
import type { GraphEdge, WorldGraph } from '../world/graph';
import type { OsmCtl, OsmWay } from './overpass';
import { signNumber, unitToMs, type Region } from './region';
import { greenFor, hash01, SignalCtrl } from './signals';

/** Key of an (node, edge) pair in the lookup maps. */
export const key = (node: number, edge: number) => node * 16777216 + edge;

export interface Approach {
  node: number;
  edge: number;
  /** travel direction along the edge towards the node: 1 = a→b */
  dir: 1 | -1;
  control: Control;
  /** stop / give-way line: distance before the node along the edge, m */
  stopDist: number;
  ctrl: SignalCtrl | null;
  phase: number;
  /** roundabout (or mini-roundabout) entry */
  roundabout: boolean;
  /** derived from OSM (true) or guessed from the graph (false) */
  osm: boolean;
}

export interface PedSignal {
  ctrl: SignalCtrl;
  phase: number;
}

export interface MidSignal {
  s: number;
  ctrl: SignalCtrl;
}

export interface EdgeRules {
  /** limits in m/s for a→b / b→a travel (0 = unknown) */
  fwd: number;
  back: number;
  /** limit taken from OSM (else guessed from the road class) */
  osm: boolean;
  /** marked crossings (zebra / signalised), arclengths, sorted */
  crossings: number[];
  /** signalised mid-block pedestrian crossings on this edge */
  mid: MidSignal[];
  /** pedestrian signal of each crossing (parallel to `crossings`; null = uncontrolled zebra) */
  crossSig: (PedSignal | null)[];
}

/** A sign post with one or more faces stacked on it. */
export interface Post {
  x: number;
  y: number;
  z: number;
  /** pole height, m */
  h: number;
  /** facing direction: the faces' normal is (sin yaw, 0, cos yaw) */
  yaw: number;
  faces: { face: string; size: number; cy: number }[];
}

export interface Head {
  x: number;
  y: number;
  z: number;
  yaw: number;
  ctrl: SignalCtrl;
  phase: number;
  /** pole height (0 = mounted on another pole) */
  pole: number;
  ped: boolean;
}

/** Road markings: flat records of [tri(0)|quad(1), color(0 white,1 yellow), yHint, x0,z0,x1,z1,x2,z2,x3,z3]. */
export const MARK_STRIDE = 11;

export type TileMode = 'osm' | 'wait' | 'guess';

export interface BuildInput {
  graph: WorldGraph;
  region: Region;
  leftHand: boolean;
  nodes: readonly OsmCtl[];
  ways: readonly OsmWay[];
  /** data availability at a world position */
  tileMode(x: number, z: number): TileMode;
  /** furniture is capped to the closest posts to this point */
  cx?: number;
  cz?: number;
  maxPosts?: number;
}

export interface RuleStats {
  junctions: number;
  signalised: number;
  ctrls: number;
  approaches: Record<Control, number>;
  osm: { signals: number; signalsMatched: number; stop: number; stopMatched: number; giveway: number; givewayMatched: number; crossings: number; crossingsMatched: number; mini: number; miniMatched: number; ways: number };
  edges: number;
  edgesLimitOsm: number;
  edgesLimitGuess: number;
  midSignals: number;
  posts: number;
  faces: number;
  heads: number;
  marks: number;
  ms: number;
  /** time per stage, ms: arms, limits, osm, controls, furniture */
  stages: number[];
}

const tmpP = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };

export class RuleSet {
  readonly approaches = new Map<number, Approach>();
  readonly peds = new Map<number, PedSignal>();
  readonly edges = new Map<number, EdgeRules>();
  readonly ctrls: SignalCtrl[] = [];
  readonly posts: Post[] = [];
  readonly heads: Head[] = [];
  readonly marks: number[] = [];
  /** junction nodes that are signal-controlled (diagnostics) */
  readonly signalNodes = new Set<number>();
  stats!: RuleStats;
}

interface Walk {
  node: number;
  edge: GraphEdge;
  dir: 1 | -1;
  dist: number;
}

/** Build the rule set. */
export function buildRules(inp: BuildInput): RuleSet {
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = now();
  const stages: number[] = [];
  let tl = t0;
  const lap = () => {
    const t = now();
    stages.push(Math.round((t - tl) * 10) / 10);
    tl = t;
  };
  const { graph, region } = inp;
  const R = new RuleSet();
  const side = inp.leftHand ? -1 : 1;

  // ── road arms per node
  const arms = buildArms(graph);
  const deg = (n: number) => arms.get(n)?.length ?? 0;
  const isJunction = (n: number) => deg(n) >= 3;
  const canArrive = (e: GraphEdge, n: number) => e.b === n || (e.a === n && !e.oneway);
  const dirTo = (e: GraphEdge, n: number): 1 | -1 => (e.b === n ? 1 : -1);
  const nodeOf = (id: number) => graph.nodes.get(id);

  /** from (edge, s) travelling `dir`, the first junction within maxDist (through plain joints) */
  const walk = (e0: GraphEdge, dir: 1 | -1, s: number, maxDist: number): Walk | null => {
    let e = e0;
    let d = dir === 1 ? e.length - s : s;
    let node = dir === 1 ? e.b : e.a;
    let dr = dir;
    for (let hop = 0; hop < 12; hop++) {
      if (d > maxDist) return null;
      const k = deg(node);
      if (k >= 3) return { node, edge: e, dir: dr, dist: d };
      if (k !== 2) return null;
      const l = arms.get(node)!;
      const f = l[0] === e ? l[1] : l[0];
      if (f === e) return null;
      dr = f.a === node ? 1 : -1;
      if (f.oneway && dr === -1) return null;
      e = f;
      d += f.length;
      node = dr === 1 ? f.b : f.a;
    }
    return null;
  };

  /** unit vector from node `n` outward along edge e (averaged over ~12 m) */
  const armDir = (e: GraphEdge, n: number): [number, number] => {
    const atA = e.a === n;
    const L = Math.min(12, e.length);
    graph.pointAt(e, atA ? L : e.length - L, 0, tmpP);
    const nd = nodeOf(n)!;
    const dx = tmpP.x - nd.x, dz = tmpP.z - nd.z;
    const l = Math.hypot(dx, dz) || 1;
    return [dx / l, dz / l];
  };

  /** widest crossing road at node n, excluding edge e (half width) */
  const crossHw = (n: number, e: GraphEdge): number => {
    let hw = 0;
    for (const f of arms.get(n) ?? []) if (f !== e) hw = Math.max(hw, f.halfWidth);
    return hw || 3;
  };

  const ringAt = (n: number) => (arms.get(n) ?? []).some((f) => f.roundabout);

  // ── urban density (road length per 100 m cell)
  const dens = buildDensity(graph);
  const ck = cellKey;
  const urbanAt = (x: number, z: number) => {
    const ci = Math.floor(x / 100), cj = Math.floor(z / 100);
    let sum = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) sum += dens.get(ck(ci + i, cj + j)) ?? 0;
    return sum > 1800;
  };

  lap();
  // ── speed limits
  const guessLimit = (e: GraphEdge, urban: boolean): number => {
    const r = region;
    let v = 0;
    switch (e.cls) {
      case 'motorway': v = r.motorway; break;
      case 'trunk': v = urban ? (r.mph ? 45 : 80) : r.trunk; break;
      case 'primary': v = urban ? r.urban : r.rural; break;
      case 'secondary':
      case 'tertiary': v = urban ? r.urban : r.rural; break;
      case 'minor':
        v = e.subclass === 'living_street' ? r.living : e.subclass === 'residential' ? (urban ? r.residential : r.urban) : r.urban;
        break;
      case 'service': v = r.living; break;
      case 'busway': v = r.urban; break;
      default: v = 0;
    }
    return v > 0 ? unitToMs(r, v) : 0;
  };

  // way segment grid
  const wgrid = new Map<number, number[]>();
  const ways = inp.ways;
  for (let w = 0; w < ways.length; w++) {
    const xz = ways[w].xz;
    for (let i = 0; i + 1 < xz.length / 2; i++) {
      // register the segment in the cells of points every ~10 m along it (queries look one cell around)
      const ax = xz[i * 2], az = xz[i * 2 + 1], bx = xz[i * 2 + 2], bz = xz[i * 2 + 3];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 10));
      let last = -1;
      for (let k = 0; k <= n; k++) {
        const c = ck(Math.floor((ax + ((bx - ax) * k) / n) / WC), Math.floor((az + ((bz - az) * k) / n) / WC));
        if (c === last) continue;
        last = c;
        let l = wgrid.get(c);
        if (!l) wgrid.set(c, (l = []));
        if (l[l.length - 2] === w && l[l.length - 1] === i) continue;
        l.push(w, i);
      }
    }
  }
  let edgesOsm = 0, edgesGuess = 0;
  const votes = new Map<number, number>();
  for (const e of graph.edges.values()) {
    if (!e.alive || e.kind !== 'road') continue;
    const voted = voteLimits(e, ways, wgrid, votes);
    let fwd = 0, back = 0, osm = false;
    if (voted >= Math.min(10, e.length * 0.5) && voted >= e.length * 0.3) {
      let bv = 0, bk = 0;
      for (const [k, v] of votes) if (v > bv) { bv = v; bk = k; }
      fwd = Math.floor(bk / 100000) / 100;
      back = (bk % 100000) / 100;
      osm = true;
    }
    const mid = Math.floor(e.n / 2);
    const g = guessLimit(e, urbanAt(e.x[mid], e.z[mid]));
    if (!fwd) fwd = g;
    if (!back) back = g;
    if (osm) edgesOsm++;
    else edgesGuess++;
    R.edges.set(e.id, { fwd, back, osm, crossings: [], mid: [], crossSig: [] });
  }
  const limitOf = (e: GraphEdge, dir: 1 | -1) => {
    const r = R.edges.get(e.id);
    return r ? (dir === 1 ? r.fwd : r.back) : 0;
  };

  lap();
  // ── OSM nodes
  const st: RuleStats['osm'] = { signals: 0, signalsMatched: 0, stop: 0, stopMatched: 0, giveway: 0, givewayMatched: 0, crossings: 0, crossingsMatched: 0, mini: 0, miniMatched: 0, ways: ways.length };
  // node id → (way, index) for direction tags
  const nodeWay = new Map<number, [OsmWay, number]>();
  for (const w of ways) for (let i = 0; i < w.ids.length; i++) if (!nodeWay.has(w.ids[i])) nodeWay.set(w.ids[i], [w, i]);

  /** travel direction along the edge implied by a node's direction tag (0 if unknown) */
  const taggedDir = (c: OsmCtl, e: GraphEdge, s: number): 0 | 1 | -1 => {
    if (!c.dir) return 0;
    const wi = nodeWay.get(c.id);
    if (!wi) return 0;
    const [w, i] = wi;
    const m = w.ids.length;
    const i0 = Math.max(0, i - 1), i1 = Math.min(m - 1, i + 1);
    const dx = w.xz[i1 * 2] - w.xz[i0 * 2], dz = w.xz[i1 * 2 + 1] - w.xz[i0 * 2 + 1];
    graph.pointAt(e, s, 0, tmpP);
    const cos = (dx * tmpP.tx + dz * tmpP.tz) / (Math.hypot(dx, dz) || 1);
    if (Math.abs(cos) < 0.5) return 0;
    return (cos > 0 ? c.dir : -c.dir) as 1 | -1;
  };

  /** the approach a sign node applies to: towards the nearest junction (or the tagged direction) */
  const resolve = (c: OsmCtl, maxDist: number, snap = 8): Walk | null => {
    const hit = graph.nearestEdge(c.x, c.z, snap, 'road');
    if (!hit) return null;
    const e = hit.edge;
    const td = taggedDir(c, e, hit.s);
    if (td !== 0) {
      if (e.oneway && td === -1) return null;
      return walk(e, td, hit.s, maxDist);
    }
    const w1 = walk(e, 1, hit.s, maxDist);
    const w2 = e.oneway ? null : walk(e, -1, hit.s, maxDist);
    if (w1 && w2) return w1.dist <= w2.dist ? w1 : w2;
    return w1 ?? w2;
  };

  interface Pre { control: Control; dist: number; osm: boolean; roundabout?: boolean }
  const pre = new Map<number, Pre>(); // key(node, edge) → posted control
  const sigNodes = new Set<number>();
  const miniNodes = new Set<number>();
  const midSig: { e: GraphEdge; s: number; rank: number }[] = [];
  const crossPts: { e: GraphEdge; s: number; kind: 'zebra' | 'signals' }[] = [];
  const wantPost = (n: number) => inp.tileMode(nodeOf(n)!.x, nodeOf(n)!.z);

  for (const c of inp.nodes) {
    if (c.kind === 'signals') {
      st.signals++;
      let w = resolve(c, 35);
      // a signalised pedestrian crossing a little way off the junction is a mid-block crossing
      if (w && c.crossing === 'signals' && w.dist > 14) w = null;
      if (w) {
        sigNodes.add(w.node);
        st.signalsMatched++;
      } else {
        const hit = graph.nearestEdge(c.x, c.z, 8, 'road');
        if (hit) {
          midSig.push({ e: hit.edge, s: hit.s, rank: hit.edge.rank });
          st.signalsMatched++;
        }
      }
    } else if (c.kind === 'stop' || c.kind === 'giveway') {
      if (c.kind === 'stop') st.stop++;
      else st.giveway++;
      const w = resolve(c, 40);
      if (!w) continue;
      const k = key(w.node, w.edge.id);
      const old = pre.get(k);
      if (!old || (old.control === 'giveway' && c.kind === 'stop')) pre.set(k, { control: c.kind, dist: w.dist, osm: true });
      if (c.kind === 'stop') st.stopMatched++;
      else st.givewayMatched++;
    } else if (c.kind === 'mini_roundabout') {
      st.mini++;
      const hit = graph.nearestEdge(c.x, c.z, 12, 'road');
      if (!hit) continue;
      const e = hit.edge;
      const n = hit.s < e.length / 2 ? e.a : e.b;
      const nd = nodeOf(n)!;
      if (isJunction(n) && Math.hypot(nd.x - c.x, nd.z - c.z) < 15) {
        miniNodes.add(n);
        st.miniMatched++;
      }
    }
    if (c.kind === 'crossing' || (c.kind === 'signals' && c.crossing === 'signals')) {
      if (c.crossing === 'none') continue;
      st.crossings++;
      const hit = graph.nearestEdge(c.x, c.z, 6, 'road');
      if (!hit) continue;
      st.crossingsMatched++;
      crossPts.push({ e: hit.edge, s: hit.s, kind: c.crossing });
    }
  }

  lap();
  // ── fallback junction controls where there is no OSM data
  const junctions: number[] = [];
  for (const [n, l] of arms) if (l.length >= 3) junctions.push(n);
  const fallbackSig: number[] = [];
  for (const n of junctions) {
    const nd = nodeOf(n)!;
    const mode = inp.tileMode(nd.x, nd.z);
    if (mode !== 'guess') continue;
    const l = arms.get(n)!;
    if (ringAt(n)) continue;
    let maxRank = 0, minRank = 9, big = 0;
    for (const e of l) {
      maxRank = Math.max(maxRank, e.rank);
      minRank = Math.min(minRank, e.rank);
      if (e.rank >= 4) big++;
    }
    if (l.length >= 4 && big >= 4 && !fallbackSig.some((m) => Math.hypot(nodeOf(m)!.x - nd.x, nodeOf(m)!.z - nd.z) < 80)) {
      fallbackSig.push(n);
      sigNodes.add(n);
      continue;
    }
    if (maxRank > minRank)
      for (const e of l) if (e.rank < maxRank && canArrive(e, n)) pre.set(key(n, e.id), { control: 'giveway', dist: Infinity, osm: false });
  }

  // ── signal clusters (junction nodes joined by short edges share one controller)
  const parent = new Map<number, number>();
  const find = (a: number): number => {
    let r = a;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(a, r);
    return r;
  };
  for (const n of sigNodes) parent.set(n, n);
  for (const n of sigNodes)
    for (const e of arms.get(n) ?? []) {
      const m = e.a === n ? e.b : e.a;
      if (e.length < 30 && sigNodes.has(m)) parent.set(find(n), find(m));
    }
  const clusters = new Map<number, number[]>();
  for (const n of sigNodes) {
    const r = find(n);
    let l = clusters.get(r);
    if (!l) clusters.set(r, (l = []));
    l.push(n);
  }

  const approachList: Approach[] = [];
  const mkApproach = (n: number, e: GraphEdge, control: Control, osm: boolean): Approach => {
    const a: Approach = { node: n, edge: e.id, dir: dirTo(e, n), control, stopDist: 0, ctrl: null, phase: -1, roundabout: false, osm };
    R.approaches.set(key(n, e.id), a);
    approachList.push(a);
    return a;
  };

  // signalised junctions: phases by geometry
  const armCross = new Map<number, number>(); // key(node, edge) → crossing distance from node (signal arms)
  for (const nodesIn of clusters.values()) {
    const inC = new Set(nodesIn);
    const ext: { n: number; e: GraphEdge; ax: number; az: number; arrive: boolean }[] = [];
    let cx = 0, cz = 0;
    for (const n of nodesIn) {
      const nd = nodeOf(n)!;
      cx += nd.x / nodesIn.length;
      cz += nd.z / nodesIn.length;
      R.signalNodes.add(n);
      for (const e of arms.get(n)!) {
        const m = e.a === n ? e.b : e.a;
        if (inC.has(m)) {
          // internal edge: no stop line inside the junction
          if (canArrive(e, n)) mkApproach(n, e, 'none', true);
          continue;
        }
        const [ax, az] = armDir(e, n);
        ext.push({ n, e, ax, az, arrive: canArrive(e, n) });
      }
    }
    // axes (angle mod π) of arriving arms, greedy clustering with 30° tolerance
    const axis = (ax: number, az: number) => {
      let a = Math.atan2(az, ax);
      if (a < 0) a += Math.PI;
      if (a >= Math.PI) a -= Math.PI;
      return a;
    };
    const adiff = (a: number, b: number) => {
      const d = Math.abs(a - b) % Math.PI;
      return Math.min(d, Math.PI - d);
    };
    const groups: { ang: number; rank: number; members: number }[] = [];
    const gOf: number[] = [];
    for (let i = 0; i < ext.length; i++) {
      const x = ext[i];
      const ang = axis(x.ax, x.az);
      let g = -1, bd = (30 * Math.PI) / 180;
      for (let j = 0; j < groups.length; j++) {
        const d = adiff(groups[j].ang, ang);
        if (d < bd) { bd = d; g = j; }
      }
      if (!x.arrive) {
        gOf.push(g); // exit-only arm: belongs to an existing axis if one matches
        continue;
      }
      if (g < 0) {
        groups.push({ ang, rank: x.e.rank, members: 1 });
        g = groups.length - 1;
      } else {
        groups[g].rank = Math.max(groups[g].rank, x.e.rank);
        groups[g].members++;
      }
      gOf.push(g);
    }
    // exit-only arms visited before their axis existed
    for (let i = 0; i < ext.length; i++) {
      if (ext[i].arrive || gOf[i] >= 0) continue;
      const ang = axis(ext[i].ax, ext[i].az);
      for (let j = 0; j < groups.length; j++) if (adiff(groups[j].ang, ang) < (30 * Math.PI) / 180) gOf[i] = j;
    }
    // more than 4 axes: merge the closest
    while (groups.length > 4) {
      let bi = 0, bj = 1, bd = Infinity;
      for (let i = 0; i < groups.length; i++)
        for (let j = i + 1; j < groups.length; j++) {
          const d = adiff(groups[i].ang, groups[j].ang);
          if (d < bd) { bd = d; bi = i; bj = j; }
        }
      groups[bi].rank = Math.max(groups[bi].rank, groups[bj].rank);
      groups[bi].members += groups[bj].members;
      groups.splice(bj, 1);
      for (let i = 0; i < gOf.length; i++) {
        if (gOf[i] === bj) gOf[i] = bi;
        else if (gOf[i] > bj) gOf[i]--;
      }
    }
    if (groups.length === 0) continue;
    const greens = groups.map((g) => greenFor(g.rank, g.members === 1 && groups.length > 2));
    // a lone phase (e.g. a signal on a bend) still needs a red time: give it a short dummy phase
    if (greens.length === 1) greens.push(12);
    const tmp = new SignalCtrl(greens, 0, region.redAmber);
    const ctrl = new SignalCtrl(greens, hash01(cx, cz, 7) * tmp.cycle, region.redAmber);
    R.ctrls.push(ctrl);
    for (let i = 0; i < ext.length; i++) {
      const x = ext[i];
      const hwC = crossHw(x.n, x.e);
      const crossD = Math.min(hwC + 2, Math.max(1, x.e.length - 1));
      armCross.set(key(x.n, x.e.id), crossD);
      if (gOf[i] >= 0) R.peds.set(key(x.n, x.e.id), { ctrl, phase: gOf[i] });
      if (!x.arrive) continue;
      const a = mkApproach(x.n, x.e, 'signal', !fallbackSig.includes(x.n));
      a.ctrl = ctrl;
      a.phase = gOf[i];
      a.stopDist = hwC + 5;
    }
  }

  // ── posted controls and roundabout entries
  for (const n of junctions) {
    if (R.signalNodes.has(n)) continue;
    const l = arms.get(n)!;
    const ring = ringAt(n);
    const mini = miniNodes.has(n);
    for (const e of l) {
      if (!canArrive(e, n)) continue;
      const p = pre.get(key(n, e.id));
      let control: Control = p ? p.control : 'none';
      let rb = false;
      if ((ring && !e.roundabout) || mini) {
        if (control === 'none') control = 'giveway';
        rb = true;
      }
      const a = mkApproach(n, e, control, p ? p.osm : true);
      a.roundabout = rb;
      const hwC = ring && !e.roundabout ? Math.max(...l.filter((f) => f.roundabout).map((f) => f.halfWidth)) : crossHw(n, e);
      a.stopDist = Math.max(2, hwC + 1.5);
      if (p && p.osm && Number.isFinite(p.dist)) a.stopDist = Math.max(Math.max(2, hwC + 0.5), Math.min(a.stopDist, p.dist));
    }
    // priority road: the approaches without a sign where others must give way / stop
    const any = l.some((e) => {
      const a = R.approaches.get(key(n, e.id));
      return a && a.node === n && (a.control === 'giveway' || a.control === 'stop');
    });
    if (any)
      for (const e of l) {
        const a = R.approaches.get(key(n, e.id));
        if (a && a.control === 'none' && !mini) a.control = 'priority';
      }
  }
  // clamp stop lines to the edge
  for (const a of approachList) {
    const e = graph.edges.get(a.edge)!;
    a.stopDist = Math.min(a.stopDist, Math.max(0.5, e.length - 0.5));
  }

  // ── crossings
  const crossKeyed: { e: GraphEdge; s: number; kind: 'zebra' | 'signals'; junction: boolean }[] = [];
  const addCrossing = (e: GraphEdge, s: number, kind: 'zebra' | 'signals', junction: boolean) => {
    const r = R.edges.get(e.id);
    if (!r) return;
    for (const c of r.crossings) if (Math.abs(c - s) < 4) return;
    r.crossings.push(s);
    crossKeyed.push({ e, s, kind, junction });
  };
  // OSM crossings; a signalised one next to a signal junction belongs to the junction
  for (const c of crossPts) {
    const e = c.e;
    let nearSig = false;
    for (const n of [e.a, e.b]) {
      const d = n === e.a ? c.s : e.length - c.s;
      if (R.signalNodes.has(n) && d < 18) {
        nearSig = true;
        armCross.set(key(n, e.id), d);
      }
    }
    if (c.kind === 'signals' && !nearSig) {
      if (!midSig.some((m) => m.e === e && Math.abs(m.s - c.s) < 20)) midSig.push({ e, s: c.s, rank: e.rank });
    }
    addCrossing(e, c.s, c.kind === 'signals' || nearSig ? 'signals' : 'zebra', nearSig);
  }
  // signal junction arms without a mapped crossing get one (pedestrian green phase)
  for (const [k, d] of armCross) {
    const n = Math.floor(k / 16777216);
    const e = graph.edges.get(k - n * 16777216);
    if (!e || !R.peds.has(k)) continue;
    const s = e.a === n ? d : e.length - d;
    const r = R.edges.get(e.id);
    if (r && !r.crossings.some((c) => Math.abs(c - s) < 8)) addCrossing(e, s, 'signals', true);
    // the stop line sits behind the crossing
    for (const ep of [e.a, e.b]) {
      const a = R.approaches.get(key(ep, e.id));
      if (a && a.control === 'signal' && ep === n) a.stopDist = Math.min(Math.max(a.stopDist, d + 2.5), Math.max(0.5, e.length - 0.5));
    }
  }
  // fallback zebras: sparingly, near urban junctions on bigger roads
  const zebraPts: [number, number][] = crossKeyed.map((c) => {
    graph.pointAt(c.e, c.s, 0, tmpP);
    return [tmpP.x, tmpP.z];
  });
  for (const n of junctions) {
    const nd = nodeOf(n)!;
    if (inp.tileMode(nd.x, nd.z) !== 'guess' || R.signalNodes.has(n) || ringAt(n) || miniNodes.has(n)) continue;
    if (!urbanAt(nd.x, nd.z) || hash01(nd.x, nd.z, 3) > 0.3) continue;
    let best: GraphEdge | null = null;
    for (const e of arms.get(n)!) if (e.rank >= 4 && !e.oneway && e.length > 25 && (!best || e.rank > best.rank)) best = e;
    if (!best) continue;
    const d = crossHw(n, best) + 4;
    const s = best.a === n ? d : best.length - d;
    graph.pointAt(best, s, 0, tmpP);
    if (zebraPts.some(([x, z]) => Math.hypot(x - tmpP.x, z - tmpP.z) < 70)) continue;
    zebraPts.push([tmpP.x, tmpP.z]);
    addCrossing(best, s, 'zebra', false);
  }
  for (const r of R.edges.values()) if (r.crossings.length > 1) r.crossings.sort((a, b) => a - b);

  // mid-block signals: vehicle phase + pedestrian phase
  const midDone: { e: GraphEdge; s: number }[] = [];
  for (const m of midSig) {
    if (midDone.some((d) => d.e === m.e && Math.abs(d.s - m.s) < 20)) continue;
    midDone.push(m);
    graph.pointAt(m.e, m.s, 0, tmpP);
    const tmp = new SignalCtrl([Math.min(45, 20 + 4 * m.rank), 10], 0, region.redAmber);
    const ctrl = new SignalCtrl([Math.min(45, 20 + 4 * m.rank), 10], hash01(tmpP.x, tmpP.z, 11) * tmp.cycle, region.redAmber);
    R.ctrls.push(ctrl);
    const r = R.edges.get(m.e.id);
    if (!r) continue;
    r.mid.push({ s: m.s, ctrl });
    if (!r.crossings.some((c) => Math.abs(c - m.s) < 6)) {
      r.crossings.push(m.s);
      r.crossings.sort((a, b) => a - b);
      crossKeyed.push({ e: m.e, s: m.s, kind: 'signals', junction: false });
    }
  }

  // pedestrian signal per crossing
  for (const [eid, r] of R.edges) {
    if (!r.crossings.length) continue;
    const e = graph.edges.get(eid)!;
    for (const c of r.crossings) {
      let ps: PedSignal | null = null;
      for (const m of r.mid) if (Math.abs(m.s - c) < 6) ps = { ctrl: m.ctrl, phase: 0 };
      if (!ps)
        for (const n of [e.a, e.b]) {
          const d = n === e.a ? c : e.length - c;
          const p = d < 18 ? R.peds.get(key(n, eid)) : undefined;
          if (p) ps = p;
        }
      r.crossSig.push(ps);
    }
  }

  lap();
  // ───────────────────────────── furniture ─────────────────────────────
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  void hit;
  const eu = region.style === 'eu';
  const posts: (Post & { d2: number; head?: boolean })[] = [];
  const cxp = inp.cx ?? 0, czp = inp.cz ?? 0;

  /** point on the kerb side of travel: returns position + travel tangent */
  const kerb = (e: GraphEdge, s: number, dir: 1 | -1, off: number) => {
    const lat = (e.halfWidth + off) * side;
    graph.pointAt(e, s, dir === 1 ? lat : -lat, tmpP);
    return { x: tmpP.x, y: tmpP.y, z: tmpP.z, tx: tmpP.tx * dir, tz: tmpP.tz * dir };
  };
  const yawFacing = (tx: number, tz: number) => Math.atan2(-tx, -tz);
  const FACE_SIZE: Record<string, number> = {
    giveway: 0.9, stop: 0.75, priority: 0.62, roundabout: 0.64, noentry: 0.64, oneway: 0.6, pedestrian: 0.64, limit: 0.64,
  };
  const faceId = (f: string): string | null => {
    if (eu) {
      if (f === 'roundabout' && inp.leftHand) return 'roundabout_cw';
      return f;
    }
    switch (f) {
      case 'giveway': return 'yield';
      case 'priority': return null;
      case 'roundabout': return inp.leftHand ? 'roundabout_us_cw' : 'roundabout_us';
      case 'noentry': return 'donotenter';
      case 'oneway': return 'oneway_us';
      case 'pedestrian': return 'ped_us';
      default: return f;
    }
  };
  const addPost = (e: GraphEdge, s: number, dir: 1 | -1, faces: string[], off = 0.8) => {
    const fs: Post['faces'] = [];
    let y = 2.0;
    // faces are listed top-down; build bottom-up
    for (let i = faces.length - 1; i >= 0; i--) {
      const base = faces[i].startsWith('limit') ? 'limit' : faces[i];
      const id = faceId(faces[i]);
      if (!id) continue;
      let size = FACE_SIZE[base] ?? 0.64;
      if (!eu && base === 'limit') size = 0.8;
      if (!eu && base === 'giveway') size = 0.9;
      fs.push({ face: id, size, cy: y + size / 2 });
      y += size + 0.08;
    }
    if (!fs.length) return;
    s = Math.min(Math.max(s, 0.3), e.length - 0.3);
    const k = kerb(e, s, dir, off);
    posts.push({ x: k.x, y: k.y, z: k.z, h: y - 0.06, yaw: yawFacing(k.tx, k.tz), faces: fs, d2: (k.x - cxp) ** 2 + (k.z - czp) ** 2 });
  };
  const near = (list: { x: number; z: number; f: string; yaw: number }[], x: number, z: number, f: string, yaw: number, r: number) =>
    list.some((p) => p.f === f && Math.abs(Math.cos(p.yaw - yaw) - 1) < 0.3 && (p.x - x) ** 2 + (p.z - z) ** 2 < r * r);
  const placed = new Dedupe(60);

  // markings
  const M = R.marks;
  const quad = (col: number, y: number, a: number[]) => M.push(1, col, y, ...a);
  const tri = (col: number, y: number, a: number[]) => M.push(0, col, y, ...a, a[4], a[5]);
  /** transverse bar across lateral range [l0, l1] (graph lateral) at s, depth `dep` along the edge */
  const bar = (e: GraphEdge, s: number, l0: number, l1: number, dep: number, col: number) => {
    graph.pointAt(e, s, 0, tmpP);
    const { x, z, tx, tz, y } = tmpP;
    const rx = -tz, rz = tx;
    const h = dep / 2;
    quad(col, y, [
      x + rx * l0 - tx * h, z + rz * l0 - tz * h,
      x + rx * l1 - tx * h, z + rz * l1 - tz * h,
      x + rx * l1 + tx * h, z + rz * l1 + tz * h,
      x + rx * l0 + tx * h, z + rz * l0 + tz * h,
    ]);
  };
  const teeth = (e: GraphEdge, s: number, l0: number, l1: number, dir: 1 | -1) => {
    graph.pointAt(e, s, 0, tmpP);
    const { x, z, tx, tz, y } = tmpP;
    const rx = -tz, rz = tx;
    // teeth point towards the approaching driver (against travel)
    const fx = -tx * dir, fz = -tz * dir;
    const lo = Math.min(l0, l1) + 0.2, hi = Math.max(l0, l1) - 0.2;
    const n = Math.max(1, Math.floor((hi - lo) / 0.9));
    const step = (hi - lo) / n;
    for (let i = 0; i < n; i++) {
      const c = lo + step * (i + 0.5);
      const bx = x + rx * c, bz = z + rz * c;
      tri(0, y, [bx + rx * 0.3, bz + rz * 0.3, bx - rx * 0.3, bz - rz * 0.3, bx + fx * 0.6, bz + fz * 0.6]);
    }
  };
  /** lateral range (graph lateral) of the travel half of the carriageway */
  const travelHalf = (e: GraphEdge, dir: 1 | -1): [number, number] => {
    if (e.oneway) return [-e.halfWidth, e.halfWidth];
    const h = e.halfWidth * side * dir;
    return h > 0 ? [0, h] : [h, 0];
  };

  // approaches
  let prioPts: { x: number; z: number; f: string; yaw: number }[] = [];
  for (const a of approachList) {
    const e = graph.edges.get(a.edge)!;
    if (a.control === 'none') continue;
    const sLine = a.dir === 1 ? e.length - a.stopDist : a.stopDist;
    const [l0, l1] = travelHalf(e, a.dir);
    const nd = nodeOf(a.node)!;
    const mode = wantPost(a.node);
    void mode;
    void nd;
    if (a.control === 'signal' && a.ctrl) {
      const k = kerb(e, sLine, a.dir, 0.7);
      const yaw = yawFacing(k.tx, k.tz);
      R.heads.push({ x: k.x, y: k.y, z: k.z, yaw, ctrl: a.ctrl, phase: a.phase, pole: 3.4, ped: false });
      if (e.halfWidth >= 4.6 || (e.oneway && e.lanes >= 2)) {
        const lat = -(e.halfWidth + 0.7) * side;
        graph.pointAt(e, sLine, a.dir === 1 ? lat : -lat, tmpP);
        R.heads.push({ x: tmpP.x, y: tmpP.y, z: tmpP.z, yaw, ctrl: a.ctrl, phase: a.phase, pole: 3.4, ped: false });
      }
      bar(e, sLine, l0, l1, 0.4, 0);
    } else if (a.control === 'stop') {
      addPost(e, sLine, a.dir, ['stop']);
      bar(e, sLine, l0, l1, 0.5, 0);
    } else if (a.control === 'giveway') {
      addPost(e, sLine, a.dir, a.roundabout ? ['roundabout', 'giveway'] : ['giveway']);
      teeth(e, sLine, l0, l1, a.dir);
    } else if (a.control === 'priority' && eu && e.rank >= 3 && !e.roundabout) {
      // priority-road diamond some way before the junction, not repeated along the same road
      const d = a.stopDist + 18;
      if (e.length < d + 5) continue;
      const s = a.dir === 1 ? e.length - d : d;
      const k = kerb(e, s, a.dir, 0.8);
      const yaw = yawFacing(k.tx, k.tz);
      if (near(prioPts, k.x, k.z, 'priority', yaw, 220)) continue;
      prioPts.push({ x: k.x, z: k.z, f: 'priority', yaw });
      addPost(e, s, a.dir, ['priority']);
    }
  }
  prioPts = [];

  // signal head for mid-block crossings, both directions
  for (const [eid, r] of R.edges) {
    if (!r.mid.length) continue;
    const e = graph.edges.get(eid)!;
    for (const m of r.mid)
      for (const dir of [1, -1] as const) {
        if (dir === -1 && e.oneway) continue;
        const s = m.s - dir * 3.5;
        if (s < 0.3 || s > e.length - 0.3) continue;
        const k = kerb(e, s, dir, 0.7);
        R.heads.push({ x: k.x, y: k.y, z: k.z, yaw: yawFacing(k.tx, k.tz), ctrl: m.ctrl, phase: 0, pole: 3.4, ped: false });
        const [l0, l1] = travelHalf(e, dir);
        bar(e, s, l0, l1, 0.4, 0);
      }
  }

  // crossings: stripes (+ signs at zebras)
  const zcol = region.yellowZebra ? 1 : 0;
  for (const c of crossKeyed) {
    const e = c.e;
    if (c.s < 1.5 || c.s > e.length - 1.5) continue;
    graph.pointAt(e, c.s, 0, tmpP);
    const hw = e.halfWidth;
    const n = Math.max(2, Math.round((2 * hw) / 1.0));
    const step = (2 * hw) / n;
    for (let i = 0; i < n; i++) {
      const l = -hw + step * (i + 0.5);
      bar(e, c.s, l - 0.25, l + 0.25, 3, zcol);
    }
    if (c.kind === 'zebra')
      for (const dir of [1, -1] as const) {
        if (dir === -1 && e.oneway) continue;
        addPost(e, c.s - dir * 1.8, dir, ['pedestrian']);
      }
  }

  // speed limits: where a run of a new limit begins
  for (const e of graph.edges.values()) {
    if (!e.alive || e.kind !== 'road' || e.roundabout || e.length < 18) continue;
    for (const dir of [1, -1] as const) {
      if (dir === -1 && e.oneway) continue;
      const L = limitOf(e, dir);
      if (!L) continue;
      const num = signNumber(region, L);
      const n0 = dir === 1 ? e.a : e.b;
      const k = deg(n0);
      if (k < 2) continue;
      let differs = false;
      let anyIn = false;
      for (const f of arms.get(n0)!) {
        if (f === e || !canArrive(f, n0)) continue;
        const Lf = limitOf(f, dirTo(f, n0));
        anyIn = true;
        if (Lf && signNumber(region, Lf) !== num) differs = true;
      }
      if (!differs || !anyIn) continue;
      const d = k >= 3 ? crossHw(n0, e) + 8 : 6;
      if (e.length < d + 6) continue;
      const s = dir === 1 ? d : e.length - d;
      const kp = kerb(e, s, dir, 0.8);
      const yaw = yawFacing(kp.tx, kp.tz);
      const f = `limit:${num}`;
      if (placed.has(kp.x, kp.z, f, yaw)) continue;
      placed.add(kp.x, kp.z, f, yaw);
      addPost(e, s, dir, [f]);
    }
  }

  // one-way streets: no-entry at the exit end (facing wrong-way traffic), one-way sign at the entry
  for (const e of graph.edges.values()) {
    if (!e.alive || e.kind !== 'road' || !e.oneway || e.roundabout || e.cls === 'motorway' || e.cls === 'trunk') continue;
    if (e.rank >= 5 && e.lanes >= 2) continue; // probably a dual carriageway
    if (e.length < 12) continue;
    const exitN = e.b;
    const kb = deg(exitN);
    const others = (arms.get(exitN) ?? []).filter((f) => f !== e);
    const needNoEntry = kb >= 3 || (kb === 2 && !others[0].oneway);
    if (needNoEntry && !ringAt(exitN)) {
      const d = Math.min(e.length - 2, crossHw(exitN, e) + 2);
      // the wrong-way driver travels b→a; their kerb side
      addPost(e, e.length - d, -1, ['noentry']);
      // and on the other side of the mouth as well
      const lat = (e.halfWidth + 0.8) * side;
      graph.pointAt(e, e.length - d, lat, tmpP);
      const yaw = yawFacing(-tmpP.tx, -tmpP.tz);
      posts.push({ x: tmpP.x, y: tmpP.y, z: tmpP.z, h: 2.0 + 0.64 - 0.02, yaw, faces: [{ face: faceId('noentry')!, size: 0.64, cy: 2.32 }], d2: (tmpP.x - cxp) ** 2 + (tmpP.z - czp) ** 2 });
    }
    if (deg(e.a) >= 3 && !ringAt(e.a)) addPost(e, Math.min(e.length - 1, crossHw(e.a, e) + 5), 1, ['oneway']);
  }

  // cap: keep the closest posts
  posts.sort((p, q) => p.d2 - q.d2);
  const maxPosts = inp.maxPosts ?? 1500;
  if (posts.length > maxPosts) posts.length = maxPosts;
  for (const p of posts) R.posts.push({ x: p.x, y: p.y, z: p.z, h: p.h, yaw: p.yaw, faces: p.faces });

  lap();
  // ── stats
  const ac: Record<Control, number> = { none: 0, giveway: 0, stop: 0, priority: 0, signal: 0 };
  for (const a of R.approaches.values()) ac[a.control]++;
  let faces = 0;
  for (const p of R.posts) faces += p.faces.length;
  R.stats = {
    junctions: junctions.length,
    signalised: R.signalNodes.size,
    ctrls: R.ctrls.length,
    approaches: ac,
    osm: st,
    edges: R.edges.size,
    edgesLimitOsm: edgesOsm,
    edgesLimitGuess: edgesGuess,
    midSignals: midDone.length,
    posts: R.posts.length,
    faces,
    heads: R.heads.length,
    marks: R.marks.length / MARK_STRIDE,
    ms: 0,
    stages,
  };
  R.stats.ms = Math.round((now() - t0) * 10) / 10;
  return R;
}

const WC = 25;
const cellKey = (i: number, j: number) => (i + 32768) * 65536 + (j + 32768);

/** Length-weighted votes of maxspeed ways along edge e (keys: fwd*1e5+back in cm/s); returns the voted length. */
function voteLimits(e: GraphEdge, ways: readonly OsmWay[], wgrid: Map<number, number[]>, votes: Map<number, number>): number {
  votes.clear();
  let voted = 0;
    const tol = e.halfWidth + 4;
    for (let i = 0; i + 1 < e.n; i++) {
      const ds = e.s[i + 1] - e.s[i];
      if (ds <= 0) continue;
      const mx = (e.x[i] + e.x[i + 1]) / 2, mz = (e.z[i] + e.z[i + 1]) / 2;
      const tx = (e.x[i + 1] - e.x[i]) / ds, tz = (e.z[i + 1] - e.z[i]) / ds;
      let best = tol, bw = -1, bcos = 0;
      for (let cj = Math.floor((mz - tol - 5) / WC); cj <= Math.floor((mz + tol + 5) / WC); cj++)
        for (let ci = Math.floor((mx - tol - 5) / WC); ci <= Math.floor((mx + tol + 5) / WC); ci++) {
          const l = wgrid.get(cellKey(ci, cj));
          if (!l) continue;
          for (let q = 0; q < l.length; q += 2) {
            const w = ways[l[q]];
            const k = l[q + 1];
            const ax = w.xz[k * 2], az = w.xz[k * 2 + 1];
            const dx = w.xz[k * 2 + 2] - ax, dz = w.xz[k * 2 + 3] - az;
            const L2 = dx * dx + dz * dz;
            if (L2 < 1e-6) continue;
            const L = Math.sqrt(L2);
            const cos = (dx * tx + dz * tz) / L;
            if (Math.abs(cos) < 0.75) continue;
            let t = ((mx - ax) * dx + (mz - az) * dz) / L2;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const qx = ax + dx * t - mx, qz = az + dz * t - mz;
            let d = Math.sqrt(qx * qx + qz * qz);
            if (d - 1 >= best) continue;
            if (e.name && w.name) d += e.name === w.name ? -1 : 3;
            if (d < best) {
              best = d;
              bw = l[q];
              bcos = cos;
            }
          }
        }
      if (bw < 0) continue;
      const w = ways[bw];
      const f = bcos > 0 ? w.fwd : w.back;
      const b = bcos > 0 ? w.back : w.fwd;
      const vk = Math.round(f * 100) * 100000 + Math.round(b * 100);
      votes.set(vk, (votes.get(vk) ?? 0) + ds);
      voted += ds;
    }
  return voted;
}

function buildArms(graph: WorldGraph): Map<number, GraphEdge[]> {
  const arms = new Map<number, GraphEdge[]>();
  const add = (n: number, e: GraphEdge) => {
    const l = arms.get(n);
    if (l) l.push(e);
    else arms.set(n, [e]);
  };
  for (const e of graph.edges.values()) {
    if (!e.alive || e.kind !== 'road' || e.a === e.b) continue;
    add(e.a, e);
    add(e.b, e);
  }
  return arms;
}

/** road length per 100 m cell */
function buildDensity(graph: WorldGraph): Map<number, number> {
  const dens = new Map<number, number>();
  for (const e of graph.edges.values()) {
    if (!e.alive || e.kind !== 'road') continue;
    // one entry per ~25 m is plenty for a density estimate
    let acc = 0;
    let k0 = cellKey(Math.floor(e.x[0] / 100), Math.floor(e.z[0] / 100));
    for (let i = 0; i + 1 < e.n; i++) {
      acc += e.s[i + 1] - e.s[i];
      const k = cellKey(Math.floor(e.x[i + 1] / 100), Math.floor(e.z[i + 1] / 100));
      if (k !== k0 || i + 2 === e.n) {
        dens.set(k0, (dens.get(k0) ?? 0) + acc);
        acc = 0;
        k0 = k;
      }
    }
  }
  return dens;
}

/** "same face, same facing, within r" lookups on a hash grid */
class Dedupe {
  private cells = new Map<number, { x: number; z: number; f: string; yaw: number }[]>();
  constructor(private r: number) {}
  add(x: number, z: number, f: string, yaw: number): void {
    const k = cellKey(Math.floor(x / this.r), Math.floor(z / this.r));
    const l = this.cells.get(k);
    const p = { x, z, f, yaw };
    if (l) l.push(p);
    else this.cells.set(k, [p]);
  }
  has(x: number, z: number, f: string, yaw: number): boolean {
    const ci = Math.floor(x / this.r), cj = Math.floor(z / this.r);
    const r2 = this.r * this.r;
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) {
        const l = this.cells.get(cellKey(ci + i, cj + j));
        if (!l) continue;
        for (const p of l) if (p.f === f && Math.cos(p.yaw - yaw) > 0.7 && (p.x - x) ** 2 + (p.z - z) ** 2 < r2) return true;
      }
    return false;
  }
}
