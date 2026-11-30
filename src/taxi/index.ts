/**
 * Taxi career: fares, meter, passenger moods, rating and progression.
 */
import type { GeoFrame } from '../core/geo';
import type { Settings, VehicleTelemetry } from '../core/types';
import type { NavPlace } from '../nav';
import type { PlayerRuleState } from '../signs';
import type { RoadSpawn } from '../world/roads';
import type { CareerProfile, ExamResult, FareApi, TaxiHudState } from './types';

export * from './types';

export interface TaxiContext {
  frame: GeoFrame;
  /** passengers on the street */
  fares: FareApi;
  /** nearest drivable road point (lane position + heading); used to pick destinations and stopping places */
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  /** name of the town / quarter at a position ('' if unknown) */
  placeNameAt(x: number, z: number): string;
  /** sat-nav: route to a destination (null cancels) */
  navigate(place: NavPlace | null): void;
  /** the player's rule infringements as counted by the signs module */
  rules: PlayerRuleState;
  settings(): Settings;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

export class TaxiGame {
  /** HUD state, updated in place */
  readonly hud: TaxiHudState = {
    phase: 'off',
    rating: 0,
    rank: '',
    rankProgress: 0,
    cash: 0,
    currency: '',
    fare: 0,
    tripDistance: 0,
    tripTime: 0,
    passenger: null,
    destination: '',
    distanceToGo: 0,
    banner: '',
    receipt: null,
  };

  constructor(_ctx: TaxiContext) {}

  /** persistent career (also the fast-travel list) */
  get profile(): CareerProfile {
    return { version: 1, licensed: false, examScore: -1, rating: 0, ratedTrips: 0, cash: 0, trips: 0, distanceKm: 0, visited: [] };
  }
  /** The exam was taken (or skipped: pass null): grants the licence and sets the initial rating. */
  setExamResult(_result: ExamResult | null): void {}
  /** Per rendered frame while not paused. `onFoot`: the driver is out of the car (meter keeps running, no pickups). */
  update(_tel: VehicleTelemetry, _dt: number, _onFoot: boolean): void {}
  /** The player teleported / the world was reloaded: drop the current job without penalty. */
  reset(): void {}
  dispose(): void {}
}
