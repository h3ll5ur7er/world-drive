import { describe, expect, it } from 'vitest';
import { ActorRegistry, makeActor, type Actor } from '../sim/actors';
import type { EdgePoint, GraphEdge, WorldGraph } from '../world/graph';
import { legDrop, legPose, STANCE, strideLength, swingAmplitude, THIGH, SHIN } from './gait';
import { buildNodeInfo, crossable, kerbLateral, laneLateral, walkable } from './routing';
import { acceptGap, corridorInterval, overlaps, stoppingDistance, STOP_MARGIN, toLocal, type Corridor } from './safety';
import { MODE_CROSS, MODE_DODGE, MODE_KERB, MODE_LANE, MODE_STARTLE, PedSim, type SimHooks } from './sim';
import { BLOCK, buildTown, edgeInput, mulberry32, N, SynthGround } from './synthetic';
import { WorldGraph as WG } from '../world/graph';

const P: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
const hooks: SimHooks = { hidden: () => true, contact: () => {} };

/** AI car stand-in: drives the right-hand lane of road edges, ignoring pedestrians. */
class Bot {
  a: Actor;
  e: GraphEdge;
  s = 0;
  dir = 1;
  v: number;
  constructor(public g: WorldGraph, public rng: () => number, kind: 'car' | 'player' = 'car') {
    this.a = makeActor(kind, 2.2, 0.9);
    const roads = [...g.edges.values()].filter((e) => e.kind === 'road');
    this.e = roads[Math.floor(rng() * roads.length)];
    this.s = rng() * this.e.length;
    this.v = 6 + rng() * 8;
  }
  step(dt: number) {
    this.s += this.dir * this.v * dt;
    if (this.s > this.e.length || this.s < 0) {
      const node = this.g.nodes.get(this.s > 0 ? this.e.b : this.e.a)!;
      const opts = node.edges.map((id) => this.g.edges.get(id)!).filter((e) => e.kind === 'road');
      const next = opts.length > 1 ? opts.filter((e) => e !== this.e) : opts;
      const e = next[Math.floor(this.rng() * next.length)];
      if (e.a === node.id) {
        this.dir = 1;
        this.s = 0;
      } else {
        this.dir = -1;
        this.s = e.length;
      }
      this.e = e;
    }
    this.g.pointAt(this.e, this.s, (this.dir * this.e.halfWidth) / 2, P);
    const a = this.a;
    a.vx = (P.x - a.x) / dt;
    a.vz = (P.z - a.z) / dt;
    if (Math.hypot(a.vx, a.vz) > 40) {
      a.vx = P.tx * this.dir * this.v;
      a.vz = P.tz * this.dir * this.v;
    }
    a.x = P.x;
    a.z = P.z;
    a.heading = Math.atan2(P.tx * this.dir, -P.tz * this.dir);
  }
}

/** Reckless "player": drives straight lines across everything (pavements included). */
class Reckless {
  a = makeActor('player', 2.2, 0.9);
  h = 0.7;
  v = 9;
  constructor(public rng: () => number) {
    this.a.x = 100;
    this.a.z = 100;
  }
  step(dt: number) {
    const a = this.a;
    if (this.rng() < 0.004) this.h += (this.rng() - 0.5) * 2;
    a.vx = Math.sin(this.h) * this.v;
    a.vz = -Math.cos(this.h) * this.v;
    a.x += a.vx * dt;
    a.z += a.vz * dt;
    a.heading = this.h;
    if (a.x < 0 || a.x > N * BLOCK || a.z < 0 || a.z > N * BLOCK) {
      this.h += Math.PI * (0.6 + 0.4 * this.rng());
      a.x = Math.min(N * BLOCK, Math.max(0, a.x));
      a.z = Math.min(N * BLOCK, Math.max(0, a.z));
    }
  }
}

describe('gait', () => {
  it('stance foot stays planted (no sliding) and the hip height follows the planted leg', () => {
    for (const v of [1.1, 1.4, 1.7]) {
      const h = 1;
      const stride = strideLength(v, h);
      const amp = swingAmplitude(v, h);
      const lp = { thigh: 0, knee: 0 };
      // foot position relative to the hip at the start and end of stance
      const footZ = (u: number) => {
        legPose(u, amp, 1, lp);
        return THIGH * Math.sin(lp.thigh) + SHIN * Math.sin(lp.thigh - lp.knee);
      };
      const travelled = footZ(0) - footZ(STANCE - 1e-6);
      expect(travelled).toBeCloseTo(stride * STANCE, 1);
      // leg is never longer than its length
      for (let u = 0; u < 1; u += 0.05) expect(legDrop(legPose(u, amp, 1, lp), h)).toBeLessThanOrEqual(THIGH + SHIN + 1e-9);
    }
  });
});

describe('routing / kerb lanes', () => {
  const g = new WG();
  g.addEdges('a', [edgeInput([0, 0, 0, 100, 0, 0], { halfWidth: 3 })]);
  const e = [...g.edges.values()][0];

  it('kerb lanes lie just outside the carriageway on both sides, keep right', () => {
    for (const sigma of [1, -1])
      for (const dir of [1, -1]) {
        const lat = laneLateral(e, sigma, dir, 0.8, 0.5);
        expect(Math.sign(lat)).toBe(sigma);
        expect(Math.abs(lat)).toBeGreaterThan(e.halfWidth + 0.5);
        expect(Math.abs(lat)).toBeLessThan(e.halfWidth + 1.2);
        g.pointAt(e, 50, lat, P);
        const hit = g.nearestEdge(P.x, P.z, 10)!;
        expect(hit.dist).toBeGreaterThan(e.halfWidth);
        // the walker's right is outward when the road is on their left, and vice versa
        const outward = sigma * dir > 0;
        const base = sigma * (e.halfWidth + 0.8);
        expect(outward ? Math.abs(lat) > Math.abs(base) : Math.abs(lat) < Math.abs(base)).toBe(true);
      }
    // mirror symmetry: the two sides are equivalent (driving side is irrelevant for pavements)
    expect(laneLateral(e, 1, 1, 0.8, 0.5)).toBeCloseTo(-laneLateral(e, -1, -1, 0.8, 0.5), 9);
    expect(kerbLateral(e, 1)).toBeCloseTo(-kerbLateral(e, -1), 9);
  });

  it('walkable / crossable by class', () => {
    const mk = (extra: Parameters<typeof edgeInput>[1]) => {
      const gg = new WG();
      gg.addEdges('x', [edgeInput([0, 0, 0, 50, 0, 0], extra)]);
      return [...gg.edges.values()][0];
    };
    expect(walkable(mk({ cls: 'motorway', halfWidth: 5.25 }), 20)).toBe(false);
    expect(walkable(mk({ cls: 'trunk' }), 20)).toBe(false);
    expect(walkable(mk({ cls: 'primary' }), 1)).toBe(false); // rural primary
    expect(walkable(mk({ cls: 'primary' }), 10)).toBe(true); // urban primary
    expect(walkable(mk({ cls: 'minor' }), 0)).toBe(true);
    expect(walkable(mk({ kind: 'path', cls: 'path' }), 0)).toBe(true);
    expect(crossable(mk({ cls: 'minor' }))).toBe(true);
    expect(crossable(mk({ cls: 'trunk' }))).toBe(false);
    expect(crossable(mk({ cls: 'primary', lanes: 3, halfWidth: 9 }))).toBe(false);
  });

  it('finds a path crossing a road without a shared node', () => {
    const town = buildTown();
    const sim = new PedSim(town, new SynthGround(), new ActorRegistry(), 4, mulberry32(1), hooks);
    const path = [...town.edges.values()].find((e) => e.kind === 'path' && Math.abs(e.z[0] - 1.5 * BLOCK) < 0.1)!;
    const pc = sim.pathCrossings(path);
    expect(pc.s0.length).toBe(1);
    // street x = 70, half width 2.75 (+0.3 kerb tolerance): path starts at x = 58
    expect(pc.s0[0]).toBeGreaterThan(12 - 3.6);
    expect(pc.s0[0]).toBeLessThan(12 - 2.4);
    expect(pc.s1[0]).toBeGreaterThan(12 + 2.4);
    expect(pc.s1[0]).toBeLessThan(12 + 3.6);
    expect(pc.road[0].kind).toBe('road');
  });

  it('junction sectors are sorted and trims clear the side streets', () => {
    const town = buildTown();
    const node = [...town.nodes.values()].find((n) => Math.abs(n.x - BLOCK) < 1 && Math.abs(n.z - BLOCK) < 1)!;
    const ni = buildNodeInfo(town, node);
    expect(ni.ids.length).toBe(5); // 4 streets + the footpath
    for (let i = 1; i < ni.ang.length; i++) expect(ni.ang[i]).toBeGreaterThan(ni.ang[i - 1]);
    for (let i = 0; i < ni.ids.length; i++) {
      const e = town.edges.get(ni.ids[i])!;
      if (e.kind === 'road') expect(ni.trim[i]).toBeGreaterThanOrEqual(2.75 + 1);
    }
  });
});

describe('safety', () => {
  // crossing a road running east-west at z = 0, from z = +4 to z = -4 at x = 0
  const C: Corridor = { cx: 0, cz: 0, dx: 0, dz: -1, halfLen: 4.5, halfWid: 1.2 };
  const car = (x: number, v: number, heading = Math.PI / 2, kind: 'car' | 'player' = 'car'): Actor => {
    const a = makeActor(kind, 2.2, 0.9);
    a.x = x;
    a.z = 1.4;
    a.heading = heading;
    a.vx = Math.sin(heading) * v;
    a.vz = -Math.cos(heading) * v;
    return a;
  };

  it('corridor interval of an approaching car', () => {
    const iv = corridorInterval(car(-50, 10), C, { t0: 0, t1: 0 });
    // front bumper reaches the corridor edge (x = -1.2 - 2.2) after (50 - 3.4)/10 s
    expect(iv.t0).toBeCloseTo((50 - 3.4) / 10, 3);
    expect(corridorInterval(car(50, 10), C, { t0: 0, t1: 0 }).t0).toBe(Infinity); // moving away
    expect(corridorInterval(car(-20, 0), C, { t0: 0, t1: 0 }).t0).toBe(Infinity); // stopped
  });

  it('never accepts a gap shorter than the stopping distance + margin (also when risky)', () => {
    let accepted = 0;
    for (let v = 1; v <= 25; v += 0.5)
      for (let x = -3.5; x > -220; x -= 0.75)
        for (const risky of [false, true])
          for (const kind of ['car', 'player'] as const) {
            const a = car(x, v, Math.PI / 2, kind);
            if (acceptGap([a], C, 8 / 1.4, risky)) {
              accepted++;
              const dEntry = -x - 1.2 - 2.2; // front bumper to corridor
              expect(dEntry).toBeGreaterThanOrEqual(stoppingDistance(v) + STOP_MARGIN - 1e-6);
              if (!(risky && kind === 'player') && v >= 1.5) expect(dEntry / v).toBeGreaterThanOrEqual(8 / 1.4 + 1.5 - 1e-6);
            }
          }
    expect(accepted).toBeGreaterThan(100);
  });

  it('crosses promptly in front of a stopped car, not with one in the crossing', () => {
    expect(acceptGap([car(-6, 0)], C, 6)).toBe(true);
    expect(acceptGap([car(0, 0)], C, 6)).toBe(false);
    expect(acceptGap([car(-60, 14)], C, 6)).toBe(false);
    expect(acceptGap([car(-150, 14)], C, 6)).toBe(true);
    // risky vs the player at 50 km/h: 45 m is enough to stop (14 + 24.5 + 3)
    expect(acceptGap([car(-48, 14, Math.PI / 2, 'player')], C, 6, true)).toBe(true);
    expect(acceptGap([car(-48, 14, Math.PI / 2, 'car')], C, 6, true)).toBe(false);
    expect(acceptGap([car(-35, 14, Math.PI / 2, 'player')], C, 6, true)).toBe(false);
  });

  it('a pedestrian inside a car footprint is moved clear within one update', () => {
    const g = buildTown();
    const actors = new ActorRegistry();
    const sim = new PedSim(g, new SynthGround(), actors, 60, mulberry32(3), hooks, { target: 40 });
    for (let i = 0; i < 30; i++) sim.update(140, 140, 1 / 30);
    expect(sim.count).toBeGreaterThan(20);
    const cars: Actor[] = [];
    for (const p of sim.peds) {
      if (!p.active) continue;
      const a = actors.add(makeActor('car', 2.3, 0.95));
      a.x = p.x + 0.4;
      a.z = p.z - 0.5;
      a.heading = Math.PI / 3;
      a.vx = 5;
      cars.push(a);
      break;
    }
    const pl = actors.add(makeActor('player', 2.2, 0.9));
    const target = sim.peds.find((p) => p.active && Math.hypot(p.x - cars[0].x, p.z - cars[0].z) > 10)!;
    pl.x = target.x;
    pl.z = target.z;
    let contacts = 0;
    const sim2 = sim as unknown as { hooks: SimHooks };
    sim2.hooks = { hidden: () => true, contact: () => contacts++ };
    sim.update(140, 140, 1 / 60);
    const L = { f: 0, r: 0 };
    for (const p of sim.peds) {
      if (!p.active) continue;
      for (const a of [...cars, pl]) expect(overlaps(a, toLocal(a, p.x, p.z, L))).toBe(false);
    }
    expect(contacts).toBeGreaterThanOrEqual(2);
  });
});

describe('simulation', () => {
  it('spawn / despawn bookkeeping, clear() and density changes', () => {
    const g = buildTown();
    const actors = new ActorRegistry();
    const car = actors.add(makeActor('car', 2.2, 0.9));
    car.x = 1e5;
    const sim = new PedSim(g, new SynthGround(), actors, 50, mulberry32(7), hooks, { target: 30 });
    for (let i = 0; i < 200; i++) sim.update(140, 140, 1 / 30);
    expect(sim.count).toBe(30);
    const active = sim.peds.filter((p) => p.active).length;
    expect(active).toBe(30);
    // only active pedestrians are registered
    for (const a of actors.actors) if (a.kind === 'pedestrian') expect(sim.peds.some((p) => p.active && p.actor === a)).toBe(true);
    // lower density: drops to the new target over time
    sim.params.target = 10;
    for (let i = 0; i < 100; i++) sim.update(140, 140, 1 / 30);
    expect(sim.count).toBe(10);
    // drive far away: everyone despawns, nobody spawns where there are no streets
    for (let i = 0; i < 10; i++) sim.update(5000, 5000, 1 / 30);
    expect(sim.count).toBe(0);
    expect(actors.actors.filter((a) => a.kind === 'pedestrian').length).toBe(0);
    // back, then clear()
    for (let i = 0; i < 100; i++) sim.update(140, 140, 1 / 30);
    expect(sim.count).toBe(10);
    sim.clear();
    expect(sim.count).toBe(0);
    expect(actors.actors).toEqual([car]);
    // empty graph: harmless
    const sim0 = new PedSim(new WG(), new SynthGround(), new ActorRegistry(), 10, mulberry32(1), hooks, { target: 10 });
    for (let i = 0; i < 10; i++) sim0.update(0, 0, 1 / 30);
    expect(sim0.count).toBe(0);
  });

  it('drops pedestrians whose edges are unloaded (graph version change)', () => {
    const g = new WG();
    const a: ReturnType<typeof edgeInput>[] = [];
    for (let i = 0; i < 5; i++) a.push(edgeInput([i * 50, 0, 0, i * 50 + 50, 0, 0]));
    g.addEdges('c1', a);
    g.addEdges('c2', [edgeInput([0, 0, 0, 0, 0, 60]), edgeInput([0, 0, 60, 120, 0, 60])]);
    const sim = new PedSim(g, new SynthGround(), new ActorRegistry(), 30, mulberry32(9), hooks, { target: 20 });
    for (let i = 0; i < 60; i++) sim.update(60, 20, 1 / 30);
    expect(sim.count).toBe(20);
    g.removeEdges('c2');
    sim.update(60, 20, 1 / 30);
    for (const p of sim.peds) if (p.active) expect(p.edge!.alive).toBe(true);
    g.removeEdges('c1');
    sim.update(60, 20, 1 / 30);
    expect(sim.count).toBe(0);
  });

  it('5-minute run with traffic: never inside a car footprint, never on the carriageway unless crossing', () => {
    const g = buildTown(true);
    const actors = new ActorRegistry();
    const rng = mulberry32(42);
    const bots = Array.from({ length: 10 }, () => new Bot(g, rng));
    const player = new Reckless(rng);
    for (const b of bots) actors.add(b.a);
    actors.add(player.a);
    let contacts = 0;
    const sim = new PedSim(g, new SynthGround(true), actors, 60, mulberry32(5), { hidden: () => true, contact: () => contacts++ }, { target: 50 });
    const dt = 1 / 60;
    const L = { f: 0, r: 0 };
    let inside = 0;
    let onRoad = 0;
    let frames = 0;
    let modeCount = [0, 0, 0, 0, 0, 0, 0];
    const t0 = performance.now();
    for (let f = 0; f < 5 * 60 * 60; f++) {
      for (const b of bots) b.step(dt);
      player.step(dt);
      sim.update(140, 140, dt);
      frames++;
      for (const p of sim.peds) {
        if (!p.active) continue;
        modeCount[p.mode]++;
        for (const b of bots) if (overlaps(b.a, toLocal(b.a, p.x, p.z, L))) inside++;
        if (overlaps(player.a, toLocal(player.a, p.x, p.z, L))) inside++;
        if (f % 10 === 0 && !p.registered && p.mode !== MODE_DODGE && p.mode !== MODE_STARTLE) {
          const hit = g.nearestEdge(p.x, p.z, 10, 'road');
          if (hit && hit.dist < hit.edge.halfWidth - 0.05) {
            onRoad++;
            if (onRoad < 12) {
              const q = p as unknown as Record<string, unknown>;
              console.log('onroad', p.mode, q.after, p.x.toFixed(1), p.z.toFixed(1), 'edge', p.edge?.id, p.edge?.kind, 's', p.s.toFixed(1), 'lat', p.lat.toFixed(2), 'hit', hit.edge.id, hit.dist.toFixed(2), 't', (q.tx as number).toFixed(1), (q.tz as number).toFixed(1));
            }
          }
        }
      }
    }
    const ms = performance.now() - t0;
    expect(frames).toBe(18000);
    expect(inside).toBe(0);
    expect(onRoad).toBe(0);
    expect(sim.count).toBeGreaterThan(40);
    expect(sim.crossings).toBeGreaterThan(20);
    expect(modeCount[MODE_LANE]).toBeGreaterThan(0);
    expect(modeCount[MODE_KERB]).toBeGreaterThan(0);
    expect(modeCount[MODE_CROSS]).toBeGreaterThan(0);
    console.log(
      `5-min run: ${(ms / frames).toFixed(3)} ms/frame (sim only, 50 peds, incl. test checks), crossings ${sim.crossings}, dodges ${sim.dodges}, contacts ${sim.contacts}, modes ${modeCount.join('/')}`,
    );
  });
});
