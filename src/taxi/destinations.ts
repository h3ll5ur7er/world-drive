/**
 * Destination choice per job type. Near destinations are snapped to a real road at once; far ones (outside the
 * streamed map, ~2 km) are a lat/lon the sat-nav routes to, finalised to a stopping place when the taxi gets close.
 */
import type { GeoFrame } from '../core/geo';
import type { RoadSpawn } from '../world/roads';
import { geoDistance, JOB_RANGE, type JobType } from './career';
import type { VisitedPlace } from './types';

export interface DestEnv {
  frame: GeoFrame;
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  placeNameAt(x: number, z: number): string;
  units: 'kmh' | 'mph';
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

/**
 * Airport hook: the airports round will return a real terminal kerb here. Until then null, and airport jobs are
 * long premium rides to a far destination.
 */
export function pickAirportDestination(_env: DestEnv, _fromX: number, _fromZ: number, _rng: () => number): Destination | null {
  return null;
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
