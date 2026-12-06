/**
 * Scenery module public API: buildings, trees (buildScenery) and water
 * (buildWater). See the integration notes at the bottom of this file.
 */
import * as THREE from 'three';
import type { CylinderCollider, GroundSampler, PrismCollider, Quality, VectorChunk } from '../../core/types';
import { buildBuildings, buildingRegion, disposeBuildingMaterials, BUILDING_UNIFORMS, type BuildingStats } from './buildings';
import { disposeBuildingTextures } from './textures';
import { buildTrees, disposeTreeShared, type TreeStats } from './trees';
import { Slicer } from './util';
import { registerLod, unregisterLod, type LodUpdatable } from './lodState';
import { disposeTreeLodShared } from './treeLod';
import { disposeWaterShared } from './water';

export { buildWater, type WaterChunk, type WaterStats } from './water';
export { BUILDING_UNIFORMS };
export { updateScenery, setSceneryQuality, LOD as SCENERY_LOD, SHADOW_CASTER_LAYER } from './lodState';

export interface SceneryChunk {
  readonly group: THREE.Group;
  /** one per building (outer ring, y0 = lowest ground under it − 1 (or the underside of a raised part), y1 = roof top) */
  readonly prisms: PrismCollider[];
  /** tree trunks within ~12 m of a road, nearest first, ≤ 1500 */
  readonly cylinders: CylinderCollider[];
  /** build diagnostics */
  readonly stats: SceneryStats;
  /** live LOD diagnostics: tree triangles submitted (before frustum culling), building triangles in the shadow proxies */
  lodInfo(): { treeTriangles: number; shadowBuildingTriangles: number };
  dispose(): void;
}

export interface SceneryStats {
  buildings: BuildingStats;
  trees: TreeStats;
  /** total busy time (ms), excluding yields */
  busyMs: number;
  /** wall-clock time including yields */
  wallMs: number;
  slices: number;
  maxSliceMs: number;
  /** which step ended the longest slice */
  maxSliceStep: string;
}

export interface SceneryOptions {
  quality: Quality;
  /** true if a disc of radius r at (x,z) touches a road or water — do not place trees there */
  isBlocked(x: number, z: number, r: number): boolean;
  /** height of a raised road deck (bridge, flyover) over (x,z), NaN where there is none: buildings stay below it */
  deckAt?(x: number, z: number): number;
  /** optional distance (m) to the nearest road edge/centreline */
  distanceToRoad?(x: number, z: number): number;
}

export async function buildScenery(vc: VectorChunk, ground: GroundSampler, opts: SceneryOptions): Promise<SceneryChunk> {
  const t0 = performance.now();
  const slicer = new Slicer(8);
  const group = new THREE.Group();
  group.name = `scenery ${vc.z}/${vc.tx}/${vc.ty}`;
  const cx = (vc.bounds.minX + vc.bounds.maxX) / 2;
  const cz = (vc.bounds.minZ + vc.bounds.maxZ) / 2;

  const bld = await buildBuildings(vc.buildings, ground, cx, cz, opts.quality, slicer, opts.deckAt, regionOf(vc));
  for (const m of bld.meshes) group.add(m);
  group.add(bld.casters.group);
  if (slicer.due()) await slicer.yield('building-meshes');

  const tr = await buildTrees(vc, ground, opts, slicer);
  if (tr.lod) group.add(tr.lod.group);
  slicer.finish('tree-meshes');

  const lod = tr.lod;
  const casters = bld.casters;
  const updatable: LodUpdatable = {
    updateLod(cam, sx, sz, sr, d) {
      lod?.update(cam, d);
      casters.update(sx, sz, sr);
    },
  };
  registerLod(updatable);

  let disposed = false;
  return {
    group,
    prisms: bld.prisms,
    cylinders: tr.cylinders,
    stats: {
      buildings: bld.stats,
      trees: tr.stats,
      busyMs: slicer.busy,
      wallMs: performance.now() - t0,
      slices: slicer.slices,
      maxSliceMs: slicer.maxSlice,
      maxSliceStep: slicer.maxLabel,
    },
    lodInfo() {
      return { treeTriangles: lod ? lod.submittedTriangles() : 0, shadowBuildingTriangles: casters.triangles };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unregisterLod(updatable);
      // geometries are per chunk; materials / tree base geometries are shared
      casters.dispose();
      for (const m of bld.meshes) m.geometry.dispose();
      lod?.dispose();
      group.clear();
    },
  };
}

/** Free resources shared by all chunks (materials, textures, tree geometry). Call once at shutdown. */
export function disposeSceneryShared(): void {
  disposeBuildingMaterials();
  disposeBuildingTextures();
  disposeTreeShared();
  disposeTreeLodShared();
  disposeWaterShared();
}

/*
 * Integration notes
 * - Meshes are positioned at the chunk centre (mesh.position) with local
 *   vertices for float precision; matrixAutoUpdate is off, the group itself is
 *   identity and may be moved freely (floating origin).
 * - Materials read SKY_UNIFORMS (environment/skyState.ts): water colours/sun
 *   and window lights at night follow the Environment automatically.
 * - LOD: Environment.update() calls updateScenery(camera, shadow box) every
 *   frame, which swaps tree LOD buffers per cell and limits building shadow
 *   casters to the shadow box. Without an Environment, call updateScenery().
 * - Building shadows come from proxy meshes on SHADOW_CASTER_LAYER (only the
 *   sun's shadow camera has that layer enabled).
 */

/** building style of the tile's part of the world (from the tile's centre) */
function regionOf(vc: VectorChunk): ReturnType<typeof buildingRegion> {
  const n = 2 ** vc.z;
  const lon = ((vc.tx + 0.5) / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (vc.ty + 0.5)) / n))) * 180) / Math.PI;
  return buildingRegion(lat, lon);
}
