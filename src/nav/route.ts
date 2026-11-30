/**
 * Route model: OSRM response → one polyline (lat/lon source of truth, plus
 * local-frame XZ) with cumulative true distances and the manoeuvre steps
 * anchored to polyline indices. RouteTracker projects the car onto it with a
 * windowed search around the last match.
 */
import { decodePolyline } from './polyline';
import { isSilent, type StepInfo } from './format';

export interface OsrmManeuver {
  type: string;
  modifier?: string;
  exit?: number;
  location: [number, number];
  bearing_before?: number;
  bearing_after?: number;
}
export interface OsrmStep {
  geometry: string;
  maneuver: OsrmManeuver;
  name?: string;
  ref?: string;
  destinations?: string;
  rotary_name?: string;
  driving_side?: 'left' | 'right';
  distance: number;
  duration: number;
}
export interface OsrmResponse {
  code: string;
  message?: string;
  routes?: { distance: number; duration: number; legs: { steps: OsrmStep[] }[] }[];
  waypoints?: { location: [number, number]; distance?: number; name?: string }[];
}

export interface NavStep extends StepInfo {
  /** polyline index of the manoeuvre point */
  index: number;
  /** distance along the route (m) of the manoeuvre point */
  along: number;
  /** OSRM distance / duration of the step (from this manoeuvre to the next) */
  distance: number;
  duration: number;
  lat: number;
  lon: number;
  silent: boolean;
}

/** Local frame conversion, the part of GeoFrame the route needs. */
export interface LocalFrame {
  toLocal(lat: number, lon: number): { x: number; z: number };
}

const R_EARTH = 6371008.8;
const DEG = Math.PI / 180;

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const a = Math.sin(((lat2 - lat1) * DEG) / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(((lon2 - lon1) * DEG) / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

export class Route {
  /** flat [lat, lon, …] */
  readonly ll: Float64Array;
  /** local frame x / z per point */
  readonly x: Float64Array;
  readonly z: Float64Array;
  /** cumulative true distance (m) at each point */
  readonly cum: Float64Array;
  readonly steps: NavStep[];
  readonly length: number;
  readonly distance: number;
  readonly duration: number;
  /** remaining OSRM duration from the start of step i to the end */
  private readonly durFrom: Float64Array;

  constructor(ll: Float64Array, steps: NavStep[], duration: number, frame: LocalFrame) {
    this.ll = ll;
    const n = ll.length / 2;
    this.length = n;
    this.x = new Float64Array(n);
    this.z = new Float64Array(n);
    this.cum = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const p = frame.toLocal(ll[2 * i], ll[2 * i + 1]);
      this.x[i] = p.x;
      this.z[i] = p.z;
      if (i > 0) this.cum[i] = this.cum[i - 1] + haversine(ll[2 * i - 2], ll[2 * i - 1], ll[2 * i], ll[2 * i + 1]);
    }
    this.distance = n ? this.cum[n - 1] : 0;
    this.duration = duration;
    for (const s of steps) s.along = this.cum[Math.min(n - 1, s.index)];
    this.steps = steps;
    this.durFrom = new Float64Array(steps.length + 1);
    for (let i = steps.length - 1; i >= 0; i--) this.durFrom[i] = this.durFrom[i + 1] + steps[i].duration;
  }

  /** index of the step the car is in at `along` (the last step whose manoeuvre is behind) */
  stepAt(along: number, hint = 0): number {
    const st = this.steps;
    let i = Math.max(0, Math.min(st.length - 1, hint));
    while (i > 0 && st[i].along > along) i--;
    while (i + 1 < st.length && st[i + 1].along <= along) i++;
    return i;
  }

  /** first announced manoeuvre strictly ahead of `along` (index into steps, or -1) */
  nextManeuver(along: number, fromStep: number): number {
    const st = this.steps;
    for (let i = Math.max(0, fromStep); i < st.length; i++) {
      if (st[i].along > along + 0.5 && !st[i].silent) return i;
    }
    return st.length - 1;
  }

  /** Remaining time (s) at `along`: OSRM step durations, the current one scaled by its remaining distance. */
  remainingTime(along: number, step: number): number {
    const st = this.steps[step];
    if (!st) return 0;
    const end = step + 1 < this.steps.length ? this.steps[step + 1].along : this.distance;
    const len = Math.max(1e-3, end - st.along);
    const f = Math.max(0, Math.min(1, (end - along) / len));
    return st.duration * f + this.durFrom[step + 1];
  }

  /** Lat/lon objects for the UI maps. */
  latLonList(): { lat: number; lon: number }[] {
    const out = new Array<{ lat: number; lon: number }>(this.length);
    for (let i = 0; i < this.length; i++) out[i] = { lat: this.ll[2 * i], lon: this.ll[2 * i + 1] };
    return out;
  }
}

/**
 * Builds a Route from an OSRM response (first route, first leg). The polyline is the
 * concatenation of the step geometries, so every manoeuvre has an exact index.
 * "exit roundabout" steps are folded into their roundabout step.
 */
export function routeFromOsrm(res: OsrmResponse, frame: LocalFrame): Route {
  const r = res.routes?.[0];
  const leg = r?.legs?.[0];
  if (!r || !leg || !leg.steps.length) throw new Error('Empty route');
  const pts: number[] = [];
  const steps: NavStep[] = [];
  for (const s of leg.steps) {
    const g = decodePolyline(s.geometry ?? '', 6);
    let start = pts.length / 2;
    if (start > 0 && g.length >= 2) {
      // the first point of a step repeats the last point of the previous one
      const dup = Math.abs(g[0] - pts[pts.length - 2]) < 1e-7 && Math.abs(g[1] - pts[pts.length - 1]) < 1e-7;
      start = dup ? start - 1 : start;
      for (let i = dup ? 2 : 0; i < g.length; i++) pts.push(g[i]);
    } else for (let i = 0; i < g.length; i++) pts.push(g[i]);
    if (start * 2 >= pts.length && pts.length >= 2) start = pts.length / 2 - 1;
    const m = s.maneuver;
    const step: NavStep = {
      type: m.type,
      modifier: m.modifier ?? '',
      exit: m.exit ?? 0,
      name: s.name ?? '',
      ref: s.ref ?? '',
      destinations: s.destinations ?? '',
      rotaryName: s.rotary_name ?? '',
      bearingAfter: m.bearing_after ?? 0,
      drivingSide: s.driving_side ?? 'right',
      index: Math.max(0, start),
      along: 0,
      distance: s.distance,
      duration: s.duration,
      lat: m.location[1],
      lon: m.location[0],
      silent: false,
    };
    const prev = steps[steps.length - 1];
    if (prev && (m.type === 'exit roundabout' || m.type === 'exit rotary') && (prev.type === 'roundabout' || prev.type === 'rotary' || prev.type === 'roundabout turn')) {
      // keep it as a silent step (the street after the roundabout may differ) but take
      // the exit's name for the roundabout instruction if the roundabout had none
      if (!prev.name && !prev.ref) {
        prev.name = step.name;
        prev.ref = step.ref;
      }
      if (!prev.destinations) prev.destinations = step.destinations;
    }
    step.silent = isSilent(step);
    steps.push(step);
  }
  if (pts.length < 4) {
    // degenerate (start == destination): two identical points so the maths stays defined
    const la = pts[0] ?? leg.steps[0].maneuver.location[1];
    const lo = pts[1] ?? leg.steps[0].maneuver.location[0];
    pts.length = 0;
    pts.push(la, lo, la, lo);
  }
  return new Route(Float64Array.from(pts), steps, r.duration, frame);
}

/** Result of projecting a position onto the route. */
export class RouteTracker {
  /** segment index (point i → i+1) of the last match */
  seg = 0;
  /** 0..1 position within the segment */
  t = 0;
  /** metres along the route */
  along = 0;
  /** lateral distance from the route (m) */
  dist = Infinity;
  /** unit direction of the matched segment (local frame) */
  dirX = 0;
  dirZ = -1;
  /** projected point */
  px = 0;
  pz = 0;
  private route: Route;

  constructor(route: Route) {
    this.route = route;
  }

  reset(route: Route): void {
    this.route = route;
    this.seg = 0;
    this.t = 0;
    this.along = 0;
    this.dist = Infinity;
  }

  /**
   * Windowed projection: from a little behind the last match to `ahead` metres
   * beyond it. `hx/hz` (car heading, unit, or 0,0) penalise segments pointing the
   * other way so that out-and-back routes match the right carriageway.
   * Returns false if nothing within the window (caller may call `full()`).
   */
  update(x: number, z: number, hx: number, hz: number, ahead = 300, maxDist = 60): boolean {
    const r = this.route;
    const n = r.length;
    let i0 = this.seg;
    // step back up to ~40 m
    while (i0 > 0 && r.cum[this.seg] - r.cum[i0 - 1] < 40) i0--;
    const limit = r.cum[this.seg] + ahead;
    let i1 = this.seg;
    while (i1 < n - 2 && r.cum[i1 + 1] < limit) i1++;
    return this.search(x, z, hx, hz, i0, i1, maxDist);
  }

  /** Global search over the whole route (after teleports / when lost). */
  full(x: number, z: number, hx: number, hz: number): boolean {
    return this.search(x, z, hx, hz, 0, this.route.length - 2, Infinity);
  }

  private search(x: number, z: number, hx: number, hz: number, i0: number, i1: number, maxDist: number): boolean {
    const r = this.route;
    const X = r.x;
    const Z = r.z;
    let best = Infinity;
    let bi = -1;
    let bt = 0;
    let bd = Infinity;
    const lastAlong = this.along;
    for (let i = i0; i <= i1; i++) {
      const ax = X[i];
      const az = Z[i];
      const dx = X[i + 1] - ax;
      const dz = Z[i + 1] - az;
      const l2 = dx * dx + dz * dz;
      let t = l2 > 1e-9 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = ax + dx * t - x;
      const qz = az + dz * t - z;
      const d = Math.sqrt(qx * qx + qz * qz);
      if (d > maxDist) continue;
      let score = d;
      if ((hx !== 0 || hz !== 0) && l2 > 1e-6) {
        const c = (dx * hx + dz * hz) / Math.sqrt(l2);
        // opposite direction costs up to 12 m
        score += (1 - c) * 6;
      }
      // mild preference for staying near the previous progress
      const al = r.cum[i] + (r.cum[i + 1] - r.cum[i]) * t;
      score += Math.min(10, Math.abs(al - lastAlong) * 0.01);
      if (score < best) {
        best = score;
        bi = i;
        bt = t;
        bd = d;
      }
    }
    if (bi < 0) return false;
    this.seg = bi;
    this.t = bt;
    this.dist = bd;
    this.along = r.cum[bi] + (r.cum[bi + 1] - r.cum[bi]) * bt;
    const dx = X[bi + 1] - X[bi];
    const dz = Z[bi + 1] - Z[bi];
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l > 1e-6) {
      this.dirX = dx / l;
      this.dirZ = dz / l;
    }
    this.px = X[bi] + dx * bt;
    this.pz = Z[bi] + dz * bt;
    return true;
  }
}

/** Time-filtered off-route / wrong-way detector. */
export class OffRouteDetector {
  offTime = 0;
  wrongTime = 0;
  constructor(
    readonly maxDist = 35,
    readonly offDelay = 2.5,
    readonly wrongDelay = 4,
  ) {}
  reset(): void {
    this.offTime = 0;
    this.wrongTime = 0;
  }
  /**
   * @param dist lateral distance from the route (m)
   * @param dirDot cosine between the car's velocity direction and the route direction
   * @param speed car speed (m/s, unsigned)
   * @returns true once the car has been off route / going the wrong way long enough
   */
  update(dist: number, dirDot: number, speed: number, dt: number): boolean {
    if (dist > this.maxDist) this.offTime += dt;
    else this.offTime = Math.max(0, this.offTime - dt * 2);
    if (speed > 3 && dirDot < -0.5 && dist < this.maxDist) this.wrongTime += dt;
    else this.wrongTime = Math.max(0, this.wrongTime - dt * 2);
    return this.offTime > this.offDelay || this.wrongTime > this.wrongDelay;
  }
}

/** Reroute rate limiter: ≥ minGap seconds between requests, exponential back-off after errors. */
export class RateLimiter {
  private next = -Infinity;
  private failures = 0;
  constructor(
    readonly minGap = 5,
    readonly maxBackoff = 60,
  ) {}
  /** seconds until a request is allowed at time `now` (s) */
  wait(now: number): number {
    return Math.max(0, this.next - now);
  }
  canRequest(now: number): boolean {
    return now >= this.next;
  }
  /** record a request at `now` */
  request(now: number): void {
    this.next = now + this.minGap;
  }
  success(): void {
    this.failures = 0;
  }
  failure(now: number): void {
    this.failures++;
    const backoff = Math.min(this.maxBackoff, this.minGap * 2 ** this.failures);
    this.next = Math.max(this.next, now + backoff);
  }
  get failureCount(): number {
    return this.failures;
  }
}
