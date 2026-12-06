/**
 * Lane geometry for AI traffic: which lateral offset a car drives at on an
 * edge, and the path "pieces" a car follows (a stretch of lane along one edge,
 * or a cubic Bézier connecting two lane ends through a node).
 *
 * Pure logic, no THREE / Rapier.
 */
import type { Control } from '../sim/rules';
import type { GraphEdge, GraphNode, EdgePoint, WorldGraph } from '../world/graph';

/** Road classes cars may drive on, with spawn / route-choice weights. */
const CLASS_WEIGHT: Partial<Record<string, number>> = {
  motorway: 3,
  trunk: 3,
  primary: 3,
  secondary: 2.5,
  tertiary: 2,
  minor: 1,
  service: 0.12,
};

/** Spawn / routing weight of an edge's class (0 = cars never use it). */
export function classWeight(e: GraphEdge): number {
  if (e.kind !== 'road') return 0;
  if (e.subclass === 'living_street') return 0.3;
  if (e.subclass === 'parking_aisle' || e.subclass === 'driveway') return 0.04;
  return CLASS_WEIGHT[e.cls] ?? 0;
}

/** Number of lanes in one travel direction. */
export function laneCount(e: GraphEdge): number {
  const n = e.lanes | 0;
  return n < 1 ? 1 : n > 4 ? 4 : n;
}

/**
 * Lateral offset (to the right of a→b, as WorldGraph.pointAt expects) of lane
 * `lane` (0 = the kerb-side lane, higher = towards the centre) when travelling
 * in direction `dir` (+1 = a→b, -1 = b→a).
 */
export function laneOffset(e: GraphEdge, dir: number, lane: number, leftHand: boolean): number {
  const n = laneCount(e);
  const l = lane < 0 ? 0 : lane >= n ? n - 1 : lane;
  let off: number;
  if (e.oneway || e.roundabout) {
    // lanes spread over the whole carriageway, lane 0 at the kerb of the driving side
    // (wide city streets: the painted lanes are as wide as the street allows, the cars follow them)
    const w = Math.min(7, (2 * e.halfWidth) / n);
    off = (n / 2 - 0.5 - l) * w;
  } else {
    const w = Math.min(3.5, e.halfWidth / n);
    off = (n - 1 - l + 0.5) * w;
    if (off < 1.1) off = 1.1; // narrow lanes: keep oncoming cars apart
  }
  if (leftHand) off = -off;
  return dir > 0 ? off : -off;
}

/** True if a car may leave node `nodeId` along `e` (oneway respected). */
export function canLeave(e: GraphEdge, nodeId: number): boolean {
  if (e.a === e.b) return false;
  if (e.a === nodeId) return true;
  return e.b === nodeId && !e.oneway;
}

/** Unit direction pointing away from `nodeId` along the first stretch of `e` (≈ 6 m). */
export function armDir(e: GraphEdge, nodeId: number, out: { x: number; z: number }): { x: number; z: number } {
  const n = e.n;
  let dx: number, dz: number;
  if (e.a === nodeId) {
    let k = 1;
    while (k < n - 1 && e.s[k] < 6) k++;
    dx = e.x[k] - e.x[0];
    dz = e.z[k] - e.z[0];
  } else {
    let k = n - 2;
    while (k > 0 && e.length - e.s[k] < 6) k--;
    dx = e.x[k] - e.x[n - 1];
    dz = e.z[k] - e.z[n - 1];
  }
  const l = Math.hypot(dx, dz) || 1;
  out.x = dx / l;
  out.z = dz / l;
  return out;
}

const D1 = { x: 0, z: 0 };
const D2 = { x: 0, z: 0 };

/** Deviation of a bend at a 2-edge node: 0 straight, 1 at 90°, 2 hairpin (0 if not a 2-edge node). */
export function bendAt(graph: WorldGraph, node: GraphNode | undefined): number {
  if (!node || node.edges.length !== 2) return 0;
  const a = graph.edges.get(node.edges[0]);
  const b = graph.edges.get(node.edges[1]);
  if (!a || !b) return 0;
  armDir(a, node.id, D1);
  armDir(b, node.id, D2);
  return 1 + D1.x * D2.x + D1.z * D2.z;
}

/** Distance from the node centre at which lanes of `e` stop and the connecting curve starts. */
export function trimAt(graph: WorldGraph, node: GraphNode | undefined, e: GraphEdge): number {
  let r: number;
  const deg = node ? node.edges.length : 1;
  if (node && deg >= 3) {
    let hw = 0;
    for (const id of node.edges) {
      if (id === e.id) continue;
      const o = graph.edges.get(id);
      if (o && o.kind === 'road' && o.halfWidth > hw) hw = o.halfWidth;
    }
    r = Math.max(3.5, hw + 2.2);
  } else if (deg === 2) {
    // a bend between two edges: the sharper, the earlier the curve starts
    const other = graph.edges.get(node!.edges[0] === e.id ? node!.edges[1] : node!.edges[0]);
    if (other) {
      armDir(e, node!.id, D1);
      armDir(other, node!.id, D2);
      const dev = 1 + D1.x * D2.x + D1.z * D2.z; // 0 straight, 1 at 90°, 2 hairpin
      r = 1.5 + Math.min(dev, 1.4) * (Math.max(e.halfWidth, other.halfWidth) + 2.5);
    } else r = 2.5;
  } else r = 2;
  const cap = 0.42 * e.length;
  return r < cap ? r : cap;
}

export const PIECE_LANE = 0;
export const PIECE_CURVE = 1;
const LUT_N = 12;
/** samples kept per curve for conflict tests */
export const CURVE_PTS = 9;

/** One stretch of a car's path. Pooled per car: never allocate in the hot loop. */
export class Piece {
  kind = PIECE_LANE;
  len = 0;
  // ── lane piece
  edge: GraphEdge | null = null;
  /** +1 = a→b, -1 = b→a */
  dir = 1;
  lane = 0;
  /** lateral offset relative to a→b */
  lat = 0;
  /** edge arclength where the piece starts */
  s0 = 0;
  // ── curve piece
  node = -1;
  /** takes part in right-of-way (junction ≥ 3 arms, or a lane merge) */
  junction = false;
  uturn = false;
  /** control points p0..p3 as x,y,z */
  readonly p = new Float64Array(12);
  readonly lut = new Float32Array(LUT_N + 1);
  /** CURVE_PTS samples (x,z) for conflict tests */
  readonly pts = new Float32Array(CURVE_PTS * 2);
  inEdge = -1;
  inDir = 1;
  inLane = 0;
  outEdge = -1;
  outDir = 1;
  outLane = 0;
  /** rank / roundabout flag of the incoming road */
  rank = 0;
  ring = false;
  outRing = false;
  /** changes lane through a lane merge */
  laneChange = false;
  /** approach direction (unit tangent at p0) */
  ax = 0;
  az = 0;
  /** cross(t0, t3): > 0 = right turn, < 0 = left turn (sin of the turn angle) */
  turn = 0;
  /** cos of the turn angle */
  turnCos = 1;
  /** junction by geometry alone (before road rules are applied) */
  junctionGeo = false;
  /** posted control of the approach (RoadRules.controlAt, cached; refreshed on rules.version) */
  control: Control = 'none';
  /** how far before the curve start the posted stop / give-way line is, m (≥ 0) */
  stopExtra = 0;

  copyFrom(o: Piece): this {
    this.kind = o.kind;
    this.len = o.len;
    this.edge = o.edge;
    this.dir = o.dir;
    this.lane = o.lane;
    this.lat = o.lat;
    this.s0 = o.s0;
    this.node = o.node;
    this.junction = o.junction;
    this.uturn = o.uturn;
    this.p.set(o.p);
    this.lut.set(o.lut);
    this.pts.set(o.pts);
    this.inEdge = o.inEdge;
    this.inDir = o.inDir;
    this.inLane = o.inLane;
    this.outEdge = o.outEdge;
    this.outDir = o.outDir;
    this.outLane = o.outLane;
    this.rank = o.rank;
    this.ring = o.ring;
    this.outRing = o.outRing;
    this.laneChange = o.laneChange;
    this.ax = o.ax;
    this.az = o.az;
    this.turn = o.turn;
    this.turnCos = o.turnCos;
    this.junctionGeo = o.junctionGeo;
    this.control = o.control;
    this.stopExtra = o.stopExtra;
    return this;
  }

  setLane(edge: GraphEdge, dir: number, lane: number, lat: number, s0: number, s1: number): this {
    this.kind = PIECE_LANE;
    this.edge = edge;
    this.dir = dir;
    this.lane = lane;
    this.lat = lat;
    this.s0 = s0;
    const l = (s1 - s0) * dir;
    this.len = l > 0 ? l : 0;
    this.node = -1;
    this.junction = false;
    this.junctionGeo = false;
    this.control = 'none';
    this.stopExtra = 0;
    this.uturn = false;
    return this;
  }

  /** Cubic Bézier from (x0,y0,z0) heading (t0x,t0z) to (x3,y3,z3) heading (t3x,t3z). */
  setCurve(
    x0: number, y0: number, z0: number, t0x: number, t0z: number,
    x3: number, y3: number, z3: number, t3x: number, t3z: number,
  ): this {
    this.kind = PIECE_CURVE;
    this.edge = null;
    const d = Math.hypot(x3 - x0, z3 - z0);
    const c = t0x * t3x + t0z * t3z;
    const th = Math.acos(c < -1 ? -1 : c > 1 ? 1 : c);
    let k: number;
    if (th < 0.05) k = d / 3;
    else {
      const R = d / (2 * Math.sin(Math.min(th, Math.PI - 1e-3) / 2));
      k = (4 / 3) * Math.tan(th / 4) * R;
    }
    if (k > d) k = d;
    if (k < 0.3) k = 0.3;
    const p = this.p;
    p[0] = x0; p[1] = y0; p[2] = z0;
    p[3] = x0 + t0x * k; p[4] = y0 + (y3 - y0) / 3; p[5] = z0 + t0z * k;
    p[6] = x3 - t3x * k; p[7] = y0 + ((y3 - y0) * 2) / 3; p[8] = z3 - t3z * k;
    p[9] = x3; p[10] = y3; p[11] = z3;
    this.ax = t0x;
    this.az = t0z;
    this.turn = t0x * t3z - t0z * t3x;
    this.turnCos = c;
    // arclength table
    const lut = this.lut;
    lut[0] = 0;
    let px = x0, pz = z0;
    for (let i = 1; i <= LUT_N; i++) {
      const t = i / LUT_N;
      const u = 1 - t;
      const b0 = u * u * u, b1 = 3 * u * u * t, b2 = 3 * u * t * t, b3 = t * t * t;
      const x = b0 * p[0] + b1 * p[3] + b2 * p[6] + b3 * p[9];
      const z = b0 * p[2] + b1 * p[5] + b2 * p[8] + b3 * p[11];
      lut[i] = lut[i - 1] + Math.hypot(x - px, z - pz);
      px = x;
      pz = z;
    }
    this.len = lut[LUT_N];
    const pts = this.pts;
    for (let i = 0; i < CURVE_PTS; i++) {
      const t = i / (CURVE_PTS - 1);
      const u = 1 - t;
      const b0 = u * u * u, b1 = 3 * u * u * t, b2 = 3 * u * t * t, b3 = t * t * t;
      pts[i * 2] = b0 * p[0] + b1 * p[3] + b2 * p[6] + b3 * p[9];
      pts[i * 2 + 1] = b0 * p[2] + b1 * p[5] + b2 * p[8] + b3 * p[11];
    }
    return this;
  }
}

/** Position + unit travel tangent on a piece. */
export interface PathPoint {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
}

const EP: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };

/** Evaluate piece `pc` at distance `u` from its start. */
export function evalPiece(graph: WorldGraph, pc: Piece, u: number, out: PathPoint): PathPoint {
  if (pc.kind === PIECE_LANE) {
    const e = pc.edge!;
    graph.pointAt(e, pc.s0 + pc.dir * u, pc.lat, EP);
    out.x = EP.x;
    out.y = EP.y;
    out.z = EP.z;
    out.tx = EP.tx * pc.dir;
    out.tz = EP.tz * pc.dir;
    return out;
  }
  // curve: invert the arclength table
  const lut = pc.lut;
  let t: number;
  if (u <= 0) t = 0;
  else if (u >= pc.len) t = 1;
  else {
    let i = 1;
    while (i < LUT_N && lut[i] < u) i++;
    const a = lut[i - 1], b = lut[i];
    t = (i - 1 + (b > a ? (u - a) / (b - a) : 0)) / LUT_N;
  }
  const p = pc.p;
  const v = 1 - t;
  const b0 = v * v * v, b1 = 3 * v * v * t, b2 = 3 * v * t * t, b3 = t * t * t;
  out.x = b0 * p[0] + b1 * p[3] + b2 * p[6] + b3 * p[9];
  out.y = b0 * p[1] + b1 * p[4] + b2 * p[7] + b3 * p[10];
  out.z = b0 * p[2] + b1 * p[5] + b2 * p[8] + b3 * p[11];
  // derivative
  const d0 = 3 * v * v, d1 = 6 * v * t, d2 = 3 * t * t;
  let dx = d0 * (p[3] - p[0]) + d1 * (p[6] - p[3]) + d2 * (p[9] - p[6]);
  let dz = d0 * (p[5] - p[2]) + d1 * (p[8] - p[5]) + d2 * (p[11] - p[8]);
  let l = Math.hypot(dx, dz);
  if (l < 1e-6) {
    dx = p[9] - p[0];
    dz = p[11] - p[2];
    l = Math.hypot(dx, dz) || 1;
  }
  out.tx = dx / l;
  out.tz = dz / l;
  return out;
}

/** Minimum distance between the sampled polylines of two curves (cheap conflict test). */
export function curveDistance(a: Piece, b: Piece): number {
  const pa = a.pts, pb = b.pts;
  let best = Infinity;
  for (let i = 0; i < CURVE_PTS - 1; i++) {
    const ax = pa[i * 2], az = pa[i * 2 + 1];
    const ux = pa[i * 2 + 2] - ax, uz = pa[i * 2 + 3] - az;
    for (let j = 0; j < CURVE_PTS - 1; j++) {
      const bx = pb[j * 2], bz = pb[j * 2 + 1];
      const vx = pb[j * 2 + 2] - bx, vz = pb[j * 2 + 3] - bz;
      const d = segSeg(ax, az, ux, uz, bx, bz, vx, vz);
      if (d < best) best = d;
    }
  }
  return best;
}

function ptSeg(px: number, pz: number, ax: number, az: number, ux: number, uz: number): number {
  const l2 = ux * ux + uz * uz;
  let t = l2 > 0 ? ((px - ax) * ux + (pz - az) * uz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(ax + ux * t - px, az + uz * t - pz);
}

function segSeg(ax: number, az: number, ux: number, uz: number, bx: number, bz: number, vx: number, vz: number): number {
  // proper intersection?
  const den = ux * vz - uz * vx;
  if (Math.abs(den) > 1e-9) {
    const wx = bx - ax, wz = bz - az;
    const s = (wx * vz - wz * vx) / den;
    const t = (wx * uz - wz * ux) / den;
    if (s >= 0 && s <= 1 && t >= 0 && t <= 1) return 0;
  }
  return Math.min(
    ptSeg(ax, az, bx, bz, vx, vz),
    ptSeg(ax + ux, az + uz, bx, bz, vx, vz),
    ptSeg(bx, bz, ax, az, ux, uz),
    ptSeg(bx + vx, bz + vz, ax, az, ux, uz),
  );
}

/** Result of conflictPoint(): distances along each curve to where they first come within `d`. */
export const CONFLICT = { la: 0, lb: 0 };

/**
 * First point along curve `a` that comes within `d` of curve `b`. Fills
 * CONFLICT.la / CONFLICT.lb (approximate distances along a and b) and returns
 * true, or returns false if the curves stay further apart.
 */
export function conflictPoint(a: Piece, b: Piece, d: number): boolean {
  const pa = a.pts, pb = b.pts;
  const N = CURVE_PTS - 1;
  for (let i = 0; i <= N; i++) {
    const px = pa[i * 2], pz = pa[i * 2 + 1];
    let best = Infinity, bj = 0, bt = 0;
    for (let j = 0; j < N; j++) {
      const ax = pb[j * 2], az = pb[j * 2 + 1];
      const ux = pb[j * 2 + 2] - ax, uz = pb[j * 2 + 3] - az;
      const l2 = ux * ux + uz * uz;
      let t = l2 > 0 ? ((px - ax) * ux + (pz - az) * uz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dd = Math.hypot(ax + ux * t - px, az + uz * t - pz);
      if (dd < best) {
        best = dd;
        bj = j;
        bt = t;
      }
    }
    if (best < d) {
      // step back to where the corridor starts (half a sample) for a conservative estimate
      CONFLICT.la = Math.max(0, ((i - 0.5) / N) * a.len);
      CONFLICT.lb = Math.max(0, ((bj + bt - 0.5) / N) * b.len);
      return true;
    }
  }
  // also catch b crossing a between samples
  if (curveDistance(a, b) < d) {
    CONFLICT.la = a.len * 0.5;
    CONFLICT.lb = b.len * 0.5;
    return true;
  }
  return false;
}
