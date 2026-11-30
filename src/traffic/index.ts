/**
 * AI traffic: cars that drive along the road graph around the player.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type * as THREE from 'three';
import type { Density, GroundSampler, Quality, VehicleTelemetry } from '../core/types';
import type { ActorRegistry } from '../sim/actors';
import type { WorldGraph } from '../world/graph';

export interface TrafficContext {
  scene: THREE.Scene;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  graph: WorldGraph;
  ground: GroundSampler;
  /** shared registry: add your cars, read the player and pedestrians from it */
  actors: ActorRegistry;
  quality: Quality;
  density: Density;
  /** traffic drives on the left here */
  leftHandTraffic: boolean;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

export class Traffic {
  constructor(_ctx: TrafficContext) {}
  /** number of AI cars currently alive */
  get count(): number {
    return 0;
  }
  setDensity(_d: Density): void {}
  /** headlights / tail lights on */
  setNight(_on: boolean): void {}
  /** Per rendered frame while driving (not called while paused). */
  update(_tel: VehicleTelemetry, _dt: number, _camera: THREE.Camera): void {}
  /** Remove every car (e.g. after a teleport). */
  clear(): void {}
  dispose(): void {}
}
