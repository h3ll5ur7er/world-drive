/**
 * Per-frame level-of-detail state shared by all scenery chunks: the camera
 * position as a shader uniform, LOD distances by quality, and a registry of
 * live chunks that `updateScenery()` walks once per frame.
 *
 * `Environment.update()` calls `updateScenery()` automatically (it knows the
 * camera and the shadow box), so the game does not need to wire anything.
 */
import * as THREE from 'three';
import type { Quality } from '../../core/types';

/** Layer used only by the shadow camera: building shadow-caster proxies live here. */
export const SHADOW_CASTER_LAYER = 30;

export interface LodDistances {
  /** full mesh up to here (m) */
  near: number;
  /** low-poly up to here; impostors beyond */
  mid: number;
  /** impostors fade out (shrink) between fadeStart and far; nothing beyond */
  fadeStart: number;
  far: number;
  /** near trees cast shadows */
  treeShadows: boolean;
}

export const LOD: Record<Quality, LodDistances> = {
  low: { near: 45, mid: 160, fadeStart: 290, far: 350, treeShadows: false },
  medium: { near: 70, mid: 220, fadeStart: 500, far: 600, treeShadows: true },
  high: { near: 90, mid: 260, fadeStart: 760, far: 900, treeShadows: true },
};

/** Shared uniforms (by reference) for every tree material. */
export const TREE_UNIFORMS = {
  /** world camera position; starts far away so nothing draws before the first update */
  uTreeCam: { value: new THREE.Vector3(0, 1e7, 0) },
  /** near, mid, far, fadeStart */
  uTreeLod: { value: new THREE.Vector4(70, 220, 600, 500) },
};

export interface LodUpdatable {
  /** camera world position; shadow box centre + radius (horizontal) */
  updateLod(cam: THREE.Vector3, shadowX: number, shadowZ: number, shadowR: number, q: LodDistances): void;
}

const live = new Set<LodUpdatable>();
let quality: Quality = 'medium';

export function registerLod(o: LodUpdatable): void {
  live.add(o);
}
export function unregisterLod(o: LodUpdatable): void {
  live.delete(o);
}
export function liveLodCount(): number {
  return live.size;
}

/** Set the LOD distances / tree shadows (called by Environment.setQuality and its constructor). */
export function setSceneryQuality(q: Quality): void {
  quality = q;
  const d = LOD[q];
  TREE_UNIFORMS.uTreeLod.value.set(d.near, d.mid, d.far, d.fadeStart);
}
export function getSceneryQuality(): Quality {
  return quality;
}

/**
 * Per frame, before rendering: swaps tree LOD buffers per spatial cell and
 * restricts building shadow casters to the shadow box. Cheap: work happens
 * only when the camera moved a few metres.
 */
export function updateScenery(cam: THREE.Vector3, shadowX = cam.x, shadowZ = cam.z, shadowR = 100): void {
  TREE_UNIFORMS.uTreeCam.value.copy(cam);
  const d = LOD[quality];
  for (const o of live) o.updateLod(cam, shadowX, shadowZ, shadowR, d);
}
