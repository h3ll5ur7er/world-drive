import { describe, expect, it } from 'vitest';
import { GeoFrame, tileKey, type Bounds2 } from '../../core/geo';
import { makeGroundHit, type RoadClass, type RoadFeature, type VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
import { buildRoadChunk, type RoadChunk } from './index';
import { WorldGraph } from '../graph';
import type { EdgeInput } from '../graph';

// ── synthetic world: two vertically adjacent z14 tiles near Thun, analytic DEM ──
const frame = new GeoFrame(46.7548, 7.6296);
const Z = 14;
const T0 = frame.tileAt(0, 0, Z);
const demH = (x: number, z: number) => 560 + 0.06 * x - 0.03 * z + 4 * Math.sin(x / 47) * Math.cos(z / 61);

function makeElevation(): ElevationSource {
  const es = new ElevationSource(frame);
  const ts = es.tileSize;
  const pxPerMerc = 2 ** Z * ts;
  for (let ty = T0.y - 2; ty <= T0.y + 2; ty++)
    for (let tx = T0.x - 2; tx <= T0.x + 2; tx++) {
      const data = new Float32Array(ts * ts);
      for (let j = 0; j < ts; j++)
        for (let i = 0; i < ts; i++) {
          const x = frame.mercToX((tx * ts + i + 0.5) / pxPerMerc);
          const z = frame.mercToZ((ty * ts + j + 0.5) / pxPerMerc);
          data[j * ts + i] = demH(x, z);
        }
      (es as any).tiles.set(tileKey(Z, tx, ty), { z: Z, x: tx, y: ty, size: ts, data, min: 0, max: 0 });
    }
  return es;
}

/** Clip a polyline to a rectangle (keeps pieces inside), like the tile server does. */
function clipLine(p: number[], r: Bounds2): number[][] {
  const out: number[][] = [];
  let cur: number[] = [];
  const inside = (x: number, z: number) => x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ;
  for (let i = 0; i + 3 < p.length; i += 2) {
    let x0 = p[i], z0 = p[i + 1], x1 = p[i + 2], z1 = p[i + 3];
    let t0 = 0, t1 = 1;
    const dx = x1 - x0, dz = z1 - z0;
    const clipT = (pp: number, q: number) => {
      if (pp === 0) return q >= 0;
      const t = q / pp;
      if (pp < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
      else { if (t < t0) return false; if (t < t1) t1 = t; }
      return true;
    };
    if (clipT(-dx, x0 - r.minX) && clipT(dx, r.maxX - x0) && clipT(-dz, z0 - r.minZ) && clipT(dz, r.maxZ - z0)) {
      const ax = x0 + dx * t0, az = z0 + dz * t0, bx = x0 + dx * t1, bz = z0 + dz * t1;
      if (!cur.length) cur.push(ax, az);
      cur.push(bx, bz);
      if (t1 < 1) { out.push(cur); cur = []; }
    } else if (cur.length) { out.push(cur); cur = []; }
    void inside; x0 = x1; z0 = z1;
  }
  if (cur.length >= 4) out.push(cur);
  return out.filter((c) => c.length >= 4);
}

interface Spec { cls: RoadClass; pts: number[]; brunnel?: 'bridge' | 'tunnel'; oneway?: -1 | 0 | 1; name?: string; subclass?: string }

function makeChunk(ty: number, specs: Spec[]): VectorChunk {
  const bounds = frame.tileBounds(Z, T0.x, ty);
  const buf = (bounds.maxX - bounds.minX) * 0.0156;
  const r = { minX: bounds.minX - buf, minZ: bounds.minZ - buf, maxX: bounds.maxX + buf, maxZ: bounds.maxZ + buf };
  const roads: RoadFeature[] = [];
  for (const s of specs)
    for (const piece of clipLine(s.pts, r))
      roads.push({
        id: roads.length, cls: s.cls, subclass: s.subclass ?? '', brunnel: s.brunnel ?? 'none', oneway: s.oneway ?? 0, ramp: false,
        layer: s.brunnel === 'bridge' ? 1 : 0, surface: 'paved', name: s.name ?? '', points: Float32Array.from(piece),
      });
  return { z: Z, tx: T0.x, ty, bounds, roads, buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [] };
}


const bA = frame.tileBounds(Z, T0.x, T0.y);
const zB = bA.minZ; // shared border: chunk A (T0.y) south of it, chunk B (T0.y - 1) north
const x0 = bA.minX + 300;
const curve: number[] = [];
for (let i = 0; i <= 40; i++) {
  const t = i / 40;
  curve.push(Math.fround(x0 + 400 * t + 60 * Math.sin(t * 5)), Math.fround(zB + 300 - 600 * t));
}
const tNode = 16;
const cx = bA.minX + 1100, cz = bA.minZ + 500;
// roundabout as a closed two-way ring (network turns it into a CCW one-way)
const ring: number[] = [];
for (let i = 0; i <= 24; i++) {
  const a = (i / 24) * Math.PI * 2;
  ring.push(Math.fround(cx + 18 * Math.cos(a)), Math.fround(cz + 18 * Math.sin(a)));
}
ring[ring.length - 2] = ring[0];
ring[ring.length - 1] = ring[1];
const specs: Spec[] = [
  { cls: 'secondary', pts: curve, name: 'Teststrasse' },
  { cls: 'minor', pts: [curve[tNode * 2], curve[tNode * 2 + 1], curve[tNode * 2] - 150, curve[tNode * 2 + 1] - 20] },
  { cls: 'rail', pts: [bA.minX + 50, zB + 200, bA.minX + 600, zB + 250] },
  // one-way stored against its point order: travel goes east → west
  { cls: 'minor', oneway: -1, name: 'Einbahn', pts: [bA.minX + 200, zB + 700, bA.minX + 600, zB + 700] },
  { cls: 'path', subclass: 'footway', pts: [bA.minX + 200, zB + 800, bA.minX + 600, zB + 820] },
  { cls: 'tertiary', pts: ring },
  { cls: 'tertiary', pts: [ring[0], ring[1], cx + 200, cz] },
  // dead end resting on the side of the secondary road (no shared vertex)
  { cls: 'service', pts: [curve[30 * 2] + 2.5, curve[30 * 2 + 1], curve[30 * 2] + 80, curve[30 * 2 + 1] + 10] },
];

const es = makeElevation();
const cell = (bA.maxX - bA.minX) / 256;
const A = buildRoadChunk(makeChunk(T0.y, specs), es, { terrainCellSize: cell, quality: 'medium' });
const B = buildRoadChunk(makeChunk(T0.y - 1, specs), es, { terrainCellSize: cell, quality: 'medium' });
const eA = A.graphEdges!();
const eB = B.graphEdges!();
const g = new WorldGraph();
g.addChunk(T0.x, T0.y, A);
g.addChunk(T0.x, T0.y - 1, B);

const pt = (e: EdgeInput, i: number) => [e.points[i * 3], e.points[i * 3 + 1], e.points[i * 3 + 2]];
const last = (e: EdgeInput) => pt(e, e.points.length / 3 - 1);

describe('road graph export', () => {
  it('caches and stays inside the chunk core', () => {
    expect(A.graphEdges!()).toBe(eA);
    for (const [edges, b] of [[eA, bA], [eB, frame.tileBounds(Z, T0.x, T0.y - 1)]] as const)
      for (const e of edges)
        for (let i = 0; i < e.points.length; i += 3) {
          expect(e.points[i]).toBeGreaterThanOrEqual(b.minX - 1e-3);
          expect(e.points[i]).toBeLessThanOrEqual(b.maxX + 1e-3);
          expect(e.points[i + 2]).toBeGreaterThanOrEqual(b.minZ - 1e-3);
          expect(e.points[i + 2]).toBeLessThanOrEqual(b.maxZ + 1e-3);
        }
  });

  it('excludes rail', () => {
    for (const e of [...eA, ...eB]) expect(e.cls).not.toBe('rail');
  });

  it('welds the border ends of a road crossing two chunks into one node', () => {
    const sa = eA.filter((e) => e.name === 'Teststrasse' && (e.borderA || e.borderB));
    const sb = eB.filter((e) => e.name === 'Teststrasse' && (e.borderA || e.borderB));
    expect(sa.length).toBe(1);
    expect(sb.length).toBe(1);
    const pa = sa[0].borderA ? pt(sa[0], 0) : last(sa[0]);
    const pb = sb[0].borderA ? pt(sb[0], 0) : last(sb[0]);
    expect(Math.hypot(pa[0] - pb[0], pa[2] - pb[2])).toBeLessThan(0.05);
    expect(Math.abs(pa[1] - pb[1])).toBeLessThan(0.05);
    expect(Math.abs(pa[2] - zB)).toBeLessThan(1e-3);
    // in the WorldGraph: the secondary road forms a connected chain; no open node on the shared border
    for (const n of g.nodes.values()) if (Math.abs(n.z - zB) < 0.5) expect(n.open).toBe(false);
  });

  it('builds a degree-3 node at the T junction', () => {
    const tx = curve[tNode * 2], tz = curve[tNode * 2 + 1];
    const near = [...g.nodes.values()].filter((n) => Math.hypot(n.x - tx, n.z - tz) < 0.6);
    expect(near.length).toBe(1);
    expect(near[0].edges.length).toBe(3);
  });

  it('joins a dead end resting on another road as a T junction', () => {
    const sx = curve[60], sz = curve[61];
    const svc = [...g.edges.values()].find((e) => e.cls === 'service')!;
    expect(svc).toBeDefined();
    const endNode = [svc.a, svc.b].map((id) => g.nodes.get(id)!).sort((p, q) => Math.hypot(p.x - sx, p.z - sz) - Math.hypot(q.x - sx, q.z - sz))[0];
    expect(endNode.edges.length).toBe(3);
  });

  it('emits one-ways in travel order', () => {
    const ow = [...eA, ...eB].filter((e) => e.name === 'Einbahn');
    expect(ow.length).toBeGreaterThan(0);
    for (const e of ow) {
      expect(e.oneway).toBe(true);
      expect(last(e)[0]).toBeLessThan(pt(e, 0)[0]); // westbound
      expect(e.lanes).toBe(1);
    }
    const sec = eA.find((e) => e.name === 'Teststrasse')!;
    expect(sec.oneway).toBe(false);
    expect(sec.kind).toBe('road');
    expect(sec.speed).toBe(13);
    const fw = [...eA, ...eB].find((e) => e.subclass === 'footway')!;
    expect(fw.kind).toBe('path');
    expect(fw.oneway).toBe(false);
  });

  it('marks the roundabout ring', () => {
    const rb = [...eA, ...eB].filter((e) => e.roundabout);
    expect(rb.length).toBeGreaterThan(0);
    let len = 0;
    for (const e of rb) {
      expect(e.oneway).toBe(true);
      for (let i = 3; i < e.points.length; i += 3) len += Math.hypot(e.points[i] - e.points[i - 3], e.points[i + 2] - e.points[i - 1]);
    }
    expect(len).toBeGreaterThan(2 * Math.PI * 18 * 0.95);
    const spur = [...eA, ...eB].find((e) => e.cls === 'tertiary' && !e.roundabout)!;
    expect(spur).toBeDefined();
  });

  it('heights match sample()', () => {
    const hit = makeGroundHit();
    let n = 0, worst = 0;
    for (const [rc, edges] of [[A, eA], [B, eB]] as const)
      for (const e of edges)
        for (let i = 0; i < e.points.length; i += 3) {
          const x = e.points[i], y = e.points[i + 1], z = e.points[i + 2];
          if (!rc.sample(x, z, hit, y + 0.05)) continue;
          n++;
          worst = Math.max(worst, Math.abs(hit.height - y));
        }
    expect(n).toBeGreaterThan(100);
    expect(worst).toBeLessThan(0.1);
  });

  it('keeps the roads attached to a bridge at grade and welds the bridge ends', () => {
    const ty = T0.y + 2;
    const b = frame.tileBounds(Z, T0.x, ty);
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
    const C = buildRoadChunk(makeChunk(ty, [
      { cls: 'secondary', pts: [cx - 300, cz, cx - 30, cz] },
      { cls: 'secondary', brunnel: 'bridge', pts: [cx - 30, cz, cx + 30, cz + 5] },
      { cls: 'secondary', pts: [cx + 30, cz + 5, cx + 300, cz + 40] },
    ]), es, { terrainCellSize: cell, quality: 'medium' });
    const hit = makeGroundHit();
    for (let x = cx - 80; x <= cx - 31; x += 2.5) {
      expect(C.sample(x, cz, hit)).toBe(true);
      expect(Math.abs(hit.height - demH(x, cz))).toBeLessThan(0.3); // no dip in front of the bridge
    }
    const gg = new WorldGraph();
    gg.addChunk(T0.x, ty, C);
    expect(gg.edges.size).toBe(3);
    const deg = [...gg.nodes.values()].map((n) => n.edges.length).sort();
    expect(deg).toEqual([1, 1, 2, 2]);
    C.dispose();
  });
});
