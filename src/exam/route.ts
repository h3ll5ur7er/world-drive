/**
 * Test-route planning for the driving exam: a loop of 3–5 sat-nav legs through
 * the loaded road graph that starts and ends at the car.
 *
 * Pure (no scene / DOM): works on a WorldGraph and a random source, so it is
 * deterministic and unit-testable.
 */
import type { RoadClass } from '../core/types';
import type { EdgePoint, GraphEdge, WorldGraph } from '../world/graph';

/** Road classes the test may be routed over (no motorways / trunk roads / tracks / paths). */
const DRIVE_CLS: ReadonlySet<RoadClass> = new Set<RoadClass>(['primary', 'secondary', 'tertiary', 'minor', 'service']);
/** Road classes a leg destination may lie on. */
const DEST_CLS: ReadonlySet<RoadClass> = new Set<RoadClass>(['primary', 'secondary', 'tertiary', 'minor']);

/** Search radius (graph distance) for leg destinations, m. */
const MAX_REACH = 1500;
const MIN_REACH = 220;
/** straight-line → road distance factor for the estimate */
const DETOUR = 1.3;

export interface ExamLeg {
  /** destination (world) */
  x: number;
  z: number;
  /** destination name for the sat-nav and the HUD ('' for the return leg: the test centre) */
  name: string;
  /** the destination lies on a main road (rank ≥ 4) */
  main: boolean;
  /** something worth testing at the destination: a roundabout or a big junction next to it */
  feature: 'roundabout' | 'junction' | '';
  /** estimated road distance from the previous leg's destination, m */
  estimate: number;
  /** true for the final leg back to the start */
  final: boolean;
}

export interface ExamPlan {
  startX: number;
  startZ: number;
  legs: ExamLeg[];
  /** estimated total length, m */
  total: number;
}

export interface PlanOptions {
  /** target total length, m (default 2700) */
  target?: number;
  min?: number;
  max?: number;
}

interface Cand {
  x: number;
  z: number;
  name: string;
  main: boolean;
  feature: 'roundabout' | 'junction' | '';
  /** graph distance from the start */
  dist: number;
  /** bearing around the start, radians */
  ang: number;
  /** straight-line distance from the start */
  r: number;
}

/** Is `e` a road the exam may use? */
export function drivable(e: GraphEdge): boolean {
  return e.alive && e.kind === 'road' && DRIVE_CLS.has(e.cls) && e.brunnel !== 'tunnel';
}

/** Graph distances from (x,z) along drivable edges (respecting one-way streets), limited to `maxCost`. */
function dijkstra(graph: WorldGraph, start: GraphEdge, s: number, maxCost: number): Map<number, number> {
  const dist = new Map<number, number>();
  // tiny binary heap of [cost, node]
  const hc: number[] = [];
  const hn: number[] = [];
  const push = (c: number, n: number) => {
    let i = hc.length;
    hc.push(c);
    hn.push(n);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hc[p] <= hc[i]) break;
      [hc[p], hc[i]] = [hc[i], hc[p]];
      [hn[p], hn[i]] = [hn[i], hn[p]];
      i = p;
    }
  };
  const pop = (): [number, number] => {
    const c = hc[0], n = hn[0];
    const lc = hc.pop()!, ln = hn.pop()!;
    if (hc.length > 0) {
      hc[0] = lc;
      hn[0] = ln;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < hc.length && hc[l] < hc[m]) m = l;
        if (r < hc.length && hc[r] < hc[m]) m = r;
        if (m === i) break;
        [hc[m], hc[i]] = [hc[i], hc[m]];
        [hn[m], hn[i]] = [hn[i], hn[m]];
        i = m;
      }
    }
    return [c, n];
  };
  push(s, start.a);
  push(start.length - s, start.b);
  while (hc.length > 0) {
    const [c, n] = pop();
    if (dist.has(n)) continue;
    dist.set(n, c);
    const node = graph.nodes.get(n);
    if (!node) continue;
    for (const id of node.edges) {
      const e = graph.edges.get(id);
      if (!e || !drivable(e)) continue;
      if (e.oneway && e.a !== n) continue;
      const o = e.a === n ? e.b : e.a;
      const nc = c + e.length;
      if (nc <= maxCost && !dist.has(o)) push(nc, o);
    }
  }
  return dist;
}

/** The drivable edge nearest to (x,z) within `maxDist`. */
function startEdge(graph: WorldGraph, x: number, z: number, maxDist: number): { edge: GraphEdge; s: number } | null {
  const hit = graph.nearestEdge(x, z, maxDist, 'road');
  if (hit && drivable(hit.edge)) return { edge: hit.edge, s: hit.s };
  // the nearest road is not usable (motorway, tunnel…): look for another one close by
  const near = graph.edgesNear(x, z, maxDist, []);
  let best: { edge: GraphEdge; s: number } | null = null;
  let bestD = Infinity;
  for (const e of near) {
    if (!drivable(e)) continue;
    for (let i = 0; i < e.n; i++) {
      const d = Math.hypot(e.x[i] - x, e.z[i] - z);
      if (d < bestD) {
        bestD = d;
        best = { edge: e, s: e.s[i] };
      }
    }
  }
  return best;
}

const P: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };

/**
 * Plan a test route from (x,z). `fx,fz` = the car's forward direction (destinations ahead are preferred for the
 * first leg). Returns null if the road network around the car is too small for a test.
 */
export function planExamRoute(
  graph: WorldGraph,
  x: number,
  z: number,
  fx: number,
  fz: number,
  rng: () => number,
  opts: PlanOptions = {},
): ExamPlan | null {
  const target = opts.target ?? 2700;
  const minTotal = opts.min ?? 2000;
  const maxTotal = opts.max ?? 3500;
  const st = startEdge(graph, x, z, 60);
  if (!st) return null;
  const sp = graph.pointAt(st.edge, st.s, 0, P);
  const sx = sp.x, sz = sp.z;
  const dist = dijkstra(graph, st.edge, st.s, MAX_REACH + 200);

  // nodes next to roundabouts
  const ringNodes = new Set<number>();
  for (const e of graph.edges.values())
    if (e.alive && e.roundabout && e.kind === 'road') {
      ringNodes.add(e.a);
      ringNodes.add(e.b);
    }

  // ── candidate destinations: mid points of reachable through-streets, one per 120 m cell
  const cells = new Map<number, Cand>();
  for (const e of graph.edges.values()) {
    if (!drivable(e) || !DEST_CLS.has(e.cls) || e.roundabout || e.brunnel !== 'none' || e.length < 50) continue;
    const na = graph.nodes.get(e.a), nb = graph.nodes.get(e.b);
    if (!na || !nb) continue;
    // no dead ends, nothing at the edge of the loaded area
    if (na.open || nb.open || na.edges.length < 2 || nb.edges.length < 2) continue;
    const da = dist.get(e.a), db = dist.get(e.b);
    let d = Infinity;
    if (da !== undefined) d = da + e.length / 2;
    if (db !== undefined && !e.oneway) d = Math.min(d, db + e.length / 2);
    if (!(d >= MIN_REACH && d <= MAX_REACH)) continue;
    const p = graph.pointAt(e, e.length / 2, 0, P);
    const dx = p.x - sx, dz = p.z - sz;
    const r = Math.hypot(dx, dz);
    if (r < 150) continue;
    let feature: Cand['feature'] = '';
    if (ringNodes.has(e.a) || ringNodes.has(e.b) || adjRing(graph, na.edges, ringNodes) || adjRing(graph, nb.edges, ringNodes))
      feature = 'roundabout';
    else if (na.edges.length >= 4 || nb.edges.length >= 4) feature = 'junction';
    const c: Cand = { x: p.x, z: p.z, name: e.name, main: e.rank >= 4, feature, dist: d, ang: Math.atan2(dz, dx), r };
    const key = Math.floor(p.x / 120) * 100003 + Math.floor(p.z / 120);
    const old = cells.get(key);
    // per cell prefer named streets, then main roads, then features
    if (!old || candValue(c) > candValue(old)) cells.set(key, c);
  }
  const cands = [...cells.values()];
  // stable order (map iteration follows insertion = edge ids; sort for safety)
  cands.sort((a, b) => a.ang - b.ang || a.r - b.r);
  if (cands.length < 2) return null;

  const fl = Math.hypot(fx, fz);
  const hx = fl > 1e-6 ? fx / fl : 0, hz = fl > 1e-6 ? fz / fl : 0;

  let best: Cand[] | null = null;
  let bestScore = -Infinity;
  let bestTotal = 0;
  const pick: Cand[] = [];
  const tryK = (k: number, lo: number, hi: number, trials: number) => {
    if (cands.length < k) return;
    for (let t = 0; t < trials; t++) {
      pick.length = 0;
      let guard = 0;
      while (pick.length < k && guard++ < k * 8) {
        const c = cands[Math.floor(rng() * cands.length) % cands.length];
        if (!pick.includes(c)) pick.push(c);
      }
      if (pick.length < k) continue;
      // order around the start (a loop), in a random sense, starting at a random waypoint
      const dir = rng() < 0.5 ? 1 : -1;
      pick.sort((a, b) => (a.ang - b.ang) * dir);
      const rot = Math.floor(rng() * k) % k;
      for (let i = 0; i < rot; i++) pick.push(pick.shift()!);
      let total = pick[0].dist + pick[k - 1].dist;
      let ok = true;
      const names = new Set<string>();
      for (let i = 0; i < k; i++) {
        if (i > 0) {
          const h = Math.hypot(pick[i].x - pick[i - 1].x, pick[i].z - pick[i - 1].z);
          if (h < 250) ok = false;
          total += h * DETOUR;
        }
        if (pick[i].name) names.add(pick[i].name);
      }
      if (!ok || total < lo || total > hi) continue;
      // the loop should go around the start rather than out and back along one line
      let spread = 0;
      for (let i = 0; i < k; i++) {
        const a = pick[i].ang, b = pick[(i + 1) % k].ang;
        let d = Math.abs(a - b) % (Math.PI * 2);
        if (d > Math.PI) d = Math.PI * 2 - d;
        spread = Math.max(spread, d);
      }
      let score = -Math.abs(total - target) / 150;
      if (pick.some((c) => c.main)) score += 2;
      if (pick.some((c) => !c.main)) score += 1.5;
      if (pick.some((c) => c.feature === 'roundabout')) score += 2.5;
      if (pick.some((c) => c.feature === 'junction')) score += 1;
      score += (names.size / k) * 2;
      score += Math.min(spread, 2.2);
      // first destination ahead of the car: no U-turn right at the start
      const f = pick[0];
      if (((f.x - sx) * hx + (f.z - sz) * hz) / f.r > 0.2) score += 1.5;
      if (score > bestScore) {
        bestScore = score;
        best = pick.slice();
        bestTotal = total;
      }
    }
  };
  tryK(4, minTotal, maxTotal, 500);
  tryK(3, minTotal, maxTotal, 400);
  if (!best) tryK(2, minTotal * 0.75, maxTotal * 1.1, 300);
  if (!best) return null;
  const chosen: Cand[] = best;

  const legs: ExamLeg[] = [];
  let px = sx, pz = sz;
  for (let i = 0; i < chosen.length; i++) {
    const c = chosen[i];
    legs.push({
      x: c.x,
      z: c.z,
      name: c.name,
      main: c.main,
      feature: c.feature,
      estimate: i === 0 ? c.dist : Math.hypot(c.x - px, c.z - pz) * DETOUR,
      final: false,
    });
    px = c.x;
    pz = c.z;
  }
  legs.push({ x: sx, z: sz, name: '', main: false, feature: '', estimate: chosen[chosen.length - 1].dist, final: true });
  return { startX: sx, startZ: sz, legs, total: bestTotal };
}

function adjRing(graph: WorldGraph, edges: number[], ring: Set<number>): boolean {
  // one short hop away from a roundabout (an arm of ≤ 60 m)
  for (const id of edges) {
    const e = graph.edges.get(id);
    if (e && e.length <= 60 && (ring.has(e.a) || ring.has(e.b))) return true;
  }
  return false;
}

function candValue(c: Cand): number {
  return (c.name ? 4 : 0) + (c.main ? 2 : 0) + (c.feature ? 1 : 0) - Math.abs(c.dist - 700) / 1000;
}
