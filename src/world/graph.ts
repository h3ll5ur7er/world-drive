/**
 * Routable road graph of the loaded world, stitched across chunks. Used by
 * traffic, pedestrians and anything else that needs to follow roads.
 *
 * Geometry: every edge is a road centreline sampled every few metres, with the
 * road-surface height at each sample. Lateral offsets are measured to the
 * RIGHT of the a→b direction (so +offset is the right-hand lane when
 * travelling a→b, and the left-hand lane when travelling b→a).
 */
import type { Brunnel, RoadClass } from '../core/types';
import type { RoadChunk } from './roads';

export interface GraphNode {
  id: number;
  x: number;
  y: number;
  z: number;
  /** incident edges (ids); 1 = dead end or unloaded continuation, 2 = plain joint, ≥3 = junction */
  edges: number[];
  /** true if the road continues into a chunk that is not loaded (do not treat as a dead end: despawn / turn back) */
  open: boolean;
}

export interface GraphEdge {
  id: number;
  cls: RoadClass;
  /** 'road' = for cars (may be walked along its kerbs); 'path' = footway / cycleway / pedestrian street: no cars */
  kind: 'road' | 'path';
  subclass: string;
  name: string;
  /** cars may only travel a→b */
  oneway: boolean;
  /** part of a roundabout (one-way ring) */
  roundabout: boolean;
  brunnel: Brunnel;
  /** carriageway half width, m */
  halfWidth: number;
  /** driving lanes per direction (for one-way roads: total lanes) */
  lanes: number;
  /** plausible cruising speed for the class, m/s */
  speed: number;
  /** render/priority rank of the road class (higher = more important road; used for right of way) */
  rank: number;
  /** node ids at the first / last sample */
  a: number;
  b: number;
  /** samples (at most 8 m apart) */
  n: number;
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  /** cumulative length at each sample, s[0] = 0 */
  s: Float32Array;
  length: number;
  /** false once the edge's chunk was unloaded — drop any reference to it */
  alive: boolean;
}

/** Position + direction on an edge. */
export interface EdgePoint {
  x: number;
  y: number;
  z: number;
  /** unit tangent in the a→b direction (horizontal) */
  tx: number;
  tz: number;
}

export interface EdgeHit {
  edge: GraphEdge;
  /** arclength of the closest centreline point */
  s: number;
  /** horizontal distance to the centreline */
  dist: number;
  /** signed lateral offset of the query point: > 0 = right of a→b */
  lateral: number;
}

/** One road centreline as exported by a chunk's road network (see RoadChunk.graphEdges). */
export interface EdgeInput {
  cls: RoadClass;
  kind: 'road' | 'path';
  subclass: string;
  name: string;
  oneway: boolean;
  roundabout: boolean;
  brunnel: Brunnel;
  halfWidth: number;
  lanes: number;
  speed: number;
  rank: number;
  /** centreline as flat [x, y, z, …] (y = road surface height), at least 2 points, in a→b order */
  points: Float32Array;
  /** the first / last point lies on the chunk border (the road continues in the neighbouring chunk) */
  borderA: boolean;
  borderB: boolean;
}

interface NodeRec extends GraphNode {
  /** number of incident edge ends flagged as chunk-border ends */
  borderEnds: number;
}

/** Endpoints closer than this (horizontally) are the same node. */
const SNAP = 0.6;
/** …unless they are on different levels (bridge over road). */
const SNAP_Y = 2.5;
const NODE_CELL = 1.0;
const SEG_CELL = 32;
/** longest segment kept in an edge, m */
const MAX_SEG = 8;

const cellKey = (i: number, j: number) => (i + 0x8000) * 0x10000 + (j + 0x8000);

export class WorldGraph {
  /** bumped whenever chunks are added or removed */
  version = 0;
  readonly nodes = new Map<number, GraphNode>();
  readonly edges = new Map<number, GraphEdge>();

  private nextNode = 1;
  private nextEdge = 1;
  private chunkEdges = new Map<string, number[]>();
  private nodeGrid = new Map<number, NodeRec[]>();
  /** cell → flat [edgeId, segmentIndex, …] */
  private segGrid = new Map<number, number[]>();

  /** Called by the world when a chunk's roads are built. */
  addChunk(tx: number, ty: number, roads: RoadChunk): void {
    const inputs = roads.graphEdges?.();
    if (inputs) this.addEdges(`${tx}/${ty}`, inputs);
  }

  /** Called by the world when a chunk is unloaded: its edges get alive = false and are removed. */
  removeChunk(tx: number, ty: number): void {
    this.removeEdges(`${tx}/${ty}`);
  }

  /** Insert a group of edges under `groupKey` (one group per chunk); endpoints are welded to existing nodes. */
  addEdges(groupKey: string, inputs: EdgeInput[]): void {
    if (this.chunkEdges.has(groupKey)) this.removeEdges(groupKey);
    const ids: number[] = [];
    for (const inp of inputs) {
      const src = inp.points;
      const m = src.length / 3;
      if (m < 2) continue;
      // densify so no segment is longer than MAX_SEG (keeps the spatial index and height interpolation tight)
      let n = 1;
      for (let i = 1; i < m; i++) {
        const d = Math.hypot(src[i * 3] - src[i * 3 - 3], src[i * 3 + 2] - src[i * 3 - 1]);
        n += Math.max(1, Math.ceil(d / MAX_SEG));
      }
      const x = new Float32Array(n);
      const y = new Float32Array(n);
      const z = new Float32Array(n);
      const s = new Float32Array(n);
      x[0] = src[0];
      y[0] = src[1];
      z[0] = src[2];
      let w = 1;
      for (let i = 1; i < m; i++) {
        const x0 = src[i * 3 - 3], y0 = src[i * 3 - 2], z0 = src[i * 3 - 1];
        const x1 = src[i * 3], y1 = src[i * 3 + 1], z1 = src[i * 3 + 2];
        const parts = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / MAX_SEG));
        for (let k = 1; k <= parts; k++, w++) {
          const t = k / parts;
          x[w] = x0 + (x1 - x0) * t;
          y[w] = y0 + (y1 - y0) * t;
          z[w] = z0 + (z1 - z0) * t;
          s[w] = s[w - 1] + Math.hypot(x[w] - x[w - 1], z[w] - z[w - 1]);
        }
      }
      if (!(s[n - 1] > 0.05)) continue;
      const id = this.nextEdge++;
      const a = this.nodeFor(x[0], y[0], z[0]);
      const b = this.nodeFor(x[n - 1], y[n - 1], z[n - 1]);
      const edge: GraphEdge = {
        id,
        cls: inp.cls,
        kind: inp.kind,
        subclass: inp.subclass,
        name: inp.name,
        oneway: inp.oneway,
        roundabout: inp.roundabout,
        brunnel: inp.brunnel,
        halfWidth: inp.halfWidth,
        lanes: inp.lanes,
        speed: inp.speed,
        rank: inp.rank,
        a: a.id,
        b: b.id,
        n,
        x,
        y,
        z,
        s,
        length: s[n - 1],
        alive: true,
      };
      this.edges.set(id, edge);
      ids.push(id);
      a.edges.push(id);
      b.edges.push(id);
      if (inp.borderA) a.borderEnds++;
      if (inp.borderB) b.borderEnds++;
      (edge as GraphEdge & { _bA?: boolean; _bB?: boolean })._bA = inp.borderA;
      (edge as GraphEdge & { _bA?: boolean; _bB?: boolean })._bB = inp.borderB;
      a.open = a.borderEnds > 0 && a.edges.length === 1;
      b.open = b.borderEnds > 0 && b.edges.length === 1;
      // spatial index of the segments
      let lastCell = -1;
      for (let i = 0; i < n - 1; i++) {
        const ci = Math.floor((x[i] + x[i + 1]) * 0.5 / SEG_CELL);
        const cj = Math.floor((z[i] + z[i + 1]) * 0.5 / SEG_CELL);
        const k = cellKey(ci, cj);
        let list = this.segGrid.get(k);
        if (!list) this.segGrid.set(k, (list = []));
        list.push(id, i);
        lastCell = k;
      }
      void lastCell;
    }
    this.chunkEdges.set(groupKey, ids);
    this.version++;
  }

  removeEdges(groupKey: string): void {
    const ids = this.chunkEdges.get(groupKey);
    if (!ids) return;
    this.chunkEdges.delete(groupKey);
    const gone = new Set(ids);
    for (const id of ids) {
      const e = this.edges.get(id) as (GraphEdge & { _bA?: boolean; _bB?: boolean }) | undefined;
      if (!e) continue;
      e.alive = false;
      this.edges.delete(id);
      this.detach(e.a, id, e._bA === true);
      this.detach(e.b, id, e._bB === true);
    }
    for (const [k, list] of this.segGrid) {
      let w = 0;
      for (let r = 0; r < list.length; r += 2) {
        if (gone.has(list[r])) continue;
        list[w++] = list[r];
        list[w++] = list[r + 1];
      }
      if (w === 0) this.segGrid.delete(k);
      else list.length = w;
    }
    this.version++;
  }

  private detach(nodeId: number, edgeId: number, border: boolean): void {
    const node = this.nodes.get(nodeId) as NodeRec | undefined;
    if (!node) return;
    const i = node.edges.indexOf(edgeId);
    if (i >= 0) node.edges.splice(i, 1);
    if (border) node.borderEnds--;
    if (node.edges.length === 0) {
      this.nodes.delete(nodeId);
      const k = cellKey(Math.floor(node.x / NODE_CELL), Math.floor(node.z / NODE_CELL));
      const cell = this.nodeGrid.get(k);
      if (cell) {
        const j = cell.indexOf(node);
        if (j >= 0) cell.splice(j, 1);
        if (!cell.length) this.nodeGrid.delete(k);
      }
    } else {
      node.open = node.borderEnds > 0 && node.edges.length === 1;
    }
  }

  private nodeFor(x: number, y: number, z: number): NodeRec {
    const ci = Math.floor(x / NODE_CELL);
    const cj = Math.floor(z / NODE_CELL);
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const cell = this.nodeGrid.get(cellKey(ci + di, cj + dj));
        if (!cell) continue;
        for (const nd of cell) {
          const dx = nd.x - x;
          const dz = nd.z - z;
          if (dx * dx + dz * dz <= SNAP * SNAP && Math.abs(nd.y - y) <= SNAP_Y) return nd;
        }
      }
    const node: NodeRec = { id: this.nextNode++, x, y, z, edges: [], open: false, borderEnds: 0 };
    this.nodes.set(node.id, node);
    const k = cellKey(ci, cj);
    const cell = this.nodeGrid.get(k);
    if (cell) cell.push(node);
    else this.nodeGrid.set(k, [node]);
    return node;
  }

  /** Point at arclength `s` (clamped) on `edge`, shifted `lateral` metres to the right of a→b. */
  pointAt(edge: GraphEdge, s: number, lateral: number, out: EdgePoint): EdgePoint {
    const S = edge.s;
    const n = edge.n;
    let lo = 0;
    let hi = n - 1;
    if (s <= 0) hi = 1;
    else if (s >= edge.length) lo = n - 2;
    else {
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (S[mid] <= s) lo = mid;
        else hi = mid;
      }
    }
    hi = lo + 1;
    const seg = S[hi] - S[lo];
    let t = seg > 0 ? (s - S[lo]) / seg : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = edge.x[hi] - edge.x[lo];
    const dz = edge.z[hi] - edge.z[lo];
    const len = Math.hypot(dx, dz) || 1;
    const tx = dx / len;
    const tz = dz / len;
    out.tx = tx;
    out.tz = tz;
    // right of (tx, tz) is (-tz, tx)
    out.x = edge.x[lo] + dx * t - tz * lateral;
    out.z = edge.z[lo] + dz * t + tx * lateral;
    out.y = edge.y[lo] + (edge.y[hi] - edge.y[lo]) * t;
    return out;
  }

  /** Closest edge to (x,z) within maxDist; `kind` restricts to roads or paths. */
  nearestEdge(x: number, z: number, maxDist: number, kind?: 'road' | 'path'): EdgeHit | null {
    let best = maxDist;
    let bestEdge: GraphEdge | null = null;
    let bestS = 0;
    let bestLat = 0;
    const r = maxDist + SEG_CELL * 0.75;
    const i0 = Math.floor((x - r) / SEG_CELL);
    const i1 = Math.floor((x + r) / SEG_CELL);
    const j0 = Math.floor((z - r) / SEG_CELL);
    const j1 = Math.floor((z + r) / SEG_CELL);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const list = this.segGrid.get(cellKey(i, j));
        if (!list) continue;
        for (let q = 0; q < list.length; q += 2) {
          const e = this.edges.get(list[q]);
          if (!e || (kind && e.kind !== kind)) continue;
          const k = list[q + 1];
          const ax = e.x[k];
          const az = e.z[k];
          const dx = e.x[k + 1] - ax;
          const dz = e.z[k + 1] - az;
          const l2 = dx * dx + dz * dz;
          let t = l2 > 0 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = ax + dx * t - x;
          const pz = az + dz * t - z;
          const d = Math.sqrt(px * px + pz * pz);
          if (d < best) {
            best = d;
            bestEdge = e;
            bestS = e.s[k] + (e.s[k + 1] - e.s[k]) * t;
            // cross product sign: > 0 when the point is right of a→b
            bestLat = (dx * (z - az) - dz * (x - ax)) >= 0 ? d : -d;
          }
        }
      }
    return bestEdge ? { edge: bestEdge, s: bestS, dist: best, lateral: bestLat } : null;
  }

  /** All edges with a sample within `radius` of (x,z) (for spawning); appends to `out` and returns it. */
  edgesNear(x: number, z: number, radius: number, out: GraphEdge[]): GraphEdge[] {
    const r = radius + SEG_CELL * 0.75;
    const i0 = Math.floor((x - r) / SEG_CELL);
    const i1 = Math.floor((x + r) / SEG_CELL);
    const j0 = Math.floor((z - r) / SEG_CELL);
    const j1 = Math.floor((z + r) / SEG_CELL);
    const r2 = radius * radius;
    const start = out.length;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const list = this.segGrid.get(cellKey(i, j));
        if (!list) continue;
        for (let q = 0; q < list.length; q += 2) {
          const e = this.edges.get(list[q]);
          if (!e) continue;
          const k = list[q + 1];
          const dx = e.x[k] - x;
          const dz = e.z[k] - z;
          if (dx * dx + dz * dz > r2) continue;
          let seen = false;
          for (let m = start; m < out.length; m++)
            if (out[m] === e) {
              seen = true;
              break;
            }
          if (!seen) out.push(e);
        }
      }
    return out;
  }

  /** The other end of `edge` seen from node `from`. */
  otherEnd(edge: GraphEdge, from: number): number {
    return edge.a === from ? edge.b : edge.a;
  }
}
