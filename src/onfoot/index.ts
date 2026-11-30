/**
 * On-foot mode: the driver gets out of the car and walks around.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type * as THREE from 'three';
import type { DriveInput, GroundSampler } from '../core/types';

export interface WalkerContext {
  scene: THREE.Scene;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  ground: GroundSampler;
  /** the game camera: the walker steers it (third person) while active */
  camera: THREE.PerspectiveCamera;
}

export class Walker {
  /** feet position (world) */
  readonly position: THREE.Vector3;
  /** compass heading in radians: 0 = north (-Z), +π/2 = east */
  heading = 0;
  /** horizontal speed, m/s */
  speed = 0;

  constructor(_ctx: WalkerContext, position: THREE.Vector3) {
    this.position = position;
  }

  /** true while the driver is walking (avatar visible, camera following) */
  get active(): boolean {
    return false;
  }
  /** Start walking at (x,z) facing `heading`; `y` = level to stand on (e.g. the road the car is on). */
  enter(_x: number, _z: number, _heading: number, _y: number): void {}
  /** Stop walking (got into a vehicle): hide the avatar, release the camera. */
  leave(): void {}
  /** Per rendered frame while active: movement, collisions, animation, camera. */
  update(_input: DriveInput, _dt: number): void {}
  dispose(): void {}
}
