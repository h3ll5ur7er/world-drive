/**
 * Scenery module public API: buildings, trees (buildScenery) and water
 * (buildWater). See the integration notes at the bottom of this file.
 */
import * as THREE from 'three';
import type { CylinderCollider, GroundSampler, PrismCollider, Quality, VectorChunk } from '../../../../src/core/types';
import { buildBuildings, disposeBuildingMaterials, BUILDING_UNIFORMS, type BuildingStats } from './buildings';
import { disposeBuildingTextures } from './textures';
import { buildTrees, disposeTreeShared, type TreeStats } from './trees';
import { Slicer } from './util';
import { disposeWaterShared } from './water';

export { buildWater, type WaterChunk, type WaterStats } from './water';
export { BUILDING_UNIFORMS };

export interface SceneryChunk {
  readonly group: THREE.Group;
  /** one per building (outer ring, y0 = lowest ground under it − 1 (or the underside of a raised part), y1 = roof top) */
  readonly prisms: PrismCollider[];
  /** tree trunks within ~12 m of a road, nearest first, ≤ 1500 */
  readonly cylinders: CylinderCollider[];
  /** build diagnostics */
  readonly stats: SceneryStats;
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

  const bld = await buildBuildings(vc.buildings, ground, cx, cz, opts.quality, slicer);
  for (const m of bld.meshes) group.add(m);
  if (slicer.due()) await slicer.yield('building-meshes');

  const tr = await buildTrees(vc, ground, opts, slicer);
  for (const m of tr.meshes) group.add(m);
  slicer.finish('tree-meshes');

  const meshes: THREE.Mesh[] = [...bld.meshes, ...tr.meshes];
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
    dispose() {
      // geometries are per chunk; materials / tree geometries are shared
      for (const m of meshes) {
        if (m instanceof THREE.InstancedMesh) m.dispose();
        else m.geometry.dispose();
      }
      group.clear();
    },
  };
}

/** Free resources shared by all chunks (materials, textures, tree geometry). Call once at shutdown. */
export function disposeSceneryShared(): void {
  disposeBuildingMaterials();
  disposeBuildingTextures();
  disposeTreeShared();
  disposeWaterShared();
}

/*
 * Integration notes
 * - Meshes are positioned at the chunk centre (mesh.position) with local
 *   vertices for float precision; matrixAutoUpdate is off, the group itself is
 *   identity and may be moved freely (floating origin).
 * - Materials read SKY_UNIFORMS (environment/skyState.ts): water colours/sun
 *   and window lights at night follow the Environment automatically.
 * - InstancedMesh.dispose() only frees instance buffers; the shared tree
 *   geometry is freed by disposeSceneryShared().
 */
