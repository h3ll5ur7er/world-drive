/**
 * The aircraft: flight model, visuals, pilot input and camera.
 */
import type * as THREE from 'three';
import type { GroundSampler } from '../core/types';
import type { FlightTelemetry } from './types';

export * from './types';
export * from './airports';

export interface AircraftContext {
  scene: THREE.Scene;
  ground: GroundSampler;
  /** the game camera: the aircraft steers it while piloted */
  camera: THREE.PerspectiveCamera;
  /** element the pilot's touch controls may be added to */
  overlay: HTMLElement;
}

export class Aircraft {
  readonly telemetry: FlightTelemetry;
  /** the visible aircraft (already added to the scene by the constructor) */
  readonly group: THREE.Group;
  /** instrument reference speeds, m/s */
  readonly stallSpeed = 30;
  readonly rotateSpeed = 40;
  readonly maxSpeed = 140;

  constructor(_ctx: AircraftContext) {
    this.telemetry = null as unknown as FlightTelemetry;
    this.group = null as unknown as THREE.Group;
  }

  /** Park on the ground at (x,z), nose towards `heading` (compass radians); `y` = level to stand on. Engines off, brakes set. */
  placeOnGround(_x: number, _z: number, _heading: number, _y?: number): void {}
  /** Put the aircraft in the air, trimmed for level flight at `airspeed` (after a world re-centre, or on an approach). */
  placeInAir(_x: number, _y: number, _z: number, _heading: number, _airspeed: number): void {}
  /** The pilot takes / leaves the controls: when piloted the aircraft reads its own input devices and owns the camera. */
  setPiloted(_on: boolean): void {}
  get piloted(): boolean {
    return false;
  }
  /** Per rendered frame while not paused: physics, visuals, and (when piloted) input + camera. */
  update(_dt: number): void {}
  /** World position where the pilot stands to board (beside the door). */
  doorPosition(out: THREE.Vector3): THREE.Vector3 {
    return out;
  }
  dispose(): void {}
}
