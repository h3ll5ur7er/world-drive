/**
 * Pedestrians walking along pavements and footpaths and crossing roads.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type * as THREE from 'three';
import type { Density, GroundSampler, Quality, VehicleTelemetry } from '../core/types';
import type { ActorRegistry } from '../sim/actors';
import type { WorldGraph } from '../world/graph';

export interface PedestrianContext {
  scene: THREE.Scene;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  graph: WorldGraph;
  ground: GroundSampler;
  /** shared registry: add your pedestrians, read the player and AI cars from it */
  actors: ActorRegistry;
  quality: Quality;
  density: Density;
  leftHandTraffic: boolean;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

export class Pedestrians {
  constructor(_ctx: PedestrianContext) {}
  get count(): number {
    return 0;
  }
  setDensity(_d: Density): void {}
  setNight(_on: boolean): void {}
  /** Per rendered frame while driving (not called while paused). */
  update(_tel: VehicleTelemetry, _dt: number, _camera: THREE.Camera): void {}
  clear(): void {}
  dispose(): void {}
}
