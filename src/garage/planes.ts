/**
 * The aircraft side of the shop, built from the flight module's AIRCRAFT list (prices, seats,
 * performance). The garage adds what the shop needs: a minimum rank, a rental fee for the
 * starter and comparison figures.
 */
import { AIRCRAFT, type AircraftSpec } from '../flight/specs';

export interface PlaneModel {
  id: string;
  name: string;
  description: string;
  /** USD */
  price: number;
  minTier: number;
  seats: number;
  /** km/h */
  cruiseKmh: number;
  /** m */
  ceiling: number;
  /** m, estimated take-off ground roll at sea level */
  runway: number;
}

/** rank needed per aircraft id (unknown ids: by position in the list) */
const TIER_BY_ID: Record<string, number> = { 'piston-twin': 0, turboprop: 3, bizjet: 4 };
const TIER_BY_INDEX = [0, 3, 4];

/** price per flight (USD) for renting the starter aircraft until the player owns one */
export const RENTAL_FEE_USD = 250;

/** take-off ground roll: v_r² / 2a with the mean thrust (props: limited by power / speed) minus rolling friction */
export function groundRoll(a: AircraftSpec): number {
  const vr = a.rotateSpeed;
  const thrust = a.propPower > 0 ? Math.min(a.staticThrust, a.propPower / (0.7 * vr)) : a.staticThrust * (1 - a.thrustSpeedLapse * vr * 0.5);
  const acc = thrust / a.mass - 0.03 * 9.81;
  return acc > 0.1 ? (vr * vr) / (2 * acc) : 2000;
}

function toModel(a: AircraftSpec, i: number): PlaneModel {
  const cruiseKmh = Math.round((a.cruiseSpeed * 3.6) / 10) * 10;
  return {
    id: a.id,
    name: a.name,
    description: `${a.blurb} ${a.seats} seats, cruises at ${cruiseKmh} km/h.`,
    price: a.price,
    minTier: TIER_BY_ID[a.id] ?? TIER_BY_INDEX[i] ?? 4,
    seats: a.seats,
    cruiseKmh,
    ceiling: a.serviceCeiling,
    runway: Math.round(groundRoll(a)),
  };
}

export function planeModels(list: readonly AircraftSpec[] = AIRCRAFT): PlaneModel[] {
  return list.map(toModel).sort((a, b) => a.price - b.price);
}
