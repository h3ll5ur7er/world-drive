import { describe, expect, it } from 'vitest';
import { GeoFrame, tileKey } from '../../core/geo';
import { makeGroundHit, Surface, type PrismCollider, type RoadClass, type RoadFeature, type VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
import { buildRoadChunk, type RoadChunk } from './index';

// ── synthetic world: one z14 tile near Thun; a 30 % cross-slope in x and a 12 m deep valley in z ──
const frame = new GeoFrame(46.7548, 7.6296);
const Z = 14;
const T0 = frame.tileAt(0, 0, Z);
const b = frame.tileBounds(Z, T0.x, T0.y);
const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
const valleyZ = cz + 200;
const demH = (x: number, z: number) =>
  600 + (x < cx + 300 ? 0.3 * (x - cx) : 90) - 12 * Math.exp(-(((z - valleyZ) / 25) ** 2));

function makeElevation(): ElevationSource {
  const es = new ElevationSource(frame);
  const ts = es.tileSize;
  const pxPerMerc = 2 ** Z * ts;
  for (let ty = T0.y - 1; ty <= T0.y + 1; ty++)
    for (let tx = T0.x - 1; tx <= T0.x + 1; tx++) {
      const data = new Float32Array(ts * ts);
      for (let j = 0; j < ts; j++)
        for (let i = 0; i < ts; i++)
          data[j * ts + i] = demH(frame.mercToX((tx * ts + i + 0.5) / pxPerMerc), frame.mercToZ((ty * ts + j + 0.5) / pxPerMerc));
      (es as any).tiles.set(tileKey(Z, tx, ty), { z: Z, x: tx, y: ty, size: ts, data, min: 0, max: 0 });
    }
  return es;
}

interface Spec { cls: RoadClass; pts: number[]; brunnel?: 'bridge' | 'tunnel' }
function makeChunk(specs: Spec[]): VectorChunk {
  const roads: RoadFeature[] = specs.map((s, id) => ({
    id, cls: s.cls, subclass: '', brunnel: s.brunnel ?? 'none', oneway: 0, ramp: false,
    layer: s.brunnel === 'bridge' ? 1 : 0, surface: 'paved', name: '', points: Float32Array.from(s.pts),
  }));
  return { z: Z, tx: T0.x, ty: T0.y, bounds: b, roads, buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [] };
}

const es = makeElevation();
const cell = (b.maxX - b.minX) / 256;
// a dead-end road along -z on the cross-slope (both ends free), and a road across the valley on a bridge
const roadX = cx - 200;
const specs: Spec[] = [
  { cls: 'secondary', pts: [roadX, cz - 150, roadX, cz + 50] },
  { cls: 'secondary', pts: [cx, valleyZ - 160, cx, valleyZ - 45] },
  { cls: 'secondary', brunnel: 'bridge', pts: [cx, valleyZ - 45, cx, valleyZ + 45] },
  { cls: 'secondary', pts: [cx, valleyZ + 45, cx, valleyZ + 160] },
];
const rc: RoadChunk = buildRoadChunk(makeChunk(specs), es, { terrainCellSize: cell, quality: 'medium' });
const hw: number = (rc as any).net.edges[0].style.hw; // secondary half width (classes.ts)

/** terrain as the terrain module builds it (deform on the lattice, same triangle split) */
function terrain(x: number, z: number): number {
  const fu = (x - b.minX) / cell, fv = (z - b.minZ) / cell;
  const i = Math.floor(fu), j = Math.floor(fv), u = fu - i, v = fv - j;
  const H = (ii: number, jj: number) => { const vx = b.minX + ii * cell, vz = b.minZ + jj * cell; return rc.deform(vx, vz, es.sampleRaw(vx, vz)); };
  const a = H(i, j), bb = H(i + 1, j), c = H(i, j + 1), d = H(i + 1, j + 1);
  return u >= v ? a + (bb - a) * u + (d - bb) * v : a + (d - c) * u + (c - a) * v;
}

/** what a wheel sees: the roads' sample() first, else the terrain */
const hit = makeGroundHit();
function ground(x: number, z: number, yHint: number): { h: number; on: boolean; surf: Surface; road: boolean } {
  if (rc.sample(x, z, hit, yHint)) return { h: hit.height, on: true, surf: hit.surface, road: hit.onRoad };
  return { h: terrain(x, z), on: false, surf: Surface.Grass, road: false };
}

/** walk from (x,z) along (dx,dz) in 5 cm steps like a wheel; returns the largest neighbour step and slope */
function walk(x: number, z: number, dx: number, dz: number, from: number, to: number, h0: number) {
  let prev = NaN, worst = 0;
  const prof: number[] = [];
  for (let o = from; o <= to + 1e-9; o += 0.05) {
    const g = ground(x + dx * o, z + dz * o, prev === prev ? prev + 0.2 : h0 + 0.2);
    if (prev === prev) worst = Math.max(worst, Math.abs(g.h - prev));
    prof.push(g.h);
    prev = g.h;
  }
  return { worst, prof };
}

function inRing(r: Float32Array, x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = r.length / 2 - 1; i < r.length / 2; j = i++) {
    const xi = r[i * 2], zi = r[i * 2 + 1], xj = r[j * 2], zj = r[j * 2 + 1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

describe('shoulders + barriers', () => {
  it('cross-slope: the off-ribbon wheel path is continuous on both sides, shoulder slope within limits', () => {
    let worstAll = 0;
    for (let z = cz - 120; z <= cz + 20; z += 7) {
      const h0 = ground(roadX, z, 2000).h;
      for (const side of [-1, 1]) {
        const w = walk(roadX, z, side, 0, hw - 0.5, hw + 5, h0);
        worstAll = Math.max(worstAll, w.worst);
        // mean slope of the first 0.6 m beyond the edge (where the shoulder starts): ≤ 25 % down, ≤ 60 % up
        const k0 = Math.round(0.5 / 0.05), k1 = k0 + 12;
        const sl = (w.prof[k1] - w.prof[k0]) / 0.6;
        expect(sl).toBeGreaterThan(-0.3);
        expect(sl).toBeLessThan(0.65);
      }
    }
    expect(worstAll).toBeLessThan(0.05); // 5 cm steps over 5 cm = no ledge, at most a 100 % cut slope
  });

  it('dead end: the round end meets the ground', () => {
    for (const [ez, dz] of [[cz - 150, -1], [cz + 50, 1]] as const) {
      const h0 = ground(roadX, ez, 2000).h;
      for (const a of [-0.6, 0, 0.6]) {
        const ux = Math.sin(a), uz = Math.cos(a) * dz;
        const w = walk(roadX, ez, ux, uz, hw - 0.5, hw + 5, h0);
        expect(w.worst).toBeLessThan(0.05);
      }
    }
  });

  it('embankment (bridge approach): continuous or behind a barrier; the shoulder is gravel, not road', () => {
    const bars = rc.barriers ?? [];
    let gravel = 0;
    for (let z = valleyZ - 150; z <= valleyZ - 46; z += 4) {
      const h0 = ground(cx, z, 2000).h;
      for (const side of [-1, 1]) {
        const w = walk(cx, z, side, 0, hw - 0.5, hw + 1.2, h0);
        const g = ground(cx + side * (hw + 0.3), z, h0 + 0.2);
        if (g.on && !g.road && g.surf === Surface.Gravel) gravel++;
        if (w.worst < 0.05) continue;
        // a step: there must be a barrier between the edge and the step
        const prot = bars.some((p) => inRing(p.ring, cx + side * (hw + 0.4), z) && p.y1 > h0 + 0.7);
        expect(prot).toBe(true);
      }
    }
    expect(gravel).toBeGreaterThan(5);
  });

  it('bridge: solid parapets along both deck edges, continuous, 0.9+ m above the deck', () => {
    const bars: PrismCollider[] = rc.barriers ?? [];
    expect(bars.length).toBeGreaterThan(10);
    expect(bars.length).toBeLessThan(3000);
    for (let z = valleyZ - 44; z <= valleyZ + 44; z += 0.5) {
      const deck = ground(cx, z, 2000);
      for (const side of [-1, 1]) {
        const x = cx + side * (hw + 0.15);
        const p = bars.find((pp) => inRing(pp.ring, x, z));
        expect(p, `parapet at ${side} ${z.toFixed(1)}`).toBeDefined();
        expect(p!.y0).toBeLessThan(deck.h);
        expect(p!.y1).toBeGreaterThan(deck.h + 0.9);
        // and none on the carriageway
        expect(bars.some((pp) => inRing(pp.ring, cx + side * (hw - 0.2), z))).toBe(false);
      }
    }
    for (const p of bars) {
      // pieces stay short (one y0/y1 per piece)
      let len = 0;
      for (let i = 2; i < p.ring.length; i += 2) len = Math.max(len, Math.hypot(p.ring[i] - p.ring[0], p.ring[i + 1] - p.ring[1]));
      expect(len).toBeLessThan(8);
    }
  });

  it('dual carriageway merging on a bridge: no barrier on either carriageway or the merge, outer parapets continuous', () => {
    // flat ground east of cx + 300 (with the valley): two bridge ribbons 6 m apart (overlapping) merge into one
    const X = cx + 600, vz = valleyZ;
    const ds: Spec[] = [
      { cls: 'secondary', pts: [X - 3, vz - 160, X - 3, vz - 45] },
      { cls: 'secondary', pts: [X + 3, vz - 160, X + 3, vz - 45] },
      { cls: 'secondary', brunnel: 'bridge', pts: [X - 3, vz - 45, X - 3, vz - 10, X, vz + 25] },
      { cls: 'secondary', brunnel: 'bridge', pts: [X + 3, vz - 45, X + 3, vz - 10, X, vz + 25] },
      { cls: 'secondary', brunnel: 'bridge', pts: [X, vz + 25, X, vz + 45] },
      { cls: 'secondary', pts: [X, vz + 45, X, vz + 160] },
    ];
    const r2 = buildRoadChunk(makeChunk(ds), es, { terrainCellSize: cell, quality: 'medium' });
    const bars = r2.barriers ?? [];
    const h2 = makeGroundHit();
    const inAny = (x: number, z: number) => bars.some((p) => inRing(p.ring, x, z));
    let onDeck = 0, outerOk = 0, outerN = 0;
    for (let z = vz - 40; z <= vz + 40; z += 0.5) {
      // sweep across the union of the decks
      let first = NaN, last = NaN, deck = NaN;
      for (let x = X - 12; x <= X + 12; x += 0.05) {
        if (r2.sample(x, z, h2, 2000) && h2.onRoad) {
          if (first !== first) first = x;
          last = x; deck = h2.height;
          onDeck++;
          // nothing solid on the carriageway (0.3 m kerb tolerance at the outer edges)
          if (x > first + 0.3) expect(inAny(x, z), `barrier on the deck at ${(x - X).toFixed(2)},${(z - vz).toFixed(1)}`).toBe(false);
        }
      }
      if (first !== first) continue;
      for (let x = first; x <= last - 0.3; x += 0.05) expect(inAny(x, z), `barrier across the deck at ${(x - X).toFixed(2)},${(z - vz).toFixed(1)}`).toBe(false);
      // the outer boundary of the combined deck is closed
      for (const x of [first - 0.15, last + 0.15]) {
        outerN++;
        const p = bars.find((pp) => inRing(pp.ring, x, z));
        if (p && p.y1 > deck + 0.9 && p.y0 < deck) outerOk++;
      }
    }
    expect(onDeck).toBeGreaterThan(1000);
    expect(outerOk / outerN).toBeGreaterThan(0.97);
    r2.dispose();
  });

  it('sample() stays fast on and beside the road', () => {
    const t0 = performance.now();
    let n = 0;
    for (let k = 0; k < 200000; k++) {
      const z = cz - 100 + (k % 1000) * 0.1;
      rc.sample(roadX + ((k % 7) - 3) * 1.6, z, hit, 650);
      n++;
    }
    const us = ((performance.now() - t0) * 1000) / n;
    expect(us).toBeLessThan(3);
  });
});
