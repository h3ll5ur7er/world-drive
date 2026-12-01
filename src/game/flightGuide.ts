/**
 * Pure helpers for the flying part of the game: which runway to use, how the
 * approach looks, how a landing is scored, how long the fast-forwarded cruise
 * takes. No scene or DOM access.
 */
import type { GeoFrame } from '../core/geo';
import { bearingDeg, distanceKm, type Airport, type Runway } from '../flight/airports';
import type { FlightGuide } from '../flight/types';

const RAD = Math.PI / 180;

/** One end of a runway in world coordinates. */
export interface RunwayApproach {
  ident: string;
  /** threshold (touchdown end) and the far end */
  x: number;
  z: number;
  endX: number;
  endZ: number;
  /** compass radians of the landing direction */
  heading: number;
  length: number;
  width: number;
}

/** Both ends of a runway in the local frame. */
export function runwayEnds(rw: Runway, frame: GeoFrame): [RunwayApproach, RunwayApproach] {
  const a = frame.toLocal(rw.leLat, rw.leLon);
  const b = frame.toLocal(rw.heLat, rw.heLon);
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  const hAB = Math.atan2(dx, -dz);
  const norm = (h: number) => ((h % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  return [
    { ident: rw.leIdent, x: a.x, z: a.z, endX: b.x, endZ: b.z, heading: norm(hAB), length: len, width: rw.width },
    { ident: rw.heIdent, x: b.x, z: b.z, endX: a.x, endZ: a.z, heading: norm(hAB + Math.PI), length: len, width: rw.width },
  ];
}

/** Smallest absolute difference between two compass angles (radians). */
export function angleDiff(a: number, b: number): number {
  return Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
}

/**
 * The runway end to land on: the longest runway, at the end that needs the least turning from the
 * direction the aircraft arrives from (`fromHeading` = compass radians of the aircraft's course to the airport).
 */
export function pickRunway(airport: Airport, frame: GeoFrame, fromHeading: number): RunwayApproach {
  const [le, he] = runwayEnds(airport.runways[0], frame);
  return angleDiff(le.heading, fromHeading) <= angleDiff(he.heading, fromHeading) ? le : he;
}

const GLIDE = Math.tan(3 * RAD);

/**
 * Fill the approach part of the guide for an aircraft at (x, y, z).
 * `thresholdY` = runway elevation at the threshold.
 */
export function approachGuide(g: FlightGuide, rw: RunwayApproach, x: number, y: number, z: number, thresholdY: number): void {
  const fx = Math.sin(rw.heading);
  const fz = -Math.cos(rw.heading);
  const rx = x - rw.x;
  const rz = z - rw.z;
  // distance before the threshold along the approach (positive while still approaching)
  const along = -(rx * fx + rz * fz);
  // right of the extended centreline when looking in the landing direction: right = (cos h, sin h)
  const lateral = rx * Math.cos(rw.heading) + rz * Math.sin(rw.heading);
  g.runway = rw.ident;
  g.runwayHeadingDeg = (rw.heading / RAD + 360) % 360;
  g.thresholdDistance = along > 0 ? along : 0;
  g.lateralDeviation = lateral;
  // aim 300 m past the threshold; glide path height at this distance
  g.glideDeviation = along > -300 ? y - (thresholdY + Math.max(0, along + 300) * GLIDE) : 0;
}

export interface LandingInput {
  /** vertical speed at touchdown, m/s (positive = sinking) */
  touchdownRate: number;
  /** where the aircraft came to rest relative to the runway: distance from the centreline (m) and along it from the threshold (m) */
  lateral: number;
  along: number;
  runwayLength: number;
  runwayWidth: number;
  crashed: boolean;
}

/** 0..100: how good the landing was. */
export function landingScore(i: LandingInput): number {
  if (i.crashed) return 0;
  // touchdown: ≤ 1 m/s is perfect, 5 m/s is the worst survivable
  const rate = Math.max(0, Math.min(1, 1 - (i.touchdownRate - 1) / 4));
  const half = i.runwayWidth / 2;
  const onRunway = Math.abs(i.lateral) <= half + 2 && i.along >= -30 && i.along <= i.runwayLength + 30;
  const centre = onRunway ? Math.max(0, 1 - Math.abs(i.lateral) / half) : 0;
  const used = onRunway ? Math.max(0, Math.min(1, 1.25 - i.along / i.runwayLength)) : 0;
  const score = 55 * rate + 25 * centre + 20 * used;
  return Math.round(onRunway ? score : Math.min(40, score));
}

/** Real seconds the fast-forwarded cruise takes for a flight of `km`. */
export function cruiseSeconds(km: number): number {
  return Math.max(6, Math.min(22, 6 + km / 600));
}

/** Text like '1 h 25 min' for a flight of `km` at `speed` m/s. */
export function flightTimeText(km: number, speed: number): string {
  const min = Math.max(1, Math.round((km * 1000) / Math.max(30, speed) / 60));
  return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min` : `${min} min`;
}

/** Fill the destination part of the guide from positions in degrees. */
export function destinationGuide(g: FlightGuide, lat: number, lon: number, dest: Airport | null): void {
  if (!dest) {
    g.iata = '';
    g.name = '';
    g.distanceKm = 0;
    return;
  }
  g.iata = dest.iata;
  g.name = dest.name;
  g.distanceKm = distanceKm(lat, lon, dest.lat, dest.lon);
  g.bearingDeg = bearingDeg(lat, lon, dest.lat, dest.lon);
}

export function emptyGuide(): FlightGuide {
  return {
    iata: '',
    name: '',
    distanceKm: 0,
    bearingDeg: 0,
    runway: '',
    runwayHeadingDeg: 0,
    thresholdDistance: 0,
    lateralDeviation: 0,
    glideDeviation: 0,
    message: '',
  };
}
