/**
 * Shared contracts of the flying part (owned by the integrator): the aircraft
 * simulation (src/flight), the flight flow in the game loop and the UI code
 * against these.
 */
import type * as THREE from 'three';

/** Live aircraft state, updated in place every frame by the aircraft. */
export interface FlightTelemetry {
  /** aircraft reference point (centre of gravity), world coordinates (+X east, +Y up = metres above sea level, +Z south) */
  position: THREE.Vector3;
  /** attitude: local -Z = nose, +X = right wing, +Y = up */
  quaternion: THREE.Quaternion;
  /** world velocity, m/s */
  velocity: THREE.Vector3;
  /** speed through the air along the flight path, m/s */
  airspeed: number;
  groundSpeed: number;
  /** metres above sea level / above the ground directly below */
  altitude: number;
  agl: number;
  /** climb rate, m/s */
  verticalSpeed: number;
  /** compass heading of the nose, radians (0 = north, +π/2 = east) */
  heading: number;
  /** nose-up pitch and right-wing-down roll, radians */
  pitch: number;
  roll: number;
  /** angle of attack, radians; load factor in g */
  aoa: number;
  g: number;
  /** 0..1 */
  throttle: number;
  flaps: number;
  gearDown: boolean;
  wheelBrakes: number;
  onGround: boolean;
  /** stall warning active */
  stall: boolean;
  engineRunning: boolean;
  /** hit the ground / an obstacle too hard: the flight is over until reset */
  crashed: boolean;
  /** vertical speed (m/s, positive down) of the most recent touchdown, 0 if none yet since take-off */
  touchdownRate: number;
}

/** Where the flight is going and how the approach looks (filled by the flight flow, shown by the UI). */
export interface FlightGuide {
  /** destination airport code and name ('' if none) */
  iata: string;
  name: string;
  /** great-circle distance to go, km */
  distanceKm: number;
  /** bearing to the destination (or to the runway threshold when close), compass degrees */
  bearingDeg: number;
  /** runway in use, e.g. '14' ('' if none yet) */
  runway: string;
  /** runway heading, compass degrees */
  runwayHeadingDeg: number;
  /** distance to the threshold along the approach, m (0 if not on approach) */
  thresholdDistance: number;
  /** lateral offset from the extended centreline, m (+ = aircraft right of it) */
  lateralDeviation: number;
  /** height above a 3° glide path, m (+ = too high); 0 if not on approach */
  glideDeviation: number;
  /** one-line instruction, e.g. 'Climb to 1 500 m, then press J to cruise' */
  message: string;
}

/** Everything the flight HUD shows. */
export interface FlightHudState {
  tel: FlightTelemetry;
  guide: FlightGuide;
  /** aircraft-specific numbers for the instruments */
  stallSpeed: number;
  rotateSpeed: number;
  maxSpeed: number;
  /** 'parked' | 'taxi' | 'takeoff' | 'climb' | 'cruise' | 'descent' | 'approach' | 'landed' | 'crashed' */
  phase: string;
  /** landing score 0..100 after touchdown and roll-out, -1 otherwise */
  landingScore: number;
}

/** Implemented by the UI. */
export interface FlightUi {
  /** flight instruments; null hides them */
  setFlight(state: FlightHudState | null): void;
  /** modal flight planner: choose a destination airport (search by city / code, list with distance); onPick(null) = cancelled */
  showFlightPlanner(from: { lat: number; lon: number; iata: string }, onPick: (iata: string | null) => void): void;
  /** full-screen en-route view while cruising: world map with the route and the aircraft moving along it; progress 0..1; null hides it */
  setCruise(state: { fromName: string; toName: string; fromLat: number; fromLon: number; toLat: number; toLon: number; progress: number; etaText: string } | null): void;
}
