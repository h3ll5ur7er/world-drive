/**
 * Navigation: route to a destination with turn-by-turn guidance.
 */
import type * as THREE from 'three';
import type { GeoFrame } from '../core/geo';
import type { GroundSampler, Settings, VehicleTelemetry } from '../core/types';

export interface NavPlace {
  lat: number;
  lon: number;
  name: string;
}

/** What the HUD needs to show guidance. */
export interface NavGuidance {
  /** OSRM-style manoeuvre of the next instruction: 'turn' | 'roundabout' | 'arrive' | 'depart' | 'merge' | 'fork' | 'continue' | … */
  maneuver: string;
  /** 'left' | 'right' | 'slight left' | 'sharp right' | 'straight' | 'uturn' | '' */
  modifier: string;
  /** roundabout exit number (0 if not a roundabout) */
  exit: number;
  /** metres to the next manoeuvre */
  distance: number;
  /** street to turn into ('' if unnamed) */
  street: string;
  /** full instruction text, e.g. "Turn left onto Seestrasse" */
  text: string;
  /** metres / seconds to the destination */
  remainingDistance: number;
  remainingTime: number;
  destination: string;
  /** off the route, a new one is being fetched */
  rerouting: boolean;
}

/** Implemented by the UI: route overlay on the maps + guidance panel in the HUD. */
export interface NavUi {
  /** route polyline (null = none) for the minimap / big map, plus the destination marker */
  setRoute(route: { lat: number; lon: number }[] | null, destination: NavPlace | null): void;
  /** current guidance (null = not navigating); called when something changed, at most a few times per second */
  setGuidance(g: NavGuidance | null): void;
}

export interface NavContext {
  frame: GeoFrame;
  ui: NavUi;
  scene: THREE.Scene;
  ground: GroundSampler;
  /** current settings (units, voiceGuidance, …) */
  settings(): Settings;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

export class Navigator {
  constructor(_ctx: NavContext) {}
  /** true while a route is being followed */
  get active(): boolean {
    return false;
  }
  /** Route from the car's current position to `place` (null cancels). Resolves false if no route was found. */
  async setDestination(_place: NavPlace | null, _tel: VehicleTelemetry): Promise<boolean> {
    return false;
  }
  /** Per rendered frame while driving. */
  update(_tel: VehicleTelemetry, _dt: number): void {}
  dispose(): void {}
}
