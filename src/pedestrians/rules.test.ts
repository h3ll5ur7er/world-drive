import { describe, expect, it } from 'vitest';
import { ActorRegistry, makeActor, type Actor } from '../sim/actors';
import { NO_RULES, type RoadRules, type SignalColor } from '../sim/rules';
import { WorldGraph, type GraphEdge } from '../world/graph';
import { acceptGap, stoppingDistance, STOP_MARGIN, type Corridor } from './safety';
import { CTL_SIGNAL, CTL_ZEBRA, MODE_CROSS, MODE_KERB, MODE_LANE, PedSim, type Ped, type SimHooks } from './sim';
import { buildTown, edgeInput, mulberry32, SynthGround } from './synthetic';

const hooks: SimHooks = { hidden: () => true, contact: () => {} };

/** Synthetic rules: marked crossings per edge id, pedestrian lights per "node:edge". */
class FakeRules implements RoadRules {
  version = 1;
  cross = new Map<number, number[]>();
  ped = new Map<string, SignalColor>();
  controlAt() {
    return 'none' as const;
  }
  signalAt(): SignalColor {
    return 'off';
  }
  signalChangeIn() {
    return Infinity;
  }
  stopDistance() {
    return 0;
  }
  speedLimit() {
    return 0;
  }
  crossings(e: GraphEdge): readonly number[] {
    return this.cross.get(e.id) ?? [];
  }
  pedestrianSignal(node: number, edge: number): SignalColor {
    return this.ped.get(`${node}:${edge}`) ?? 'off';
  }
}

/** A 200 m street from x = 0 to 200 along z = 0 (a→b = east), joined to side streets at both ends. */
function street() {
  const g = new WorldGraph();
  g.addEdges('s', [
    edgeInput([0, 0, 0, 100, 0, 0, 200, 0, 0], { halfWidth: 3 }),
    edgeInput([200, 0, 0, 200, 0, 80]),
    edgeInput([200, 0, 0, 200, 0, -80]),
    edgeInput([0, 0, 0, 0, 0, 80]),
    edgeInput([0, 0, 0, 0, 0, -80]),
  ]);
  const e = [...g.edges.values()].find((x) => x.length > 150)!;
  return { g, e };
}

function car(actors: ActorRegistry, x: number, v: number, kind: 'car' | 'player' = 'car'): Actor {
  // westbound in the north lane? no: eastbound in the south lane (right-hand traffic), z = +1.5
  const a = actors.add(makeActor(kind, 2.2, 0.9));
  a.x = x;
  a.z = 1.5;
  a.heading = Math.PI / 2;
  a.vx = v;
  return a;
}

function sim(g: WorldGraph, actors: ActorRegistry, rules: RoadRules | null, params = {}) {
  const s = new PedSim(g, new SynthGround(), actors, 8, mulberry32(4), hooks, {
    target: 1,
    markedUseProb: 1,
    midBlockProb: 1,
    markedMidFactor: 0,
    idleProb: 0,
    ...params,
  });
  s.rules = rules;
  return s;
}

/** Run until `p` starts crossing (or `maxT`); calls `each` every frame. Returns the time. */
function runUntilCross(s: PedSim, p: Ped, maxT: number, each?: (t: number) => void): number {
  const dt = 1 / 60;
  for (let t = 0; t < maxT; t += dt) {
    each?.(t);
    s.update(100, 0, dt);
    if (p.mode === MODE_CROSS) return t;
  }
  return Infinity;
}

describe('marked crossings', () => {
  it('a pedestrian who wants to cross walks to the marked crossing ahead instead of crossing mid-block', () => {
    const { g, e } = street();
    const R = new FakeRules();
    R.cross.set(e.id, [60, 130]);
    const s = sim(g, new ActorRegistry(), R);
    const p = s.debugSpawn(e, 100, 1, -1)!; // north side, walking east
    expect(p.midS).toBeCloseTo(130, 6);
    expect(runUntilCross(s, p, 60)).toBeLessThan(60);
    const hit = g.nearestEdge(p.c0x, p.c0z, 10)!;
    expect(Math.abs(hit.s - 130)).toBeLessThan(1);
    expect(p.cCtl).toBe(CTL_ZEBRA);
    // no rules → plain mid-block crossing somewhere along the remaining lane
    const s2 = sim(g, new ActorRegistry(), null);
    const q = s2.debugSpawn(e, 100, 1, -1)!;
    expect(q.midS).toBeGreaterThan(100);
    expect([60, 130]).not.toContain(q.midS);
  });

  it('elsewhere on a road with marked crossings, mid-block crossings become rare', () => {
    const { g, e } = street();
    const R = new FakeRules();
    R.cross.set(e.id, [20]); // behind everyone walking east from 40
    let mid = 0;
    let midNoRules = 0;
    for (let i = 0; i < 400; i++) {
      const s = sim(g, new ActorRegistry(), R, { markedUseProb: 0.35, markedMidFactor: 0.15, midBlockProb: 0.14 });
      (s as unknown as { rng: () => number }).rng = mulberry32(100 + i);
      if (s.debugSpawn(e, 40, 1, -1)!.midS >= 0) mid++;
      const s2 = sim(g, new ActorRegistry(), null, { midBlockProb: 0.14 });
      (s2 as unknown as { rng: () => number }).rng = mulberry32(100 + i);
      if (s2.debugSpawn(e, 40, 1, -1)!.midS >= 0) midNoRules++;
    }
    expect(midNoRules).toBeGreaterThan(30);
    expect(mid).toBeLessThan(midNoRules * 0.5);
  });

  it('junction crossings use a marked crossing within reach of the junction', () => {
    const town = buildTown();
    const R = new FakeRules();
    // mark every road edge 9 m from both ends
    for (const e of town.edges.values()) if (e.kind === 'road') R.cross.set(e.id, [9, e.length - 9]);
    const s = new PedSim(town, new SynthGround(), new ActorRegistry(), 40, mulberry32(8), hooks, { target: 30, midBlockProb: 0, markedUseProb: 0 });
    s.rules = R;
    let checked = 0;
    for (let f = 0; f < 60 * 120; f++) {
      s.update(140, 140, 1 / 60);
      for (const p of s.peds) {
        if (!p.active || p.mode !== MODE_KERB || !p.cEdge || p.cEdge.kind !== 'road' || p.edge?.kind === 'path') continue;
        const hit = town.nearestEdge(p.c0x, p.c0z, 8, 'road');
        if (!hit || hit.edge !== p.cEdge) continue;
        const d = Math.min(hit.s, p.cEdge.length - hit.s);
        if (Math.abs(d - 9) > 1.1) console.log('bad', d, p.cEdge.id, p.cEdge.length, p.edge?.id, p.edge?.kind, p.cCtl, p.c0x, p.c0z, p.stepIdx, p.stepLen);
        expect(Math.abs(d - 9)).toBeLessThan(1.1);
        expect(p.cCtl).toBe(CTL_ZEBRA);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50);
  });
});

describe('footway crossing a road at a marked crossing', () => {
  it('is treated as a zebra', () => {
    const town = buildTown();
    const path = [...town.edges.values()].find((e) => e.kind === 'path' && Math.abs(e.z[0] - 105) < 0.1)!;
    const road = town.nearestEdge(70, 105, 2, 'road')!;
    const R = new FakeRules();
    R.cross.set(road.edge.id, [road.s]);
    const s = new PedSim(town, new SynthGround(), new ActorRegistry(), 4, mulberry32(3), hooks, { target: 1, idleProb: 0 });
    s.rules = R;
    const p = s.debugSpawn(path, 1, 1, 1)!; // walking east from x = 59 towards the street at x = 70
    expect(runUntilCross(s, p, 30)).toBeLessThan(30);
    expect(p.cEdge).toBe(road.edge);
    expect(p.cCtl).toBe(CTL_ZEBRA);
  });
});

describe('zebra priority', () => {
  const C: Corridor = { cx: 0, cz: 0, dx: 0, dz: -1, halfLen: 4, halfWid: 1.2 };
  it('priority waives the time gap but never the stopping distance', () => {
    const a = makeActor('car', 2.2, 0.9);
    a.z = 1.5;
    a.heading = Math.PI / 2;
    a.vx = 14;
    for (let x = -3.5; x > -200; x -= 0.5) {
      a.x = x;
      const d = -x - 1.2 - 2.2;
      const ok = acceptGap([a], C, 5, false, 1.5, true);
      expect(ok).toBe(d >= stoppingDistance(14) + STOP_MARGIN);
    }
    a.x = -50; // 44.6 m: can stop (41.5), but arrives in 3.2 s
    expect(acceptGap([a], C, 5, false, 1.5, true)).toBe(true);
    expect(acceptGap([a], C, 5)).toBe(false);
  });

  it('steps out promptly in front of a car that has stopped for them', () => {
    const { g, e } = street();
    const R = new FakeRules();
    R.cross.set(e.id, [102]);
    const actors = new ActorRegistry();
    const c = car(actors, 102 - 7, 0); // stopped 7 m before the crossing
    const s = sim(g, actors, R);
    const p = s.debugSpawn(e, 100, 1, 1)!; // south side, 2 m before the zebra
    let tKerb = -1;
    const t = runUntilCross(s, p, 20, (tt) => {
      if (tKerb < 0 && p.mode === MODE_KERB) {
        tKerb = tt;
        // registered while waiting, facing across the road, not moving yet
        expect(p.registered).toBe(true);
      }
      if (p.mode === MODE_KERB && p.registered) {
        expect(Math.abs(Math.cos(p.actor.heading))).toBeGreaterThan(0.99); // across an east-west road
        expect(p.actor.vx).toBe(0);
      }
    });
    expect(tKerb).toBeGreaterThan(0);
    expect(t - tKerb).toBeLessThan(2.4); // look both ways, then go
    void c;
    // moving: intended crossing velocity, northwards
    s.update(100, 0, 1 / 60);
    s.update(100, 0, 1 / 60);
    expect(p.actor.vz).toBeLessThan(-0.5);
  });

  it('does not step out inside the stopping distance of a car that is not slowing', () => {
    const { g, e } = street();
    const R = new FakeRules();
    R.cross.set(e.id, [150]);
    for (const start of [10, 40, 60, 80, 100]) {
      const actors = new ActorRegistry();
      const c = car(actors, start, 14);
      const s = sim(g, actors, R);
      const p = s.debugSpawn(e, 147, 1, 1)!;
      let minD = Infinity;
      const dt = 1 / 60;
      for (let t = 0; t < 15; t += dt) {
        c.x += c.vx * dt;
        const was = p.mode;
        s.update(100, 0, dt);
        if (was !== MODE_CROSS && p.mode === MODE_CROSS) {
          const d = 150 - 1.2 - (c.x + 2.2); // front bumper to the crossing corridor
          if (d > -5) minD = Math.min(minD, d);
        }
      }
      if (minD < Infinity) expect(minD).toBeGreaterThanOrEqual(stoppingDistance(14) + STOP_MARGIN - 0.5);
      expect(s.contacts).toBe(0);
    }
  });
});

describe('pedestrian signals', () => {
  it('waits for green, never starts on red, finishes briskly when it turns red', () => {
    const { g, e } = street();
    const R = new FakeRules();
    R.cross.set(e.id, [102]);
    R.ped.set(`${e.a}:${e.id}`, 'red'); // the crossing at s = 102 belongs to the nearer node: a (s = 0)… b is 98 m away
    R.ped.set(`${e.b}:${e.id}`, 'red');
    const s = sim(g, new ActorRegistry(), R);
    const p = s.debugSpawn(e, 100, 1, 1)!;
    expect(runUntilCross(s, p, 30)).toBe(Infinity); // empty road, but red
    expect(p.mode).toBe(MODE_KERB);
    expect(p.cCtl).toBe(CTL_SIGNAL);
    R.ped.set(`${e.a}:${e.id}`, 'green');
    R.ped.set(`${e.b}:${e.id}`, 'green');
    expect(runUntilCross(s, p, 2)).toBeLessThan(0.5);
    // a few steps in, the light turns red: carry on to the far kerb, briskly
    for (let i = 0; i < 40; i++) s.update(100, 0, 1 / 60);
    R.ped.set(`${e.a}:${e.id}`, 'red');
    R.ped.set(`${e.b}:${e.id}`, 'red');
    let maxSpeed = 0;
    let z = p.z;
    for (let i = 0; i < 60 * 8 && p.mode === MODE_CROSS; i++) {
      s.update(100, 0, 1 / 60);
      expect(p.z).toBeLessThanOrEqual(z + 1e-6); // never turns back (crossing south → north)
      z = p.z;
      maxSpeed = Math.max(maxSpeed, p.speed);
    }
    expect(p.mode).not.toBe(MODE_CROSS);
    expect(p.z).toBeLessThan(-3);
    expect(maxSpeed).toBeGreaterThanOrEqual(1.95);
  });

  it('the red-runner fraction defaults to zero and only goes with a full gap', () => {
    const { g, e } = street();
    const R = new FakeRules();
    R.cross.set(e.id, [102]);
    R.ped.set(`${e.a}:${e.id}`, 'red');
    const actors = new ActorRegistry();
    const c = car(actors, 60, 14);
    const s = sim(g, actors, R, { redRunProb: 1 });
    const p = s.debugSpawn(e, 100, 1, 1)!;
    let started = -1;
    const dt = 1 / 60;
    for (let t = 0; t < 10; t += dt) {
      c.x += c.vx * dt;
      s.update(100, 0, dt);
      if (started < 0 && p.mode === MODE_CROSS) started = c.x;
    }
    // went only after the car had passed (normal gap acceptance)
    expect(started).toBeGreaterThan(102);
  });
});

describe('parallel footways', () => {
  it('detects footways running alongside the carriageway, per side', () => {
    const g = new WorldGraph();
    g.addEdges('x', [
      edgeInput([0, 0, 0, 100, 0, 0], { halfWidth: 3 }), // east-west road
      edgeInput([0, 0, 5.8, 100, 0, 5.8], { kind: 'path', cls: 'path', subclass: 'footway', halfWidth: 0.9 }), // south side, 2.8 m off the kerb
      edgeInput([0, 0, 200, 100, 0, 200], { halfWidth: 3 }), // second road, no footway
      edgeInput([50, 0, 170, 50, 0, 230], { kind: 'path', cls: 'path', subclass: 'footway', halfWidth: 0.9 }), // crossing it
      edgeInput([0, 0, 400, 100, 0, 400], { halfWidth: 3 }), // third road, footway 12 m away
      edgeInput([0, 0, 412, 100, 0, 412], { kind: 'path', cls: 'path', subclass: 'footway', halfWidth: 0.9 }),
    ]);
    const roads = [...g.edges.values()].filter((e) => e.kind === 'road');
    const s = new PedSim(g, new SynthGround(), new ActorRegistry(), 30, mulberry32(2), hooks, { target: 20 });
    // a→b = east: right of it (+lateral) is south → bit 1
    expect(s.footwaySides(roads[0])).toBe(1);
    expect(s.footwaySides(roads[1])).toBe(0);
    expect(s.footwaySides(roads[2])).toBe(0);
    // nobody walks the kerb on the covered side
    for (let f = 0; f < 600; f++) {
      s.update(50, 100, 1 / 30);
      for (const p of s.peds)
        if (p.active && p.mode === MODE_LANE && p.edge === roads[0]) expect(p.sigma).toBe(-1);
    }
    expect(s.count).toBeGreaterThan(5);
    // refreshed when the graph changes
    g.addEdges('y', [edgeInput([0, 0, 194.5, 100, 0, 194.5], { kind: 'path', cls: 'path', subclass: 'footway', halfWidth: 0.9 })]);
    s.update(50, 100, 1 / 30);
    expect(s.footwaySides(roads[1])).toBe(2);
  });
});

describe('without rules', () => {
  it('rules = undefined behaves exactly like rules that post nothing', () => {
    const run = (rules: RoadRules | null) => {
      const g = buildTown();
      const actors = new ActorRegistry();
      const s = new PedSim(g, new SynthGround(), actors, 50, mulberry32(21), hooks, { target: 40 });
      s.rules = rules;
      const cars: Actor[] = [];
      for (let i = 0; i < 4; i++) {
        const a = actors.add(makeActor('car', 2.2, 0.9));
        a.x = 20 + i * 70;
        a.z = 141.6;
        a.heading = Math.PI / 2;
        a.vx = 10;
        cars.push(a);
      }
      const out: number[] = [];
      for (let f = 0; f < 3000; f++) {
        for (const a of cars) a.x = ((a.x + a.vx / 60) % 280) + 0;
        s.update(140, 140, 1 / 60);
      }
      for (const p of s.peds) if (p.active) out.push(p.x, p.z, p.mode);
      return { out, crossings: s.crossings };
    };
    const a = run(null);
    const b = run(NO_RULES);
    expect(b.out).toEqual(a.out);
    expect(b.crossings).toBe(a.crossings);
    expect(a.crossings).toBeGreaterThan(10);
  });
});
