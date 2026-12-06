import { describe, expect, it } from 'vitest';
import { GeoFrame } from '../core/geo';
import type { VehicleTelemetry } from '../core/types';
import { distanceKm, findAirport } from '../flight/airports';
import type { RoadSpawn } from '../world/roads';
import { sanitizeProfile, STORAGE_KEY } from './career';
import { CHARTER, charterFareUsd, landingMoodDelta, pickCharterDestination } from './charter';
import { pickAirportDestination, pickDestination, type DestEnv } from './destinations';
import { TaxiGame, type TaxiContext } from './index';
import { TRAITS } from './passenger';
import { TARIFFS } from './region';
import { mulberry32 } from './rng';
import type { Airfield, CareerProfile, CharterTrip, FareApi, FareHandle } from './types';

// ───────────────────────────── fakes (same style as taxi.test.ts) ─────────────────────────────

class FakeFare implements FareHandle {
  static next = 1000;
  readonly id = FakeFare.next++;
  readonly position: FareHandle['position'];
  state: FareHandle['state'] = 'waiting';
  arrived = false;
  constructor(x: number, z: number, readonly seed = 42) {
    this.position = { x, y: 0, z } as never;
  }
  approach(): void {
    this.state = 'approaching';
    this.arrived = true;
  }
  board(): void {
    this.state = 'gone';
  }
  release(): void {
    this.state = 'gone';
  }
}

class FakeStore {
  map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
}

const THUN = new GeoFrame(46.7548, 7.6296);
const BRN = findAirport('BRN')!;
/** the aircraft stand (placed 2 km east of the origin for the test; lat/lon of Bern Airport for the flight maths) */
const STAND: Airfield = { iata: 'BRN', name: 'Bern Airport', lat: BRN.lat, lon: BRN.lon, x: 2000, z: 0 };
const CITY = { licensed: true, rating: 3.5, ratedTrips: 10 };

interface Harness {
  game: TaxiGame;
  ctx: TaxiContext;
  tel: VehicleTelemetry;
  pending: FakeFare[];
  alighted: number[][];
  navs: ({ lat: number; lon: number; name: string } | null)[];
  toasts: string[];
  store: FakeStore;
  step(n: number, dt?: number, onFoot?: boolean): void;
}

function harness(
  opts: { profile?: Partial<CareerProfile>; rng?: () => number; store?: FakeStore; airfield?: Airfield | null; canFly?: boolean } = {},
): Harness {
  const store = opts.store ?? new FakeStore();
  if (opts.profile) store.setItem(STORAGE_KEY, JSON.stringify({ ...sanitizeProfile({}), ...opts.profile }));
  const pending: FakeFare[] = [];
  const alighted: number[][] = [];
  const navs: Harness['navs'] = [];
  const toasts: string[] = [];
  const clock = { t: 0 };
  const fares: FareApi = {
    requestFares: () => pending.filter((f) => f.state === 'waiting'),
    alight: (x, z, h, s) => alighted.push([x, z, h, s]),
  };
  const ctx: TaxiContext = {
    frame: THUN,
    fares,
    nearestRoad: (x, z) => ({ x, y: 0, z, heading: 0, cls: 'residential', name: 'Seestrasse', dist: 0 }) as unknown as RoadSpawn,
    placeNameAt: () => 'Thun',
    navigate: (p) => navs.push(p),
    rules: { speedLimit: 13.9, speeding: false, infringement: '', infringements: 0 } as TaxiContext['rules'],
    settings: () => ({ units: 'kmh' }) as never,
    toast: (t) => toasts.push(t),
    rng: opts.rng ?? (() => 0.1),
    now: () => clock.t,
    storage: store as never,
    airfield: opts.airfield === undefined ? () => STAND : () => opts.airfield ?? null,
    canFly: () => opts.canFly ?? true,
  };
  const tel = {
    position: { x: 0, y: 0, z: 0 },
    quaternion: { x: 0, y: 0, z: 0, w: 1 },
    speed: 0,
    accelLong: 0,
    accelLat: 0,
    impact: 0,
    horn: false,
    odometer: 0,
  } as unknown as VehicleTelemetry;
  const game = new TaxiGame(ctx);
  return {
    game, ctx, tel, pending, alighted, navs, toasts, store,
    step(n, dt = 0.1, onFoot = false) {
      for (let i = 0; i < n; i++) {
        clock.t += dt * 1000;
        game.update(tel, dt, onFoot);
      }
    },
  };
}

/** Drive straight to (x,z) at `speed` (odometer counts), then stop. */
function driveTo(h: Harness, x: number, z: number, speed = 10): void {
  const dt = 0.1;
  for (let guard = 0; guard < 100000; guard++) {
    const dx = x - h.tel.position.x;
    const dz = z - h.tel.position.z;
    const d = Math.hypot(dx, dz);
    const stepLen = speed * dt;
    if (d <= stepLen) {
      h.tel.position.x = x;
      h.tel.position.z = z;
      h.tel.odometer += d;
      break;
    }
    h.tel.position.x += (dx / d) * stepLen;
    h.tel.position.z += (dz / d) * stepLen;
    h.tel.odometer += stepLen;
    h.tel.speed = speed;
    h.step(1, dt);
  }
  h.tel.speed = 0;
}

function boardOne(h: Harness, seed = 42): FakeFare {
  const f = new FakeFare(h.tel.position.x + 3, h.tel.position.z, seed);
  h.pending.push(f);
  h.step(15);
  return f;
}

/** City driver near the stand, a charter passenger gets in and is driven to the aircraft, driver boards. */
function toFlying(h: Harness): CharterTrip {
  boardOne(h);
  const t = h.game.charter!;
  expect(t).not.toBeNull();
  driveTo(h, STAND.x - 30, STAND.z);
  h.step(1);
  expect(t.stage).toBe('boarding');
  h.game.flightEvent({ type: 'boarded' });
  expect(t.stage).toBe('flying');
  return t;
}

// ───────────────────────────── tests ─────────────────────────────

describe('airport runs', () => {
  const env = (airfield: Airfield | null): DestEnv => ({
    frame: THUN,
    nearestRoad: (x, z) => ({ x: x + 80, y: 0, z, heading: 0, cls: 'residential', name: 'Flughafenstrasse', dist: 80 }) as unknown as RoadSpawn,
    placeNameAt: () => '',
    units: 'kmh',
    airfield,
  });

  it('ends at the real airport: the aircraft stand when known, else the airport reference point', () => {
    const rng = () => 0.3;
    const standAtBern: Airfield = { ...STAND, x: 1234, z: -5678 };
    const a = pickAirportDestination(env(standAtBern), 0, 0, rng)!;
    expect(a.name).toBe('Bern Airport (BRN)');
    expect(a.airport).toBe(true);
    expect([a.x, a.z]).toEqual([1234, -5678]);
    expect(a.finalised).toBe(true); // never snapped to a kerb
    expect(a.arriveRadius).toBe(60);

    const b = pickAirportDestination(env(null), 0, 0, rng)!;
    const ref = THUN.toLocal(BRN.lat, BRN.lon);
    expect(b.x).toBeCloseTo(ref.x);
    expect(b.z).toBeCloseTo(ref.z);
    expect(b.distance).toBeGreaterThan(19000);
    expect(pickDestination(env(null), 'airport', 0, 0, rng).name).toBe('Bern Airport (BRN)');

    // nowhere near an airport (middle of the Atlantic): no airport destination, the generic premium ride remains
    const sea = new GeoFrame(40, -40);
    expect(pickAirportDestination({ ...env(null), frame: sea }, 0, 0, rng)).toBeNull();
  });

  it('an airport ride arrives within ~60 m of the stand without being moved to a kerb', () => {
    // top tier + rng 0.99 → airport job → Bern Airport (stand known)
    const stand: Airfield = { ...STAND, x: 9000, z: -18000 };
    const h = harness({ profile: { licensed: true, rating: 5, ratedTrips: 100 }, rng: () => 0.99, airfield: stand });
    h.ctx.nearestRoad = (x, z) => ({ x: x + 120, y: 0, z, heading: 0, cls: 'residential', name: 'X', dist: 120 }) as unknown as RoadSpawn;
    boardOne(h);
    expect(h.game.charter).toBeNull(); // 20 km from the stand: no charter offer
    const d = h.game.destination!;
    expect(d.name).toBe('Bern Airport (BRN)');
    h.tel.position.x = stand.x - 400;
    h.tel.position.z = stand.z;
    h.step(1);
    driveTo(h, stand.x - 50, stand.z);
    expect(h.game.destination!.x).toBe(stand.x);
    h.step(1);
    expect(h.game.hud.phase).toBe('arrived');
    expect(h.game.hud.receipt!.destination).toBe('Bern Airport (BRN)');
  });
});

describe('charter offers', () => {
  it('are offered only near an airfield, from City driver on, when the player can fly', () => {
    const offered = (h: Harness): boolean => {
      boardOne(h);
      return h.game.charter !== null;
    };
    expect(offered(harness({ profile: CITY }))).toBe(true);
    expect(offered(harness({ profile: { licensed: true, rating: 2 } }))).toBe(false); // Rookie
    expect(offered(harness({ profile: CITY, airfield: null }))).toBe(false);
    expect(offered(harness({ profile: CITY, airfield: { ...STAND, x: 9000 } }))).toBe(false); // > 6 km from the stand
    expect(offered(harness({ profile: CITY, canFly: false }))).toBe(false);
    // about one in three
    let n = 0;
    for (let s = 0; s < 60; s++) {
      const h = harness({ profile: CITY, rng: mulberry32(s) });
      if (offered(h)) n++;
    }
    expect(n).toBeGreaterThan(8);
    expect(n).toBeLessThan(35);
  });

  it('shows the charter fare before pickup and during the ride', () => {
    const h = harness({ profile: CITY });
    const f = new FakeFare(0, -60);
    h.pending.push(f, new FakeFare(0, -120));
    h.step(20);
    expect(h.game.hud.phase).toBe('cruising');
    expect(h.game.hud.banner).toMatch(/^Charter passenger waving/);
    expect(h.game.hud.destination).toMatch(/^✈ .+ \([A-Z0-9]{3}\) — \d+ km by air$/);
    h.tel.position.z = -60;
    h.tel.position.x = -3;
    h.step(15);
    expect(h.game.hud.phase).toBe('ride');
    const t = h.game.charter!;
    expect(t.stage).toBe('to-aircraft');
    expect(t.fromIata).toBe('BRN');
    expect(t.distanceKm).toBeGreaterThanOrEqual(120);
    expect(t.distanceKm).toBeLessThanOrEqual(700);
    const to = findAirport(t.toIata)!;
    expect(Math.abs(distanceKm(BRN.lat, BRN.lon, to.lat, to.lon) - t.distanceKm)).toBeLessThan(1);
    expect(t.airFareUsd).toBe(charterFareUsd(t.distanceKm, TRAITS[t.passenger.trait].payMul));
    expect(h.game.hud.destination).toBe(`✈ ${t.toName} (${t.toIata}) — ${t.distanceKm} km by air`);
    expect(h.game.hud.banner).toBe('Charter passenger: drive to your aircraft at Bern Airport');
    expect(h.navs.at(-1)!.name).toMatch(/Bern Airport/);
    expect(JSON.parse(JSON.stringify(t))).toEqual(t);
  });

  it('destination bands by tier and air fares', () => {
    const from = { iata: 'BRN', lat: BRN.lat, lon: BRN.lon };
    let rng = mulberry32(1);
    for (let i = 0; i < 30; i++) {
      const o = pickCharterDestination(from, 1, rng)!;
      expect(o.km).toBeGreaterThanOrEqual(120);
      expect(o.km).toBeLessThanOrEqual(700);
      expect(o.iata).not.toBe('BRN');
    }
    rng = mulberry32(2);
    let large = 0;
    for (let i = 0; i < 30; i++) {
      const o = pickCharterDestination(from, 4, rng)!;
      expect(o.km).toBeGreaterThanOrEqual(300);
      expect(o.km).toBeLessThanOrEqual(9000);
      if (findAirport(o.iata)!.large) large++;
    }
    expect(large).toBeGreaterThan(15);
    expect(charterFareUsd(640)).toBe(Math.round(CHARTER.fareBaseUsd + CHARTER.farePerKmUsd * 640));
    expect(charterFareUsd(640, 2)).toBe(2 * charterFareUsd(640));
  });

  it('landing scores move the mood, most for the nervous passenger', () => {
    expect(landingMoodDelta(TRAITS.relaxed, 90)).toBeGreaterThan(0);
    expect(landingMoodDelta(TRAITS.relaxed, 60)).toBe(0);
    expect(landingMoodDelta(TRAITS.relaxed, 20)).toBeLessThan(0);
    expect(landingMoodDelta(TRAITS.nervous, 20)).toBeLessThan(landingMoodDelta(TRAITS.relaxed, 20) * 2);
    expect(landingMoodDelta(TRAITS.nervous, 95)).toBeGreaterThan(landingMoodDelta(TRAITS.relaxed, 95));
  });
});

describe('charter flow', () => {
  it('pickup → stand → boarded → landed → last leg → paid, in one instance', () => {
    const h = harness({ profile: CITY });
    const cash0 = h.game.profile.cash;
    const rated0 = h.game.profile.ratedTrips;
    boardOne(h);
    const t = h.game.charter!;
    expect(t.stage).toBe('to-aircraft');
    driveTo(h, STAND.x - 40, STAND.z);
    expect(t.groundFareUsd).toBeGreaterThan(0);
    h.step(1);
    expect(t.stage).toBe('boarding');
    expect(h.game.hud.banner).toBe(`Get out (F), walk to the aircraft and board — ${t.passenger.name} comes along`);
    expect(h.navs.at(-1)).toBeNull();
    const ground = t.groundFareUsd;
    const fare = h.game.hud.fare;
    h.step(300, 0.1, true); // walking to the aircraft: meter stopped
    expect(h.game.hud.fare).toBe(fare);
    expect(t.groundFareUsd).toBe(ground);
    expect(h.alighted.length).toBe(0);

    h.game.flightEvent({ type: 'boarded' });
    expect(t.stage).toBe('flying');
    h.step(2, 0.1, true);
    expect(h.game.hud.banner).toBe(`Fly ${t.passenger.name} to ${t.toName} (${t.toIata})`);
    // flying: the parked taxi is far away, world reloads; nothing is cancelled, no fares requested
    h.tel.position.x = 50000;
    h.pending.push(new FakeFare(50003, 0));
    h.step(300, 0.1, true);
    h.game.reset();
    h.step(10, 0.1, true);
    expect(h.game.charter).toBe(t);
    expect(t.stage).toBe('flying');
    expect(h.pending.at(-1)!.state).toBe('waiting');

    const mood0 = (t.passenger.mood = Math.min(t.passenger.mood, 0.8));
    h.game.flightEvent({ type: 'landed', iata: t.toIata, score: 92 });
    expect(t.stage).toBe('landed');
    expect(t.passenger.mood).toBeGreaterThan(mood0);
    h.step(5, 0.1, true);
    expect(h.game.hud.banner).toBe(`Get into your taxi — ${t.passenger.name} still needs a ride into town`);
    // taxi delivered next to the aircraft; the driver gets in
    h.tel.position.x = 0;
    h.tel.position.z = 0;
    h.step(1);
    const dest = h.game.destination!;
    expect(dest).not.toBeNull();
    expect(dest.job).toBe('crosstown');
    expect(h.navs.at(-1)).toMatchObject({ name: dest.name });
    expect(h.game.hud.fare).toBeGreaterThan(ground * TARIFFS.CHF.perUsd);
    driveTo(h, dest.x, dest.z);
    h.step(1);
    expect(h.game.hud.phase).toBe('arrived');
    const r = h.game.hud.receipt!;
    const airLocal = t.airFareUsd * TARIFFS.CHF.perUsd;
    expect(r.fare).toBeGreaterThanOrEqual(airLocal);
    expect(r.destination).toContain(t.toIata);
    expect(h.game.profile.cash - cash0).toBeGreaterThanOrEqual(t.airFareUsd);
    expect(h.game.profile.ratedTrips).toBe(rated0 + 1);
    expect(h.game.profile.trips).toBe(1);
    expect(h.alighted.length).toBe(1);
    expect(h.game.charter).toBeNull();
    h.step(70);
    expect(h.game.hud.phase).toBe('cruising');
  });

  it('continues on a fresh instance after the world rebuild (resumeCharter)', () => {
    const store = new FakeStore();
    const a = harness({ profile: CITY, store });
    const t = toFlying(a);
    const trip = JSON.parse(JSON.stringify(a.game.charter)) as CharterTrip;
    a.game.dispose();

    // new world at the destination: no airfield known yet, not near the old stand
    const b = harness({ store, airfield: null });
    const cash0 = b.game.profile.cash;
    const rated0 = b.game.profile.ratedTrips;
    b.step(5, 0.1, true);
    b.game.resumeCharter(trip);
    const c = b.game.charter!;
    expect(c.stage).toBe('flying');
    expect(c.passenger.name).toBe(t.passenger.name);
    expect(b.game.hud.passenger!.name).toBe(t.passenger.name);
    expect(b.game.hud.phase).toBe('ride');
    b.game.reset();
    b.step(20, 0.1, true);
    expect(b.game.charter).toBe(c);
    b.game.flightEvent({ type: 'landed', iata: trip.toIata, score: 60 });
    expect(c.stage).toBe('landed');
    // round-trip again while landed (another rebuild)
    const trip2 = JSON.parse(JSON.stringify(b.game.charter)) as CharterTrip;
    const b2 = harness({ store, airfield: null });
    b2.game.resumeCharter(trip2);
    b2.step(3, 0.1, true);
    expect(b2.game.charter!.stage).toBe('landed');
    b2.step(1);
    const dest = b2.game.destination!;
    expect(dest).not.toBeNull();
    driveTo(b2, dest.x, dest.z);
    b2.step(1);
    expect(b2.game.hud.phase).toBe('arrived');
    expect(b2.game.hud.receipt!.fare).toBeGreaterThanOrEqual(trip.airFareUsd * TARIFFS.CHF.perUsd);
    expect(b2.game.profile.cash - cash0).toBeGreaterThanOrEqual(trip.airFareUsd);
    expect(b2.game.profile.ratedTrips).toBe(rated0 + 1);
    expect(b2.alighted.length).toBe(1);
    expect(b2.game.charter).toBeNull();
  });

  it('landing at the wrong airport keeps flying (one toast)', () => {
    const h = harness({ profile: CITY });
    const t = toFlying(h);
    h.game.flightEvent({ type: 'landed', iata: 'ZZZ', score: 95 });
    h.game.flightEvent({ type: 'landed', iata: 'ZZZ', score: 95 });
    expect(t.stage).toBe('flying');
    expect(h.toasts.filter((x) => x.includes('not the destination')).length).toBe(1);
    h.game.flightEvent({ type: 'landed', iata: '', score: 95 });
    expect(t.stage).toBe('flying');
    h.step(1); // in the taxi while flying (e.g. got out at a wrong airport): nothing starts
    expect(h.game.destination).toBeNull();
    h.game.flightEvent({ type: 'landed', iata: t.toIata.toLowerCase(), score: 50 });
    expect(t.stage).toBe('landed');
  });

  it('driving off in the taxi instead of flying on gives the trip up', () => {
    const h = harness({ profile: CITY });
    toFlying(h);
    h.game.flightEvent({ type: 'landed', iata: 'BRN', score: 80 }); // back where we started
    const rating0 = h.game.profile.rating;
    driveTo(h, h.tel.position.x - 900, 0);
    expect(h.game.charter).not.toBeNull();
    driveTo(h, h.tel.position.x - 150, 0);
    expect(h.game.charter).toBeNull();
    expect(h.game.hud.receipt!.stars).toBe(1);
    expect(h.game.hud.receipt!.total).toBe(0);
    expect(h.game.profile.rating).toBeLessThan(rating0);
  });

  it('a crash fails the trip: no pay, one star', () => {
    const h = harness({ profile: CITY });
    const rating0 = h.game.profile.rating;
    const cash0 = h.game.profile.cash;
    toFlying(h);
    h.game.flightEvent({ type: 'crashed' });
    expect(h.game.charter).toBeNull();
    expect(h.game.hud.phase).toBe('arrived');
    expect(h.game.hud.receipt!.stars).toBe(1);
    expect(h.game.hud.receipt!.total).toBe(0);
    expect(h.game.profile.ratedTrips).toBe(CITY.ratedTrips + 1);
    expect(h.game.profile.rating).toBeLessThan(rating0);
    expect(h.game.profile.cash).toBe(cash0);
    expect(h.alighted.length).toBe(0);
  });

  it('reset() keeps a flying charter but drops one on the way to the aircraft', () => {
    const h = harness({ profile: CITY });
    const t = toFlying(h);
    h.game.reset();
    expect(h.game.charter).toBe(t);
    expect(h.game.hud.passenger).toBe(t.passenger);

    const g = harness({ profile: CITY });
    boardOne(g);
    expect(g.game.charter!.stage).toBe('to-aircraft');
    g.game.reset();
    expect(g.game.charter).toBeNull();
    expect(g.game.hud.phase).toBe('cruising');
    expect(g.game.profile.ratedTrips).toBe(CITY.ratedTrips);
  });

  it('driving away from the stand while boarding abandons the passenger', () => {
    const h = harness({ profile: CITY });
    boardOne(h);
    driveTo(h, STAND.x - 30, STAND.z);
    h.step(1);
    expect(h.game.charter!.stage).toBe('boarding');
    h.tel.position.x = STAND.x - 400;
    h.tel.speed = 10;
    h.step(1);
    expect(h.game.charter).toBeNull();
    expect(h.game.hud.phase).toBe('arrived');
    expect(h.game.hud.receipt!.stars).toBe(1);
    expect(h.alighted.length).toBe(1);
  });
});
