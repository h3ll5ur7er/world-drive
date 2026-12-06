import { describe, expect, it } from 'vitest';
import { GeoFrame } from '../core/geo';
import type { VehicleTelemetry } from '../core/types';
import type { RoadSpawn } from '../world/roads';
import {
  examRating,
  JOB_PAY,
  JOB_RANGE,
  loadProfile,
  recordVisit,
  sanitizeProfile,
  STORAGE_KEY,
  tierIndex,
  tierProgress,
  TIERS,
  updateRating,
  type JobType,
} from './career';
import { pickDestination, type DestEnv } from './destinations';
import { makePassenger, Mood, newMoodInput, TRAITS, type Passenger } from './passenger';
import { regionAt, roundCash, TARIFFS } from './region';
import { mulberry32 } from './rng';
import { TaxiGame, type TaxiContext } from './index';
import type { CareerProfile, FareApi, FareHandle, FareTrait } from './types';

// ───────────────────────────── fakes ─────────────────────────────

class FakeFare implements FareHandle {
  static next = 1;
  readonly id = FakeFare.next++;
  readonly position: { x: number; y: number; z: number } & FareHandle['position'];
  state: FareHandle['state'] = 'waiting';
  arrived = false;
  approachTo: [number, number] | null = null;
  constructor(x: number, z: number, readonly seed = 42) {
    this.position = { x, y: 0, z } as never;
  }
  approach(x: number, z: number): void {
    this.state = 'approaching';
    this.approachTo = [x, z];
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

interface Harness {
  game: TaxiGame;
  ctx: TaxiContext;
  tel: VehicleTelemetry;
  pending: FakeFare[];
  alighted: number[][];
  navs: ({ lat: number; lon: number; name: string } | null)[];
  store: FakeStore;
  clock: { t: number };
  roadRadius: { r: number };
  rules: TaxiContext['rules'];
  step(n: number, dt?: number, onFoot?: boolean): void;
}

const THUN = new GeoFrame(46.7548, 7.6296);

function harness(opts: { profile?: Partial<CareerProfile>; rng?: () => number; store?: FakeStore } = {}): Harness {
  const store = opts.store ?? new FakeStore();
  if (opts.profile) store.setItem(STORAGE_KEY, JSON.stringify({ ...sanitizeProfile({}), ...opts.profile }));
  const pending: FakeFare[] = [];
  const alighted: number[][] = [];
  const navs: Harness['navs'] = [];
  const clock = { t: 0 };
  const roadRadius = { r: 1e9 };
  const fares: FareApi = {
    requestFares: () => pending.filter((f) => f.state === 'waiting'),
    alight: (x, z, h, s) => alighted.push([x, z, h, s]),
  };
  const rules = { speedLimit: 13.9, speeding: false, infringement: '', infringements: 0 };
  const ctx: TaxiContext = {
    frame: THUN,
    fares,
    // every point within roadRadius of the origin "is a road"
    nearestRoad: (x, z) =>
      Math.hypot(x, z) < roadRadius.r ? ({ x, y: 0, z, heading: 0, cls: 'residential', name: 'Seestrasse', dist: 0 } as unknown as RoadSpawn) : null,
    placeNameAt: (x, z) => (Math.hypot(x, z) < 3000 ? 'Thun' : ''),
    navigate: (p) => navs.push(p),
    rules,
    settings: () => ({ units: 'kmh' }) as never,
    toast: () => {},
    rng: opts.rng ?? mulberry32(7),
    now: () => clock.t,
    storage: store as never,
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
  const h: Harness = {
    game, ctx, tel, pending, alighted, navs, store, clock, roadRadius, rules,
    step(n, dt = 0.1, onFoot = false) {
      for (let i = 0; i < n; i++) {
        clock.t += dt * 1000;
        game.update(tel, dt, onFoot);
      }
    },
  };
  return h;
}

/** Drive in a straight line to (x,z) at `speed`, counting the odometer, then stop. */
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
    if (h.game.hud.phase !== 'ride') return;
  }
  h.tel.speed = 0;
}

function boardOne(h: Harness, seed = 42): FakeFare {
  const f = new FakeFare(3, 0, seed);
  h.pending.push(f);
  h.step(15); // request (≤ 1 s) + stop next to them → pickup → arrived → board
  return f;
}

// ───────────────────────────── tests ─────────────────────────────

describe('licence and exam', () => {
  it('is off without a licence and maps exam results to the initial rating', () => {
    const h = harness();
    h.step(3);
    expect(h.game.hud.phase).toBe('off');
    expect(h.game.profile.licensed).toBe(false);
    h.game.setExamResult(null);
    expect(h.game.profile.licensed).toBe(true);
    expect(h.game.profile.rating).toBe(2);
    expect(h.game.profile.examScore).toBe(-1);
    expect(h.game.hud.phase).toBe('cruising');
    expect(h.game.hud.rank).toBe('Rookie');

    const h2 = harness();
    h2.game.setExamResult({ score: 82, passed: true, rating: 3.7, items: [], verdict: '' });
    expect(h2.game.profile.rating).toBeCloseTo(3.7);
    expect(h2.game.profile.examScore).toBe(82);
    expect(examRating({ score: 50, passed: false, rating: NaN, items: [], verdict: '' })).toBe(2.5);
  });

  it('pauses while the exam runs', () => {
    let exam = true;
    const h = harness({ profile: { licensed: true, rating: 3 } });
    h.ctx.examActive = () => exam;
    h.step(2);
    expect(h.game.hud.phase).toBe('off');
    exam = false;
    h.step(1);
    expect(h.game.hud.phase).toBe('cruising');
  });
});

describe('fare lifecycle', () => {
  it('cruising → pickup → ride → arrived → cruising with the tariff meter', () => {
    const h = harness();
    h.game.setExamResult(null);
    expect(regionAt(46.75, 7.63).tariff.code).toBe('CHF');
    const f = new FakeFare(3, 0);
    h.pending.push(f);
    h.step(11);
    // car faces -Z (identity quaternion), right = +X: rear right door at (1.6, 0.6)
    expect(f.approachTo).not.toBeNull();
    expect(f.approachTo![0]).toBeCloseTo(1.6);
    expect(f.approachTo![1]).toBeCloseTo(0.6);
    h.step(1);
    expect(f.state).toBe('gone');
    expect(h.game.hud.phase).toBe('ride');
    const p = h.game.hud.passenger!;
    expect(p.name).toBeTruthy();
    expect(TRAITS[p.trait].label).toBe(p.traitLabel);
    const dest = h.game.destination!;
    expect(dest.job).toBe('local');
    expect(h.navs.at(-1)).toMatchObject({ name: dest.name });
    const base = TARIFFS.CHF;
    const k = JOB_PAY.local;
    const t = { ...base, flag: base.flag * k, perKm: base.perKm * k, perMin: base.perMin * k };
    expect(h.game.hud.fare).toBeCloseTo(t.flag);

    // wait 60 s at the kerb: one minute of waiting time
    h.step(600);
    expect(h.game.hud.fare).toBeCloseTo(t.flag + t.perMin, 1);
    const odo0 = h.tel.odometer;
    driveTo(h, dest.x, dest.z);
    const km = (h.tel.odometer - odo0) / 1000;
    h.step(1); // stopped at the destination
    expect(h.game.hud.phase).toBe('arrived');
    const r = h.game.hud.receipt!;
    const expected = t.flag + t.perKm * km + t.perMin * (60.1 + 0.1) / 60;
    expect(r.fare).toBeCloseTo(roundCash(expected, base), 1);
    expect(r.total).toBeCloseTo(r.fare + r.tip, 5);
    expect(r.stars).toBeGreaterThanOrEqual(1);
    expect(r.distance).toBeCloseTo(km * 1000, 0);
    expect(h.alighted.length).toBe(1);
    expect(h.navs.at(-1)).toBeNull();
    expect(h.game.profile.trips).toBe(1);
    expect(h.game.profile.ratedTrips).toBe(1);
    expect(h.game.profile.cash).toBeCloseTo((r.total / base.perUsd), 1);
    expect(JSON.parse(h.store.getItem(STORAGE_KEY)!).cash).toBeCloseTo(h.game.profile.cash); // persisted at once
    expect(h.game.hud.cash).toBeCloseTo(r.total, 1);
    expect(h.game.profile.visited.map((v) => v.name)).toContain('Thun');
    expect(h.game.profile.visited.find((v) => v.name === 'Thun')!.trips).toBe(1);
    h.step(61);
    expect(h.game.hud.phase).toBe('cruising');
    expect(h.game.hud.receipt).toBeNull();
    expect(h.game.hud.passenger).toBeNull();
  });

  it('cancels when the fare vanishes or the driver drives off', () => {
    const h = harness({ profile: { licensed: true, rating: 2 } });
    const f = new FakeFare(3, 0);
    f.approach = function (x, z) {
      this.state = 'approaching';
      this.approachTo = [x, z];
    };
    h.pending.push(f);
    h.step(11);
    expect(h.game.hud.phase).toBe('pickup');
    f.state = 'gone';
    h.step(1);
    expect(h.game.hud.phase).toBe('cruising');

    const g = new FakeFare(-3, 0);
    g.approach = f.approach;
    h.pending.push(g);
    h.step(20);
    expect(h.game.hud.phase).toBe('pickup');
    expect(g.approachTo![0]).toBeLessThan(0); // door on the passenger's (left) side
    h.tel.position.z = -40;
    h.step(1);
    expect(h.game.hud.phase).toBe('cruising');
    expect(g.state).toBe('gone');
  });

  it('reset() mid-ride drops the job without penalty', () => {
    const h = harness({ profile: { licensed: true, rating: 3 } });
    boardOne(h);
    expect(h.game.hud.phase).toBe('ride');
    h.game.reset();
    expect(h.game.hud.phase).toBe('cruising');
    expect(h.game.hud.passenger).toBeNull();
    expect(h.navs.at(-1)).toBeNull();
    expect(h.game.profile.ratedTrips).toBe(0);
    expect(h.game.profile.rating).toBe(3);
    expect(h.alighted.length).toBe(0);
  });

  it('meter keeps running on foot and the passenger eventually gives up', () => {
    const h = harness({ profile: { licensed: true, rating: 3 } });
    boardOne(h);
    const fare0 = h.game.hud.fare;
    const mood0 = h.game.hud.passenger!.mood;
    h.step(600, 0.1, true);
    expect(h.game.hud.fare).toBeGreaterThan(fare0);
    expect(h.game.hud.passenger!.mood).toBeLessThan(mood0);
    for (let i = 0; i < 30000 && h.game.hud.phase === 'ride'; i++) h.step(1, 0.1, true);
    expect(h.game.hud.phase).toBe('arrived');
    expect(h.game.hud.receipt!.total).toBe(0);
    expect(h.game.hud.receipt!.stars).toBe(1);
    expect(h.game.profile.rating).toBeLessThan(3);
  });

  it('keeps cruising quietly when no fares are offered', () => {
    const h = harness({ profile: { licensed: true, rating: 3 } });
    h.step(100);
    expect(h.game.hud.phase).toBe('cruising');
    expect(h.game.hud.banner).toBe('');
  });
});

describe('destinations', () => {
  const env = (roadRadius: number): DestEnv => ({
    frame: THUN,
    nearestRoad: (x, z) => (Math.hypot(x, z) < roadRadius ? ({ x: x + 5, y: 0, z, heading: 0, cls: 'residential', name: 'Hauptgasse', dist: 5 } as unknown as RoadSpawn) : null),
    placeNameAt: (x, z) => (Math.hypot(x, z) < roadRadius ? 'Thun' : ''),
    units: 'kmh',
  });

  it('respects the distance band of each job type', () => {
    const rng = mulberry32(3);
    for (const job of ['local', 'crosstown', 'intercity', 'airport'] as JobType[]) {
      const [a, b] = JOB_RANGE[job];
      for (let i = 0; i < 40; i++) {
        const d = pickDestination(env(2500), job, 0, 0, rng);
        expect(d.distance).toBeGreaterThanOrEqual(a * 0.8 - 10);
        expect(d.distance).toBeLessThanOrEqual(b * 1.15 + 10);
        expect(d.airport).toBe(job === 'airport');
        if (job === 'intercity' || job === 'airport') expect(d.finalised).toBe(false);
        if (job === 'local') expect(d.finalised).toBe(true);
      }
    }
  });

  it('prefers known towns for intercity runs', () => {
    const visited = [{ name: 'Spiez', lat: 46.686, lon: 7.68, trips: 3 }];
    let hits = 0;
    const rng = mulberry32(9);
    for (let i = 0; i < 50; i++) if (pickDestination(env(2500), 'intercity', 0, 0, rng, visited).name === 'Spiez') hits++;
    expect(hits).toBeGreaterThan(15);
  });

  it('tiers gate the job mix', () => {
    expect(Object.keys(TIERS[0].jobs)).toEqual(['local']);
    expect(TIERS[1].jobs.intercity ?? 0).toBe(0);
    expect(TIERS[3].jobs.intercity).toBeGreaterThan(0);
    expect(TIERS[4].jobs.airport).toBeGreaterThan(0);
    // a rookie in the game gets a short hop
    for (let s = 0; s < 5; s++) {
      const h = harness({ profile: { licensed: true, rating: 2 }, rng: mulberry32(s) });
      boardOne(h, s);
      const d = h.game.destination!;
      expect(d.job).toBe('local');
      expect(d.distance).toBeLessThan(1400);
    }
  });

  it('finalises a far destination when the taxi gets close', () => {
    // Intercity tier + rng 0.99 → intercity job (not a known town) → long ride to a raw lat/lon
    const h = harness({ profile: { licensed: true, rating: 4.3, ratedTrips: 30 }, rng: () => 0.99 });
    h.roadRadius.r = 2500;
    boardOne(h);
    const d = h.game.destination!;
    expect(d.job).toBe('intercity');
    expect(d.airport).toBe(false);
    expect(d.finalised).toBe(false);
    expect(d.distance).toBeGreaterThan(19000);
    expect(d.name).toMatch(/km .* of Thun$/);
    const navCount = h.navs.length;
    // world streamed around the destination: roads exist there now, 60 m off the raw point
    const rawX = d.x;
    const rawZ = d.z;
    h.ctx.nearestRoad = (x, z) => ({ x: x + 60, y: 0, z, heading: 0, cls: 'residential', name: 'Bahnhofstrasse', dist: 60 }) as unknown as RoadSpawn;
    h.ctx.placeNameAt = () => 'Interlaken';
    h.tel.position.x = rawX - 200;
    h.tel.position.z = rawZ;
    h.tel.speed = 10;
    h.step(2);
    const f = h.game.destination!;
    expect(f.finalised).toBe(true);
    expect(f.x).toBeCloseTo(rawX + 60);
    expect(f.name).toBe('Bahnhofstrasse, Interlaken');
    expect(h.game.hud.destination).toBe(f.name);
    expect(h.navs.length).toBe(navCount + 1);
    driveTo(h, f.x, f.z);
    h.step(1);
    expect(h.game.hud.phase).toBe('arrived');
    expect(h.game.hud.receipt!.destination).toBe('Bahnhofstrasse, Interlaken');
  });
});

describe('personalities', () => {
  const passenger = (trait: FareTrait): Passenger => {
    const p = makePassenger(1, 'en', 0);
    p.info.trait = trait;
    p.spec = TRAITS[trait];
    p.info.mood = 0.7;
    p.generosity = 1;
    return p;
  };
  const drop = (trait: FareTrait, f: (i: ReturnType<typeof newMoodInput>, t: number) => void, seconds = 1): number => {
    const m = new Mood(passenger(trait));
    const i = newMoodInput();
    i.expected = 100;
    for (let t = 0; t < seconds; t += 0.1) {
      i.infringements = 0;
      i.speed = 10;
      i.elapsed = t;
      f(i, t);
      m.step(i, 0.1);
    }
    return 0.7 - m.p.info.mood;
  };
  const all: FareTrait[] = ['hurry', 'nervous', 'strict', 'relaxed', 'tourist', 'vip'];

  it('hard braking upsets the nervous passenger more than the relaxed one', () => {
    const brake = (i: ReturnType<typeof newMoodInput>) => (i.accelLong = -0.95);
    expect(drop('nervous', brake, 5)).toBeGreaterThan(drop('relaxed', brake, 5) * 3);
    expect(drop('nervous', brake, 5)).toBeGreaterThan(0.03);
    // a single firm stop is forgiven, even by the nervous passenger
    expect(drop('nervous', brake, 1.5)).toBeLessThan(0.03);
  });

  it('a bump or a one-frame spike is not rough driving', () => {
    const spike = (i: ReturnType<typeof newMoodInput>, t: number) => {
      i.accelLong = t > 1 && t < 1.15 ? 3 : 0;
      i.impact = t > 1 && t < 1.15 ? 2 : 0;
    };
    for (const t of all) expect(drop(t, spike, 3)).toBeLessThan(0.01);
  });

  it('a keyboard ride (all-or-nothing throttle, brake and steering) is survivable for everyone', () => {
    // two minutes: full-throttle starts (0.45 g, 3 s), cruising, full stops (0.95 g, 1.6 s), corners (0.6 g, 2 s)
    const keyboard = (i: ReturnType<typeof newMoodInput>, t: number) => {
      const c = t % 12;
      i.accelLong = c < 3 ? 0.45 : c > 10.4 ? -0.95 : 0.05;
      i.accelLat = c > 6 && c < 8 ? 0.6 : 0;
      i.speed = c < 3 ? c * 4 : c > 10.4 ? 1 : 12;
      i.elapsed = t;
      i.expected = 120;
    };
    for (const t of all) {
      const lost = drop(t, keyboard, 120);
      // nobody ends below three stars (0.45) from a starting mood of 0.7, the easy-going ones are happier than before
      expect(lost).toBeLessThan(0.2);
    }
    expect(drop('relaxed', keyboard, 120)).toBeLessThan(-0.1);
    expect(drop('nervous', keyboard, 120)).toBeGreaterThan(drop('relaxed', keyboard, 120));
  });

  it('an infringement hits the strict passenger hardest', () => {
    const red = (i: ReturnType<typeof newMoodInput>, t: number) => (i.infringements = t < 0.05 ? 1 : 0);
    const strict = drop('strict', red);
    for (const t of all) if (t !== 'strict') expect(strict).toBeGreaterThan(drop(t, red));
  });

  it('a time overrun hits the hurried passenger hardest', () => {
    const late = (i: ReturnType<typeof newMoodInput>, t: number) => (i.elapsed = 200 + t);
    const hurry = drop('hurry', late, 30);
    for (const t of all) if (t !== 'hurry') expect(hurry).toBeGreaterThan(drop(t, late, 30));
  });

  it('speeding, horn and collisions upset the nervous passenger; smooth driving pleases', () => {
    expect(drop('nervous', (i) => (i.speeding = true), 5)).toBeGreaterThan(drop('relaxed', (i) => (i.speeding = true), 5));
    expect(drop('nervous', (i) => (i.horn = true), 3)).toBeGreaterThan(0.05);
    for (const t of all) expect(drop(t, (i, s) => (i.impact = s < 0.05 ? 8 : 0))).toBeGreaterThan(0.05);
    expect(drop('tourist', () => {}, 30)).toBeLessThan(-0.05);
  });

  it('talks, but not spammily', () => {
    const m = new Mood(passenger('nervous'));
    const i = newMoodInput();
    let lines = 0;
    let last = '';
    for (let t = 0; t < 60; t += 0.1) {
      i.accelLong = -0.9;
      i.speed = 10;
      m.step(i, 0.1);
      if (m.p.info.say && m.p.info.say !== last) lines++;
      last = m.p.info.say;
    }
    expect(lines).toBeGreaterThan(0);
    expect(lines).toBeLessThanOrEqual(4);
  });

  it('passengers are deterministic from the seed', () => {
    expect(makePassenger(1234, 'de', 0).info).toEqual(makePassenger(1234, 'de', 0).info);
    expect(makePassenger(5, 'de', 1).info.trait).toBe('vip');
  });
});

describe('rating and tiers', () => {
  it('running average weighted to recent rides', () => {
    let r = 2;
    for (let n = 0; n < 60; n++) r = updateRating(r, n, 5);
    expect(r).toBeGreaterThan(4.9);
    let q = 4.8;
    for (let n = 100; n < 105; n++) q = updateRating(q, n, 1);
    expect(q).toBeLessThan(4.0); // five bad rides in a row hurt even a veteran
    expect(updateRating(2, 0, 5)).toBeCloseTo(3); // exam counts like two rides
  });

  it('tier progression needs rating and trips', () => {
    expect(tierIndex(5, 0)).toBe(0);
    expect(tierIndex(3.2, 5)).toBe(1);
    expect(tierIndex(4.3, 30)).toBe(3);
    expect(tierIndex(4.7, 60)).toBe(4);
    expect(tierIndex(3.5, 100)).toBe(1);
    expect(tierProgress(2, 0)).toBe(0);
    expect(tierProgress(3, 4)).toBeCloseTo(0.8);
    expect(tierProgress(5, 100)).toBe(1);
  });

  it('merges visited places by name and proximity', () => {
    const list: CareerProfile['visited'] = [];
    recordVisit(list, 'Thun', 46.75, 7.63, false);
    recordVisit(list, 'Thun', 46.76, 7.64, true);
    recordVisit(list, 'Thun-Lerchenfeld', 46.755, 7.61, true);
    recordVisit(list, 'Spiez', 46.686, 7.68, true);
    recordVisit(list, '', 0, 0, true);
    expect(list.map((v) => [v.name, v.trips])).toEqual([['Thun', 2], ['Spiez', 1]]);
  });
});

describe('persistence', () => {
  it('round-trips through storage (debounced)', () => {
    const store = new FakeStore();
    const a = harness({ store });
    a.game.setExamResult({ score: 90, passed: true, rating: 4, items: [], verdict: '' });
    expect(JSON.parse(store.getItem(STORAGE_KEY)!).licensed).toBe(true);
    boardOne(a);
    const dest = a.game.destination!;
    driveTo(a, dest.x, dest.z);
    a.step(1);
    a.step(20); // debounce elapses
    const b = harness({ store });
    expect(b.game.profile).toEqual(a.game.profile);
    expect(b.game.profile.trips).toBe(1);
    expect(b.game.hud.phase).toBe('cruising');
  });

  it('survives corrupted storage', () => {
    const store = new FakeStore();
    store.setItem(STORAGE_KEY, '{not json');
    expect(loadProfile(store)).toEqual(sanitizeProfile(null));
    store.setItem(STORAGE_KEY, JSON.stringify({ licensed: true, rating: 99, cash: 'lots', visited: [{ name: 'X', lat: 1, lon: 2 }, { lat: 'a' }, null] }));
    const p = loadProfile(store);
    expect(p.licensed).toBe(true);
    expect(p.rating).toBe(5);
    expect(p.cash).toBe(0);
    expect(p.visited).toEqual([{ name: 'X', lat: 1, lon: 2, trips: 0 }]);
    const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(loadProfile(throwing).licensed).toBe(false);
    const h = harness();
    (h.ctx as { storage: unknown }).storage = throwing;
    expect(() => h.game.setExamResult(null)).not.toThrow();
  });

  it('ledger books income and refuses overspending (local currency, persisted at once)', () => {
    const h = harness({ profile: { licensed: true, cash: 10 } }); // USD 10 = CHF 8.80
    expect(h.game.hud.cash).toBeCloseTo(8.8);
    expect(h.game.spend(20, 'new tyres')).toBe(false);
    expect(h.game.profile.cash).toBe(10);
    expect(h.game.spend(4.4, 'car wash')).toBe(true);
    expect(h.game.profile.cash).toBeCloseTo(5);
    expect(h.game.hud.cash).toBeCloseTo(4.4);
    expect(h.game.ledger.entries.at(-1)).toMatchObject({ amount: -5, reason: 'car wash' });
    h.game.earn(88, 'bonus');
    expect(JSON.parse(h.store.getItem(STORAGE_KEY)!).cash).toBeCloseTo(105);
  });

  it('modifiers scale comfort, fares and tips', () => {
    const run = (mods: { comfort: number; fareMultiplier: number; tipMultiplier: number }) => {
      const h = harness({ profile: { licensed: true, rating: 3 } });
      h.ctx.modifiers = () => mods;
      boardOne(h);
      const fare = h.game.hud.fare;
      h.tel.accelLong = -0.9;
      h.tel.speed = 10;
      h.step(10);
      return { fare, mood: h.game.hud.passenger!.mood };
    };
    const stock = run({ comfort: 1, fareMultiplier: 1, tipMultiplier: 1 });
    const lux = run({ comfort: 2, fareMultiplier: 1.5, tipMultiplier: 2 });
    expect(lux.fare).toBeCloseTo(stock.fare * 1.5);
    expect(lux.mood).toBeGreaterThanOrEqual(stock.mood);
  });
});

describe('cost', () => {
  it('update is cheap', () => {
    const h = harness({ profile: { licensed: true, rating: 3 } });
    boardOne(h);
    h.tel.speed = 10;
    const t0 = performance.now();
    for (let i = 0; i < 20000; i++) {
      h.tel.position.x += 0.01;
      h.tel.odometer += 0.01;
      h.game.update(h.tel, 0.016, false);
    }
    const per = (performance.now() - t0) / 20000;
    expect(per).toBeLessThan(0.1);
  });
});
