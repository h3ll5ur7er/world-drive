import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { GeoFrame } from '../core/geo';
import { DEFAULT_SETTINGS, makeGroundHit, type GroundHit, type Settings, type VehicleTelemetry } from '../core/types';
import { formatDistance, formatDuration, instructionText, ordinal, spokenDistance, spokenInstruction, streetLabel, type StepInfo } from './format';
import { Navigator, type NavGuidance, type NavPlace } from './index';
import { fetchRoute, routeUrl, ROUTING_ENDPOINTS } from './osrm';
import { decodePolyline, encodePolyline } from './polyline';
import { OffRouteDetector, RateLimiter, RouteTracker, haversine, routeFromOsrm, type OsrmResponse } from './route';

import thunBern from './fixtures/thun-bern.json';
import thunLocal from './fixtures/thun-local.json';
import thunSpiez from './fixtures/thun-spiez.json';

const FIXTURES: Record<string, unknown> = { 'thun-bern.json': thunBern, 'thun-local.json': thunLocal, 'thun-spiez.json': thunSpiez };
const fixture = (name: string): OsrmResponse => structuredClone(FIXTURES[name]) as OsrmResponse;
const frame = new GeoFrame(46.7548, 7.6296);

describe('polyline6', () => {
  it('decodes the reference example (precision 5) and round-trips precision 6', () => {
    // Google's documented example
    const p = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@', 5);
    expect(Array.from(p)).toEqual([38.5, -120.2, 40.7, -120.95, 43.252, -126.453]);
    const pts = [46.754993, 7.629888, 46.754783, 7.630308, -33.9, 151.2, 0, 0];
    const back = decodePolyline(encodePolyline(pts, 6), 6);
    for (let i = 0; i < pts.length; i++) expect(back[i]).toBeCloseTo(pts[i], 6);
  });

  it('decodes an OSRM step geometry starting at its manoeuvre', () => {
    const st = fixture('thun-spiez.json').routes![0].legs[0].steps[1];
    const g = decodePolyline(st.geometry, 6);
    expect(g[0]).toBeCloseTo(st.maneuver.location[1], 6);
    expect(g[1]).toBeCloseTo(st.maneuver.location[0], 6);
    expect(g.length).toBeGreaterThan(20);
  });
});

describe('route parsing', () => {
  for (const name of ['thun-local.json', 'thun-spiez.json', 'thun-bern.json']) {
    it(`builds a consistent route from ${name}`, () => {
      const res = fixture(name);
      const r = routeFromOsrm(res, frame);
      const osrm = res.routes![0];
      expect(r.steps.length).toBe(osrm.legs[0].steps.length);
      // geometric length within 1 % of OSRM's distance
      expect(Math.abs(r.distance - osrm.distance) / osrm.distance).toBeLessThan(0.01);
      let prev = -1;
      for (const s of r.steps) {
        expect(s.index).toBeGreaterThanOrEqual(prev);
        prev = s.index;
        // manoeuvre point sits on the polyline at its index
        expect(haversine(s.lat, s.lon, r.ll[2 * s.index], r.ll[2 * s.index + 1])).toBeLessThan(0.5);
      }
      expect(r.steps[r.steps.length - 1].type).toBe('arrive');
      expect(r.steps[r.steps.length - 1].along).toBeCloseTo(r.distance, 3);
      expect(r.remainingTime(0, 0)).toBeCloseTo(osrm.duration, 0);
    });
  }

  it('folds "exit roundabout" steps (silent) and keeps exit numbers', () => {
    const r = routeFromOsrm(fixture('thun-bern.json'), frame);
    const ex = r.steps.filter((s) => s.type === 'exit roundabout' || s.type === 'exit rotary');
    expect(ex.length).toBeGreaterThan(3);
    expect(ex.every((s) => s.silent)).toBe(true);
    const rb = r.steps.filter((s) => s.type === 'roundabout');
    expect(rb.every((s) => s.exit > 0 && !s.silent)).toBe(true);
    expect(r.steps[0].silent).toBe(true); // depart
  });

  it('scales the remaining time by the remaining distance', () => {
    const r = routeFromOsrm(fixture('thun-local.json'), frame);
    const half = r.distance / 2;
    const st = r.stepAt(half);
    const t = r.remainingTime(half, st);
    expect(t).toBeGreaterThan(0.2 * r.duration);
    expect(t).toBeLessThan(0.8 * r.duration);
    expect(r.remainingTime(r.distance, r.steps.length - 1)).toBeCloseTo(0, 3);
  });
});

describe('projection', () => {
  const r = routeFromOsrm(fixture('thun-bern.json'), frame);

  it('tracks progress along a long route with a windowed search', () => {
    const tr = new RouteTracker(r);
    let lastAlong = -1;
    // drive along the polyline in 15 m steps with a 3 m lateral offset
    for (let s = 0; s < 6000; s += 15) {
      const i = Math.max(0, r.cum.findIndex((c) => c >= s) - 1);
      const t = (s - r.cum[i]) / Math.max(1e-6, r.cum[i + 1] - r.cum[i]);
      const dx = r.x[i + 1] - r.x[i];
      const dz = r.z[i + 1] - r.z[i];
      const l = Math.hypot(dx, dz) || 1;
      const x = r.x[i] + dx * t - (dz / l) * 3;
      const z = r.z[i] + dz * t + (dx / l) * 3;
      expect(tr.update(x, z, dx / l, dz / l)).toBe(true);
      expect(tr.dist).toBeLessThan(3.5);
      expect(Math.abs(tr.along - s)).toBeLessThan(4);
      expect(tr.along).toBeGreaterThanOrEqual(lastAlong - 0.5);
      lastAlong = tr.along;
    }
  });

  it('finds the car again after a teleport (full search)', () => {
    const tr = new RouteTracker(r);
    const k = Math.floor(r.length * 0.7);
    expect(tr.update(r.x[k] + 2, r.z[k], 0, 0)).toBe(false);
    expect(tr.full(r.x[k] + 2, r.z[k], 0, 0)).toBe(true);
    expect(Math.abs(tr.along - r.cum[k])).toBeLessThan(5);
    expect(tr.dist).toBeLessThan(2.5);
  });
});

describe('off-route detection and rate limiting', () => {
  it('needs a sustained deviation', () => {
    const d = new OffRouteDetector(35, 2.5, 4);
    for (let i = 0; i < 20; i++) expect(d.update(40, 1, 10, 0.1)).toBe(false); // 2.0 s
    // a moment back on the route decays the timer
    d.update(5, 1, 10, 0.5);
    for (let i = 0; i < 10; i++) expect(d.update(40, 1, 10, 0.1)).toBe(false);
    let fired = false;
    for (let i = 0; i < 30 && !fired; i++) fired = d.update(40, 1, 10, 0.1);
    expect(fired).toBe(true);
  });

  it('detects driving the wrong way', () => {
    const d = new OffRouteDetector();
    let t = 0;
    while (!d.update(2, -0.95, 12, 0.1)) t += 0.1;
    expect(t).toBeGreaterThan(3.8);
    expect(t).toBeLessThan(4.3);
    // slow manoeuvring (parking) is not "wrong way"
    const d2 = new OffRouteDetector();
    for (let i = 0; i < 100; i++) expect(d2.update(2, -1, 1.5, 0.1)).toBe(false);
  });

  it('limits reroutes to one per 5 s with exponential back-off on errors', () => {
    const l = new RateLimiter(5, 60);
    expect(l.canRequest(0)).toBe(true);
    l.request(0);
    expect(l.canRequest(4.9)).toBe(false);
    expect(l.canRequest(5)).toBe(true);
    l.request(5);
    l.failure(5.5); // 5·2 = 10 s
    expect(l.canRequest(15)).toBe(false);
    expect(l.canRequest(15.5)).toBe(true);
    l.request(16);
    l.failure(16.2); // 20 s
    expect(l.wait(16.2)).toBeCloseTo(20, 5);
    for (let i = 0; i < 10; i++) l.failure(100);
    expect(l.wait(100)).toBeLessThanOrEqual(60);
    l.success();
    l.request(200);
    expect(l.canRequest(205)).toBe(true);
  });
});

describe('instruction text', () => {
  const base: StepInfo = { type: 'turn', modifier: 'left', exit: 0, name: '', ref: '', destinations: '', rotaryName: '', bearingAfter: 0, drivingSide: 'right' };
  const st = (o: Partial<StepInfo>): StepInfo => ({ ...base, ...o });

  it('phrases turns, roundabouts, forks, ramps and arrival', () => {
    expect(instructionText(st({ name: 'Seestrasse' }))).toBe('Turn left onto Seestrasse');
    expect(instructionText(st({ modifier: 'slight right', name: 'Seestrasse' }))).toBe('Turn slightly right onto Seestrasse');
    expect(instructionText(st({ modifier: 'sharp left' }))).toBe('Turn sharp left');
    expect(instructionText(st({ modifier: 'uturn' }))).toBe('Make a U-turn');
    expect(instructionText(st({ type: 'roundabout', modifier: 'right', exit: 2, name: 'Burgstrasse', ref: '6' }))).toBe('At the roundabout, take the 2nd exit onto Burgstrasse (6)');
    expect(instructionText(st({ type: 'rotary', modifier: 'right', exit: 1, name: 'Freienhofgasse', rotaryName: 'Maulbeerplatz' }))).toBe('At Maulbeerplatz, take the 1st exit onto Freienhofgasse');
    expect(instructionText(st({ type: 'fork', modifier: 'slight left', destinations: 'A6: Bern, Kiesen' }))).toBe('Keep left at the fork towards Bern, Kiesen');
    expect(instructionText(st({ type: 'off ramp', modifier: 'slight right', destinations: 'Spiez, Faulensee, Aeschi' }))).toBe('Take the exit towards Spiez, Faulensee');
    expect(instructionText(st({ type: 'merge', modifier: 'slight left', ref: 'A6' }))).toBe('Merge left onto A6');
    expect(instructionText(st({ type: 'end of road', modifier: 'right', name: 'Muristrasse' }))).toBe('At the end of the road, turn right onto Muristrasse');
    expect(instructionText(st({ type: 'depart', modifier: 'right', name: 'Bahnhofplatz', bearingAfter: 135 }))).toBe('Head southeast on Bahnhofplatz');
    expect(instructionText(st({ type: 'arrive', modifier: 'right' }), 'Spiez')).toBe('Arrive at Spiez, on the right');
    expect(instructionText(st({ type: 'arrive', modifier: 'straight' }))).toBe('Arrive at your destination');
    expect(instructionText(st({ type: 'new name', modifier: 'straight', name: 'Kramgasse' }))).toBe('Continue onto Kramgasse');
    expect(spokenInstruction(st({ type: 'roundabout', modifier: 'right', exit: 3, name: 'Seestrasse' }))).toBe('At the roundabout, take the third exit onto Seestrasse');
    expect(streetLabel(st({ destinations: 'A6: Bern, Kiesen' }))).toBe('towards Bern, Kiesen');
  });

  it('generates text for every recorded step', () => {
    for (const name of ['thun-local.json', 'thun-spiez.json', 'thun-bern.json']) {
      const r = routeFromOsrm(fixture(name), frame);
      for (const s of r.steps) {
        const t = instructionText(s, 'Dest');
        expect(t.length).toBeGreaterThan(5);
        expect(t).not.toMatch(/undefined|NaN|\s{2}/);
      }
    }
  });

  it('formats distances in metric and imperial units', () => {
    expect(formatDistance(3, 'kmh')).toBe('5 m');
    expect(formatDistance(47, 'kmh')).toBe('45 m');
    expect(formatDistance(234, 'kmh')).toBe('230 m');
    expect(formatDistance(780, 'kmh')).toBe('800 m');
    expect(formatDistance(990, 'kmh')).toBe('1.0 km');
    expect(formatDistance(1234, 'kmh')).toBe('1.2 km');
    expect(formatDistance(23456, 'kmh')).toBe('23 km');
    expect(formatDistance(100, 'mph')).toBe('350 ft');
    expect(formatDistance(20, 'mph')).toBe('70 ft');
    expect(formatDistance(100, 'mph', 'yd')).toBe('110 yd');
    expect(formatDistance(500, 'mph')).toBe('0.3 mi');
    expect(formatDistance(20000, 'mph')).toBe('12 mi');
    expect(spokenDistance(300, 'kmh')).toBe('300 metres');
    expect(spokenDistance(1200, 'kmh')).toBe('1.2 kilometres');
    expect(spokenDistance(400, 'mph')).toBe('a quarter mile');
    expect(formatDuration(42)).toBe('40 s');
    expect(formatDuration(549.5)).toBe('9 min');
    expect(formatDuration(3700)).toBe('1 h 02 min');
    expect(ordinal(1) + ordinal(2) + ordinal(3) + ordinal(11) + ordinal(22)).toBe('1st2nd3rd11th22nd');
  });
});

describe('routing requests', () => {
  it('adds the start bearing and retries without it on NoSegment, then falls back to the second server', async () => {
    const urls: string[] = [];
    const answers: [number, unknown][] = [
      [400, { code: 'NoSegment', message: 'Could not find a matching segment for coordinate 0' }],
      [503, null],
      [200, fixture('thun-local.json')],
    ];
    const fake = async (url: string) => {
      urls.push(url);
      const [status, body] = answers.shift()!;
      return { ok: status === 200, status, json: async () => (body === null ? Promise.reject(new Error('bad json')) : body) };
    };
    const res = await fetchRoute({ fromLat: 46.75, fromLon: 7.63, toLat: 46.77, toLon: 7.65, bearing: 315 }, undefined, fake);
    expect(res.code).toBe('Ok');
    expect(urls[0]).toContain('bearings=315,60;');
    expect(urls[0].startsWith(ROUTING_ENDPOINTS[0])).toBe(true);
    expect(urls[1]).not.toContain('bearings');
    expect(urls[2].startsWith(ROUTING_ENDPOINTS[1])).toBe(true);
    expect(routeUrl(ROUTING_ENDPOINTS[0], { fromLat: 1, fromLon: 2, toLat: 3, toLon: 4 })).toContain('2.000000,1.000000;4.000000,3.000000?overview=false&geometries=polyline6&steps=true');
  });

  it('does not retry a definite NoRoute on the other server', async () => {
    let n = 0;
    const fake = async () => {
      n++;
      return { ok: false, status: 400, json: async () => ({ code: 'NoRoute', message: 'Impossible route between points' }) };
    };
    await expect(fetchRoute({ fromLat: 0, fromLon: 0, toLat: 1, toLon: 1 }, undefined, fake)).rejects.toMatchObject({ kind: 'noroute' });
    expect(n).toBe(1);
  });
});

// ───────────────────────── Navigator end-to-end (fake fetch / UI / ground) ─────────────────────────

function makeTel(): VehicleTelemetry {
  return {
    position: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
    velocity: new THREE.Vector3(),
    speed: 0,
  } as unknown as VehicleTelemetry;
}

function setPose(tel: VehicleTelemetry, x: number, z: number, dirX: number, dirZ: number, speed: number) {
  tel.position.set(x, 560.5, z);
  // forward is −Z local; heading angle around +Y
  tel.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-dirX, -dirZ));
  tel.speed = speed;
}

function harness(responses: OsrmResponse[]) {
  let clock = 0;
  const calls: string[] = [];
  const said: string[] = [];
  const toasts: string[] = [];
  const guidance: (NavGuidance | null)[] = [];
  const routes: ({ lat: number; lon: number }[] | null)[] = [];
  const settings: Settings = { ...DEFAULT_SETTINGS, voiceGuidance: true };
  const nav = new Navigator({
    frame,
    scene: new THREE.Scene(),
    ground: {
      sample: (_x: number, _z: number, out: GroundHit) => {
        out.height = 560;
        return true;
      },
      heightAt: () => 560,
    },
    ui: {
      setRoute: (r) => routes.push(r),
      setGuidance: (g) => guidance.push(g ? { ...g } : null),
    },
    settings: () => settings,
    toast: (t) => toasts.push(t),
    now: () => clock,
    speak: (t) => said.push(t),
    fetch: async (url: string) => {
      calls.push(url);
      const body = responses.length > 1 ? responses.shift()! : responses[0];
      return { ok: true, status: 200, json: async () => body };
    },
  });
  return {
    nav,
    calls,
    said,
    toasts,
    guidance,
    routes,
    settings,
    tick(tel: VehicleTelemetry, dt: number) {
      clock += dt;
      nav.update(tel, dt);
    },
    get clock() {
      return clock;
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Navigator', () => {
  const res = fixture('thun-local.json');
  const route = routeFromOsrm(res, frame);
  const dest: NavPlace = { lat: 46.77, lon: 7.65, name: 'Ziegeleistrasse' };
  // pose on the route at `s` metres
  const poseAt = (tel: VehicleTelemetry, s: number, lateral = 0, speed = 12) => {
    const i = Math.max(0, Math.min(route.length - 2, route.cum.findIndex((c) => c > s) - 1));
    const t = Math.max(0, Math.min(1, (s - route.cum[i]) / Math.max(1e-6, route.cum[i + 1] - route.cum[i])));
    const dx = route.x[i + 1] - route.x[i];
    const dz = route.z[i + 1] - route.z[i];
    const l = Math.hypot(dx, dz) || 1;
    setPose(tel, route.x[i] + dx * t - (dz / l) * lateral, route.z[i] + dz * t + (dx / l) * lateral, dx / l, dz / l, speed);
  };

  it('routes, guides, reroutes (rate-limited) and arrives', async () => {
    const h = harness([res]);
    const tel = makeTel();
    poseAt(tel, 0, 0, 0);
    expect(await h.nav.setDestination(dest, tel)).toBe(true);
    expect(h.nav.active).toBe(true);
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]).toContain('steps=true');
    expect(h.routes.at(-1)!.length).toBe(route.length);
    const g0 = h.guidance.at(-1)!;
    expect(g0.maneuver).toBe('turn');
    expect(g0.modifier).toBe('left');
    expect(g0.street).toBe('Bahnhofstrasse');
    expect(g0.distance).toBeGreaterThan(35);
    expect(g0.distance).toBeLessThan(45);
    expect(g0.remainingDistance).toBeCloseTo(route.distance, -1);
    expect(h.said[0]).toMatch(/^Head southeast on Bahnhofplatz\. In 40 metres, turn left onto Bahnhofstrasse\.$/);

    // drive the first 1.5 km at 12 m/s
    let prevRem = Infinity;
    for (let s = 0; s < 1500; s += 12 * 0.1) {
      poseAt(h.nav ? tel : tel, s);
      h.tick(tel, 0.1);
      const g = h.nav.guidance!;
      expect(g.rerouting).toBe(false);
      expect(g.remainingDistance).toBeLessThanOrEqual(prevRem + 0.01);
      prevRem = g.remainingDistance;
    }
    expect(h.calls.length).toBe(1);
    expect(h.nav.progress!.along).toBeGreaterThan(1490);
    // roundabout instructions were spoken with spelled-out exits
    expect(h.said.some((t) => /take the second exit/.test(t))).toBe(true);
    expect(h.said.some((t) => /^In \d+ metres, /.test(t))).toBe(true);
    const g = h.nav.guidance!;
    expect(g.remainingTime).toBeGreaterThan(0);
    expect(g.remainingTime).toBeLessThan(route.duration);

    // leave the route: 80 m to the side
    const before = h.calls.length;
    poseAt(tel, 1500, 80);
    for (let i = 0; i < 20; i++) h.tick(tel, 0.1); // 2 s: not yet
    expect(h.nav.isRerouting).toBe(false);
    for (let i = 0; i < 10; i++) h.tick(tel, 0.1); // 3 s
    expect(h.nav.isRerouting).toBe(true);
    expect(h.said.at(-1)).toBe('Recalculating.');
    expect(h.calls.length).toBe(before + 1);
    expect(h.calls.at(-1)).toContain('bearings=');
    await flush();
    await flush();
    // the fake server returns the same route, which is still 80 m away → off again, but ≥ 5 s later
    for (let i = 0; i < 100; i++) h.tick(tel, 0.1); // 10 s
    const n10 = h.calls.length;
    expect(n10 - before).toBeLessThanOrEqual(3);
    expect(n10 - before).toBeGreaterThanOrEqual(2);

    // teleport onto the route near the end: progress jumps, then arrival
    poseAt(tel, route.distance - 200);
    for (let i = 0; i < 40; i++) h.tick(tel, 0.1);
    await flush();
    expect(h.nav.isRerouting).toBe(false);
    expect(h.nav.progress!.along).toBeGreaterThan(route.distance - 210);
    for (let s = route.distance - 200; s < route.distance; s += 1.2) {
      poseAt(tel, s);
      h.tick(tel, 0.1);
    }
    expect(h.guidance.at(-1)?.arrived).toBe(true);
    expect(h.guidance.at(-1)?.text).toBe('You have arrived at Ziegeleistrasse');
    expect(h.said.at(-1)).toBe('You have arrived at your destination.');
    for (let i = 0; i < 70; i++) h.tick(tel, 0.1);
    expect(h.nav.active).toBe(false);
    expect(h.guidance.at(-1)).toBeNull();
    expect(h.routes.at(-1)).toBeNull();
    h.nav.dispose();
  });

  it('reports failures and clears guidance', async () => {
    const h = harness([{ code: 'NoRoute', message: 'Impossible route between points' }]);
    const tel = makeTel();
    poseAt(tel, 0);
    expect(await h.nav.setDestination(dest, tel)).toBe(false);
    expect(h.nav.active).toBe(false);
    expect(h.toasts.at(-1)).toMatch(/No route to Ziegeleistrasse/);
  });

  it('cancels with null and stays silent when voice guidance is off', async () => {
    const h = harness([res]);
    h.settings.voiceGuidance = false;
    const tel = makeTel();
    poseAt(tel, 0);
    await h.nav.setDestination(dest, tel);
    expect(h.said.length).toBe(0);
    await h.nav.setDestination(null, tel);
    expect(h.nav.active).toBe(false);
    expect(h.guidance.at(-1)).toBeNull();
    expect(h.toasts.at(-1)).toBe('Navigation ended');
  });
});

// keep the import used for type-only helpers
void makeGroundHit;
