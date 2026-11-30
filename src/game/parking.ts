/**
 * Parking practice: sets up a parking exercise on the street the player is
 * on and scores the attempt.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type * as THREE from 'three';
import type { CarSpec, GroundHit, VehicleTelemetry } from '../core/types';
import type { RoadSpawn } from '../world/roads';

/** What the exercise needs from the game. */
export interface ParkingContext {
  scene: THREE.Scene;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  spec: CarSpec;
  /** ground queries (see GroundSampler) */
  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean;
  /** nearest drivable road point (right-hand lane position, compass heading of travel) */
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  /** true = traffic drives on the left here (park on the left kerb) */
  leftHandTraffic: boolean;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

export class ParkingPractice {
  constructor(_ctx: ParkingContext) {}
  /** true while an exercise is set up */
  get active(): boolean {
    return false;
  }
  /** Set up a new exercise near the car (or the next variant if one is active). Returns false if no suitable spot was found. */
  start(_tel: VehicleTelemetry): boolean {
    return false;
  }
  /** Remove the exercise. */
  stop(): void {}
  /** Per rendered frame while driving. */
  update(_tel: VehicleTelemetry, _dt: number): void {}
  /** One-line instruction / status for the HUD hint line ('' if none). */
  get hint(): string {
    return '';
  }
  dispose(): void {}
}
