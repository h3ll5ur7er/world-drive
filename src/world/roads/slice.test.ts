import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GeoFrame, tileKey } from '../../core/geo';
import { makeGroundHit, type RoadFeature, type VectorChunk } from '../../core/types';
import { decodeDemBytes, ElevationSource } from '../../data/elevation';
// a real DEM tile (14/8539/5779, Thun) and the real roads of that tile (dev/roads.html?one=1&dumpvc=1)
import demUrl from '../../data/fixtures/dem-14-8539-5779.webp?inline';
import fixture from './fixtures/thun-8539-5779.json';
import { buildRoadChunk, buildRoadChunkAsync, newSliceStats, type RoadChunk } from './index';

function bytesOf(dataUrl: string): Uint8Array {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const fx = fixture as unknown as {
  lat: number; lon: number; z: number; tx: number; ty: number; bounds: VectorChunk['bounds'];
  roads: [RoadFeature['cls'], string, RoadFeature['brunnel'], -1 | 0 | 1, number, number, RoadFeature['surface'], string, number[]][];
};
const frame = new GeoFrame(fx.lat, fx.lon);
const es = new ElevationSource(frame);
{
  // the real tile, and its 8 neighbours as edge-clamped copies (continuous, deterministic)
  const dem = decodeDemBytes(bytesOf(demUrl))!;
  const n = dem.size;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const data = new Float32Array(n * n);
      for (let j = 0; j < n; j++)
        for (let i = 0; i < n; i++) {
          const si = Math.min(n - 1, Math.max(0, i + dx * n)), sj = Math.min(n - 1, Math.max(0, j + dy * n));
          data[j * n + i] = dem.data[sj * n + si];
        }
      (es as any).tiles.set(tileKey(14, fx.tx + dx, fx.ty + dy), { z: 14, x: fx.tx + dx, y: fx.ty + dy, size: n, data, min: 0, max: 0 });
    }
}
const vc: VectorChunk = {
  z: fx.z, tx: fx.tx, ty: fx.ty, bounds: fx.bounds,
  roads: fx.roads.map(([cls, subclass, brunnel, oneway, ramp, layer, surface, name, pts], id) => ({
    id, cls, subclass, brunnel, oneway, ramp: ramp === 1, layer, surface, name, points: Float32Array.from(pts),
  })),
  buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [],
};
const cell = (fx.bounds.maxX - fx.bounds.minX) / 256;
const opts = { terrainCellSize: cell, quality: 'medium' as const };

/** FNV-1a over the bytes of a typed array */
function hash(a: ArrayLike<number> & { buffer: ArrayBufferLike; byteOffset: number; byteLength: number }): number {
  const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let h = 0x811c9dc5;
  for (let i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/** everything observable of a chunk: meshes (attributes, both LOD compositions), barriers, graph, sample() grid */
function signature(rc: RoadChunk): string[] {
  const out: string[] = [];
  for (const lv of [0, 1] as const) {
    rc.setLod!(lv);
    rc.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const g = m.geometry;
      const attrs = Object.keys(g.attributes).sort().map((k) => `${k}:${g.attributes[k].count}:${hash(g.attributes[k].array as Float32Array)}`);
      out.push(`${lv} ${m.name} ${attrs.join(' ')} idx:${g.drawRange.count}:${hash(g.index!.array as Uint32Array)}`);
    });
  }
  rc.setLod!(null);
  out.push('barriers ' + rc.barriers!.length + ' ' + rc.barriers!.map((p) => `${hash(p.ring)}/${p.y0}/${p.y1}`).join(','));
  out.push('graph ' + rc.graphEdges!().map((e) => `${e.kind}:${hash(e.points as Float32Array)}`).join(','));
  const hit = makeGroundHit();
  const b = fx.bounds, vals: number[] = [];
  for (let z = b.minZ; z < b.maxZ; z += 7.3)
    for (let x = b.minX; x < b.maxX; x += 7.3) vals.push(rc.sample(x, z, hit) ? hit.height + hit.nx * 1e3 + hit.surface * 1e5 : NaN);
  out.push('sample ' + hash(Float64Array.from(vals)));
  const lid = rc.tunnelLids;
  out.push('lid ' + (lid ? hash(lid.getAttribute('position').array as Float32Array) : '-'));
  return out;
}

describe('time-sliced road chunk build', () => {
  it('is bit-identical to the synchronous build (real Thun tile)', async () => {
    const sync = buildRoadChunk(vc, es, opts);
    const stats = newSliceStats();
    stats.gaps = [];
    const asy = await buildRoadChunkAsync(vc, es, { ...opts, budgetMs: 4, stats });
    expect(stats.slices).toBeGreaterThan(20);
    const a = signature(sync), c = signature(asy);
    expect(c.length).toBe(a.length);
    for (let i = 0; i < a.length; i++) expect(c[i]).toBe(a[i]);
    console.log(`sliced build: ${stats.slices} slices, longest ${stats.maxMs.toFixed(1)} ms (${stats.maxLabel}), longest stretch between checkpoints ${stats.maxGapMs.toFixed(1)} ms (${stats.maxGapLabel}), work ${stats.workMs.toFixed(0)} ms, sync ${(sync as any).stats.ms.toFixed(0)} ms; gaps > 10 ms: ${JSON.stringify(stats.gaps)}`);
    sync.dispose();
    asy.dispose();
  }, 120000);
});
