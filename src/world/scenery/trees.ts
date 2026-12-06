/**
 * Instanced low-poly trees: conifer, broadleaf, poplar. Deterministic,
 * world-position-based placement (so neighbouring chunks agree), density
 * concentrated near roads, split into spatial cells for frustum culling.
 */
import * as THREE from 'three';
import type { CylinderCollider, GroundSampler, Quality, VectorChunk } from '../../core/types';
import { TreeLod } from './treeLod';
export { disposeTreeShared } from './treeGeometry';
import { GridSpec, Slicer, distanceField, hash2, rasterizePolygon, rasterizePolyline, valueNoise } from './util';

export const enum Species {
  Conifer = 0,
  Broadleaf = 1,
  Poplar = 2,
}

const CAPS: Record<Quality, number> = { low: 2500, medium: 9000, high: 16000 };
const SPACING: Record<Quality, number> = { low: 9, medium: 7, high: 6 };
const MAX_COLLIDERS = 1500;

export interface TreeStats {
  instances: number;
  perSpecies: number[];
  colliders: number;
  candidates: number;
  /** InstancedMeshes/Meshes created (near ×3 species + mid + far) */
  meshes: number;
  ms: number;
}

// ───────────────────────────── placement ─────────────────────────────

const DRIVABLE = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track', 'busway', 'raceway']);
const ROAD_HW: Record<string, number> = { motorway: 12, trunk: 9, primary: 7, secondary: 6, tertiary: 5, minor: 4, service: 3, track: 2, busway: 4, raceway: 6 };

export async function buildTrees(
  vc: VectorChunk,
  ground: GroundSampler,
  opts: {
    quality: Quality;
    isBlocked(x: number, z: number, r: number): boolean;
    distanceToRoad?(x: number, z: number): number;
  },
  slicer: Slicer,
): Promise<{ lod: TreeLod | null; cylinders: CylinderCollider[]; stats: TreeStats }> {
  const t0 = performance.now();
  const b = vc.bounds;
  const q = opts.quality;

  // ── rasters: vegetation class (4 m), buildings (2 m), road distance (4 m) ──
  const M = 10;
  const vg = new GridSpec(b.minX - M, b.minZ - M, b.maxX + M, b.maxZ + M, 4);
  const veg = new Uint8Array(vg.nx * vg.nz); // 0 none, 1 wood, 2 park/garden, 3 residential
  for (const a of vc.landuse) {
    if (a.cls === 'residential' || a.cls === 'cemetery' || a.cls === 'school' || a.cls === 'hospital' || a.cls === 'kindergarten')
      for (const p of a.polygons) rasterizePolygon(vg, veg, p, 3);
  }
  for (const a of vc.landcover) {
    if (a.cls === 'grass' && (a.subclass === 'park' || a.subclass === 'garden' || a.subclass === 'village_green' || a.subclass === 'grass'))
      for (const p of a.polygons) rasterizePolygon(vg, veg, p, 2);
  }
  for (const a of vc.landcover) {
    if (a.cls === 'wood') for (const p of a.polygons) rasterizePolygon(vg, veg, p, 1);
  }
  if (slicer.due()) await slicer.yield('veg-raster');

  const bg = new GridSpec(b.minX - M, b.minZ - M, b.maxX + M, b.maxZ + M, 2);
  const bmask = new Uint8Array(bg.nx * bg.nz);
  for (const f of vc.buildings) rasterizePolygon(bg, bmask, f.rings, 1);
  if (slicer.due()) await slicer.yield('bld-raster');

  const roadMask = new Uint8Array(vg.nx * vg.nz);
  for (const r of vc.roads) {
    if (!DRIVABLE.has(r.cls) || r.brunnel === 'tunnel') continue;
    rasterizePolyline(vg, roadMask, r.points, Math.max(2.5, ROAD_HW[r.cls] ?? 3), 1);
  }
  const roadDist = distanceField(vg, { mask: roadMask, value: 1 }, 400);
  if (slicer.due()) await slicer.yield('road-dist');

  const roadDistAt = (x: number, z: number): number => {
    const k = vg.index(x, z);
    return k < 0 ? 400 : roadDist[k];
  };
  const builtAt = (x: number, z: number, r: number): boolean => {
    for (let dz = -r; dz <= r; dz += r)
      for (let dx = -r; dx <= r; dx += r) {
        const k = bg.index(x + dx, z + dz);
        if (k >= 0 && bmask[k]) return true;
      }
    return false;
  };

  // ── candidates on a world-aligned jittered grid inside the tile proper ──
  const S = SPACING[q];
  const cand: number[] = []; // x, z, weight, rnd, cls, dist
  const addGrid = (spacing: number, salt: number, want: (cls: number) => boolean, weight: (cls: number, d: number) => number) => {
    const i0 = Math.ceil(b.minX / spacing);
    const i1 = Math.floor((b.maxX - 1e-6) / spacing);
    const j0 = Math.ceil(b.minZ / spacing);
    const j1 = Math.floor((b.maxZ - 1e-6) / spacing);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const x = (i + 0.1 + 0.8 * hash2(i, j, salt)) * spacing;
        const z = (j + 0.1 + 0.8 * hash2(i, j, salt + 1)) * spacing;
        if (x < b.minX || x >= b.maxX || z < b.minZ || z >= b.maxZ) continue;
        const k = vg.index(x, z);
        if (k < 0) continue;
        const cls = veg[k];
        if (!want(cls)) continue;
        const d = roadDist[k];
        const w = weight(cls, d);
        if (w <= 0) continue;
        cand.push(x, z, w, hash2(i, j, salt + 2), cls, d);
      }
  };
  const deep = q === 'high' ? 0.22 : q === 'medium' ? 0.15 : 0.1;
  addGrid(S, 1000, (c) => c === 1, (_c, d) => (d < 60 ? 1 : d > 180 ? deep : 1 - ((1 - deep) * (d - 60)) / 120));
  if (slicer.due()) await slicer.yield('grid-wood');
  addGrid(20, 2000, (c) => c === 2 || c === 3, (c) => (c === 2 ? 0.7 : 0.22));
  if (slicer.due()) await slicer.yield('grid-sparse');

  const nC = cand.length / 6;
  let wsum = 0;
  for (let c = 0; c < nC; c++) wsum += cand[c * 6 + 2];
  const cap = CAPS[q];
  const scale = wsum > cap ? cap / wsum : 1;

  // ── climate: no trees above the tree line or on the tundra, conifers in the north, none in the tropics ──
  const tileN = 2 ** vc.z;
  const absLat = Math.abs((Math.atan(Math.sinh(Math.PI * (1 - (2 * (vc.ty + 0.5)) / tileN))) * 180) / Math.PI);
  const treeLine = absLat < 25 ? 3900 : 3900 - (absLat - 25) * 78;
  const tundra = absLat > 64;
  const coniferBias = absLat > 56 ? 0.35 : absLat < 23 ? -0.3 : 0;

  // ── accept → flat instance records (x, y, z, H, W, species, rnd) ──
  const inst: number[] = [];
  const colliders: { d: number; c: CylinderCollider }[] = [];
  const perSpecies = [0, 0, 0];
  let accepted = 0;
  for (let c = 0; c < nC; c++) {
    const o = c * 6;
    if (cand[o + 3] >= cand[o + 2] * scale) continue;
    const x = cand[o], z = cand[o + 1], cls = cand[o + 4];
    if (builtAt(x, z, cls === 1 ? 2 : 3)) continue;
    if (opts.isBlocked(x, z, 2.2)) continue;
    const y = ground.heightAt(x, z);
    if (!(y === y) || y > treeLine || (tundra && cls !== 1)) continue;
    const h1 = hash2(Math.round(x * 10), Math.round(z * 10), 7);
    const h2 = hash2(Math.round(x * 10), Math.round(z * 10), 8);
    const h3 = hash2(Math.round(x * 10), Math.round(z * 10), 9);
    let sp: Species;
    let H: number;
    let W: number;
    if (cls === 1) {
      const coniferFrac = 0.25 + 0.6 * valueNoise(x, z, 180, 5) + coniferBias;
      sp = h1 < coniferFrac ? Species.Conifer : Species.Broadleaf;
      H = sp === Species.Conifer ? 15 + h2 * 15 : 13 + h2 * 11;
      W = H * (sp === Species.Conifer ? 0.42 + h3 * 0.15 : 0.7 + h3 * 0.25);
    } else {
      sp = h1 < 0.1 ? Species.Poplar : h1 < 0.3 + coniferBias ? Species.Conifer : Species.Broadleaf;
      H = sp === Species.Poplar ? 14 + h2 * 8 : sp === Species.Conifer ? 9 + h2 * 9 : 7 + h2 * 8;
      W = H * (sp === Species.Poplar ? 0.9 + h3 * 0.3 : sp === Species.Conifer ? 0.45 + h3 * 0.12 : 0.8 + h3 * 0.3);
    }
    inst.push(x, y - 0.25, z, H, W, sp, h1 * 1000 + h3);
    perSpecies[sp]++;
    accepted++;
    const d = opts.distanceToRoad ? opts.distanceToRoad(x, z) : roadDistAt(x, z);
    if (d < 12) {
      const trunkR = Math.max(0.18, W * (sp === Species.Broadleaf ? 0.035 : 0.06));
      colliders.push({ d, c: { x, y: y - 0.25, z, radius: Math.min(trunkR, 0.6), height: Math.min(H, 6) } });
    }
    if ((c & 255) === 255 && slicer.due()) await slicer.yield('accept');
  }
  colliders.sort((a, bb) => a.d - bb.d);
  const cylinders = colliders.slice(0, MAX_COLLIDERS).map((c) => c.c);

  // ── LOD structure (near meshes / mid low-poly / far impostors, swapped per cell each frame) ──
  const lod = accepted > 0 ? new TreeLod(b, new Float32Array(inst), q) : null;

  return {
    lod,
    cylinders,
    stats: {
      instances: accepted,
      perSpecies,
      colliders: cylinders.length,
      candidates: nC,
      meshes: lod ? lod.group.children.length : 0,
      ms: performance.now() - t0,
    },
  };
}
