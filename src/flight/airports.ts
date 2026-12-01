/**
 * The world's airports with scheduled service and a paved runway (2 800+),
 * with real runway end positions. Source: OurAirports (public domain,
 * https://ourairports.com/data/), reduced to what the game needs.
 */
import raw from './data/airports.json';

export interface Runway {
  /** designators of the two ends, e.g. '14' / '32' */
  leIdent: string;
  heIdent: string;
  leLat: number;
  leLon: number;
  heLat: number;
  heLon: number;
  /** metres */
  length: number;
  width: number;
}

export interface Airport {
  iata: string;
  name: string;
  city: string;
  /** ISO 3166-1 alpha-2 */
  country: string;
  lat: number;
  lon: number;
  /** field elevation, metres above sea level */
  elevation: number;
  /** large international airport (vs. medium / regional) */
  large: boolean;
  /** longest first */
  runways: Runway[];
}

type RawRunway = [string, number, number, string, number, number, number, number];
type RawAirport = [string, string, string, string, number, number, number, number, RawRunway[]];

let cache: Airport[] | null = null;

export function allAirports(): Airport[] {
  if (!cache) {
    cache = (raw as unknown as RawAirport[]).map((a) => ({
      iata: a[0],
      name: a[1],
      city: a[2],
      country: a[3],
      lat: a[4],
      lon: a[5],
      elevation: a[6],
      large: a[7] === 1,
      runways: a[8].map((r) => ({
        leIdent: r[0],
        leLat: r[1],
        leLon: r[2],
        heIdent: r[3],
        heLat: r[4],
        heLon: r[5],
        length: r[6],
        width: r[7],
      })),
    }));
  }
  return cache;
}

const RAD = Math.PI / 180;

/** Great-circle distance in kilometres. */
export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * RAD;
  const dLon = (lon2 - lon1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Initial great-circle bearing from point 1 to point 2, degrees 0..360 (0 = north). */
export function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const y = Math.sin((lon2 - lon1) * RAD) * Math.cos(lat2 * RAD);
  const x =
    Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) - Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos((lon2 - lon1) * RAD);
  return ((Math.atan2(y, x) / RAD) + 360) % 360;
}

/** Point reached from (lat, lon) after `km` along the great circle with initial bearing `deg`. */
export function destinationPoint(lat: number, lon: number, deg: number, km: number): { lat: number; lon: number } {
  const d = km / 6371;
  const b = deg * RAD;
  const p1 = lat * RAD;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = lon * RAD + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: p2 / RAD, lon: ((l2 / RAD + 540) % 360) - 180 };
}

/** Airports within `radiusKm` of a point, nearest first. */
export function airportsNear(lat: number, lon: number, radiusKm: number): { airport: Airport; km: number }[] {
  const out: { airport: Airport; km: number }[] = [];
  const dLat = radiusKm / 111;
  for (const a of allAirports()) {
    if (Math.abs(a.lat - lat) > dLat) continue;
    const km = distanceKm(lat, lon, a.lat, a.lon);
    if (km <= radiusKm) out.push({ airport: a, km });
  }
  out.sort((p, q) => p.km - q.km);
  return out;
}

export function findAirport(iata: string): Airport | null {
  const code = iata.trim().toUpperCase();
  return allAirports().find((a) => a.iata === code) ?? null;
}

/** Text search over IATA code, city and name (case-insensitive); exact code and city-prefix matches first, big airports first. */
export function searchAirports(query: string, limit = 12): Airport[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const scored: { a: Airport; s: number }[] = [];
  for (const a of allAirports()) {
    const city = a.city.toLowerCase();
    const name = a.name.toLowerCase();
    let s = -1;
    if (a.iata.toLowerCase() === q) s = 100;
    else if (city === q) s = 90;
    else if (city.startsWith(q)) s = 70;
    else if (name.startsWith(q)) s = 60;
    else if (city.includes(q) || name.includes(q)) s = 40;
    if (s < 0) continue;
    scored.push({ a, s: s + (a.large ? 5 : 0) + Math.min(4, a.runways[0].length / 1000) });
  }
  scored.sort((p, r) => r.s - p.s);
  return scored.slice(0, limit).map((p) => p.a);
}
