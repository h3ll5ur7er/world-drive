import { describe, expect, it } from 'vitest';
import { ActorRegistry, makeActor } from '../sim/actors';
import { NO_RULES, type Control, type RoadRules, type SignalColor } from '../sim/rules';
import { WorldGraph, type GraphEdge } from '../world/graph';
import { laneOffset } from './path';
import { obbOverlap, TrafficSim, type SimCar, type SimView } from './sim';
import { buildTown, edgeAt, MAIN, MINOR, road } from './testgraph';

const STYLE = [{ halfLength: 2.1, halfWidth: 0.9, wheelbase: 2.6, weight: 1, accel: 1, speed: 1 }];
const HIDDEN: SimView = { x: 0, z: 0, visible: () => false };
const WATCH: SimView = { x: 0, z: 0, visible: () => true };
const MID: SimView = { x: 500, z: 0, visible: () => true };

/** Synthetic rules: per-approach controls, a fixed-time two-group signal plan, limits and crossings. */
class MockRules implements RoadRules {
  version = 1;
  time = 0;
  readonly controls = new Map<string, Control>();
  readonly stops = new Map<string, number>();
  /** signal group per approach (0 / 1); approaches without a group use `fixed` */
  readonly groups = new Map<string, number>();
  readonly fixed = new Map<string, SignalColor>();
  readonly limits = new Map<number, { from: number; to: number; v: number }>();
  readonly xings = new Map<number, number[]>();
  /** cycle: green G, amber 3, red …, red+amber 2; group 1 offset by half a cycle */
  G = 20;
  get T(): number {
    return 2 * (this.G + 3 + 2);
  }
  private key(n: number, e: number) {
    return `${n}/${e}`;
  }
  set(n: number, e: GraphEdge, c: Control, stopDist = 0, group = -1): void {
    this.controls.set(this.key(n, e.id), c);
    if (stopDist) this.stops.set(this.key(n, e.id), stopDist);
    if (group >= 0) this.groups.set(this.key(n, e.id), group);
    this.version++;
  }
  private phase(n: number, e: number): [SignalColor, number] {
    const k = this.key(n, e);
    const f = this.fixed.get(k);
    if (f) return [f, Infinity];
    const g = this.groups.get(k);
    if (g === undefined) return ['off', Infinity];
    const T = this.T, G = this.G;
    const t = (((this.time - (g * T) / 2) % T) + T) % T;
    if (t < G) return ['green', G - t];
    if (t < G + 3) return ['amber', G + 3 - t];
    if (t < T - 2) return ['red', T - 2 - t];
    return ['redamber', T - t];
  }
  controlAt(n: number, e: number): Control {
    return this.controls.get(this.key(n, e)) ?? 'none';
  }
  signalAt(n: number, e: number): SignalColor {
    return this.controlAt(n, e) === 'signal' ? this.phase(n, e)[0] : 'off';
  }
  signalChangeIn(n: number, e: number): number {
    return this.controlAt(n, e) === 'signal' ? this.phase(n, e)[1] : Infinity;
  }
  stopDistance(n: number, e: number): number {
    return this.stops.get(this.key(n, e)) ?? 0;
  }
  speedLimit(e: GraphEdge, s: number): number {
    const l = this.limits.get(e.id);
    return l && s >= l.from && s <= l.to ? l.v : 0;
  }
  crossings(e: GraphEdge): readonly number[] {
    return this.xings.get(e.id) ?? [];
  }
  pedestrianSignal(): SignalColor {
    return 'off';
  }
}

function makeSim(g: WorldGraph, rules?: RoadRules, seed = 1) {
  const actors = new ActorRegistry();
  const sim = new TrafficSim({ graph: g, actors, leftHandTraffic: false, styles: STYLE, rng: TrafficSim.seeded(seed), rules });
  sim.target = -1;
  return { sim, actors };
}

function plain(c: SimCar | null, v: number): SimCar {
  expect(c).toBeTruthy();
  c!.speedFactor = 1;
  c!.limitFactor = 1;
  c!.aMax = 1.5;
  c!.T = 1.4;
  c!.s0 = 2.2;
  c!.v = v;
  return c!;
}

function overlaps(sim: TrafficSim): number {
  let n = 0;
  const cs = sim.cars;
  for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) if (TrafficSim.overlap(cs[i], cs[j])) n++;
  return n;
}

/** Crossroad at the origin, four 150 m arms. */
function cross(eastWest = MINOR, westLen = 150) {
  const g = new WorldGraph();
  g.addEdges('x', [
    road(-westLen, 0, 0, 0, eastWest), road(0, 0, 150, 0, eastWest), road(0, 150, 0, 0, MINOR), road(0, 0, 0, -150, MINOR),
  ]);
  const node = [...g.nodes.values()].find((n) => n.edges.length === 4)!;
  return {
    g, node: node.id,
    west: edgeAt(g, -75, 0).edge, east: edgeAt(g, 75, 0).edge, south: edgeAt(g, 0, 75).edge, north: edgeAt(g, 0, -75).edge,
  };
}

describe('traffic lights', () => {
  it('a queue forms at red behind the stop line and discharges on green without overlaps', () => {
    const X = cross(MAIN, 400);
    const R = new MockRules();
    for (const e of [X.west, X.east, X.south, X.north]) R.set(X.node, e, 'signal', 9);
    R.fixed.set(`${X.node}/${X.west.id}`, 'red');
    const { sim } = makeSim(X.g, R);
    const cars = [250, 220, 190, 160, 130].map((s) => {
      const c = plain(sim.spawnOn(X.west, s, 1), 12);
      sim.setRoute(c, [X.east.id]);
      return c;
    });
    let maxDecel = 0;
    const prevV = cars.map((c) => c.v);
    for (let k = 0; k < 40 * 30; k++) {
      R.time = k / 30;
      sim.step(1 / 30, WATCH);
      expect(overlaps(sim)).toBe(0);
      cars.forEach((c, i) => {
        const d = (prevV[i] - c.v) * 30;
        if (prevV[i] > 1) maxDecel = Math.max(maxDecel, d);
        prevV[i] = c.v;
      });
    }
    // all stopped, lead car's front bumper at the line (9 m before the node), nobody past it
    for (const c of cars) expect(c.v).toBeLessThan(0.05);
    const front = cars[0].x + cars[0].hl;
    expect(front).toBeLessThan(-9 + 0.05);
    expect(front).toBeGreaterThan(-9 - 1.5);
    for (let i = 1; i < cars.length; i++) {
      const gap = cars[i - 1].x - cars[i].x - 2 * 2.1;
      expect(gap).toBeGreaterThan(1);
      expect(gap).toBeLessThan(4.5);
    }
    expect(maxDecel).toBeLessThan(4);
    // green: the whole queue clears the junction
    R.fixed.set(`${X.node}/${X.west.id}`, 'green');
    R.version++;
    const passed = new Set<number>();
    for (let k = 0; k < 40 * 30; k++) {
      sim.step(1 / 30, WATCH);
      expect(overlaps(sim)).toBe(0);
      for (const c of cars) if (c.alive && c.x > 10) passed.add(c.id);
    }
    expect(passed.size).toBe(5);
  });

  it('amber: stops when it can do so comfortably, otherwise drives on; never brakes harder than 4 m/s²', () => {
    for (const [dist, expectStop] of [[60, true], [20, false]] as [number, boolean][]) {
      const X = cross(MAIN);
      const R = new MockRules();
      R.set(X.node, X.west, 'signal', 9);
      const k0 = `${X.node}/${X.west.id}`;
      R.fixed.set(k0, 'green');
      const { sim } = makeSim(X.g, R);
      // car at 14 m/s, `dist` metres (front bumper) before the stop line
      const c = plain(sim.spawnOn(X.west, 150 - 9 - dist - 2.1, 1), 14);
      c.speedFactor = 14 / X.west.speed;
      sim.setRoute(c, [X.east.id]);
      let prev = c.v;
      let maxDecel = 0;
      for (let k = 0; k < 20 * 30; k++) {
        if (k === 1) R.fixed.set(k0, 'amber');
        if (k === 1 + 3 * 30) R.fixed.set(k0, 'red');
        sim.step(1 / 30, WATCH);
        if (k > 0 && prev > 0.5) maxDecel = Math.max(maxDecel, (prev - c.v) * 30);
        prev = c.v;
      }
      expect(maxDecel).toBeLessThan(4);
      if (expectStop) {
        expect(c.v).toBeLessThan(0.05);
        expect(c.x + c.hl).toBeLessThan(-9 + 0.05);
      } else expect(c.x).toBeGreaterThan(20);
    }
  });

  it('eases off for a light about to change, without harsh braking or early launches', () => {
    const X = cross(MAIN);
    const R = new MockRules();
    R.set(X.node, X.west, 'signal', 9, 0);
    R.G = 20; // group 0: green 0–20, amber 20–23, red 23–48, red+amber 48–50
    const { sim } = makeSim(X.g, R);
    // 120 m before the line at 10 m/s at t = 10: arrives only after the change at t = 20
    const c = plain(sim.spawnOn(X.west, 150 - 9 - 2.1 - 120, 1), 10);
    c.speedFactor = 10 / X.west.speed;
    sim.setRoute(c, [X.east.id]);
    let prev = c.v, maxDecel = 0, crossedOnRed = false, stoppedAtRed = false, launchedEarly = false, through = false;
    for (let k = 0; k < 60 * 30; k++) {
      R.time = 10 + k / 30;
      sim.step(1 / 30, WATCH);
      if (prev > 0.5) maxDecel = Math.max(maxDecel, (prev - c.v) * 30); // (ignore the last creep into the stop)
      const col = R.signalAt(X.node, X.west.id);
      if (c.tx > 0.5 && c.x < -2) {
        if ((col === 'red' || col === 'redamber') && c.x + c.hl > -9 + 0.1) crossedOnRed = true;
        if (col === 'red' && c.v < 0.05) stoppedAtRed = true;
        if (col === 'red' && stoppedAtRed && c.v > prev + 0.01) launchedEarly = true;
      }
      if (c.x > 20 && c.tx > 0.5) through = true;
      prev = c.v;
    }
    expect(stoppedAtRed).toBe(true);
    expect(crossedOnRed).toBe(false);
    expect(launchedEarly).toBe(false);
    expect(maxDecel).toBeLessThan(2.5);
    expect(through).toBe(true); // went on the next green
  });
});

describe('signs', () => {
  it('stop sign: full stop at the line for at least a second, then gives way', () => {
    const X = cross(MAIN);
    const R = new MockRules();
    R.set(X.node, X.south, 'stop', 7);
    const { sim } = makeSim(X.g, R);
    const A = plain(sim.spawnOn(X.south, 150 - 60, 1), 10); // minor road from the south, straight on
    sim.setRoute(A, [X.north.id]);
    const B = plain(sim.spawnOn(X.west, 150 - 95, 1), 13); // main road from the west
    sim.setRoute(B, [X.east.id]);
    let stoppedAtLine = 0;
    let tA = Infinity, tB = Infinity;
    for (let k = 0; k < 40 * 30; k++) {
      sim.step(1 / 30, WATCH);
      expect(overlaps(sim)).toBe(0);
      const front = A.z - A.hl; // northbound: front is at smaller z
      if (A.v < 0.05 && front > 7 && front < 8.6 && tA === Infinity) stoppedAtLine += 1 / 30;
      if (tA === Infinity && Math.abs(A.z) < 2) tA = k;
      if (tB === Infinity && B.x > 0) tB = k;
    }
    expect(stoppedAtLine).toBeGreaterThanOrEqual(0.95);
    expect(tA).toBeLessThan(40 * 30);
    expect(tB).toBeLessThan(tA); // B arrived during A's stop: A let it pass
  });

  it('a stop sign with nobody around still means a full stop', () => {
    const X = cross();
    const R = new MockRules();
    R.set(X.node, X.south, 'stop');
    const { sim } = makeSim(X.g, R);
    const A = plain(sim.spawnOn(X.south, 60, 1), 10);
    sim.setRoute(A, [X.north.id]);
    let minVNear = Infinity;
    for (let k = 0; k < 30 * 30; k++) {
      sim.step(1 / 30, WATCH);
      if (A.z > 0 && A.z < 15) minVNear = Math.min(minVNear, A.v);
    }
    expect(minVNear).toBeLessThan(0.15);
    expect(A.z).toBeLessThan(-30);
  });

  it('give way overrides rank: the main road with a give-way sign yields to a minor road', () => {
    const X = cross(MAIN);
    const R = new MockRules();
    R.set(X.node, X.west, 'giveway');
    R.set(X.node, X.east, 'giveway');
    const { sim } = makeSim(X.g, R);
    const A = plain(sim.spawnOn(X.west, 150 - 35, 1), 10); // main road, closer
    sim.setRoute(A, [X.east.id]);
    const B = plain(sim.spawnOn(X.south, 150 - 50, 1), 10); // minor road, from A's right
    sim.setRoute(B, [X.north.id]);
    let tA = Infinity, tB = Infinity, minA = Infinity;
    for (let k = 0; k < 40 * 30; k++) {
      sim.step(1 / 30, WATCH);
      expect(overlaps(sim)).toBe(0);
      if (tA === Infinity) minA = Math.min(minA, A.v);
      if (tA === Infinity && A.x > 0) tA = k;
      if (tB === Infinity && B.z < 0) tB = k;
    }
    expect(tB).toBeLessThan(tA);
    expect(tA).toBeLessThan(40 * 30);
    expect(minA).toBeLessThan(1.5);
  });

  it('priority road beats priority to the right', () => {
    const X = cross();
    const R = new MockRules();
    R.set(X.node, X.south, 'priority');
    R.set(X.node, X.north, 'priority');
    const { sim } = makeSim(X.g, R);
    const A = plain(sim.spawnOn(X.south, 150 - 50, 1), 8); // from the south: on the priority road
    sim.setRoute(A, [X.north.id]);
    const B = plain(sim.spawnOn(X.east, 50, -1), 8); // from A's right: would normally go first
    sim.setRoute(B, [X.west.id]);
    let tA = Infinity, tB = Infinity;
    for (let k = 0; k < 40 * 30; k++) {
      sim.step(1 / 30, WATCH);
      expect(overlaps(sim)).toBe(0);
      if (tA === Infinity && Math.hypot(A.x, A.z) < 4) tA = k;
      if (tB === Infinity && Math.hypot(B.x, B.z) < 4) tB = k;
    }
    expect(tA).toBeLessThan(tB);
    expect(tB).toBeLessThan(40 * 30);
  });
});

describe('speed limits and crossings', () => {
  const g = new WorldGraph();
  g.addEdges('a', [road(0, 0, 1000, 0, MAIN)]);
  const e = edgeAt(g, 500, 0).edge;

  it('respects a posted limit, slowing down smoothly before it begins', () => {
    const R = new MockRules();
    R.limits.set(e.id, { from: 500, to: 800, v: 30 / 3.6 });
    const { sim } = makeSim(g, R);
    const c = plain(sim.spawnOn(e, 100, 1), 14);
    let prev = c.v, maxDecel = 0, maxIn = 0;
    for (let k = 0; k < 60 * 30; k++) {
      sim.step(1 / 30, MID);
      maxDecel = Math.max(maxDecel, (prev - c.v) * 30);
      prev = c.v;
      if (c.x + c.hl > 500 && c.x < 800) maxIn = Math.max(maxIn, c.v);
    }
    expect(maxIn).toBeGreaterThan(30 / 3.6 - 0.6);
    expect(maxIn).toBeLessThan(30 / 3.6 + 0.3);
    expect(maxDecel).toBeLessThan(2.6);
    // per-driver factor: a driver at 1.03 × limit
    const s2 = makeSim(g, R).sim;
    const d = plain(s2.spawnOn(e, 520, 1), 5);
    d.limitFactor = 1.03;
    for (let k = 0; k < 20 * 30; k++) s2.step(1 / 30, MID);
    expect(d.v).toBeCloseTo((30 / 3.6) * 1.03, 1);
  });

  it('gives way to a pedestrian waiting at / crossing on a zebra, then drives on', () => {
    const R = new MockRules();
    R.xings.set(e.id, [400]);
    const { sim, actors } = makeSim(g, R);
    const ped = actors.add(makeActor('pedestrian', 0.3, 0.3));
    ped.x = 400;
    ped.z = e.halfWidth + 0.8; // waiting at the kerb on the south side
    const c = plain(sim.spawnOn(e, 250, 1), 14);
    for (let k = 0; k < 25 * 30; k++) sim.step(1 / 30, MID);
    expect(c.v).toBeLessThan(0.05);
    expect(c.x + c.hl).toBeLessThan(400 - 2);
    expect(c.x + c.hl).toBeGreaterThan(400 - 8);
    // the pedestrian walks across (north, 1.3 m/s)
    ped.vz = -1.3;
    ped.heading = 0;
    for (let k = 0; k < 6 * 30; k++) {
      ped.z += ped.vz / 30;
      sim.step(1 / 30, MID);
      expect(c.x + c.hl).toBeLessThan(400 - 2);
      expect(obbOverlap(c.x, c.z, c.tx, c.tz, c.hl, c.hw, ped.x, ped.z, 0, -1, 0.3, 0.3)).toBe(false);
    }
    // gone well past the far kerb
    ped.z = -20;
    for (let k = 0; k < 20 * 30; k++) sim.step(1 / 30, MID);
    expect(c.x).toBeGreaterThan(420);
  });

  it('does not stop on a crossing when the queue ahead leaves no room behind it', () => {
    const R = new MockRules();
    R.xings.set(e.id, [400]);
    const { sim } = makeSim(g, R);
    const lead = plain(sim.spawnOn(e, 406.5, 1), 0); // parked just past the crossing (rear at 404.4)
    lead.hit = 1e9;
    const c = plain(sim.spawnOn(e, 250, 1), 14);
    for (let k = 0; k < 30 * 30; k++) sim.step(1 / 30, MID);
    expect(c.v).toBeLessThan(0.05);
    expect(c.x + c.hl).toBeLessThan(400 - CROSS_EDGE); // front stays off the zebra
  });
});

const CROSS_EDGE = 2;

describe('signalised 4-way', () => {
  it('10 simulated minutes with turning traffic: no overlaps, no deadlock, throughput on every arm', () => {
    // a crossroad whose four arms feed a square ring road (so traffic circulates)
    const g = new WorldGraph();
    const E = [
      road(-200, 0, 0, 0, MAIN), road(0, 0, 200, 0, MAIN), road(0, 200, 0, 0, MINOR), road(0, 0, 0, -200, MINOR),
      road(-200, -200, 0, -200, MINOR), road(0, -200, 200, -200, MINOR), road(200, -200, 200, 0, MINOR), road(200, 0, 200, 200, MINOR),
      road(200, 200, 0, 200, MINOR), road(0, 200, -200, 200, MINOR), road(-200, 200, -200, 0, MINOR), road(-200, 0, -200, -200, MINOR),
    ];
    g.addEdges('g', E);
    const node = [...g.nodes.values()].find((n) => Math.hypot(n.x, n.z) < 1)!.id;
    const arms = [edgeAt(g, -100, 0).edge, edgeAt(g, 100, 0).edge, edgeAt(g, 0, 100).edge, edgeAt(g, 0, -100).edge];
    const R = new MockRules();
    R.G = 18;
    // east-west on group 0, north-south on group 1
    arms.forEach((e, i) => R.set(node, e, 'signal', 8, i < 2 ? 0 : 1));
    const { sim } = makeSim(g, R, 9);
    sim.target = 26;
    const through = new Map<number, number>();
    const seen = new Map<number, number>(); // car → arm it approached on
    let ov = 0;
    let maxStuck = 0;
    for (let k = 0; k < 600 * 30; k++) {
      R.time = k / 30;
      sim.step(1 / 30, HIDDEN);
      ov += overlaps(sim);
      for (const c of sim.cars) {
        if (c.stuck > maxStuck) maxStuck = c.stuck;
        const jp = c.jp;
        if (jp && jp.node === node && c.jDist < 0) seen.set(c.id, jp.inEdge);
        else if (seen.has(c.id)) {
          const a = seen.get(c.id)!;
          through.set(a, (through.get(a) ?? 0) + 1);
          seen.delete(c.id);
        }
      }
    }
    expect(ov).toBe(0);
    expect(sim.stats.despawnStuck).toBe(0);
    expect(maxStuck).toBeLessThan(60);
    for (const e of arms) expect(through.get(e.id) ?? 0).toBeGreaterThan(15);
  });
});

describe('no rules', () => {
  it('rules undefined and NO_RULES behave exactly like before', () => {
    const run = (rules?: RoadRules) => {
      const g = buildTown();
      const { sim } = makeSim(g, rules, 3);
      sim.target = 25;
      for (let k = 0; k < 60 * 30; k++) sim.step(1 / 30, HIDDEN);
      return sim.cars.map((c) => `${c.id}:${c.x.toFixed(4)},${c.z.toFixed(4)},${c.v.toFixed(4)}`).join(' ');
    };
    expect(run(NO_RULES)).toBe(run(undefined));
  });
});

void laneOffset;
