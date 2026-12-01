/**
 * Career maths: profile validation + persistence, driver rating, tiers, visited places, cash ledger.
 * Pure functions + a tiny store; no DOM / Three.js so it is unit-testable.
 */
import type { CareerProfile, ExamResult, VisitedPlace } from './types';

export const STORAGE_KEY = 'taxi-worldwide.career';
/** Rating assumed when the exam is skipped. */
export const SKIPPED_EXAM_RATING = 2.0;
/** The running average remembers about this many recent rides. */
export const RATING_WINDOW = 20;
/** Visited places closer than this are the same place (quarters of one town merge). */
export const PLACE_MERGE_RADIUS = 3000;
/** Same name within this radius = same place. */
export const PLACE_SAME_NAME_RADIUS = 15000;
export const MAX_VISITED = 200;

export function newProfile(): CareerProfile {
  return { version: 1, licensed: false, examScore: -1, rating: 0, ratedTrips: 0, cash: 0, trips: 0, distanceKm: 0, visited: [] };
}

// ───────────────────────────── validation / migration ─────────────────────────────

const num = (v: unknown, def: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;

/** Turn anything (parsed JSON of any age, or garbage) into a valid profile. Never throws. */
export function sanitizeProfile(raw: unknown): CareerProfile {
  const p = newProfile();
  if (!raw || typeof raw !== 'object') return p;
  const r = raw as Record<string, unknown>;
  p.licensed = r.licensed === true;
  p.examScore = Math.round(num(r.examScore, -1, -1, 100));
  p.rating = num(r.rating, p.licensed ? SKIPPED_EXAM_RATING : 0, 0, 5);
  p.ratedTrips = Math.floor(num(r.ratedTrips, 0, 0, 1e7));
  p.cash = num(r.cash, 0, -1e9, 1e12);
  p.trips = Math.floor(num(r.trips, p.ratedTrips, 0, 1e7));
  p.distanceKm = num(r.distanceKm, 0, 0, 1e9);
  if (Array.isArray(r.visited)) {
    for (const v of r.visited) {
      if (p.visited.length >= MAX_VISITED) break;
      if (!v || typeof v !== 'object') continue;
      const o = v as Record<string, unknown>;
      const name = typeof o.name === 'string' ? o.name.trim().slice(0, 80) : '';
      const lat = num(o.lat, NaN, -90, 90);
      const lon = num(o.lon, NaN, -180, 180);
      if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      p.visited.push({ name, lat, lon, trips: Math.floor(num(o.trips, 0, 0, 1e7)) });
    }
  }
  return p;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function defaultStorage(): KeyValueStore | null {
  try {
    const s = (globalThis as { localStorage?: KeyValueStore }).localStorage;
    return s ?? null;
  } catch {
    return null;
  }
}

export function loadProfile(store: KeyValueStore | null): CareerProfile {
  if (!store) return newProfile();
  try {
    const text = store.getItem(STORAGE_KEY);
    if (!text) return newProfile();
    return sanitizeProfile(JSON.parse(text));
  } catch {
    return newProfile();
  }
}

export function saveProfile(store: KeyValueStore | null, p: CareerProfile): boolean {
  if (!store) return false;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(p));
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────────── rating ─────────────────────────────

/** Initial rating from the exam (null = skipped). */
export function examRating(result: ExamResult | null): number {
  if (!result) return SKIPPED_EXAM_RATING;
  const r = Number.isFinite(result.rating) ? result.rating : (result.score / 100) * 5;
  return Math.min(5, Math.max(0.5, r));
}

/**
 * Exponential running average, weighted towards the last ~RATING_WINDOW rides.
 * The exam rating counts like ~2 rides, so the first few passengers move it quickly.
 */
export function updateRating(rating: number, ratedTrips: number, stars: number): number {
  const w = Math.max(1 / RATING_WINDOW, 1 / (ratedTrips + 3));
  const r = rating + (stars - rating) * w;
  return Math.min(5, Math.max(0, r));
}

// ───────────────────────────── tiers ─────────────────────────────

export type JobType = 'local' | 'crosstown' | 'intercity' | 'airport';

export interface Tier {
  name: string;
  minRating: number;
  minTrips: number;
  /** job mix (weights) */
  jobs: Readonly<Partial<Record<JobType, number>>>;
  /** chance that a passenger is a VIP */
  vipChance: number;
  /** most fares waving at the same time */
  maxFares: number;
}

export const TIERS: readonly Tier[] = [
  { name: 'Rookie', minRating: 0, minTrips: 0, jobs: { local: 1 }, vipChance: 0, maxFares: 2 },
  { name: 'City driver', minRating: 3.0, minTrips: 5, jobs: { local: 0.5, crosstown: 0.5 }, vipChance: 0, maxFares: 3 },
  { name: 'Trusted driver', minRating: 3.8, minTrips: 15, jobs: { local: 0.3, crosstown: 0.7 }, vipChance: 0.1, maxFares: 3 },
  { name: 'Intercity', minRating: 4.2, minTrips: 30, jobs: { local: 0.2, crosstown: 0.4, intercity: 0.4 }, vipChance: 0.15, maxFares: 3 },
  { name: 'Airport VIP', minRating: 4.6, minTrips: 60, jobs: { local: 0.1, crosstown: 0.3, intercity: 0.35, airport: 0.25 }, vipChance: 0.3, maxFares: 3 },
];

export function tierIndex(rating: number, ratedTrips: number): number {
  let i = 0;
  for (let k = 1; k < TIERS.length; k++) {
    if (rating >= TIERS[k].minRating && ratedTrips >= TIERS[k].minTrips) i = k;
    else break;
  }
  return i;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 0..1 towards the next tier: the weaker of the rating and the trip-count progress. 1 at the top tier. */
export function tierProgress(rating: number, ratedTrips: number): number {
  const i = tierIndex(rating, ratedTrips);
  if (i >= TIERS.length - 1) return 1;
  const cur = TIERS[i];
  const next = TIERS[i + 1];
  const pr = rating >= next.minRating ? 1 : clamp01((rating - cur.minRating) / (next.minRating - cur.minRating));
  const pt = clamp01((ratedTrips - cur.minTrips) / (next.minTrips - cur.minTrips));
  return Math.min(pr, pt);
}

/** Distance band (metres, straight line from the pickup) of each job type. */
/**
 * Payout multiplier on the (plausible local) meter tariff per job type: the game economy. Local hops stay small,
 * long runs pay big so purchases of ~2 000 (first upgrades) … 25 000 (better car) … 150 000+ (aircraft) are reached
 * over hours of play. Rough CHF/h: Rookie ~800, City ~1 000, Intercity ~2 000, Airport VIP ~8 000–10 000.
 */
export const JOB_PAY: Readonly<Record<JobType, number>> = { local: 3, crosstown: 6, intercity: 10, airport: 25 };

export const JOB_RANGE: Readonly<Record<JobType, readonly [number, number]>> = {
  local: [300, 1200],
  crosstown: [1000, 4000],
  intercity: [5000, 40000],
  airport: [20000, 40000],
};

// ───────────────────────────── visited places ─────────────────────────────

/** Approximate ground distance in metres between two lat/lon points (equirectangular; fine below ~100 km). */
export function geoDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const k = Math.PI / 180;
  const x = (lon2 - lon1) * k * Math.cos(((lat1 + lat2) / 2) * k);
  const y = (lat2 - lat1) * k;
  return Math.sqrt(x * x + y * y) * 6371000;
}

/**
 * Record a place in the visited list (merging by name / proximity). `finished` counts a finished ride there.
 * Returns the entry (new or merged).
 */
export function recordVisit(list: VisitedPlace[], name: string, lat: number, lon: number, finished: boolean): VisitedPlace | null {
  name = name.trim();
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const lower = name.toLowerCase();
  let best: VisitedPlace | null = null;
  let bestD = Infinity;
  for (const v of list) {
    const d = geoDistance(lat, lon, v.lat, v.lon);
    const same = v.name.toLowerCase() === lower;
    if ((same && d < PLACE_SAME_NAME_RADIUS) || d < PLACE_MERGE_RADIUS) {
      const score = same ? d - 1e6 : d;
      if (score < bestD) {
        bestD = score;
        best = v;
      }
    }
  }
  if (!best) {
    if (list.length >= MAX_VISITED) {
      // drop the least used entry
      let worst = 0;
      for (let i = 1; i < list.length; i++) if (list[i].trips < list[worst].trips) worst = i;
      list.splice(worst, 1);
    }
    best = { name, lat, lon, trips: 0 };
    list.push(best);
  }
  if (finished) best.trips++;
  return best;
}

// ───────────────────────────── ledger ─────────────────────────────

export interface LedgerEntry {
  /** USD (the profile's cash unit); positive = income */
  amount: number;
  reason: string;
  /** clock ms */
  time: number;
}

/**
 * Cash book: every cash change goes through `earn()` / `spend()` with a reason. Upgrades (a shop) hook in via
 * `spend()` and `onChange`. Amounts here are in USD (the profile's currency-neutral unit); TaxiGame.earn/spend take
 * the local currency shown on the HUD and convert.
 */
export class Ledger {
  readonly entries: LedgerEntry[] = [];
  onChange: ((entry: LedgerEntry, balance: number) => void) | null = null;
  constructor(
    private readonly profile: () => CareerProfile,
    private readonly now: () => number,
    /** called after every booking (the game persists at once) */
    private readonly changed: () => void,
  ) {}
  get balance(): number {
    return this.profile().cash;
  }
  earn(amount: number, reason: string): void {
    if (!(amount > 0)) return;
    this.post(amount, reason);
  }
  /** Pay for something; false (and nothing booked) if the cash is not enough. */
  spend(amount: number, reason: string): boolean {
    if (!(amount > 0)) return true;
    if (this.profile().cash < amount) return false;
    this.post(-amount, reason);
    return true;
  }
  private post(amount: number, reason: string): void {
    const p = this.profile();
    p.cash = Math.round((p.cash + amount) * 100) / 100;
    const e: LedgerEntry = { amount, reason, time: this.now() };
    this.entries.push(e);
    if (this.entries.length > 50) this.entries.shift();
    this.changed();
    this.onChange?.(e, p.cash);
  }
}
