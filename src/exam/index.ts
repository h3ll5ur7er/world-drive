/**
 * The driving exam: a guided test drive around the starting area whose result
 * becomes the driver's initial taxi rating.
 */
import type { Settings, VehicleTelemetry } from '../core/types';
import type { ParkingPractice } from '../game/parking';
import type { NavGuidance, NavPlace } from '../nav';
import type { PlayerRuleState } from '../signs';
import type { ExamHudState, ExamResult } from '../taxi/types';
import type { WorldGraph } from '../world/graph';
import type { RoadSpawn } from '../world/roads';

export interface ExamContext {
  graph: WorldGraph;
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  /** world → lat/lon (for sat-nav destinations) */
  toLatLon(x: number, z: number): { lat: number; lon: number };
  /** sat-nav: route to a destination (null cancels); guidance() is the live instruction or null */
  navigate(place: NavPlace | null): void;
  guidance(): Readonly<NavGuidance> | null;
  /** the player's rule infringements as counted by the signs module */
  rules: PlayerRuleState;
  /** parking exercises (parallel / bay) */
  parking: ParkingPractice;
  settings(): Settings;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

export class DrivingExam {
  /** HUD state, updated in place */
  readonly hud: ExamHudState = { active: false, task: '', remark: '', progress: 0, faults: 0 };

  constructor(_ctx: ExamContext) {}

  get active(): boolean {
    return false;
  }
  /** Begin the test at the car's current position. Returns false if no suitable route exists here. */
  start(_tel: VehicleTelemetry): boolean {
    return false;
  }
  /** Per rendered frame while not paused. Returns the result on the frame the exam ends, else null. */
  update(_tel: VehicleTelemetry, _dt: number): ExamResult | null {
    return null;
  }
  /** Abort without a result. */
  cancel(): void {}
  dispose(): void {}
}
