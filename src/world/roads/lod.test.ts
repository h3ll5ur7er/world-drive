import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GeoFrame, tileKey } from '../../core/geo';
import { makeGroundHit, type RoadClass, type RoadFeature, type VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
import { buildRoadChunk, type RoadChunk } from './index';
import type { RoadLod } from './lod';

// ── synthetic world: one z14 tile near Thun, rolling hills; winding and straight roads, a junction, paths ──
const frame = new GeoFrame(46.7548, 7.6296);
const Z = 14;
const T0 = frame.tileAt(0, 0, Z);
const b = frame.tileBounds(Z, T0.x, T0.y);
const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
const demH = (x: number, z: number) => 600 + 25 * Math.sin((x - cx) / 140) * Math.cos((z - cz) / 190) + 0.04 * (x - cx);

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

interface Spec { cls: RoadClass; sub?: string; pts: number[] }
function makeChunk(specs: Spec[]): VectorChunk {
  const roads: RoadFeature[] = specs.map((s, id) => ({
    id, cls: s.cls, subclass: s.sub ?? '', brunnel: 'none', oneway: 0, ramp: false,
    layer: 0, surface: 'paved', name: '', points: Float32Array.from(s.pts),
  }));
  return { z: Z, tx: T0.x, ty: T0.y, bounds: b, roads, buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [] };
}

const winding: number[] = [];
for (let t = 0; t <= 1.0001; t += 0.02) winding.push(cx - 600 + 1200 * t, cz - 300 + 120 * Math.sin(t * 9));
const specs: Spec[] = [
  { cls: 'secondary', pts: winding },
  { cls: 'primary', pts: [cx - 100, cz - 700, cx - 100, cz + 700] },
  { cls: 'minor', pts: [cx - 100, cz + 100, cx + 500, cz + 160, cx + 650, cz + 400] },
  { cls: 'path', sub: 'footway', pts: [cx - 500, cz + 300, cx + 200, cz + 350] },
  { cls: 'path', sub: 'footway', pts: [cx + 200, cz - 500, cx + 300, cz + 600] },
];
const es = makeElevation();
const cell = (b.maxX - b.minX) / 256;
const rc: RoadChunk = buildRoadChunk(makeChunk(specs), es, { terrainCellSize: cell, quality: 'medium' });
const lod = (rc as any).lod as RoadLod;

const meshes = () => {
  const out: THREE.Mesh[] = [];
  rc.group.traverse((o) => { if ((o as THREE.Mesh).isMesh) out.push(o as THREE.Mesh); });
  return out;
};
const drawn = (m: THREE.Mesh) => Math.min(m.geometry.index!.count, m.geometry.drawRange.count) / 3;
const total = () => meshes().reduce((a, m) => a + drawn(m), 0);
/** world-space triangles currently drawn by a mesh */
function* tris(m: THREE.Mesh) {
  const g = m.geometry, p = g.getAttribute('position'), idx = g.index!.array;
  const n = Math.min(g.index!.count, g.drawRange.count);
  for (let k = 0; k < n; k += 3) {
    const v: number[] = [];
    for (let j = 0; j < 3; j++) { const i = idx[k + j]; v.push(p.getX(i) + m.position.x, p.getY(i), p.getZ(i) + m.position.z); }
    yield v;
  }
}

/** random points on the drawn car-ribbon triangles vs sample(): count, count off by > 2 cm */
function deviation(chunk: RoadChunk): { n: number; bad: number } {
  const hit = makeGroundHit();
  let rnd = 12345;
  const rand = () => ((rnd = (rnd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let n = 0, bad = 0;
  chunk.group.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !/^roads-L[2-9]$/.test(m.name)) return; // car-road ribbons (layers of priorities 2..5)
    for (const v of tris(m)) {
      // area-weighted (about one point per 2 m²), so both triangulations are sampled alike
      const ax = v[3] - v[0], az = v[5] - v[2], bx = v[6] - v[0], bz = v[8] - v[2];
      const k = Math.abs(ax * bz - az * bx) / 4;
      const ns = Math.floor(k) + (rand() < k - Math.floor(k) ? 1 : 0);
      for (let s = 0; s < ns; s++) {
        let u = rand(), w = rand();
        if (u + w > 1) { u = 1 - u; w = 1 - w; }
        const x = v[0] + (v[3] - v[0]) * u + (v[6] - v[0]) * w;
        const y = v[1] + (v[4] - v[1]) * u + (v[7] - v[1]) * w;
        const z = v[2] + (v[5] - v[2]) * u + (v[8] - v[2]) * w;
        if (!chunk.sample(x, z, hit, y + 0.5)) continue;
        n++;
        const d = Math.abs(hit.height - y);
        if (d > 0.02) bad++;
      }
    }
  });
  return { n, bad };
}

describe('road mesh LOD', () => {
  it('LOD0 car ribbons stay within 2 cm of sample()', () => {
    // the same chunk without row decimation, for reference: junction overlaps (where another ribbon
    // wins in sample()) differ by more than 2 cm in both
    (globalThis as { __roadsNoDecim?: boolean }).__roadsNoDecim = true;
    const full = buildRoadChunk(makeChunk(specs), es, { terrainCellSize: cell, quality: 'medium' });
    delete (globalThis as { __roadsNoDecim?: boolean }).__roadsNoDecim;
    full.setLod!(0);
    rc.setLod!(0);
    const ft = (full as any).stats.triangles, dt = (rc as any).stats.triangles;
    expect(dt).toBeLessThan(ft * 0.75);
    const dec = deviation(rc), ref = deviation(full);
    expect(dec.n).toBeGreaterThan(2000);
    expect(dec.bad / dec.n).toBeLessThan(ref.bad / ref.n + 0.003);
    expect(dec.bad / dec.n).toBeLessThan(0.015);
    full.dispose();
  });

  it('LOD1 has far fewer triangles; distance LOD lies between', () => {
    rc.setLod!(0);
    const t0 = total();
    rc.setLod!(1);
    const t1 = total();
    expect(t1).toBeLessThan(t0 * 0.3);
    rc.setLod!(null);
    lod.update(cx - 100, cz - 300);
    for (const m of meshes()) m.userData.lodCompose();
    const tn = total();
    expect(tn).toBeGreaterThan(t1);
    expect(tn).toBeLessThan(t0);
    const st = (rc as any).stats;
    expect(st.trianglesLod1).toBeLessThan(st.triangles * 0.3);
  });

  it('no holes where near and far cells meet', () => {
    // checkerboard of near / far cells: every centreline sample of a road must be covered
    rc.setLod!(null);
    (lod as any).forced = 1; // (keep update() from overriding the pattern)
    for (let c = 0; c < lod.near.length; c++) lod.near[c] = ((c % lod.n) + Math.floor(c / lod.n)) % 2;
    lod.version++;
    for (const m of meshes()) m.userData.lodCompose();
    const G = 8, grid = new Map<number, number[][]>();
    const key = (i: number, j: number) => i * 100000 + j;
    for (const m of meshes()) {
      if (!m.name.startsWith('roads-L')) continue;
      for (const v of tris(m)) {
        const x0 = Math.min(v[0], v[3], v[6]), x1 = Math.max(v[0], v[3], v[6]);
        const z0 = Math.min(v[2], v[5], v[8]), z1 = Math.max(v[2], v[5], v[8]);
        for (let i = Math.floor(x0 / G); i <= Math.floor(x1 / G); i++)
          for (let j = Math.floor(z0 / G); j <= Math.floor(z1 / G); j++) {
            const k = key(i, j);
            let l = grid.get(k);
            if (!l) grid.set(k, (l = []));
            l.push(v);
          }
      }
    }
    const inside = (v: number[], x: number, z: number) => {
      const d1 = (x - v[3]) * (v[2] - v[5]) - (v[0] - v[3]) * (z - v[5]);
      const d2 = (x - v[6]) * (v[5] - v[8]) - (v[3] - v[6]) * (z - v[8]);
      const d3 = (x - v[0]) * (v[8] - v[2]) - (v[6] - v[0]) * (z - v[2]);
      const neg = d1 < -1e-6 || d2 < -1e-6 || d3 < -1e-6, pos = d1 > 1e-6 || d2 > 1e-6 || d3 > 1e-6;
      return !(neg && pos);
    };
    const net = (rc as any).net;
    let n = 0, miss = 0;
    for (const e of net.edges) {
      if (e.hidden || e.style.kind !== 'road') continue;
      for (let i = 0; i + 1 < e.n; i++) {
        for (const t of [0.25, 0.5, 0.75]) {
          const x = e.x[i] + (e.x[i + 1] - e.x[i]) * t, z = e.z[i] + (e.z[i + 1] - e.z[i]) * t;
          if (x < b.minX + 1 || x > b.maxX - 1 || z < b.minZ + 1 || z > b.maxZ - 1) continue;
          n++;
          const l = grid.get(key(Math.floor(x / G), Math.floor(z / G))) ?? [];
          if (!l.some((v) => inside(v, x, z))) miss++;
        }
      }
    }
    (lod as any).forced = null;
    expect(n).toBeGreaterThan(500);
    expect(miss).toBe(0);
  });
});
