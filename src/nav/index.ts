/**
 * Navigation: route to a destination with turn-by-turn guidance.
 *
 * Navigator owns one route at a time (OSRM, see osrm.ts), projects the car onto
 * it every frame (windowed search, see route.ts), produces the HUD guidance and
 * spoken announcements, detects arrival / leaving the route (→ rate-limited
 * reroute) and draws the in-world ribbon + destination beacon (ribbon.ts).
 * Lat/lon is the source of truth; the local frame is only used near the car.
 */
import * as THREE from 'three';
import type { GeoFrame } from '../core/geo';
import type { GroundSampler, Settings, VehicleTelemetry } from '../core/types';
import { instructionText, isSilent, shortSpoken, spokenDistance, spokenInstruction, streetLabel, formatDistance, formatDuration } from './format';
import { fetchRoute, RouteError, type RouteRequest } from './osrm';
import { OffRouteDetector, RateLimiter, Route, RouteTracker, routeFromOsrm, type NavStep, type OsrmResponse } from './route';
import { RouteRibbon } from './ribbon';
import { Voice } from './voice';

export { ROUTING_ATTRIBUTION } from './osrm';

export interface NavPlace {
  lat: number;
  lon: number;
  name: string;
}

/** What the HUD needs to show guidance. */
export interface NavGuidance {
  /** OSRM-style manoeuvre of the next instruction: 'turn' | 'roundabout' | 'arrive' | 'depart' | 'merge' | 'fork' | 'continue' | … */
  maneuver: string;
  /** 'left' | 'right' | 'slight left' | 'sharp right' | 'straight' | 'uturn' | '' */
  modifier: string;
  /** roundabout exit number (0 if not a roundabout) */
  exit: number;
  /** metres to the next manoeuvre */
  distance: number;
  /** street to turn into ('' if unnamed) */
  street: string;
  /** full instruction text, e.g. "Turn left onto Seestrasse" */
  text: string;
  /** metres / seconds to the destination */
  remainingDistance: number;
  remainingTime: number;
  destination: string;
  /** off the route, a new one is being fetched */
  rerouting: boolean;
  /** true once the destination is reached (card shows "You have arrived") */
  arrived?: boolean;
  /** 'left' | 'right': which side of the road traffic drives on (roundabout icon direction) */
  drivingSide?: 'left' | 'right';
  /** progress along the polyline last passed to setRoute: point index + fraction (for trimming the driven part) */
  progressIndex?: number;
  /** the manoeuvre after the next one when it follows within ~150 m ("then …"), else '' */
  thenManeuver?: string;
  thenModifier?: string;
}

/** Implemented by the UI: route overlay on the maps + guidance panel in the HUD. */
export interface NavUi {
  /** route polyline (null = none) for the minimap / big map, plus the destination marker */
  setRoute(route: { lat: number; lon: number }[] | null, destination: NavPlace | null): void;
  /** current guidance (null = not navigating); called when something changed, at most a few times per second */
  setGuidance(g: NavGuidance | null): void;
}

export interface NavContext {
  frame: GeoFrame;
  ui: NavUi;
  scene: THREE.Scene;
  ground: GroundSampler;
  /** current settings (units, voiceGuidance, …) */
  settings(): Settings;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
  /** optional fetch override (tests) */
  fetch?: (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  /** optional clock in seconds (tests); default performance.now()/1000 */
  now?: () => number;
  /** optional speech override (tests) */
  speak?: (text: string) => void;
}

/** Arrival radius (m) around the destination / route end. */
export const ARRIVE_RADIUS = 25;
/** Lateral distance (m) beyond which the car counts as off the route. */
export const OFF_ROUTE_DIST = 35;
/** Minimum seconds between two reroute requests. */
export const REROUTE_GAP = 5;

const FWD = new THREE.Vector3();

type State = 'idle' | 'routing' | 'active' | 'arrived';

export class Navigator {
  private ctx: NavContext;
  private state: State = 'idle';
  private dest: NavPlace | null = null;
  private destX = 0;
  private destZ = 0;
  private route: Route | null = null;
  private tracker: RouteTracker | null = null;
  private ribbon: RouteRibbon;
  private voice: Voice | null = null;
  private off = new OffRouteDetector(OFF_ROUTE_DIST, 2.5, 4);
  private limiter = new RateLimiter(REROUTE_GAP, 60);
  private abort: AbortController | null = null;
  private seq = 0;
  private inFlight = false;
  private rerouting = false;
  private lostTimer = 0;
  /** distance from the car to the route start when the route arrived (car parked off the road) */
  private startSlack = 0;
  private arrivedTimer = 0;
  private lastPublish = -1;
  private publishKey = '';
  private stepIdx = 0;
  private nextIdx = -1;
  private g: NavGuidance = {
    maneuver: '',
    modifier: '',
    exit: 0,
    distance: 0,
    street: '',
    text: '',
    remainingDistance: 0,
    remainingTime: 0,
    destination: '',
    rerouting: false,
    arrived: false,
    drivingSide: 'right',
    progressIndex: 0,
    thenManeuver: '',
    thenModifier: '',
  };
  // voice bookkeeping per manoeuvre index
  private saidFar = -1;
  private saidNear = -1;
  private saidContinue = -1;
  private clockT = 0;

  constructor(ctx: NavContext) {
    this.ctx = ctx;
    this.ribbon = new RouteRibbon(ctx.scene, ctx.ground);
  }

  /** true while a route is being followed */
  get active(): boolean {
    return this.state === 'active' || this.state === 'arrived';
  }

  /** the current destination (also while the first route is being fetched) */
  get destination(): NavPlace | null {
    return this.dest;
  }

  /** current route (for debugging / tests) */
  get currentRoute(): Route | null {
    return this.route;
  }

  /** last published guidance values (debugging / tests) */
  get guidance(): Readonly<NavGuidance> | null {
    return this.active ? this.g : null;
  }

  /** the projection state (debugging / tests) */
  get progress(): { along: number; dist: number; seg: number } | null {
    const t = this.tracker;
    return t ? { along: t.along, dist: t.dist, seg: t.seg } : null;
  }

  get isRerouting(): boolean {
    return this.rerouting;
  }

  /** Route from the car's current position to `place` (null cancels). Resolves false if no route was found. */
  async setDestination(place: NavPlace | null, tel: VehicleTelemetry): Promise<boolean> {
    this.cancelRequest();
    if (!place) {
      const was = this.state !== 'idle';
      this.clear();
      if (was) this.ctx.toast('Navigation ended', 2000);
      return true;
    }
    if (!Number.isFinite(place.lat) || !Number.isFinite(place.lon)) return false;
    // a new destination replaces the old one completely
    this.clear();
    this.dest = { ...place };
    const p = this.ctx.frame.toLocal(place.lat, place.lon);
    this.destX = p.x;
    this.destZ = p.z;
    this.state = 'routing';
    this.ctx.toast(`Calculating route to ${place.name}…`, 2500);
    const seq = ++this.seq;
    try {
      const res = await this.request(tel);
      if (seq !== this.seq) return false;
      this.limiter.success();
      this.adoptRoute(res, tel, false);
      const r = this.route!;
      const units = this.ctx.settings().units;
      this.ctx.toast(`Route to ${place.name}: ${formatDistance(r.distance, units)} · ${formatDuration(r.duration)}`, 4000);
      return true;
    } catch (err) {
      if (seq !== this.seq) return false;
      const e = err as RouteError;
      if (e?.kind === 'aborted') return false;
      this.clear();
      this.ctx.toast(describeError(e, place.name), 6000, 'warn');
      return false;
    } finally {
      if (seq === this.seq) this.inFlight = false;
    }
  }

  /** Per rendered frame while driving. */
  update(tel: VehicleTelemetry, dt: number): void {
    this.clockT += dt;
    const route = this.route;
    const tr = this.tracker;
    if (!route || !tr || this.state === 'idle' || this.state === 'routing') return;
    const p = tel.position;
    FWD.set(0, 0, -1).applyQuaternion(tel.quaternion);
    let hx = FWD.x;
    let hz = FWD.z;
    const hl = Math.sqrt(hx * hx + hz * hz);
    if (hl > 1e-6) {
      hx /= hl;
      hz /= hl;
    } else {
      hx = 0;
      hz = 0;
    }
    const speed = Math.abs(tel.speed);
    // driving backwards: the direction of travel is behind the car
    const mx = tel.speed < -0.5 ? -hx : hx;
    const mz = tel.speed < -0.5 ? -hz : hz;

    if (this.state === 'arrived') {
      this.arrivedTimer -= dt;
      this.ribbon.update(tr, p.x, p.y, p.z, speed, dt);
      if (this.arrivedTimer <= 0) {
        this.clear();
      }
      return;
    }

    // ── project the car onto the route
    let ok = tr.update(p.x, p.z, mx, mz, Math.max(300, speed * 6), 80);
    this.lostTimer -= dt;
    if ((!ok || tr.dist > OFF_ROUTE_DIST) && this.lostTimer <= 0) {
      // lost (teleport, shortcut): look everywhere, at most twice a second
      this.lostTimer = 0.5;
      ok = tr.full(p.x, p.z, mx, mz) || ok;
    }
    const dist = ok ? tr.dist : Infinity;
    const along = tr.along;

    // ── arrival
    const ddx = this.destX - p.x;
    const ddz = this.destZ - p.z;
    const toDest = Math.sqrt(ddx * ddx + ddz * ddz);
    if ((route.distance - along < ARRIVE_RADIUS && dist < OFF_ROUTE_DIST) || toDest < ARRIVE_RADIUS) {
      this.arrive();
      this.ribbon.update(tr, p.x, p.y, p.z, speed, dt);
      return;
    }

    // ── off route / wrong way → reroute
    const dirDot = mx * tr.dirX + mz * tr.dirZ;
    // near the route start the car may legitimately be off the road (car park, driveway)
    const effDist = along < 60 ? Math.max(0, dist - this.startSlack) : dist;
    const off = this.off.update(effDist, dirDot, speed, dt);
    const now = this.now();
    if (off && !this.rerouting) {
      this.rerouting = true;
      this.say('Recalculating.');
      this.publish(true);
    }
    if (this.rerouting) {
      if (!off && this.off.offTime === 0 && this.off.wrongTime === 0 && !this.inFlight) {
        // back on the route by itself
        this.rerouting = false;
        this.publish(true);
      } else if (!this.inFlight && this.limiter.canRequest(now)) {
        void this.reroute(tel);
      }
    }

    // ── steps
    this.stepIdx = route.stepAt(along, this.stepIdx);
    const next = route.nextManeuver(along, this.stepIdx);
    const ns = route.steps[next];
    const toNext = Math.max(0, ns.along - along);
    if (next !== this.nextIdx) this.setNext(route, next);
    const g = this.g;
    g.distance = toNext;
    g.remainingDistance = Math.max(0, route.distance - along);
    g.remainingTime = route.remainingTime(along, this.stepIdx);
    g.rerouting = this.rerouting;
    g.progressIndex = tr.seg + tr.t;

    if (!this.rerouting) this.announce(route, next, toNext, speed);
    this.ribbon.update(tr, p.x, p.y, p.z, speed, dt);
    this.publish(false);
  }

  dispose(): void {
    this.cancelRequest();
    this.clear();
    this.voice?.dispose();
    this.voice = null;
    this.ribbon.dispose();
  }

  // ───────────────────────── internals ─────────────────────────

  private now(): number {
    return this.ctx.now ? this.ctx.now() : performance.now() / 1000;
  }

  private cancelRequest(): void {
    this.seq++;
    this.abort?.abort();
    this.abort = null;
    this.inFlight = false;
  }

  private clear(): void {
    const wasShown = this.route !== null || this.state !== 'idle';
    this.state = 'idle';
    this.dest = null;
    this.route = null;
    this.tracker = null;
    this.rerouting = false;
    this.off.reset();
    this.nextIdx = -1;
    this.stepIdx = 0;
    this.publishKey = '';
    this.ribbon.setRoute(null);
    this.ribbon.setDestination(0, 0, false);
    this.voice?.cancel();
    if (wasShown) {
      this.ctx.ui.setRoute(null, null);
      this.ctx.ui.setGuidance(null);
    }
  }

  private carRequest(tel: VehicleTelemetry): RouteRequest {
    const p = tel.position;
    const ll = this.ctx.frame.toLatLon(p.x, p.z);
    FWD.set(0, 0, -1).applyQuaternion(tel.quaternion);
    let bearing: number | undefined;
    if (Math.hypot(FWD.x, FWD.z) > 0.3) {
      // compass bearing of the direction of travel (+X east, −Z north)
      const fx = tel.speed < -1 ? -FWD.x : FWD.x;
      const fz = tel.speed < -1 ? -FWD.z : FWD.z;
      bearing = (Math.atan2(fx, -fz) * 180) / Math.PI;
      if (bearing < 0) bearing += 360;
    }
    return {
      fromLat: ll.lat,
      fromLon: ll.lon,
      toLat: this.dest!.lat,
      toLon: this.dest!.lon,
      bearing,
      bearingRange: Math.abs(tel.speed) > 2 ? 60 : 90,
    };
  }

  private async request(tel: VehicleTelemetry): Promise<OsrmResponse> {
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    this.inFlight = true;
    this.limiter.request(this.now());
    return fetchRoute(this.carRequest(tel), ac.signal, this.ctx.fetch);
  }

  private adoptRoute(res: OsrmResponse, tel: VehicleTelemetry, isReroute: boolean): void {
    const route = routeFromOsrm(res, this.ctx.frame);
    this.route = route;
    this.tracker = new RouteTracker(route);
    const p = tel.position;
    FWD.set(0, 0, -1).applyQuaternion(tel.quaternion);
    this.tracker.full(p.x, p.z, FWD.x, FWD.z);
    this.startSlack = Number.isFinite(this.tracker.dist) ? this.tracker.dist : 0;
    this.stepIdx = 0;
    this.nextIdx = -1;
    this.saidFar = this.saidNear = this.saidContinue = -1;
    this.off.reset();
    this.rerouting = false;
    this.state = 'active';
    this.g.destination = this.dest?.name ?? '';
    this.g.arrived = false;
    this.g.drivingSide = route.steps[0]?.drivingSide ?? 'right';
    this.ribbon.setRoute(route);
    this.ribbon.setDestination(this.destX, this.destZ, true);
    this.ctx.ui.setRoute(route.latLonList(), this.dest);
    // first guidance + opening announcement
    const along = this.tracker.along;
    this.stepIdx = route.stepAt(along, 0);
    const next = route.nextManeuver(along, this.stepIdx);
    this.setNext(route, next);
    const toNext = Math.max(0, route.steps[next].along - along);
    this.g.distance = toNext;
    this.g.remainingDistance = route.distance - along;
    this.g.remainingTime = route.remainingTime(along, this.stepIdx);
    this.g.rerouting = false;
    this.g.progressIndex = this.tracker.seg + this.tracker.t;
    this.publish(true);
    const units = this.ctx.settings().units;
    const first = route.steps[next];
    const depart = route.steps[0];
    const opening = !isReroute && depart.type === 'depart' ? `${instructionText(depart)}. ` : '';
    const phrase = this.phrase(first);
    this.say(`${opening}${toNext > 40 ? `In ${spokenDistance(toNext, units)}, ${lowerFirst(phrase)}` : phrase}.`);
    if (toNext < this.nearDist(Math.abs(tel.speed))) this.saidNear = next;
    this.saidFar = next;
  }

  private async reroute(tel: VehicleTelemetry): Promise<void> {
    if (!this.dest) return;
    const seq = ++this.seq;
    try {
      const res = await this.request(tel);
      if (seq !== this.seq || !this.dest) return;
      this.limiter.success();
      this.adoptRoute(res, tel, true);
    } catch (err) {
      if (seq !== this.seq) return;
      const e = err as RouteError;
      if (e?.kind === 'aborted') return;
      this.limiter.failure(this.now());
      const wait = Math.round(this.limiter.wait(this.now()));
      this.ctx.toast(`${describeError(e, this.dest?.name ?? 'the destination', true)} Retrying in ${wait} s.`, 4000, 'warn');
    } finally {
      if (seq === this.seq) this.inFlight = false;
    }
  }

  private arrive(): void {
    if (this.state === 'arrived') return;
    this.state = 'arrived';
    this.arrivedTimer = 6;
    this.rerouting = false;
    const g = this.g;
    g.maneuver = 'arrive';
    g.modifier = '';
    g.exit = 0;
    g.distance = 0;
    g.street = this.dest?.name ?? '';
    g.text = this.dest?.name ? `You have arrived at ${this.dest.name}` : 'You have arrived';
    g.remainingDistance = 0;
    g.remainingTime = 0;
    g.rerouting = false;
    g.arrived = true;
    g.thenManeuver = '';
    g.thenModifier = '';
    if (this.tracker && this.route) g.progressIndex = this.route.length - 1;
    this.ribbon.setBandVisible(false);
    this.say('You have arrived at your destination.');
    this.publish(true);
  }

  private setNext(route: Route, next: number): void {
    // the manoeuvre just passed: a long stretch follows → "Continue for …" (spoken in announce())
    this.nextIdx = next;
    const s = route.steps[next];
    const g = this.g;
    g.maneuver = s.type;
    g.modifier = s.modifier;
    g.exit = s.type === 'roundabout' || s.type === 'rotary' || s.type === 'roundabout turn' ? s.exit : 0;
    g.street = s.type === 'arrive' ? this.dest?.name ?? '' : streetLabel(s);
    g.text = instructionText(s, this.dest?.name ?? '');
    g.drivingSide = s.drivingSide;
    const then = this.followUp(route, next);
    g.thenManeuver = then ? then.type : '';
    g.thenModifier = then ? then.modifier : '';
  }

  /** The manoeuvre right after `idx` if it comes within 150 m. */
  private followUp(route: Route, idx: number): NavStep | null {
    const s = route.steps[idx];
    for (let i = idx + 1; i < route.steps.length; i++) {
      const n = route.steps[i];
      if (n.along - s.along > 150) return null;
      if (!isSilent(n)) return n;
    }
    return null;
  }

  private farDist(speed: number): number {
    return Math.max(300, Math.min(1500, speed * 20));
  }

  private nearDist(speed: number): number {
    return Math.max(60, Math.min(170, 25 + speed * 3.5));
  }

  private announce(route: Route, next: number, toNext: number, speed: number): void {
    const s = route.steps[next];
    const units = this.ctx.settings().units;
    const far = this.farDist(speed);
    const near = this.nearDist(speed);
    if (toNext <= near) {
      if (this.saidNear !== next) {
        this.saidNear = next;
        this.saidFar = next;
        let text = this.phrase(s);
        const then = this.followUp(route, next);
        if (then) text += `, then ${shortSpoken(then)}`;
        this.say(`${text}.`);
      }
      return;
    }
    if (toNext <= far && toNext > near + 40) {
      if (this.saidFar !== next) {
        this.saidFar = next;
        this.say(`In ${spokenDistance(toNext, units)}, ${lowerFirst(this.phrase(s))}.`);
      }
      return;
    }
    if (toNext > far + 400 && this.saidContinue !== next && this.saidFar !== next) {
      // just passed a manoeuvre and the next one is far away
      this.saidContinue = next;
      const w = next > 0 ? streetLabel(route.steps[next - 1]) : '';
      this.say(`Continue${w && !w.startsWith('towards') ? ` on ${w.replace(/\s*\([^)]*\)/g, '')}` : ''} for ${spokenDistance(toNext, units)}.`);
    }
  }

  private phrase(s: NavStep): string {
    return s.type === 'arrive' ? spokenInstruction(s, this.spokenDest()) : spokenInstruction(s);
  }

  private spokenDest(): string {
    const n = this.dest?.name ?? '';
    // do not read out coordinates / "Pin 46.75, 7.63"
    if (!n || /\d+\.\d+/.test(n)) return '';
    return n;
  }

  private say(text: string): void {
    if (!this.ctx.settings().voiceGuidance) return;
    if (this.ctx.speak) {
      this.ctx.speak(text);
      return;
    }
    this.voice ??= new Voice();
    this.voice.speak(text);
  }

  /** Push guidance to the UI when a displayed value changed, at most ~5×/s. */
  private publish(force: boolean): void {
    const g = this.g;
    const t = this.clockT;
    if (!force && t - this.lastPublish < 0.2) return;
    const d = g.distance;
    const dq = Math.round(d / (d < 100 ? 5 : d < 1000 ? 10 : 100));
    const key = `${this.nextIdx}|${dq}|${Math.round(g.remainingDistance / 100)}|${Math.round(g.remainingTime / 30)}|${g.rerouting ? 1 : 0}|${g.arrived ? 1 : 0}|${Math.round((g.progressIndex ?? 0) * 0.5)}`;
    if (!force && key === this.publishKey) return;
    this.publishKey = key;
    this.lastPublish = t;
    this.ctx.ui.setGuidance(g);
  }
}

function lowerFirst(s: string): string {
  return s ? s[0].toLowerCase() + s.slice(1) : s;
}

function describeError(e: RouteError | undefined, name: string, reroute = false): string {
  const what = reroute ? 'Could not recalculate the route' : `No route to ${name}`;
  switch (e?.kind) {
    case 'noroute':
      return reroute ? `${what}: no road connection found.` : `${what}: no road connection found (island, closed area or too far?).`;
    case 'nosegment':
      return `${what}: no road near the start or the destination.`;
    case 'network':
      return reroute ? `${what}: routing service unreachable (offline?).` : `${what}: the routing service is unreachable (offline?). Try again later.`;
    case 'server':
      return `${what}: the routing service had a problem. Try again later.`;
    default:
      return `${what}.`;
  }
}
