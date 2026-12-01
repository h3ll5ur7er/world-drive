import { describe, expect, it } from 'vitest';
import type { VehicleTelemetry } from '../core/types';
import type { ParkingPractice } from '../game/parking';
import type { NavGuidance, NavPlace } from '../nav';
import type { PlayerRuleState } from '../signs';
import type { ExamResult } from '../taxi/types';
import { arc, MAIN, MINOR, RING, road } from '../traffic/testgraph';
import { WorldGraph, type EdgeInput } from '../world/graph';
import { DrivingExam, type ExamContext } from './index';
import { planExamRoute } from './route';
import { ratingFor } from './scoring';

// ───────────────────────── synthetic world ─────────────────────────

/**
 * A town of ≈ 1.6 × 1.6 km: a 9 × 9 grid of streets 200 m apart (x, z ∈ −800 … 800), the row z = 0 a main
 * road, a roundabout at (1000, 0) fed by the main road, a motorway along z = −1000 and a track along x = −1000,
 * a dead end east of the roundabout.
 */
function bigTown(): WorldGraph {
  const g = new WorldGraph();
  const E: EdgeInput[] = [];
  const xs: number[] = [];
  for (let i = -4; i <= 4; i++) xs.push(i * 200);
  for (const z of xs)
    for (let i = 0; i < xs.length - 1; i++) E.push(road(xs[i], z, xs[i + 1], z, z === 0 ? MAIN : { ...MINOR, name: `Gasse ${z}` }));
  for (const x of xs)
    for (let i = 0; i < xs.length - 1; i++) E.push(road(x, xs[i], x, xs[i + 1], { ...MINOR, name: `Weg ${x}` }));
  E.push(road(800, 0, 984, 0, MAIN));
  const R = 16;
  E.push(arc(1000, 0, R, Math.PI, Math.PI / 2, RING));
  E.push(arc(1000, 0, R, Math.PI / 2 + Math.PI * 2, Math.PI * 2, RING));
  E.push(arc(1000, 0, R, 0, -Math.PI / 2, RING));
  E.push(arc(1000, 0, R, -Math.PI / 2, -Math.PI, RING));
  E.push(road(1000, -16, 1000, -800, MINOR));
  E.push(road(800, -800, 1000, -800, MINOR));
  E.push(road(1000, 16, 1000, 800, MINOR));
  E.push(road(800, 800, 1000, 800, MINOR));
  E.push(road(1016, 0, 1300, 0, { ...MINOR, name: 'Sackgasse' }));
  // excluded kinds: a motorway and a track, both connected to the grid
  E.push(road(-800, -1000, 800, -1000, { cls: 'motorway', rank: 5, speed: 33, name: 'Autobahn' }));
  E.push(road(0, -800, 0, -1000, { cls: 'motorway', rank: 5, speed: 20, name: 'Zubringer' }));
  E.push(road(-1000, -800, -1000, 800, { cls: 'track', rank: 2, speed: 5, name: 'Feldweg' }));
  E.push(road(-800, 0, -1000, 0, { cls: 'track', rank: 2, speed: 5, name: 'Feldweg' }));
  g.addEdges('town', E);
  return g;
}

// ───────────────────────── fakes ─────────────────────────

/** world ↔ "lat/lon": lat = z, lon = x */
const toLatLon = (x: number, z: number) => ({ lat: z, lon: x });

class FakeNav {
  dest: NavPlace | null = null;
  calls: (NavPlace | null)[] = [];
  /** seconds before a requested route appears */
  delay = 0.5;
  fail = false;
  private wait = 0;
  private g: NavGuidance | null = null;
  private arrivedT = 0;
  rerouting = false;
  /** put a left turn half way along each leg */
  turns = true;
  private turnAt = 0;
  private legLen = 0;

  navigate(place: NavPlace | null): void {
    this.calls.push(place);
    this.dest = place;
    this.g = null;
    this.wait = this.delay;
    this.legLen = 0;
  }
  guidance(): NavGuidance | null {
    return this.g;
  }
  update(x: number, z: number, dt: number): void {
    const d = this.dest;
    if (!d) {
      this.g = null;
      return;
    }
    if (!this.g) {
      this.wait -= dt;
      if (this.wait > 0 || this.fail) return;
      this.g = {
        maneuver: 'depart', modifier: '', exit: 0, distance: 0, street: '', text: '', remainingDistance: 0, remainingTime: 0,
        destination: d.name, rerouting: false, arrived: false, drivingSide: 'right',
      };
      this.legLen = Math.hypot(d.lon - x, d.lat - z);
      this.turnAt = this.legLen / 2;
    }
    const g = this.g;
    if (g.arrived) {
      this.arrivedT -= dt;
      if (this.arrivedT <= 0) {
        this.g = null;
        this.dest = null;
      }
      return;
    }
    const rem = Math.hypot(d.lon - x, d.lat - z);
    g.remainingDistance = rem;
    g.rerouting = this.rerouting;
    if (rem < 25) {
      g.arrived = true;
      g.maneuver = 'arrive';
      g.text = 'You have arrived';
      this.arrivedT = 6;
      return;
    }
    const toTurn = rem - this.turnAt;
    if (this.turns && toTurn > 0) {
      g.maneuver = 'turn';
      g.modifier = 'left';
      g.street = 'Testweg';
      g.text = 'Turn left onto Testweg';
      g.distance = toTurn;
    } else {
      g.maneuver = 'arrive';
      g.modifier = '';
      g.street = d.name;
      g.text = `Arrive at ${d.name}`;
      g.distance = rem;
    }
  }
}

class FakeParking {
  spot: 'parallel' | 'bay' | 'none' = 'parallel';
  active = false;
  kind: 'parallel' | 'bay' | null = null;
  lastResult: { score: number } | null = null;
  lastBayResult: { score: number } | null = null;
  starts = 0;
  stops = 0;
  t = 0;
  resultScore = 90;
  get isFinished() {
    return false;
  }
  start(_tel: VehicleTelemetry, kind: 'parallel' | 'bay' = 'parallel'): boolean {
    this.starts++;
    if (this.spot !== kind) return false;
    this.active = true;
    this.kind = kind;
    this.t = 0;
    return true;
  }
  stop(): void {
    this.stops++;
    this.active = false;
    this.kind = null;
  }
  update(dt: number): void {
    if (!this.active) return;
    this.t += dt;
    if (this.t > 8 && this.t - dt <= 8) {
      if (this.kind === 'bay') this.lastBayResult = { score: this.resultScore };
      else this.lastResult = { score: this.resultScore };
    }
  }
}

interface Tel {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  speed: number;
  accelLong: number;
  accelLat: number;
  impact: number;
  indicators: 'off' | 'left' | 'right' | 'hazard';
  stalled: boolean;
  engineRunning: boolean;
  gear: number;
  handbrake: number;
  brake: number;
}

function makeTel(x: number, z: number): Tel {
  return {
    position: { x, y: 0, z },
    quaternion: { x: 0, y: 0, z: 0, w: 1 },
    speed: 0, accelLong: 0, accelLat: 0, impact: 0, indicators: 'off', stalled: false, engineRunning: true, gear: 1,
    handbrake: 1, brake: 0,
  };
}

/** heading → quaternion about +Y so that forward (−Z) points along (dx, dz) */
function face(t: Tel, dx: number, dz: number): void {
  const yaw = Math.atan2(-dx, -dz);
  t.quaternion.x = 0;
  t.quaternion.z = 0;
  t.quaternion.y = Math.sin(yaw / 2);
  t.quaternion.w = Math.cos(yaw / 2);
}

interface DriverOpts {
  indicate?: boolean;
  /** emergency stop reaction time, s */
  react?: number;
  cruise?: number;
  /** hook per frame (inject faults) */
  each?: (h: Harness, t: number) => void;
}

class Harness {
  graph = bigTown();
  nav = new FakeNav();
  parking = new FakeParking();
  rules: PlayerRuleState = { speedLimit: 50 / 3.6, speeding: false, infringement: '', infringements: 0 };
  toasts: string[] = [];
  tel = makeTel(-200, 0);
  footFlag = false;
  exam: DrivingExam;
  time = 0;
  remarks = new Set<string>();
  tasks = new Set<string>();

  constructor() {
    face(this.tel, 1, 0);
    let seed = 12345;
    const rng = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    const ctx: ExamContext = {
      graph: this.graph,
      nearestRoad: () => null,
      toLatLon,
      navigate: (p) => this.nav.navigate(p),
      guidance: () => this.nav.guidance(),
      rules: this.rules,
      parking: this.parking as unknown as ParkingPractice,
      settings: () => ({}) as never,
      toast: (t) => this.toasts.push(t),
      rng,
      onFoot: () => this.footFlag,
    };
    this.exam = new DrivingExam(ctx);
  }

  get T(): VehicleTelemetry {
    return this.tel as unknown as VehicleTelemetry;
  }

  /** Drive the scripted test until the result (or `maxT` seconds). */
  drive(o: DriverOpts = {}, maxT = 1800, dt = 0.1): ExamResult | null {
    const t = this.tel;
    const cruise = o.cruise ?? 11;
    let esPhase: 'none' | 'react' | 'brake' | 'stopped' = 'none';
    let esClock = 0;
    let stoppedT = 0;
    for (let i = 0; i < maxT / dt; i++) {
      this.time += dt;
      t.impact = 0;
      t.accelLong = 0;
      t.accelLat = 0;
      t.stalled = false;
      const ex = this.exam;
      const task = ex.hud.task;
      // emergency stop
      if (task === 'STOP!' && esPhase === 'none') {
        esPhase = 'react';
        esClock = 0;
      }
      if (esPhase === 'react') {
        esClock += dt;
        if (esClock >= (o.react ?? 0.6)) esPhase = 'brake';
      }
      let target = cruise;
      if (esPhase === 'brake' || esPhase === 'stopped') target = 0;
      const phase = ex.phaseName;
      if (phase === 'parking') target = 0;
      if (phase === 'final') target = 0;
      // speed control
      if (t.speed > target) {
        const dec = esPhase === 'brake' ? 0.8 * 9.81 : 0.2 * 9.81;
        t.speed = Math.max(target, t.speed - dec * dt);
        t.accelLong = -dec / 9.81;
        t.brake = esPhase === 'brake' ? 1 : 0.3;
      } else if (t.speed < target) {
        t.handbrake = 0;
        t.speed = Math.min(target, t.speed + 0.2 * 9.81 * dt);
        t.accelLong = 0.2;
        t.brake = 0;
      } else t.brake = 0;
      if (esPhase === 'brake' && t.speed === 0) {
        esPhase = 'stopped';
        stoppedT = 0;
      }
      if (esPhase === 'stopped') {
        stoppedT += dt;
        if (stoppedT > 2 && task !== 'STOP!') esPhase = 'none';
      }
      if (phase === 'final' && t.speed === 0) t.handbrake = 1;
      // steer straight at the sat-nav destination
      const d = this.nav.dest;
      if (d && t.speed > 0) {
        const dx = d.lon - t.position.x, dz = d.lat - t.position.z;
        const l = Math.hypot(dx, dz);
        if (l > 1e-3) {
          const step = Math.min(l, t.speed * dt);
          t.position.x += (dx / l) * step;
          t.position.z += (dz / l) * step;
          face(t, dx, dz);
        }
      }
      // indicators
      const g = this.nav.guidance();
      t.indicators = o.indicate !== false && g && g.maneuver === 'turn' && g.distance < 60 ? 'left' : 'off';
      o.each?.(this, this.time);
      this.nav.update(t.position.x, t.position.z, dt);
      this.parking.update(dt);
      const r = ex.update(this.T, dt);
      if (ex.hud.remark) this.remarks.add(ex.hud.remark);
      if (ex.hud.task) this.tasks.add(ex.hud.task);
      if (r) return r;
      if (!ex.active) return null;
    }
    return null;
  }
}

const item = (r: ExamResult, label: string) => r.items.find((i) => i.label === label);

// ───────────────────────── tests ─────────────────────────

describe('exam route planning', () => {
  it('builds a 2–3.5 km loop of 3–5 legs on car roads that returns to the start', () => {
    const g = bigTown();
    let n = 1;
    const rng = () => ((n = (n * 16807) % 2147483647) / 2147483647);
    const plan = planExamRoute(g, -200, 3, 1, 0, rng)!;
    expect(plan).not.toBeNull();
    expect(plan.legs.length).toBeGreaterThanOrEqual(3);
    expect(plan.legs.length).toBeLessThanOrEqual(5);
    expect(plan.total).toBeGreaterThanOrEqual(2000);
    expect(plan.total).toBeLessThanOrEqual(3500);
    const last = plan.legs[plan.legs.length - 1];
    expect(last.final).toBe(true);
    expect(Math.hypot(last.x + 200, last.z - 3)).toBeLessThan(20);
    for (const leg of plan.legs.slice(0, -1)) {
      const hit = g.nearestEdge(leg.x, leg.z, 5)!;
      expect(['primary', 'secondary', 'tertiary', 'minor']).toContain(hit.edge.cls);
      expect(hit.edge.name).not.toBe('Sackgasse');
      expect(hit.edge.roundabout).toBe(false);
      // within the known network, not too close to the start
      expect(Math.hypot(leg.x + 200, leg.z)).toBeGreaterThan(150);
      expect(Math.hypot(leg.x + 200, leg.z)).toBeLessThan(1500);
    }
    // distinct destinations
    const keys = new Set(plan.legs.slice(0, -1).map((l) => `${Math.round(l.x)},${Math.round(l.z)}`));
    expect(keys.size).toBe(plan.legs.length - 1);
  });

  it('is deterministic for the same random source', () => {
    const mk = () => {
      let n = 7;
      return () => ((n = (n * 16807) % 2147483647) / 2147483647);
    };
    const a = planExamRoute(bigTown(), 0, 0, 0, -1, mk());
    const b = planExamRoute(bigTown(), 0, 0, 0, -1, mk());
    expect(a).toEqual(b);
  });

  it('returns null on an empty graph, off-road and in a tiny network', () => {
    const rng = () => 0.5;
    expect(planExamRoute(new WorldGraph(), 0, 0, 1, 0, rng)).toBeNull();
    expect(planExamRoute(bigTown(), 5000, 5000, 1, 0, rng)).toBeNull();
    const tiny = new WorldGraph();
    tiny.addEdges('t', [road(0, 0, 300, 0, MINOR), road(300, 0, 300, 200, MINOR)]);
    expect(planExamRoute(tiny, 10, 0, 1, 0, rng)).toBeNull();
    // only a motorway nearby
    const mw = new WorldGraph();
    mw.addEdges('m', [road(-2000, 0, 2000, 0, { cls: 'motorway', rank: 5, speed: 33 })]);
    expect(planExamRoute(mw, 0, 0, 1, 0, rng)).toBeNull();
  });

  it('DrivingExam.start returns false where no route exists', () => {
    const h = new Harness();
    h.tel.position.x = 5000;
    h.tel.position.z = 5000;
    expect(h.exam.start(h.T)).toBe(false);
    expect(h.exam.active).toBe(false);
    expect(h.nav.calls.length).toBe(0);
  });
});

describe('driving exam', () => {
  it('a clean scripted drive scores high and passes', () => {
    const h = new Harness();
    expect(h.exam.start(h.T)).toBe(true);
    expect(h.exam.active).toBe(true);
    expect(h.exam.hud.active).toBe(true);
    expect(h.exam.hud.task).toMatch(/^Leg 1 of \d — follow the sat-nav to /);
    expect(h.nav.calls.length).toBe(1);
    const r = h.drive()!;
    expect(r).not.toBeNull();
    expect(h.exam.active).toBe(false);
    expect(r.passed).toBe(true);
    expect(r.score).toBeGreaterThanOrEqual(95);
    expect(r.rating).toBeGreaterThanOrEqual(4);
    expect(r.rating).toBeLessThanOrEqual(4.2);
    // every set piece was tested
    expect(item(r, 'Emergency stop')).toBeDefined();
    expect(item(r, 'Parking')!.score).toBe(9);
    expect(item(r, 'Final stop')!.score).toBe(4);
    expect(h.parking.stops).toBeGreaterThanOrEqual(1);
    expect(h.nav.calls.filter((c) => c !== null).length).toBeGreaterThanOrEqual(3);
    expect([...h.tasks].some((t) => t.startsWith('Last leg'))).toBe(true);
    expect(r.verdict.length).toBeGreaterThan(10);
  });

  it('a red light is a serious fault on the traffic-rules item', () => {
    const h = new Harness();
    h.exam.start(h.T);
    let done = false;
    const r = h.drive({
      each: (hh, t) => {
        if (!done && t > 30) {
          done = true;
          hh.rules.infringements++;
          hh.rules.infringement = 'Red light';
        }
      },
    })!;
    expect(item(r, 'Traffic rules')!.score).toBe(12);
    expect(item(r, 'Traffic rules')!.note).toMatch(/Red light \(serious\)/);
    expect(r.passed).toBe(true); // one serious fault alone does not fail
  });

  it('two serious faults fail the test with a low rating', () => {
    const h = new Harness();
    h.exam.start(h.T);
    const r = h.drive({
      each: (hh, t) => {
        if (Math.abs(t - 30) < 0.05) {
          hh.rules.infringements++;
          hh.rules.infringement = 'Stop sign';
        }
        if (Math.abs(t - 60) < 0.05) {
          hh.rules.infringements++;
          hh.rules.infringement = 'Red light';
        }
      },
    })!;
    expect(r.passed).toBe(false);
    expect(r.rating).toBeGreaterThanOrEqual(2);
    expect(r.rating).toBeLessThanOrEqual(2.5);
  });

  it('sustained speeding lowers speed discipline', () => {
    const h = new Harness();
    h.exam.start(h.T);
    const r = h.drive({
      each: (hh, t) => {
        hh.rules.speeding = t > 20 && t < 50;
        if (Math.abs(t - 35) < 0.05) {
          hh.rules.infringements++;
          hh.rules.infringement = 'Speeding';
        }
      },
    })!;
    const s = item(r, 'Speed discipline')!;
    expect(s.score).toBeLessThan(12 - 3 - 5);
    expect(s.note).toMatch(/Speeding/);
    expect(item(r, 'Traffic rules')!.score).toBe(20);
  });

  it('a collision lowers the collisions item; a hard hit is serious', () => {
    const h = new Harness();
    h.exam.start(h.T);
    const r = h.drive({
      each: (hh, t) => {
        if (Math.abs(t - 25) < 0.05) hh.tel.impact = 1.2;
        if (Math.abs(t - 70) < 0.05) hh.tel.impact = 3;
      },
    })!;
    const c = item(r, 'Collisions')!;
    expect(c.score).toBe(1);
    expect(c.note).toMatch(/Minor bump/);
    expect(c.note).toMatch(/Collision \(serious\)/);
  });

  it('a dangerous crash ends the test at once as a fail', () => {
    const h = new Harness();
    h.exam.start(h.T);
    const r = h.drive({ each: (hh, t) => void (Math.abs(t - 25) < 0.05 && (hh.tel.impact = 7)) })!;
    expect(r.passed).toBe(false);
    expect(h.time).toBeLessThan(30);
    expect(r.verdict).toMatch(/dangerous/);
    expect(h.exam.active).toBe(false);
  });

  it('missing indicators before turns lower the indicating item', () => {
    const h = new Harness();
    h.exam.start(h.T);
    const r = h.drive({ indicate: false })!;
    const s = item(r, 'Indicating')!;
    expect(s.score).toBeLessThanOrEqual(10 - 2.5 * 3);
    expect(s.note).toMatch(/No signal before turning/);
    const ok = new Harness();
    ok.exam.start(ok.T);
    expect(item(ok.drive()!, 'Indicating')!.score).toBe(10);
  });

  it('a slow reaction in the emergency stop lowers its score', () => {
    const fast = new Harness();
    fast.exam.start(fast.T);
    const rf = fast.drive({ react: 0.5 })!;
    const slow = new Harness();
    slow.exam.start(slow.T);
    const rs = slow.drive({ react: 2.4 })!;
    const ef = item(rf, 'Emergency stop')!;
    const es = item(rs, 'Emergency stop')!;
    expect(ef.score).toBe(8);
    expect(es.score).toBeLessThanOrEqual(5);
    expect(es.note).toMatch(/slow reaction/);
    expect(slow.remarks.has('Stop!')).toBe(true);
  });

  it('skips parking gracefully when no spot is found, and falls back to a bay', () => {
    const h = new Harness();
    h.parking.spot = 'none';
    h.exam.start(h.T);
    const r = h.drive()!;
    expect(item(r, 'Parking')).toBeUndefined();
    expect(r.passed).toBe(true);
    expect(r.score).toBeGreaterThanOrEqual(95);
    expect(h.parking.starts).toBeGreaterThanOrEqual(2);
    const b = new Harness();
    b.parking.spot = 'bay';
    b.exam.start(b.T);
    const rb = b.drive()!;
    expect(item(rb, 'Parking')!.score).toBe(9);
  });

  it('parking that never finishes is stopped after the time cap', () => {
    const h = new Harness();
    h.parking.resultScore = 80;
    // never deliver a result
    h.parking.update = () => {};
    h.exam.start(h.T);
    const r = h.drive()!;
    expect(item(r, 'Parking')!.score).toBe(2);
    expect(item(r, 'Parking')!.note).toMatch(/time/);
    expect(h.parking.active).toBe(false);
  });

  it('wrong turns (reroutes) lower route following', () => {
    const h = new Harness();
    h.exam.start(h.T);
    let episodes = 0, until = 0, next = 30;
    const r = h.drive({
      each: (hh, t) => {
        // two wrong turns, away from the set pieces
        const g = hh.nav.guidance();
        const calm = hh.exam.phaseName === 'leg' && g !== null && !g.arrived && hh.exam.legElapsed > 8 && ['armed', 'off', 'done'].includes(hh.exam.emergencyStop);
        if (!hh.nav.rerouting && calm && episodes < 2 && t > next) {
          hh.nav.rerouting = true;
          episodes++;
          until = t + 3;
          next = t + 50;
        } else if (hh.nav.rerouting && t > until) hh.nav.rerouting = false;
      },
    })!;
    expect(item(r, 'Following the route')!.score).toBe(4);
  });

  it('stalls lower car control', () => {
    const h = new Harness();
    h.exam.start(h.T);
    const r = h.drive({ each: (hh, t) => void (Math.abs(t - 40) < 0.05 && (hh.tel.stalled = true)) })!;
    expect(item(r, 'Car control')!.score).toBe(3.5);
  });

  it('cancels on a teleport, cleaning up navigation', () => {
    const h = new Harness();
    h.exam.start(h.T);
    const r = h.drive({ each: (hh, t) => void (Math.abs(t - 20) < 0.05 && (hh.tel.position.x += 500)) });
    expect(r).toBeNull();
    expect(h.exam.active).toBe(false);
    expect(h.exam.hud.active).toBe(false);
    expect(h.nav.calls[h.nav.calls.length - 1]).toBeNull();
    expect(h.toasts.some((t) => /cancelled/.test(t))).toBe(true);
  });

  it('cancels after a long time on foot', () => {
    const h = new Harness();
    h.exam.start(h.T);
    const r = h.drive({ each: (hh, t) => void (hh.footFlag = t > 20) });
    expect(r).toBeNull();
    expect(h.exam.active).toBe(false);
    expect(h.time).toBeLessThan(80);
  });

  it('cancel() during parking stops the exercise and the sat-nav', () => {
    const h = new Harness();
    h.exam.start(h.T);
    h.drive({ each: (hh) => void (hh.exam.phaseName === 'parking' && hh.exam.cancel()) });
    expect(h.exam.active).toBe(false);
    expect(h.parking.active).toBe(false);
    expect(h.parking.stops).toBeGreaterThanOrEqual(1);
  });

  it('skips a leg the sat-nav cannot route and cancels if it keeps failing', () => {
    const h = new Harness();
    h.nav.fail = true;
    h.exam.start(h.T);
    const r = h.drive({}, 200);
    expect(r).toBeNull();
    expect(h.exam.active).toBe(false);
    expect(h.toasts.some((t) => /sat-nav/.test(t))).toBe(true);
  });

  it('maps scores to initial taxi ratings', () => {
    expect(ratingFor(100, true)).toBe(4.2);
    expect(ratingFor(70, true)).toBe(3);
    expect(ratingFor(69, false)).toBeLessThanOrEqual(2.5);
    expect(ratingFor(10, false)).toBe(2);
  });
});
