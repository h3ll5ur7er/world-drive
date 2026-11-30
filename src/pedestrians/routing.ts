/**
 * Where pedestrians may walk on the world graph: which edges carry kerb
 * lanes, which carriageways may be crossed, the kerb-lane geometry and the
 * junction "sectors" (corners between consecutive streets) used to route
 * around junctions.
 *
 * Lateral offsets follow WorldGraph: measured to the RIGHT of a→b.
 */
import type { EdgePoint, GraphEdge, GraphNode, WorldGraph } from '../world/graph';

/** Edges a pedestrian may walk along (kerb lanes of roads, or the path itself). */
export function walkable(e: GraphEdge, urbanity: number): boolean {
  if (e.a === e.b) return false;
  if (e.kind === 'path') return true;
  if (e.brunnel === 'tunnel' || e.roundabout) return false;
  // fast roads (rank 5 at ≥ 20 m/s) never; road bridges only if wide enough to walk inside the deck edge
  if (e.rank >= 5 && e.speed >= 20) return false;
  if (e.brunnel === 'bridge' && e.halfWidth < 3.2) return false;
  switch (e.cls) {
    case 'minor':
    case 'tertiary':
    case 'busway':
      return true;
    case 'service':
      return e.subclass !== 'driveway' || urbanity >= 3;
    case 'secondary':
    case 'primary':
      // fast rural main roads have no pavements: only in built-up areas
      return urbanity >= 5;
    default:
      return false; // motorway, trunk, track, raceway, …
  }
}

/** Carriageways a pedestrian may cross (paths are free to cross without waiting). */
export function crossable(e: GraphEdge): boolean {
  if (e.kind !== 'road') return true;
  if (e.brunnel === 'tunnel' || e.roundabout || e.a === e.b) return false;
  if (e.halfWidth > 8 || e.lanes > 2) return false;
  switch (e.cls) {
    case 'minor':
    case 'tertiary':
    case 'secondary':
    case 'primary':
    case 'service':
    case 'busway':
    case 'track':
      return true;
    default:
      return false;
  }
}

/** Relative spawn weight per metre of edge. */
export function spawnWeight(e: GraphEdge, urbanity: number): number {
  if (!walkable(e, urbanity)) return 0;
  const u = Math.min(1, urbanity / 8);
  if (e.kind === 'path') {
    const base = e.subclass === 'pedestrian' ? 2.2 : e.subclass === 'footway' ? 1.4 : e.subclass === 'cycleway' ? 0.4 : 0.7;
    return base * (0.35 + 0.65 * u);
  }
  let base = 1;
  if (e.cls === 'service') base = 0.35;
  else if (e.subclass === 'living_street') base = 1.3;
  else if (e.cls === 'primary' || e.cls === 'secondary') base = 0.9;
  return base * (0.15 + 0.85 * u);
}

/**
 * Signed lateral offset of a walking lane: `sigma` = side of the road (+1 right
 * of a→b), `dir` = walking direction (+1 = a→b). Kerb lanes sit `kerb` metres
 * outside the carriageway, shifted ~0.22 m to the walker's right (keep right
 * when passing). On paths: keep right of the centre line, `spread` ∈ [0,1].
 */
export function laneLateral(e: GraphEdge, sigma: number, dir: number, kerb: number, spread: number): number {
  if (e.kind === 'path') {
    const hw = e.halfWidth;
    const m = Math.min(hw * 0.85, 0.22 + spread * Math.max(0.15, hw * 0.65));
    return dir * m;
  }
  // on bridges the kerb offset would be off the deck: walk just inside its edge
  if (e.brunnel === 'bridge') return sigma * (e.halfWidth - 0.3) + 0.08 * dir;
  return sigma * (e.halfWidth + kerb) + 0.22 * dir;
}

/** Lateral where a pedestrian waits at the kerb before crossing `e` on side `sigma`. */
export function kerbLateral(e: GraphEdge, sigma: number): number {
  return sigma * (e.halfWidth + 0.4);
}

/** Arclength `d` metres into `e` from its end at `node` (kept within the edge's half nearest that node). */
export function sFromNode(e: GraphEdge, node: number, d: number): number {
  const half = e.length * 0.5;
  const dd = d < half ? d : half;
  return e.a === node ? dd : e.length - dd;
}

const P: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };

/** Junction layout: incident edges sorted by angle (atan2(z, x) increasing = turning right). */
export interface NodeInfo {
  ids: number[];
  /** +1 if the edge leaves the node a→b (its "right" is then +lateral), else -1 */
  out: number[];
  /** distance from the node at which the edge's kerb lanes clear the neighbouring streets, m */
  trim: number[];
  ang: number[];
}

/**
 * Sorted incident edges of `node`. Sector i lies between ids[i] (on its
 * right-of-outgoing side) and ids[i+1] (on its left-of-outgoing side).
 */
export function buildNodeInfo(graph: WorldGraph, node: GraphNode): NodeInfo {
  const ids: number[] = [];
  const ang: number[] = [];
  const out: number[] = [];
  for (const id of node.edges) {
    const e = graph.edges.get(id);
    if (!e || e.a === e.b || ids.includes(id)) continue;
    const fromA = e.a === node.id;
    const d = Math.min(5, e.length * 0.5);
    graph.pointAt(e, fromA ? d : e.length - d, 0, P);
    ids.push(id);
    ang.push(Math.atan2(P.z - node.z, P.x - node.x));
    out.push(fromA ? 1 : -1);
  }
  // insertion sort by angle (few entries)
  for (let i = 1; i < ids.length; i++) {
    for (let j = i; j > 0 && ang[j - 1] > ang[j]; j--) {
      [ang[j - 1], ang[j]] = [ang[j], ang[j - 1]];
      [ids[j - 1], ids[j]] = [ids[j], ids[j - 1]];
      [out[j - 1], out[j]] = [out[j], out[j - 1]];
    }
  }
  const k = ids.length;
  const trim: number[] = new Array(k).fill(1);
  for (let i = 0; i < k; i++) {
    const e = graph.edges.get(ids[i])!;
    const li = laneHalf(e);
    // junction areas are paved well beyond the side streets' kerbs: round corners generously
    let d = k >= 3 ? 3 : 1;
    for (const j of [i - 1, i + 1]) {
      if (k < 2) break;
      const jj = (j + k) % k;
      if (jj === i) continue;
      const f = graph.edges.get(ids[jj])!;
      let da = Math.abs(ang[jj] - ang[i]);
      if (da > Math.PI) da = 2 * Math.PI - da;
      if (da < 0.35 || da > Math.PI - 0.35) continue;
      // where the neighbour's kerb lane crosses ours (both at their lane offsets)
      const lj = laneHalf(f);
      const dd = (lj + li * Math.cos(da)) / Math.sin(da);
      if (dd + 2 > d) d = dd + 2;
    }
    trim[i] = Math.min(d, 15, e.length * 0.45);
  }
  return { ids, out, trim, ang };
}

function laneHalf(e: GraphEdge): number {
  return e.kind === 'road' ? e.halfWidth + 1 : e.halfWidth;
}
