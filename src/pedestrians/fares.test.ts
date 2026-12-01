import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { VehicleTelemetry } from '../core/types';
import { ActorRegistry, makeActor, type Actor } from '../sim/actors';
import type { FareHandle } from '../taxi/types';
import { WorldGraph } from '../world/graph';
import { Pedestrians } from './index';
import { FareRec, MODE_BOARD, MODE_CROSS, MODE_FARE_WAIT, MODE_KERB, MODE_LANE, PedSim, type SimHooks } from './sim';
import { buildTown, edgeInput, mulberry32, SynthGround } from './synthetic';

const hooks: SimHooks = { hidden: () => true, contact: () => {} };
const DT = 1 / 30;

function town(target = 30, seed = 6) {
  const g = buildTown();
  const actors = new ActorRegistry();
  const sim = new PedSim(g, new SynthGround(), actors, 60, mulberry32(seed), hooks, { target });
  return { g, actors, sim };
}

function run(sim: PedSim, t: number, px = 140, pz = 140, each?: () => void) {
  for (let i = 0; i < t / DT; i++) {
    each?.();
    sim.update(px, pz, DT);
  }
}

function checkSpot(g: WorldGraph, f: FareRec, x: number, z: number, minD: number, maxD: number) {
  const e = f.edge!;
  expect(PedSim.fareRoad(e)).toBe(true);
  expect(e.kind).toBe('road');
  expect(e.rank).toBeGreaterThanOrEqual(3);
  expect(e.brunnel).toBe('none');
  const d = Math.hypot(f.sx - x, f.sz - z);
  expect(d).toBeGreaterThanOrEqual(minD);
  expect(d).toBeLessThanOrEqual(maxD);
  for (const n of g.nodes.values()) if (n.edges.length >= 3) expect(Math.hypot(n.x - f.sx, n.z - f.sz)).toBeGreaterThanOrEqual(12);
  const hit = g.nearestEdge(f.sx, f.sz, 10, 'road')!;
  expect(hit.edge).toBe(e);
  // within ~1 m of the carriageway edge, outside it
  expect(hit.dist - e.halfWidth).toBeGreaterThan(0.2);
  expect(hit.dist - e.halfWidth).toBeLessThan(1);
}

describe('taxi fares', () => {
  it('requestFares puts people at valid kerb spots in the distance band, not near junctions', () => {
    const { g, sim } = town();
    run(sim, 5);
    const out: FareRec[] = [];
    sim.requestFares(140, 140, 40, 150, 4, out);
    expect(out.length).toBe(4);
    for (const f of out) {
      checkSpot(g, f, 140, 140, 40, 150);
      expect(f.state).toBe(0);
      expect(f.ped!.fare).toBe(f);
    }
    // they walk to their spot and wait there, facing the road
    run(sim, 30);
    for (const f of out) {
      const p = f.ped!;
      expect(p.mode).toBe(MODE_FARE_WAIT);
      expect(Math.hypot(p.x - f.sx, p.z - f.sz)).toBeLessThan(0.05);
      expect(p.registered).toBe(true);
      expect(p.actor.vx).toBe(0);
      expect(p.actor.vz).toBe(0);
    }
  });

  it('never on bridges, in tunnels, on service roads or roundabouts', () => {
    const g = new WorldGraph();
    g.addEdges('x', [
      edgeInput([0, 0, 0, 200, 0, 0], { brunnel: 'bridge' }),
      edgeInput([0, 0, 50, 200, 0, 50], { brunnel: 'tunnel' }),
      edgeInput([0, 0, 100, 200, 0, 100], { cls: 'service', rank: 2 }),
      edgeInput([0, 0, 150, 200, 0, 150], { roundabout: true, oneway: true }),
    ]);
    const sim = new PedSim(g, new SynthGround(), new ActorRegistry(), 10, mulberry32(1), hooks, { target: 0 });
    expect(sim.requestFares(100, 75, 0, 300, 4, []).length).toBe(0);
  });

  it('kerb side follows the driving direction on one-way roads', () => {
    const g = new WorldGraph();
    g.addEdges('x', [edgeInput([0, 0, 0, 300, 0, 0], { oneway: true, halfWidth: 2 })]);
    for (const lh of [false, true]) {
      const sim = new PedSim(g, new SynthGround(), new ActorRegistry(), 10, mulberry32(3), hooks, { target: 0 });
      sim.leftHandTraffic = lh;
      const out = sim.requestFares(150, 0, 0, 200, 3, []);
      expect(out.length).toBe(3);
      // a→b = east; right (+lateral) = south (+z) for right-hand traffic
      for (const f of out) expect(Math.sign(f.sz)).toBe(lh ? -1 : 1);
    }
  });

  it('repeated requests keep the waiting fares and only top up', () => {
    const { sim } = town();
    run(sim, 5);
    const a = sim.requestFares(140, 140, 40, 150, 3, []).map((f) => f.id);
    run(sim, 2);
    const b = sim.requestFares(140, 140, 40, 150, 3, []).map((f) => f.id);
    expect(b).toEqual(a);
    const c = sim.requestFares(140, 140, 40, 150, 5, []).map((f) => f.id);
    expect(c.length).toBe(5);
    expect(c.slice(0, 3).sort()).toEqual([...a].sort());
    expect(sim.fares.filter((f) => f.state < 2).length).toBe(5);
    // fewer wanted → the extra ones are released
    const d = sim.requestFares(140, 140, 40, 150, 2, []);
    expect(d.length).toBe(2);
    expect(sim.fares.filter((f) => f.state < 2).length).toBe(2);
  });

  it('approach → arrived → board removes them; release returns them to walking', () => {
    const { sim } = town();
    run(sim, 5);
    const [f, g2] = sim.requestFares(140, 140, 40, 150, 2, []);
    run(sim, 20);
    const p = f.ped!;
    const tx = p.x + 3;
    const tz = p.z - 2;
    sim.approachFare(f, tx, tz);
    expect(f.state).toBe(1);
    expect(sim.fareArrived(f)).toBe(false);
    let t = 0;
    while (!sim.fareArrived(f) && t < 10) {
      sim.update(140, 140, DT);
      t += DT;
    }
    expect(sim.fareArrived(f)).toBe(true);
    expect(t).toBeLessThan(4);
    const before = sim.count;
    sim.boardFare(f);
    expect(f.state).toBe(2);
    expect(p.mode).toBe(MODE_BOARD);
    run(sim, 0.3);
    expect(p.scale).toBeLessThan(0.8);
    run(sim, 0.5);
    expect(p.active).toBe(false);
    expect(sim.count).toBeLessThanOrEqual(before - 1 + 3); // (spawning may top the population up meanwhile)
    // release
    const q = g2.ped!;
    sim.releaseFare(g2);
    expect(g2.state).toBe(2);
    expect(q.fare).toBe(null);
    run(sim, 8);
    expect(q.active).toBe(true);
    expect(q.mode === MODE_LANE || q.mode === 1 || q.mode === 4 || q.mode === MODE_KERB).toBe(true);
    expect(q.registered === false || q.mode === MODE_KERB).toBe(true);
  });

  it('alight creates a walker with the given look seed', () => {
    const { sim } = town(30);
    const p = sim.alight(72.5, 35, 0, 123456)!;
    expect(p).toBeTruthy();
    expect(p.seed).toBe(123456);
    run(sim, 10);
    expect(p.active).toBe(true);
    expect(p.mode).toBe(MODE_LANE);
  });

  it('handles go gone on chunk unload, clear() and distance', () => {
    const g = new WorldGraph();
    g.addEdges('c', [edgeInput([0, 0, 0, 300, 0, 0])]);
    const sim = new PedSim(g, new SynthGround(), new ActorRegistry(), 10, mulberry32(2), hooks, { target: 0 });
    const [f1, f2] = sim.requestFares(150, 20, 0, 200, 2, []);
    expect(f1 && f2).toBeTruthy();
    g.removeEdges('c');
    sim.update(150, 20, DT);
    expect(f1.state).toBe(2);
    expect(f2.state).toBe(2);
    expect(sim.count).toBe(0);
    const { sim: s2 } = town();
    const [f3] = s2.requestFares(140, 140, 40, 150, 1, []);
    s2.clear();
    expect(f3.state).toBe(2);
    const [f4] = s2.requestFares(140, 140, 40, 150, 1, []);
    s2.update(140 + 600, 140, DT);
    expect(f4.state).toBe(2);
  });

  it('waiting fares never start crossing, wave at the approaching player, still dodge and come back', () => {
    const { g, actors, sim } = town();
    run(sim, 5);
    const fares = sim.requestFares(140, 140, 30, 150, 4, []);
    const pl = actors.add(makeActor('player', 2.2, 0.9));
    pl.x = 1e4;
    // AI cars driving through everything
    const cars: Actor[] = [];
    for (let i = 0; i < 6; i++) {
      const a = actors.add(makeActor('car', 2.2, 0.9));
      a.x = i * 50;
      a.z = 141.6;
      a.heading = Math.PI / 2;
      a.vx = 11;
      cars.push(a);
    }
    run(sim, 60, 140, 140, () => {
      for (const a of cars) a.x = (a.x + a.vx * DT) % 280;
      for (const f of fares) if (f.ped) expect(f.ped.mode !== MODE_KERB && f.ped.mode !== MODE_CROSS).toBe(true);
    });
    for (const f of fares) expect(f.state).toBe(0);
    // the player drives towards the first fare: it waves
    const f = fares[0];
    const p = f.ped!;
    const e = f.edge!;
    void e;
    pl.x = p.x - 50;
    pl.z = p.z;
    pl.heading = Math.PI / 2;
    pl.vx = 8;
    pl.vz = 0;
    for (let i = 0; i < 30; i++) {
      pl.x += pl.vx * DT;
      sim.update(140, 140, DT);
    }
    expect(p.wave).toBeGreaterThan(0.9);
    // a car mounting the kerb at the fare: dodge, then back to the spot
    pl.x = p.x - 12;
    pl.z = p.z;
    pl.vx = 8;
    let dodged = false;
    for (let i = 0; i < 60; i++) {
      pl.x += pl.vx * DT;
      sim.update(140, 140, DT);
      if (p.mode === 5 || p.mode === 6) dodged = true;
    }
    pl.x = 1e4;
    pl.vx = 0;
    run(sim, 10);
    expect(dodged).toBe(true);
    expect(f.state).toBe(0);
    expect(p.mode).toBe(MODE_FARE_WAIT);
    expect(Math.hypot(p.x - f.sx, p.z - f.sz)).toBeLessThan(0.05);
    void g;
  });

  it('with pedestrians off, requestFares still serves fares (and only those)', () => {
    const g = buildTown();
    const actors = new ActorRegistry();
    const scene = new THREE.Scene();
    const peds = new Pedestrians({
      scene,
      rapier: {} as never,
      physics: {} as never,
      graph: g,
      ground: new SynthGround(),
      actors,
      quality: 'low',
      density: 'off',
      leftHandTraffic: false,
      toast: () => {},
    });
    const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    cam.position.set(140, 1.2, 140);
    cam.updateMatrixWorld();
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    const tel = { position: new THREE.Vector3(140, 0, 140) } as unknown as VehicleTelemetry;
    const fares: FareHandle[] = peds.requestFares(140, 140, 70, 170, 3);
    expect(fares.length).toBe(3);
    for (let i = 0; i < 300; i++) peds.update(tel, DT, cam);
    expect(peds.count).toBe(3);
    for (const f of fares) {
      expect(f.state).toBe('waiting');
      expect(Math.hypot(f.position.x - 140, f.position.z - 140)).toBeGreaterThan(60);
    }
    // approach / board through the handle
    const f = fares[0];
    f.approach(f.position.x + 2, f.position.z);
    for (let i = 0; i < 120 && !f.arrived; i++) peds.update(tel, DT, cam);
    expect(f.arrived).toBe(true);
    expect(f.state).toBe('approaching');
    f.board();
    expect(f.state).toBe('gone');
    for (let i = 0; i < 30; i++) peds.update(tel, DT, cam);
    expect(peds.count).toBe(2);
    // a passenger gets out and walks off; clear() ends everything
    peds.alight(72.5, 140, 0, 99);
    expect(peds.count).toBe(3);
    peds.setDensity('off');
    expect(fares[1].state).toBe('waiting');
    peds.clear();
    expect(fares[1].state).toBe('gone');
    expect(peds.count).toBe(0);
    expect(actors.actors.length).toBe(0);
    peds.dispose();
  });
});
