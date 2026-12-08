import { describe, expect, it } from 'vitest';
import { GeoFrame, tileKey, type Bounds2 } from '../../core/geo';
import { makeGroundHit, type RoadClass, type RoadFeature, type VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
import { buildRoadChunk, type RoadChunk } from './index';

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

interface Spec { cls: RoadClass; pts: number[]; brunnel?: 'bridge' | 'tunnel'; oneway?: 0 | 1; name?: string }

function makeChunk(ty: number, specs: Spec[]): VectorChunk {
  const bounds = frame.tileBounds(Z, T0.x, ty);
  const buf = (bounds.maxX - bounds.minX) * 0.0156;
  const r = { minX: bounds.minX - buf, minZ: bounds.minZ - buf, maxX: bounds.maxX + buf, maxZ: bounds.maxZ + buf };
  const roads: RoadFeature[] = [];
  for (const s of specs)
    for (const piece of clipLine(s.pts, r))
      roads.push({
        id: roads.length, cls: s.cls, subclass: '', brunnel: s.brunnel ?? 'none', oneway: s.oneway ?? 0, ramp: false,
        layer: s.brunnel === 'bridge' ? 1 : 0, surface: 'paved', name: s.name ?? '', points: Float32Array.from(piece),
      });
  return { z: Z, tx: T0.x, ty, bounds, roads, buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [] };
}

const bA = frame.tileBounds(Z, T0.x, T0.y);
const zB = bA.minZ; // shared border (tile A south, tile B north of it)
const x0 = bA.minX + 300;
// a curving secondary road crossing the border, a minor road T-joining it near the border,
// and a footbridge spanning the secondary road
const curve: number[] = [];
for (let i = 0; i <= 40; i++) {
  const t = i / 40;
  curve.push(Math.fround(x0 + 400 * t + 60 * Math.sin(t * 5)), Math.fround(zB + 300 - 600 * t));
}
const tNode = 20; // vertex index shared with the minor road
const specs: Spec[] = [
  { cls: 'secondary', pts: curve, name: 'Teststrasse' },
  { cls: 'minor', pts: [curve[tNode * 2], curve[tNode * 2 + 1], curve[tNode * 2] - 150, curve[tNode * 2 + 1] - 20] },
  { cls: 'path', pts: [curve[8 * 2] - 60, curve[8 * 2 + 1] - 6, curve[8 * 2] - 20, curve[8 * 2 + 1] - 2], },
  { cls: 'path', brunnel: 'bridge', pts: [curve[8 * 2] - 20, curve[8 * 2 + 1] - 2, curve[8 * 2] + 20, curve[8 * 2 + 1] + 2] },
  { cls: 'path', pts: [curve[8 * 2] + 20, curve[8 * 2 + 1] + 2, curve[8 * 2] + 60, curve[8 * 2 + 1] + 6] },
  // a short footbridge over the same road: too short for a gentle crest → stays a plain interpolation
  { cls: 'path', pts: [curve[16 * 2] - 30, curve[16 * 2 + 1], curve[16 * 2] - 5, curve[16 * 2 + 1]] },
  { cls: 'path', brunnel: 'bridge', pts: [curve[16 * 2] - 5, curve[16 * 2 + 1], curve[16 * 2] + 5, curve[16 * 2 + 1]] },
  { cls: 'path', pts: [curve[16 * 2] + 5, curve[16 * 2 + 1], curve[16 * 2] + 30, curve[16 * 2 + 1]] },
];

const es = makeElevation();
const cell = (bA.maxX - bA.minX) / 256;
const A = buildRoadChunk(makeChunk(T0.y, specs), es, { terrainCellSize: cell, quality: 'medium' });
const B = buildRoadChunk(makeChunk(T0.y - 1, specs), es, { terrainCellSize: cell, quality: 'medium' });

function terrainHeight(rc: RoadChunk, b: Bounds2, x: number, z: number): number {
  const fu = (x - b.minX) / cell, fv = (z - b.minZ) / cell;
  const i = Math.floor(fu), j = Math.floor(fv);
  const u = fu - i, v = fv - j;
  const H = (ii: number, jj: number) => {
    const vx = b.minX + ii * cell, vz = b.minZ + jj * cell;
    return rc.deform(vx, vz, es.sampleRaw(vx, vz));
  };
  const a = H(i, j), bb = H(i + 1, j), c = H(i, j + 1), d = H(i + 1, j + 1);
  return u >= v ? a + (bb - a) * u + (d - bb) * v : a + (d - c) * u + (c - a) * v;
}

describe('roads', () => {
  it('builds ribbons for both chunks', () => {
    expect(A.group.children.length).toBeGreaterThan(0);
    expect(B.group.children.length).toBeGreaterThan(0);
  });

  it('is seamless across the chunk border (sample heights and deform)', () => {
    const hA = makeGroundHit(), hB = makeGroundHit();
    let n = 0, maxStep = 0, maxDef = 0;
    for (let x = bA.minX; x < bA.maxX; x += 0.25)
      for (const dz of [-2, 0, 2]) {
        const z = zB + dz;
        if (A.sample(x, z, hA) && B.sample(x, z, hB)) {
          n++;
          maxStep = Math.max(maxStep, Math.abs(hA.height - hB.height));
        }
      }
    for (let x = bA.minX; x < bA.maxX; x += cell) {
      const r = es.sampleRaw(x, zB);
      maxDef = Math.max(maxDef, Math.abs(A.deform(x, zB, r) - B.deform(x, zB, r)));
    }
    expect(n).toBeGreaterThan(20);
    expect(maxStep).toBeLessThan(0.02);
    expect(maxDef).toBeLessThan(0.02);
  });

  it('never lets the terrain grid poke through a ribbon', () => {
    const hit = makeGroundHit();
    let rnd = 1;
    const R = () => ((rnd = (Math.imul(rnd, 1664525) + 1013904223) >>> 0) / 4294967296);
    let on = 0, worst = -Infinity;
    for (let k = 0; k < 60000; k++) {
      const x = x0 - 200 + R() * 700, z = zB + R() * 320;
      const th = terrainHeight(A, bA, x, z);
      if (!A.sample(x, z, hit, th)) continue;
      on++;
      worst = Math.max(worst, th - hit.height);
    }
    expect(on).toBeGreaterThan(500);
    expect(worst).toBeLessThanOrEqual(0.005);
  });

  it('bridges: interpolated decks, crest only inside the span when a car would be caught', () => {
    const bx = curve[16], bz = curve[17];
    const low = makeGroundHit(), top = makeGroundHit();
    expect(A.sample(bx, bz, top)).toBe(true); // topmost = bridge deck (raised by an in-span crest)
    const road = demH(bx, bz);
    expect(A.sample(bx, bz, low, road + 0.3)).toBe(true); // car on the road below
    expect(Math.abs(low.height - road)).toBeLessThan(0.5); // the road below is not dipped
    expect(low.onRoad).toBe(true);
    expect(top.height - low.height).toBeGreaterThan(2.5); // ≥ 2.6 m required under a footbridge
    // someone on the deck (hint a little below its surface) is not handed the road underneath
    const on = makeGroundHit();
    expect(A.sample(bx, bz, on, top.height - 0.4)).toBe(true);
    expect(Math.abs(on.height - top.height)).toBeLessThan(0.01);
    // approaches are untouched: the path just outside the bridge follows the DEM
    const ax = curve[16] - 25, az = curve[17] - 2.5, ah = makeGroundHit();
    expect(A.sample(ax, az, ah)).toBe(true);
    expect(Math.abs(ah.height - demH(ax, az))).toBeLessThan(0.5);
    // the short footbridge cannot rise over the road within its span: it is dropped
    const net = (A as any).net;
    const short = net.edges.find((e: any) => e.chain === 'bridge' && e.len < 12 && !e.hidden);
    expect(short).toBeUndefined();
  });

  it('nearestRoad returns a right-hand lane spawn with heading along the road', () => {
    const i = 14;
    const sp = A.nearestRoad(curve[i * 2] + 20, curve[i * 2 + 1], 60);
    expect(sp).not.toBeNull();
    expect(sp!.name).toBe('Teststrasse');
    expect(sp!.cls).toBe('secondary');
    const hit = makeGroundHit();
    expect(A.sample(sp!.x, sp!.z, hit)).toBe(true);
    expect(Math.abs(hit.height - sp!.y)).toBeLessThan(0.05);
    // lane offset ~ quarter of the road width to the right of the heading
    const fx = Math.sin(sp!.heading), fz = -Math.cos(sp!.heading);
    const rx = -fz, rz = fx;
    const near = A.nearestRoad(sp!.x, sp!.z, 10)!;
    void near;
    const cx = sp!.x - rx * 1.75, cz = sp!.z - rz * 1.75;
    const cHit = makeGroundHit();
    expect(A.sample(cx, cz, cHit)).toBe(true);
  });

  it('sample() is fast', () => {
    const hit = makeGroundHit();
    const t0 = performance.now();
    let acc = 0;
    for (let k = 0; k < 100000; k++) if (A.sample(x0 + (k % 400), zB + 100 + ((k * 7) % 200), hit, 600)) acc++;
    const us = ((performance.now() - t0) * 1000) / 100000;
    expect(acc).toBeGreaterThan(0);
    expect(us).toBeLessThan(10);
  });

  it('handles an empty chunk', () => {
    const E = buildRoadChunk(makeChunk(T0.y + 1, []), es, { terrainCellSize: cell, quality: 'low' });
    const hit = makeGroundHit();
    const b = frame.tileBounds(Z, T0.x, T0.y + 1);
    expect(E.sample((b.minX + b.maxX) / 2, (b.minZ + b.maxZ) / 2, hit)).toBe(false);
    expect(E.deform(b.minX + 10, b.minZ + 10, 123)).toBe(123);
    expect(E.nearestRoad(b.minX + 10, b.minZ + 10, 100)).toBeNull();
    E.dispose();
  });

  it('carves a trench for a road tunnel and keeps the road above drivable', () => {
    const ty = T0.y + 2;
    const b = frame.tileBounds(Z, T0.x, ty);
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
    const C = buildRoadChunk(
      makeChunk(ty, [
        { cls: 'primary', pts: [cx - 300, cz, cx - 40, cz] },
        { cls: 'primary', brunnel: 'tunnel', pts: [cx - 40, cz, cx + 40, cz] },
        { cls: 'primary', pts: [cx + 40, cz, cx + 300, cz] },
        { cls: 'secondary', pts: [cx, cz - 200, cx, cz + 200] },
      ]),
      es,
      { terrainCellSize: cell, quality: 'medium' },
    );
    const top = makeGroundHit(), low = makeGroundHit();
    expect(C.sample(cx, cz, top)).toBe(true);
    const above = top.height;
    expect(C.sample(cx, cz, low, above - 2.0)).toBe(true);
    expect(above - low.height).toBeGreaterThan(2.2); // minimal in-span dip below the crossing road
    // a wheel on the road above (the vehicle's hint: its last ground − 0.4) stays on it: the tunnel
    // floor below is another level, never "the surface at the wheel"
    for (const dx of [-3, 0, 3]) {
      const w = makeGroundHit();
      expect(C.sample(cx + dx, cz + 1, top)).toBe(true);
      expect(C.sample(cx + dx, cz + 1, w, top.height - 0.4)).toBe(true);
      expect(Math.abs(w.height - top.height)).toBeLessThan(0.01);
      expect(C.sample(cx + dx, cz + 1, w, top.height)).toBe(true);
      expect(Math.abs(w.height - top.height)).toBeLessThan(0.01);
    }
    // terrain right next to the tunnel road (between the crossing road and the portals) is carved down
    const x = cx + 20, z = cz + 2;
    const t = C.deform(x, z, es.sampleRaw(x, z));
    const hit = makeGroundHit();
    expect(C.sample(x, z, hit)).toBe(true);
    expect(t).toBeLessThan(hit.height);
    C.dispose();
  });

  it('builds a covered tunnel through a hill: floor, lid on the lattice, lid level, export', () => {
    const ty = T0.y + 3;
    const b = frame.tileBounds(Z, T0.x, ty);
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
    const hill = (x: number, z: number) => 560 + 25 * Math.exp(-((x - cx) ** 2 + (z - cz) ** 2) / (2 * 60 * 60));
    const es2 = new ElevationSource(frame);
    const ts = es2.tileSize, ppm = 2 ** Z * ts;
    for (let yy = ty - 1; yy <= ty + 1; yy++)
      for (let xx = T0.x - 1; xx <= T0.x + 1; xx++) {
        const data = new Float32Array(ts * ts);
        for (let j = 0; j < ts; j++)
          for (let i = 0; i < ts; i++) data[j * ts + i] = hill(frame.mercToX((xx * ts + i + 0.5) / ppm), frame.mercToZ((yy * ts + j + 0.5) / ppm));
        (es2 as any).tiles.set(tileKey(Z, xx, yy), { z: Z, x: xx, y: yy, size: ts, data, min: 0, max: 0 });
      }
    const C = buildRoadChunk(
      makeChunk(ty, [
        { cls: 'secondary', pts: [cx - 400, cz, cx - 90, cz] },
        { cls: 'secondary', brunnel: 'tunnel', pts: [cx - 90, cz, cx + 90, cz] },
        { cls: 'secondary', pts: [cx + 90, cz, cx + 400, cz] },
      ]),
      es2,
      { terrainCellSize: cell, quality: 'medium' },
    );
    const floor = makeGroundHit(), up = makeGroundHit();
    const fh = es2.sampleRaw(cx - 90, cz);
    expect(C.sample(cx, cz, floor, fh + 0.4)).toBe(true);
    expect(floor.onRoad).toBe(true);
    expect(Math.abs(floor.height - fh)).toBeLessThan(3);
    const lid = C.tunnelLids;
    expect(lid).toBeTruthy();
    const pos = lid!.getAttribute('position');
    expect(pos.count % 3).toBe(0);
    // every lid vertex on this chunk's terrain lattice
    for (let i = 0; i < pos.count; i++) {
      const fi = (pos.getX(i) - b.minX) / cell, fj = (pos.getZ(i) - b.minZ) / cell;
      expect(Math.abs(fi - Math.round(fi))).toBeLessThan(0.02);
      expect(Math.abs(fj - Math.round(fj))).toBeLessThan(0.02);
    }
    // standing on the hill above the tunnel: the lid, not the floor, not the trench
    const top = hill(cx, cz);
    expect(C.sample(cx, cz, up, top + 0.3)).toBe(true);
    expect(up.onRoad).toBe(false);
    expect(Math.abs(up.height - top)).toBeLessThan(1.5);
    const tun = C.graphEdges!().filter((g) => g.brunnel === 'tunnel');
    expect(tun.length).toBeGreaterThan(0);
    C.dispose();
  });
});
