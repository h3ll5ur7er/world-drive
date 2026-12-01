/**
 * Destination choice per job type. Near destinations are snapped to a real road at once; far ones (outside the
 * streamed map, ~2 km) are a lat/lon the sat-nav routes to, finalised to a stopping place when the taxi gets close.
 */
import type { GeoFrame } from '../core/geo';
import { airportsNear } from '../flight/airports';
import type { RoadSpawn } from '../world/roads';
import { geoDistance, JOB_RANGE, type JobType } from './career';
import { airportLabel } from './charter';
import type { Airfield, VisitedPlace } from './types';

export interface DestEnv {
  frame: GeoFrame;
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  placeNameAt(x: number, z: number): string;
  units: 'kmh' | 'mph';
  /** the airport whose aircraft stand the game knows (the nearest one), if any */
  airfield?: Airfield | null;
}

export interface Destination {
  job: JobType;
  /** stopping point (world metres) */
  x: number;
  z: number;
  lat: number;
  lon: number;
  /** shown to the player, e.g. 'Seestrasse, Thun' or 'Spiez' */
  name: string;
  /** snapped to a real kerb-side stopping place */
  finalised: boolean;
  /** the name is a made-up description ('12 km north of Thun'): rename when finalised */
  generic: boolean;
  /** an airport run (premium) */
  airport: boolean;
  /** straight-line distance from the pickup, metres */
  distance: number;
  /** arrival radius (m) overriding the default (kerb / raw point) radii: off-street stopping points (apron) */
  arriveRadius?: number;
  /** IATA code when the destination is an airport */
  iata?: string;
  /**
   * off-street point (airport reference point): when finalised it is snapped to the nearest drivable road of any
   * kind (service roads, car parks) instead of a street kerb, and keeps its name
   */
  offStreet?: boolean;
}

/** Within this straight-line distance a destination is searched on the streamed roads first. */
export const NEAR_SEARCH = 4500;
/** Chance an intercity job goes to a known (visited) town in range. */
const VISITED_CHANCE = 0.6;

const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'] as const;
export function compassWord(dx: number, dz: number): string {
  const h = Math.atan2(dx, -dz); // 0 = north, +π/2 = east
  const i = Math.round(h / (Math.PI / 4));
  return COMPASS[((i % 8) + 8) % 8];
}

export function formatDistance(m: number, units: 'kmh' | 'mph'): string {
  if (units === 'mph') {
    const mi = m / 1609.344;
    if (mi < 0.1) return `${Math.round(m * 3.28084 / 10) * 10} ft`;
    return mi < 10 ? `${mi.toFixed(1)} mi` : `${Math.round(mi)} mi`;
  }
  if (m < 1000) return `${Math.max(0, Math.round(m / 10) * 10)} m`;
  return m < 10000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`;
}

/** Display name of a road point: 'Street, Place' / 'Street' / 'Place' / ''. */
export function roadPlaceName(road: RoadSpawn | null, place: string): string {
  const street = road?.name?.trim() ?? '';
  if (street && place && street !== place) return `${street}, ${place}`;
  return street || place;
}

/** Airport runs: airports from this distance (m) on count (the job band's upper bound applies). */
export const AIRPORT_MIN_DIST = 6000;
/** Stop within this distance (m) of the aircraft stand / airport point to arrive. */
export const AIRPORT_ARRIVE_RADIUS = 60;

/**
 * Airport run to a real airport within the airport job's band (lower bound widened to AIRPORT_MIN_DIST), or null if
 * none lies in range. The stopping point is the player's aircraft stand when the game knows it for that airport
 * (fixed, off-street: never snapped to a kerb), otherwise the airport reference point (finalised to the nearest
 * drivable road of any kind when the taxi gets close).
 */
export function pickAirportDestination(env: DestEnv, fromX: number, fromZ: number, rng: () => number): Destination | null {
  const b = JOB_RANGE.airport[1];
  const a = Math.min(AIRPORT_MIN_DIST, JOB_RANGE.airport[0]);
  const from = env.frame.toLatLon(fromX, fromZ);
  const near = airportsNear(from.lat, from.lon, b / 1000).filter((n) => n.km * 1000 >= a);
  if (!near.length) return null;
  // big airports are busier: weight them up
  let total = 0;
  for (const n of near) total += n.airport.large ? 3 : 1;
  let r = rng() * total;
  let pick = near[near.length - 1].airport;
  for (const n of near) {
    r -= n.airport.large ? 3 : 1;
    if (r < 0) {
      pick = n.airport;
      break;
    }
  }
  const name = airportLabel(pick);
  const af = env.airfield;
  if (af && af.iata.toUpperCase() === pick.iata) {
    const ll = env.frame.toLatLon(af.x, af.z);
    return {
      job: 'airport', x: af.x, z: af.z, lat: ll.lat, lon: ll.lon, name, finalised: true, generic: false, airport: true,
      distance: Math.hypot(af.x - fromX, af.z - fromZ), arriveRadius: AIRPORT_ARRIVE_RADIUS, iata: pick.iata,
    };
  }
  const p = env.frame.toLocal(pick.lat, pick.lon);
  return {
    job: 'airport', x: p.x, z: p.z, lat: pick.lat, lon: pick.lon, name, finalised: false, generic: false, airport: true,
    distance: Math.hypot(p.x - fromX, p.z - fromZ), arriveRadius: AIRPORT_ARRIVE_RADIUS, iata: pick.iata, offStreet: true,
  };
}

export function pickDestination(
  env: DestEnv,
  job: JobType,
  fromX: number,
  fromZ: number,
  rng: () => number,
  visited: readonly VisitedPlace[] = [],
): Destination {
  if (job === 'airport') {
    const a = pickAirportDestination(env, fromX, fromZ, rng);
    if (a) return a;
  }
  const [a, b] = JOB_RANGE[job];
  const airport = job === 'airport';
  const from = env.frame.toLatLon(fromX, fromZ);
  const fromPlace = env.placeNameAt(fromX, fromZ);

  // 1) far jobs: a town the driver already knows, if one lies in range (and is not where we are)
  if ((job === 'intercity' || airport) && visited.length && rng() < VISITED_CHANCE) {
    const cands: VisitedPlace[] = [];
    for (const v of visited) {
      const d = geoDistance(from.lat, from.lon, v.lat, v.lon);
      if (d >= a && d <= b && v.name !== fromPlace) cands.push(v);
    }
    if (cands.length) {
      const v = cands[Math.floor(rng() * cands.length) % cands.length];
      const p = env.frame.toLocal(v.lat, v.lon);
      return { job, x: p.x, z: p.z, lat: v.lat, lon: v.lon, name: v.name, finalised: false, generic: false, airport, distance: Math.hypot(p.x - fromX, p.z - fromZ) };
    }
  }

  // 2) a real road in the streamed map
  let angle = 0;
  let dist = 0;
  if (a <= NEAR_SEARCH) {
    for (let k = 0; k < 12; k++) {
      angle = rng() * Math.PI * 2;
      dist = a + rng() * (Math.min(b, NEAR_SEARCH) - a);
      const px = fromX + Math.sin(angle) * dist;
      const pz = fromZ - Math.cos(angle) * dist;
      const road = env.nearestRoad(px, pz, 150, true);
      if (!road) continue;
      const d = Math.hypot(road.x - fromX, road.z - fromZ);
      if (d < a * 0.8 || d > b * 1.15) continue;
      const place = env.placeNameAt(road.x, road.z);
      let name = roadPlaceName(road, job === 'local' && place === fromPlace ? '' : place);
      let generic = false;
      if (!name) {
        name = `${formatDistance(d, env.units)} ${compassWord(road.x - fromX, road.z - fromZ)}`;
        generic = true;
      }
      const ll = env.frame.toLatLon(road.x, road.z);
      return { job, x: road.x, z: road.z, lat: ll.lat, lon: ll.lon, name, finalised: true, generic, airport, distance: d };
    }
  }

  // 3) a point at distance, outside the streamed map: trust the sat-nav, finalise when close
  angle = rng() * Math.PI * 2;
  dist = a + rng() * (b - a);
  const x = fromX + Math.sin(angle) * dist;
  const z = fromZ - Math.cos(angle) * dist;
  const ll = env.frame.toLatLon(x, z);
  const known = env.placeNameAt(x, z);
  const name = known || `${formatDistance(dist, env.units)} ${compassWord(x - fromX, z - fromZ)}${fromPlace ? ` of ${fromPlace}` : ''}`;
  return { job, x, z, lat: ll.lat, lon: ll.lon, name, finalised: false, generic: !known, airport, distance: dist };
}
