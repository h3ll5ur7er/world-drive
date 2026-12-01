/**
 * Instanced low-poly trees: conifer, broadleaf, poplar. Deterministic,
 * world-position-based placement (so neighbouring chunks agree), density
 * concentrated near roads, split into spatial cells for frustum culling.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { CylinderCollider, GroundSampler, Quality, VectorChunk } from '../../../../src/core/types';
import { GridSpec, Slicer, distanceField, hash2, rasterizePolygon, rasterizePolyline, valueNoise } from './util';

const enum Species {
  Conifer = 0,
  Broadleaf = 1,
  Poplar = 2,
}
const SPECIES_COUNT = 3;

const CAPS: Record<Quality, number> = { low: 6000, medium: 12000, high: 20000 };
const SPACING: Record<Quality, number> = { low: 9, medium: 7, high: 6 };
const CELLS = 2; // per chunk axis
const MAX_COLLIDERS = 1500;

export interface TreeStats {
  instances: number;
  perSpecies: number[];
  colliders: number;
  candidates: number;
  meshes: number;
  trisPerFrame: number;
  ms: number;
}

// ───────────────────────────── geometry ─────────────────────────────

let speciesGeo: THREE.BufferGeometry[] | null = null;
let treeMat: THREE.MeshStandardMaterial | null = null;

function colorize(g: THREE.BufferGeometry, fn: (y: number, x: number, z: number) => [number, number, number]): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  ng.deleteAttribute('uv');
  const p = ng.getAttribute('position');
  const c = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const [r, gg, b] = fn(p.getY(i), p.getX(i), p.getZ(i));
    c[i * 3] = r;
    c[i * 3 + 1] = gg;
    c[i * 3 + 2] = b;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return ng;
}

function jitter(g: THREE.BufferGeometry, amount: number, seed: number): THREE.BufferGeometry {
  // jitter shared positions consistently (geometry is indexed/merged by position first)
  const p = g.getAttribute('position');
  const map = new Map<string, [number, number, number]>();
  for (let i = 0; i < p.count; i++) {
    const key = `${p.getX(i).toFixed(4)},${p.getY(i).toFixed(4)},${p.getZ(i).toFixed(4)}`;
    let d = map.get(key);
    if (!d) {
      const h = hash2(i * 7 + seed, map.size, seed);
      const h2 = hash2(map.size, i + seed, seed + 1);
      const h3 = hash2(seed, map.size * 3 + 1, seed + 2);
      d = [(h - 0.5) * amount, (h2 - 0.5) * amount, (h3 - 0.5) * amount];
      map.set(key, d);
    }
    p.setXYZ(i, p.getX(i) + d[0], p.getY(i) + d[1], p.getZ(i) + d[2]);
  }
  return g;
}

const TRUNK: [number, number, number] = [0.075, 0.055, 0.04];

function makeSpecies(): THREE.BufferGeometry[] {
  const lin = (hex: number) => new THREE.Color(hex);
  // conifer: unit height
  const cTrunk = new THREE.CylinderGeometry(0.022, 0.032, 0.3, 4, 1, true).translate(0, 0.15, 0);
  const cones = [
    new THREE.ConeGeometry(0.23, 0.5, 7, 1, true).translate(0, 0.12 + 0.25, 0),
    new THREE.ConeGeometry(0.175, 0.42, 6, 1, true).translate(0, 0.38 + 0.21, 0).rotateY(0.45),
    new THREE.ConeGeometry(0.115, 0.36, 5, 1, true).translate(0, 0.64 + 0.18, 0).rotateY(0.9),
  ];
  const needle = lin(0x26422a);
  const conifer = mergeGeometries([
    colorize(cTrunk, () => TRUNK),
    ...cones.map((g) =>
      colorize(g, (y) => {
        const k = 0.55 + 0.55 * Math.min(1, y);
        return [needle.r * k, needle.g * k, needle.b * k];
      }),
    ),
  ])!;

  // broadleaf: unit height, two jittered blobs
  const bTrunk = new THREE.CylinderGeometry(0.025, 0.04, 0.5, 4, 1, true).translate(0, 0.25, 0);
  const leaf = lin(0x3f5f28);
  const blob = (r: number, x: number, y: number, z: number, sy: number, seed: number) => {
    const g = new THREE.IcosahedronGeometry(r, 0);
    jitter(g, r * 0.35, seed);
    g.scale(1, sy, 1).translate(x, y, z);
    return colorize(g, (yy) => {
      const k = 0.55 + 0.6 * Math.min(1, Math.max(0, (yy - 0.3) / 0.7));
      return [leaf.r * k, leaf.g * k, leaf.b * k];
    });
  };
  const broadleaf = mergeGeometries([
    colorize(bTrunk, () => TRUNK),
    blob(0.32, 0.03, 0.62, 0, 0.82, 3),
    blob(0.24, -0.1, 0.8, 0.06, 0.9, 11),
  ])!;

  // poplar: narrow
  const pTrunk = new THREE.CylinderGeometry(0.018, 0.028, 0.3, 4, 1, true).translate(0, 0.15, 0);
  const pleaf = lin(0x46672c);
  const pg = new THREE.IcosahedronGeometry(0.5, 0);
  jitter(pg, 0.12, 41);
  pg.scale(0.2, 0.78, 0.2).translate(0, 0.6, 0);
  const poplar = mergeGeometries([
    colorize(pTrunk, () => TRUNK),
    colorize(pg, (y) => {
      const k = 0.6 + 0.5 * Math.min(1, Math.max(0, (y - 0.2) / 0.8));
      return [pleaf.r * k, pleaf.g * k, pleaf.b * k];
    }),
  ])!;
  for (const g of [conifer, broadleaf, poplar]) {
    g.computeVertexNormals();
    g.computeBoundingSphere();
  }
  return [conifer, broadleaf, poplar];
}

export function getTreeGeometries(): THREE.BufferGeometry[] {
  if (!speciesGeo) speciesGeo = makeSpecies();
  return speciesGeo;
}

export function getTreeMaterial(): THREE.MeshStandardMaterial {
  if (!treeMat) {
    treeMat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.95, metalness: 0 });
    treeMat.name = 'trees';
  }
  return treeMat;
}

export function disposeTreeShared(): void {
  speciesGeo?.forEach((g) => g.dispose());
  treeMat?.dispose();
  speciesGeo = null;
  treeMat = null;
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
): Promise<{ meshes: THREE.InstancedMesh[]; cylinders: CylinderCollider[]; stats: TreeStats }> {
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
  addGrid(20, 2000, (c) => c === 2 || c === 3, (c) => (c === 2 ? 0.45 : 0.22));
  if (slicer.due()) await slicer.yield('grid-sparse');

  const nC = cand.length / 6;
  let wsum = 0;
  for (let c = 0; c < nC; c++) wsum += cand[c * 6 + 2];
  const cap = CAPS[q];
  const scale = wsum > cap ? cap / wsum : 1;

  // ── accept + build instance data per (cell, species) ──
  const cellW = (b.maxX - b.minX) / CELLS;
  const cellH = (b.maxZ - b.minZ) / CELLS;
  const buckets: number[][] = [];
  for (let i = 0; i < CELLS * CELLS * SPECIES_COUNT; i++) buckets.push([]);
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
    if (!(y === y)) continue;
    const h1 = hash2(Math.round(x * 10), Math.round(z * 10), 7);
    const h2 = hash2(Math.round(x * 10), Math.round(z * 10), 8);
    const h3 = hash2(Math.round(x * 10), Math.round(z * 10), 9);
    let sp: Species;
    let H: number;
    let W: number;
    if (cls === 1) {
      const coniferFrac = 0.25 + 0.6 * valueNoise(x, z, 180, 5);
      sp = h1 < coniferFrac ? Species.Conifer : Species.Broadleaf;
      H = sp === Species.Conifer ? 15 + h2 * 15 : 13 + h2 * 11;
      W = H * (sp === Species.Conifer ? 0.42 + h3 * 0.15 : 0.7 + h3 * 0.25);
    } else {
      sp = h1 < 0.1 ? Species.Poplar : h1 < 0.3 ? Species.Conifer : Species.Broadleaf;
      H = sp === Species.Poplar ? 14 + h2 * 8 : sp === Species.Conifer ? 9 + h2 * 9 : 7 + h2 * 8;
      W = H * (sp === Species.Poplar ? 0.9 + h3 * 0.3 : sp === Species.Conifer ? 0.45 + h3 * 0.12 : 0.8 + h3 * 0.3);
    }
    const ci = Math.min(CELLS - 1, Math.floor((x - b.minX) / cellW));
    const cj = Math.min(CELLS - 1, Math.floor((z - b.minZ) / cellH));
    buckets[(cj * CELLS + ci) * SPECIES_COUNT + sp].push(x, y - 0.25, z, H, W, h1 * 1000 + h3);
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

  // ── instanced meshes ──
  const geos = getTreeGeometries();
  const mat = getTreeMaterial();
  const meshes: THREE.InstancedMesh[] = [];
  const m4 = new THREE.Matrix4();
  const qn = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const col = new THREE.Color();
  const cx = (b.minX + b.maxX) / 2;
  const cz = (b.minZ + b.maxZ) / 2;
  let tris = 0;
  for (let bi = 0; bi < buckets.length; bi++) {
    const arr = buckets[bi];
    const count = arr.length / 6;
    if (!count) continue;
    const sp = bi % SPECIES_COUNT;
    const im = new THREE.InstancedMesh(geos[sp], mat, count);
    im.name = `trees-${sp}`;
    im.position.set(cx, 0, cz);
    for (let k = 0; k < count; k++) {
      const o = k * 6;
      const r = arr[o + 5];
      const rot = (r % 1) * Math.PI * 2;
      qn.setFromAxisAngle(up, rot + Math.floor(r) * 0.001);
      pos.set(arr[o] - cx, arr[o + 1], arr[o + 2] - cz);
      scl.set(arr[o + 4], arr[o + 3], arr[o + 4]);
      m4.compose(pos, qn, scl);
      im.setMatrixAt(k, m4);
      const v = (Math.floor(r) % 97) / 97;
      const v2 = (Math.floor(r) % 31) / 31;
      col.setRGB(0.82 + v * 0.36, 0.85 + v2 * 0.28, 0.8 + v * 0.2);
      im.setColorAt(k, col);
    }
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.computeBoundingSphere();
    im.castShadow = true;
    im.receiveShadow = true;
    im.matrixAutoUpdate = false;
    im.updateMatrix();
    meshes.push(im);
    tris += count * ((geos[sp].getAttribute('position').count / 3) | 0);
  }

  return {
    meshes,
    cylinders,
    stats: {
      instances: accepted,
      perSpecies,
      colliders: cylinders.length,
      candidates: nC,
      meshes: meshes.length,
      trisPerFrame: tris,
      ms: performance.now() - t0,
    },
  };
}
