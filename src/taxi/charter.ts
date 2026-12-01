/**
 * Charter passengers ("fares who fly"): destination airport choice, air fare, display helpers and the landing's
 * effect on the passenger's mood. Pure functions (no DOM / Three.js) so they are unit-testable.
 */
import { allAirports, distanceKm, type Airport } from '../flight/airports';
import type { TraitSpec } from './passenger';
import type { Airfield, CharterTrip } from './types';

/** Tuning of charter fares. */
export const CHARTER = {
  /** air fare in USD = base + perKm × great-circle km (× the passenger's pay multiplier, e.g. VIP ×2) */
  fareBaseUsd: 600,
  farePerKmUsd: 2.2,
  /** share of newly hailing fares that are charter passengers (at most one at a time) */
  chance: 1 / 3,
  /** offered only while the taxi is within this distance (m) of the aircraft stand */
  offerRadius: 6000,
  /** lowest tier index that gets charter passengers (1 = City driver) */
  minTier: 1,
  /** the ride to the stand counts as arrived when the taxi stops within this distance (m) */
  standRadius: 60,
  /** in stage 'boarding', driving further than this (m) from the stand abandons the passenger */
  abandonDist: 300,
  /** in stage 'landed', the last leg starts once the driver sits in the taxi below this speed (m/s) */
  lastLegSpeed: 3,
  /** stage 'flying': driving the taxi this far (m) means the flight was abandoned (the passenger gives up) */
  flyingDriveOff: 1000,
  /** long flights (band reaching this far, km) prefer large airports */
  largeFromKm: 1500,
} as const;

/** Destination distance band (km) by tier index. */
export function charterBand(tier: number): readonly [number, number] {
  if (tier >= 4) return [300, 9000];
  if (tier >= 3) return [200, 2000];
  return [120, 700];
}

export interface CharterOffer {
  iata: string;
  /** short destination name, e.g. 'Nice' */
  toName: string;
  /** great-circle km from the airfield */
  km: number;
}

/** Short display name of an airport: its city without the region suffix ('Nice, Alpes-Maritimes' → 'Nice'). */
export function airportCity(a: Airport): string {
  const c = a.city.split(',')[0].trim();
  return c || a.name;
}

/** 'Bern Airport (BRN)' (dataset names already say 'Airport' / 'Sunport' etc., so only the code is appended). */
export function airportLabel(a: { name: string; iata: string }): string {
  return a.name.includes(`(${a.iata})`) ? a.name : `${a.name} (${a.iata})`;
}

/** Pick a destination airport for a charter passenger hailed at `from`, or null if none fits the tier's band. */
export function pickCharterDestination(from: Pick<Airfield, 'iata' | 'lat' | 'lon'>, tier: number, rng: () => number): CharterOffer | null {
  const [lo, hi] = charterBand(tier);
  const all: { a: Airport; km: number }[] = [];
  const large: { a: Airport; km: number }[] = [];
  const self = from.iata.toUpperCase();
  for (const a of allAirports()) {
    if (a.iata === self) continue;
    const km = distanceKm(from.lat, from.lon, a.lat, a.lon);
    if (km < lo || km > hi) continue;
    all.push({ a, km });
    if (a.large && km >= CHARTER.largeFromKm) large.push({ a, km });
  }
  if (!all.length) return null;
  // long flights: mostly to big international airports
  const list = hi >= CHARTER.largeFromKm && large.length && rng() < 0.75 ? large : all;
  const c = list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
  return { iata: c.a.iata, toName: airportCity(c.a), km: Math.round(c.km) };
}

/** Agreed air fare in USD. */
export function charterFareUsd(km: number, payMul = 1): number {
  return Math.round((CHARTER.fareBaseUsd + CHARTER.farePerKmUsd * km) * (payMul > 0 ? payMul : 1));
}

/** 'Nice (NCE)' */
export function charterDestLabel(t: Pick<CharterTrip, 'toName' | 'toIata'>): string {
  return `${t.toName} (${t.toIata})`;
}

/**
 * Mood change from a landing score (0..100): ≥ 80 pleases, < 40 upsets, scaled by the trait's `flightSens`
 * (the nervous passenger feels it most), like the other mood sensitivities in TraitSpec.
 */
export function landingMoodDelta(spec: Pick<TraitSpec, 'flightSens'>, score: number): number {
  const s = Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : 50;
  const k = spec.flightSens;
  if (s >= 80) return Math.min(0.3, (0.05 + (0.1 * (s - 80)) / 20) * k);
  if (s < 40) return -Math.min(0.8, (0.1 + (0.3 * (40 - s)) / 40) * k);
  return 0;
}
