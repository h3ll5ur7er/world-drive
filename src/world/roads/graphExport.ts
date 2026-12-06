/**
 * Export of a chunk's road network as routable centrelines for the world graph
 * (see world/graph.ts → EdgeInput).
 *
 * - one EdgeInput per car road / walkable path edge (rail, piers and hidden
 *   pedestrian tunnels are skipped), clipped to the chunk core (vc.bounds) at the
 *   exact border-crossing samples the network already inserted (identical in
 *   both neighbouring chunks), with borderA / borderB flags on the cut ends;
 * - ends at junctions use the network node position (all edges meeting at a node
 *   share it exactly);
 * - dead ends that the network treats as T junctions onto another road (touching
 *   it without a shared vertex) are extended to the other road's centreline,
 *   which is split there, so they weld into a real junction node;
 * - y = road surface height of the edge's own ribbon (incl. bridge decks,
 *   trenches, underpass dips and junction blends) = what sample() returns there;
 * - points are in travel order for one-way roads (the network stores them so).
 */
import type { Brunnel, RoadClass } from '../../core/types';
import type { EdgeInput } from '../graph';
import { distSeg, type Edge, type RoadNet } from './network';

const EPS = 1e-6;

/** Lanes per direction (two-way) or in total (one-way). */
function lanesOf(hw: number, oneway: boolean): number {
  // (city streets widened from their building corridor, corridor.ts, reach 4 lanes per direction)
  // one-way: as many lanes as are painted (classes.ts paints at most 3 on a one-way street)
  if (oneway) return hw < 3.4 ? 1 : hw < 4.4 ? 2 : 3;
  return hw >= 13 ? 4 : hw >= 9.5 ? 3 : hw >= 6.5 ? 2 : 1;
}

/** Plausible cruising speed, m/s. */
function speedOf(cls: RoadClass, e: Edge, roundabout: boolean, kind: 'road' | 'path'): number {
  if (kind === 'path') return 1.4;
  if (roundabout) return 7;
  if (e.ramp) return 14;
  const sub = e.sub;
  const unpaved = e.style.surface !== 0;
  let v: number;
  switch (cls) {
    case 'motorway': v = 30; break;
    case 'trunk': v = 24; break;
    case 'primary': v = 14; break;
    case 'secondary': v = 13; break;
    case 'tertiary': v = 12.5; break;
    case 'minor':
      v = sub === 'living_street' ? 5 : sub === 'unclassified' ? 11 : 10;
      break;
    case 'service': v = 5; break;
    case 'track': v = 5; break;
    case 'busway': v = 10; break;
    case 'raceway': v = 30; break;
    default: v = 8;
  }
  if (unpaved && v > 5) v = Math.max(5, v * 0.7);
  return v;
}

/** Cycles of short, gently turning one-way road edges (roundabouts split into several OSM ways). */
function findRings(net: RoadNet, ok: (e: Edge) => boolean): Set<number> {
  const ring = new Set<number>();
  const { edges, nodes } = net;
  for (const e of edges) if (e.ring && ok(e)) ring.add(e.id);
  const MAXLEN = 260;
  const out = (e: Edge) => nodes[e.n1].ends.filter((r) => (r & 1) === 0).map((r) => edges[r >> 1]);
  const dirAt = (e: Edge, end: boolean) => {
    const i = end ? e.n - 2 : 0;
    const dx = e.x[i + 1] - e.x[i], dz = e.z[i + 1] - e.z[i];
    const l = Math.hypot(dx, dz) || 1;
    return [dx / l, dz / l];
  };
  for (const e0 of edges) {
    if (ring.has(e0.id) || !e0.oneway || !ok(e0) || e0.len > MAXLEN || e0.style.prio >= 5 && !e0.ramp && e0.style.hw > 4) continue;
    // DFS over one-way successors that turn gently (< 40°) at the joint
    const path: Edge[] = [e0];
    let found: Edge[] | null = null;
    const dfs = (len: number): void => {
      if (found || path.length > 10) return;
      const cur = path[path.length - 1];
      const [ax, az] = dirAt(cur, true);
      for (const nx of out(cur)) {
        if (!nx.oneway || !ok(nx) || nx.style.kind !== 'road') continue;
        const [bx, bz] = dirAt(nx, false);
        if (ax * bx + az * bz < Math.cos((40 * Math.PI) / 180)) continue;
        const L = len + nx.len;
        if (L > MAXLEN) continue;
        if (nx === e0) { found = path.slice(); return; }
        if (path.includes(nx)) continue;
        path.push(nx);
        dfs(L);
        path.pop();
        if (found) return;
      }
    };
    dfs(e0.len);
    if (!found) continue;
    const cyc: Edge[] = found;
    // roundness: 4πA/P² of the closed polygon
    let A = 0, P = 0;
    for (const e of cyc) {
      for (let i = 0; i + 1 < e.n; i++) A += e.x[i] * e.z[i + 1] - e.x[i + 1] * e.z[i];
      P += e.len;
    }
    A = Math.abs(A) / 2;
    if ((4 * Math.PI * A) / (P * P) < 0.6) continue;
    for (const e of cyc) ring.add(e.id);
  }
  return ring;
}

export function buildGraphEdges(net: RoadNet): EdgeInput[] {
  const b = net.bounds;
  const { edges, nodes } = net;
  const exported = (e: Edge) =>
    !e.hidden && e.n >= 2 && (e.style.kind === 'road' || e.style.kind === 'path');
  const rings = findRings(net, exported);

  // ── dead ends resting on another road (network T-junction without a shared vertex):
  // extension point per edge end, split positions per target edge
  const ext = new Map<number, [number, number]>(); // endRef → (x, z) on the target centreline
  const splits = new Map<number, { s: number; x: number; z: number }[]>();
  for (let nid = 0; nid < nodes.length; nid++) {
    const nd = nodes[nid];
    if (nd.clip || nd.ends.length !== 1) continue;
    const r = nd.ends[0];
    const e = edges[r >> 1];
    if (!exported(e) || e.chain) continue;
    if (!((r & 1) ? e.b1 : e.b0)) continue; // network found no road there
    let best = -1, bd = Infinity;
    net.grid.forBox(nd.x - 0.01, nd.z - 0.01, nd.x + 0.01, nd.z + 0.01, (k) => {
      const f = edges[net.sEdge[k]];
      if (f === e || f.chain || !exported(f)) return;
      const d = distSeg(nd.x, nd.z, net.sx0[k], net.sz0[k], net.sx1[k], net.sz1[k]);
      if (d < f.style.hw + 0.3 && d < bd) { bd = d; best = k; }
    });
    if (best < 0) continue;
    const L = net.slen[best];
    let t = L > 0 ? ((nd.x - net.sx0[best]) * net.sdx[best] + (nd.z - net.sz0[best]) * net.sdz[best]) / L : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = net.sx0[best] + (net.sx1[best] - net.sx0[best]) * t;
    const pz = net.sz0[best] + (net.sz1[best] - net.sz0[best]) * t;
    const f = edges[net.sEdge[best]];
    const s = net.ss0[best] + t * L;
    ext.set(r, [px, pz]);
    // splitting exactly at an existing node: none needed
    if (s < 0.05 || s > f.len - 0.05) {
      const nn = nodes[s < 0.05 ? f.n0 : f.n1];
      ext.set(r, [nn.x, nn.z]);
      continue;
    }
    let l = splits.get(f.id);
    if (!l) splits.set(f.id, (l = []));
    l.push({ s, x: px, z: pz });
  }

  const inside = (x: number, z: number) =>
    x >= b.minX - EPS && x <= b.maxX + EPS && z >= b.minZ - EPS && z <= b.maxZ + EPS;
  const onBorder = (x: number, z: number) =>
    Math.abs(x - b.minX) < 1e-4 || Math.abs(x - b.maxX) < 1e-4 || Math.abs(z - b.minZ) < 1e-4 || Math.abs(z - b.maxZ) < 1e-4;

  const out: EdgeInput[] = [];
  const X: number[] = [], Zs: number[] = [], H: number[] = [];
  for (const e of edges) {
    if (!exported(e)) continue;
    const kind: 'road' | 'path' = e.style.kind === 'road' && e.style.drivable ? 'road' : 'path';
    const cls = e.style.key.split(':')[0] as RoadClass;
    const oneway = kind === 'road' && e.oneway === 1;
    const roundabout = kind === 'road' && rings.has(e.id);
    const hw = e.style.hw;
    const meta = {
      cls,
      kind,
      subclass: e.sub,
      name: e.name,
      oneway,
      roundabout,
      brunnel: e.brunnel as Brunnel,
      halfWidth: hw,
      lanes: lanesOf(hw, oneway),
      speed: speedOf(cls, e, roundabout, kind),
      rank: e.style.prio,
    };
    // polyline of the whole edge: samples (+ split points, + dead-end extensions), with heights
    X.length = Zs.length = H.length = 0;
    const cut: number[] = []; // indices in X where the edge is split
    const hOn = (i: number, x: number, z: number) => net.heightOnSeg(e.seg0 + Math.min(i, e.n - 2), x, z);
    // samples away from junction blends: the stored profile is exactly what heightOnSeg returns
    const r0 = e.b0 ? e.b0.reach : -1, r1 = e.b1 ? e.len - e.b1.reach : Infinity;
    const hAt = (i: number) => (e.s[i] < r0 || e.s[i] > r1 ? hOn(i, e.x[i], e.z[i]) : e.h[i]);
    const e0 = ext.get(e.id * 2);
    if (e0) { X.push(e0[0]); Zs.push(e0[1]); H.push(hOn(0, e0[0], e0[1])); }
    const sp = splits.get(e.id)?.sort((p, q) => p.s - q.s) ?? [];
    let q = 0;
    for (let i = 0; i < e.n; i++) {
      while (q < sp.length && sp[q].s <= e.s[i] + 1e-3) {
        const p = sp[q++];
        if (Math.abs(p.s - e.s[i]) < 0.3) { cut.push(X.length); break; } // split at this sample
        if (i > 0 && Math.abs(p.s - e.s[i - 1]) < 0.3) { cut.push(X.length - 1); continue; }
        cut.push(X.length);
        X.push(p.x); Zs.push(p.z); H.push(hOn(i - 1, p.x, p.z));
      }
      X.push(e.x[i]); Zs.push(e.z[i]); H.push(hAt(i));
    }
    const e1 = ext.get(e.id * 2 + 1);
    if (e1) { X.push(e1[0]); Zs.push(e1[1]); H.push(hOn(e.n - 1, e1[0], e1[1])); }
    const m = X.length;
    const isCut = new Uint8Array(m);
    for (const c of cut) if (c > 0 && c < m - 1) isCut[c] = 1;

    // runs inside the chunk core, further split at junction split points
    const emit = (pts: number[], bA: boolean, bB: boolean) => {
      if (pts.length < 6) return;
      let L = 0;
      for (let k = 3; k < pts.length; k += 3) L += Math.hypot(pts[k] - pts[k - 3], pts[k + 2] - pts[k - 1]);
      if (L < 0.05) return;
      out.push({ ...meta, points: Float32Array.from(pts), borderA: bA, borderB: bB });
    };
    let cur: number[] | null = null;
    let curBA = false;
    const crossing = (i: number, j: number): [number, number, number] => {
      // i outside, j inside: point where the segment enters the core
      let lo = 0, hi = 1;
      const ax = X[i], az = Zs[i], dx = X[j] - ax, dz = Zs[j] - az;
      for (let it = 0; it < 40; it++) {
        const mid = (lo + hi) / 2;
        if (inside(ax + dx * mid, az + dz * mid)) hi = mid; else lo = mid;
      }
      return [ax + dx * hi, H[i] + (H[j] - H[i]) * hi, az + dz * hi];
    };
    for (let i = 0; i < m; i++) {
      const inI = inside(X[i], Zs[i]);
      if (inI) {
        if (!cur) {
          cur = [];
          curBA = false;
          if (i > 0) {
            curBA = true;
            if (!onBorder(X[i], Zs[i])) cur.push(...crossing(i - 1, i));
          }
        }
        cur.push(X[i], H[i], Zs[i]);
        if (isCut[i]) {
          emit(cur, curBA, false);
          cur = [X[i], H[i], Zs[i]];
          curBA = false;
        }
      } else if (cur) {
        const last = cur.length;
        if (!onBorder(cur[last - 3], cur[last - 1])) cur.push(...crossing(i, i - 1));
        emit(cur, curBA, true);
        cur = null;
      }
    }
    if (cur) emit(cur, curBA, false);
  }
  return out;
}
