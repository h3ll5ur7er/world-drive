import { describe, expect, it } from 'vitest';
import { ActorRegistry, makeActor } from '../sim/actors';
import { WorldGraph, type GraphEdge } from '../world/graph';
import { laneOffset, Piece, evalPiece, curveDistance } from './path';
import { obbOverlap, TrafficSim, type SimCar, type SimView } from './sim';
import { arc, buildTown, edgeAt, MAIN, MINOR, RING, road } from './testgraph';

const STYLE = [{ halfLength: 2.1, halfWidth: 0.9, wheelbase: 2.6, weight: 1, accel: 1, speed: 1 }];
const HIDDEN: SimView = { x: 0, z: 0, visible: () => false };
/** watching the whole straight road (no despawning of waiting cars) */
const WATCH: SimView = { x: 500, z: 0, visible: () => true };

function makeSim(g: WorldGraph, lht = false, seed = 1) {
  const actors = new ActorRegistry();
  const sim = new TrafficSim({ graph: g, actors, leftHandTraffic: lht, styles: STYLE, rng: TrafficSim.seeded(seed) });
  sim.target = -1;
  return { sim, actors };
}

/** Normalise a car's driver so scripted scenarios are symmetric. */
function plain(c: SimCar | null, v: number): SimCar {
  expect(c).toBeTruthy();
  c!.speedFactor = 1;
  c!.aMax = 1.5;
  c!.T = 1.4;
  c!.s0 = 2.2;
  c!.v = v;
  return c!;
}

function countOverlaps(sim: TrafficSim): number {
  let n = 0;
  const cs = sim.cars;
  for (let i = 0; i < cs.length; i++)
    for (let j = i + 1; j < cs.length; j++) if (TrafficSim.overlap(cs[i], cs[j])) n++;
  return n;
}

/** Run until every car has passed within `r` of (x,z); returns the time each car first got there. */
function runThrough(sim: TrafficSim, cars: SimCar[], x: number, z: number, T: number, r = 3) {
  const t: number[] = cars.map(() => Infinity);
  const minV: number[] = cars.map(() => Infinity);
  let overlaps = 0;
  for (let k = 0; k < T * 30; k++) {
    sim.step(1 / 30, HIDDEN);
    overlaps += countOverlaps(sim);
    cars.forEach((c, i) => {
      if (!c.alive) return;
      if (t[i] === Infinity && Math.hypot(c.x - x, c.z - z) < r) t[i] = k / 30;
      if (t[i] === Infinity) minV[i] = Math.min(minV[i], c.v);
    });
  }
  return { t, minV, overlaps };
}

describe('lane geometry', () => {
  const g = new WorldGraph();
  g.addEdges('a', [
    road(0, 0, 0, -100, { ...MINOR, halfWidth: 3 }),
    road(50, 0, 50, -100, { ...MINOR, halfWidth: 3.5, oneway: true, lanes: 2 }),
  ]);
  const two = edgeAt(g, 0, -50).edge;
  const one = edgeAt(g, 50, -50).edge;

  it('drives on the right (RHT) and on the left (LHT) of the centreline', () => {
    // a→b heads north: right = east (+x)
    expect(laneOffset(two, 1, 0, false)).toBeCloseTo(1.5);
    expect(laneOffset(two, -1, 0, false)).toBeCloseTo(-1.5);
    expect(laneOffset(two, 1, 0, true)).toBeCloseTo(-1.5);
    expect(laneOffset(two, -1, 0, true)).toBeCloseTo(1.5);
    // one-way two lanes: lane 0 at the kerb of the driving side, lane 1 towards the other side
    expect(laneOffset(one, 1, 0, false)).toBeCloseTo(1.75);
    expect(laneOffset(one, 1, 1, false)).toBeCloseTo(-1.75);
    expect(laneOffset(one, 1, 0, true)).toBeCloseTo(-1.75);

    for (const lht of [false, true]) {
      const { sim } = makeSim(g, lht);
      const c = sim.spawnOn(two, 50, 1)!; // northbound
      expect(c.tz).toBeCloseTo(-1);
      expect(Math.sign(c.x)).toBe(lht ? -1 : 1);
      const d = sim.spawnOn(two, 20, -1)!; // southbound
      expect(Math.sign(d.x)).toBe(lht ? 1 : -1);
      expect(d.tz).toBeCloseTo(1);
    }
  });

  it('builds smooth connecting curves and measures their separation', () => {
    const a = new Piece().setCurve(0, 0, 0, 0, -1, 10, 0, -10, 1, 0); // right turn north → east
    expect(a.turn).toBeGreaterThan(0.9);
    expect(a.len).toBeGreaterThan(14);
    expect(a.len).toBeLessThan(17);
    const p = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
    evalPiece(g, a, a.len / 2, p);
    expect(Math.hypot(p.tx, p.tz)).toBeCloseTo(1);
    const b = new Piece().setCurve(20, 0, 0, 0, -1, 20, 0, -30, 0, -1); // parallel straight 20 m away
    expect(curveDistance(a, b)).toBeGreaterThan(9);
    const c = new Piece().setCurve(5, 0, 5, 0, -1, 5, 0, -30, 0, -1); // crosses a
    expect(curveDistance(a, c)).toBe(0);
  });
});

describe('car following', () => {
  const g = new WorldGraph();
  g.addEdges('a', [road(0, 0, 1000, 0, MAIN)]);
  const e = edgeAt(g, 500, 0).edge;

  it('a follower never hits a stopped leader and stops a couple of metres behind it', () => {
    const { sim } = makeSim(g);
    const lead = plain(sim.spawnOn(e, 400, 1), 0);
    lead.hit = 1e9; // parked for good
    const f = plain(sim.spawnOn(e, 100, 1), 14);
    let minGap = Infinity;
    for (let k = 0; k < 60 * 30; k++) {
      sim.step(1 / 30, WATCH);
      expect(TrafficSim.overlap(f, lead)).toBe(false);
      minGap = Math.min(minGap, lead.x - f.x - 2 * 2.1);
    }
    expect(f.v).toBeLessThan(0.05);
    expect(minGap).toBeGreaterThan(0.5);
    expect(minGap).toBeLessThan(4);
  });

  it('a queue of fast cars behind a slow one keeps safe gaps', () => {
    const { sim } = makeSim(g);
    const lead = plain(sim.spawnOn(e, 500, 1), 5);
    lead.speedFactor = 0.35;
    const fs = [300, 250, 200, 150, 100].map((s) => plain(sim.spawnOn(e, s, 1), 14));
    for (let k = 0; k < 40 * 30; k++) {
      sim.step(1 / 30, WATCH);
      expect(countOverlaps(sim)).toBe(0);
    }
    for (const f of fs) expect(f.alive).toBe(true);
  });

  it('stops behind the player and behind a pedestrian in the lane', () => {
    const { sim, actors } = makeSim(g);
    const pl = actors.add(makeActor('player', 2.2, 0.9));
    const lane = laneOffset(e, 1, 0, false);
    pl.x = 400;
    pl.z = lane;
    pl.heading = Math.PI / 2; // east
    const ped = actors.add(makeActor('pedestrian', 0.3, 0.3));
    ped.x = 700;
    ped.z = lane - 0.5;
    const c = plain(sim.spawnOn(e, 150, 1), 14);
    for (let k = 0; k < 40 * 30; k++) {
      sim.step(1 / 30, WATCH);
      expect(obbOverlap(c.x, c.z, c.tx, c.tz, c.hl, c.hw, pl.x, pl.z, 1, 0, pl.halfLength, pl.halfWidth)).toBe(false);
    }
    expect(c.v).toBeLessThan(0.05);
    expect(pl.x - c.x).toBeGreaterThan(c.hl + pl.halfLength + 0.5);
    expect(pl.x - c.x).toBeLessThan(c.hl + pl.halfLength + 4.5);
    // the player drives off; the car follows, then stops for the pedestrian
    pl.x = 5000;
    for (let k = 0; k < 60 * 30; k++) sim.step(1 / 30, WATCH);
    expect(c.v).toBeLessThan(0.05);
    expect(ped.x - c.x).toBeGreaterThan(c.hl);
    expect(ped.x - c.x).toBeLessThan(c.hl + 6);
  });
});

describe('right of way', () => {
  function cross(minorSouth: boolean, eastRank = 3) {
    // crossroad at the origin; arms 150 m long
    const g = new WorldGraph();
    const W = eastRank === 5 ? MAIN : MINOR;
    g.addEdges('x', [
      road(-150, 0, 0, 0, W),
      road(0, 0, 150, 0, W),
      road(0, 150, 0, 0, MINOR),
      ...(minorSouth ? [] : [road(0, 0, 0, -150, MINOR)]),
    ]);
    return g;
  }

  it('a car on the minor road gives way to the main road (even from the left)', () => {
    const g = cross(true, 5);
    const { sim } = makeSim(g);
    const west = edgeAt(g, -75, 0).edge;
    const east = edgeAt(g, 75, 0).edge;
    const south = edgeAt(g, 0, 75).edge;
    // A: minor road from the south, turning left (west); B: main road from the west, straight on
    // A is closer to the junction than B but must still let B through
    const A = plain(sim.spawnOn(south, 150 - 30, 1), 9);
    sim.setRoute(A, [west.id]);
    const B = plain(sim.spawnOn(west, 150 - 70, 1), 13);
    sim.setRoute(B, [east.id]);
    const r = runThrough(sim, [A, B], 0, 0, 40, 4);
    expect(r.overlaps).toBe(0);
    expect(r.t[1]).toBeLessThan(r.t[0]);
    expect(r.t[0]).toBeLessThan(40);
    expect(r.minV[0]).toBeLessThan(1.5); // A had to (nearly) stop and wait
  });

  it('equal roads: priority to the right (and to the left under left-hand traffic)', () => {
    for (const lht of [false, true]) {
      const g = cross(false);
      const { sim } = makeSim(g, lht);
      const west = edgeAt(g, -75, 0).edge;
      const east = edgeAt(g, 75, 0).edge;
      const south = edgeAt(g, 0, 75).edge;
      const north = edgeAt(g, 0, -75).edge;
      // A from the south going north; B from the east (A's right) going west
      const A = plain(sim.spawnOn(south, 150 - 50, 1), 8);
      sim.setRoute(A, [north.id]);
      const B = plain(sim.spawnOn(east, 50, -1), 8);
      sim.setRoute(B, [west.id]);
      const r = runThrough(sim, [A, B], 0, 0, 40, 4);
      expect(r.overlaps).toBe(0);
      expect(Math.max(...r.t)).toBeLessThan(40);
      if (!lht) expect(r.t[1]).toBeLessThan(r.t[0]);
      else expect(r.t[0]).toBeLessThan(r.t[1]);
    }
  });

  it('no deadlock when four cars arrive at an equal crossroad together', () => {
    const g = cross(false);
    const { sim } = makeSim(g);
    const west = edgeAt(g, -75, 0).edge;
    const east = edgeAt(g, 75, 0).edge;
    const south = edgeAt(g, 0, 75).edge;
    const north = edgeAt(g, 0, -75).edge;
    const cars = [
      plain(sim.spawnOn(south, 110, 1), 8), // northbound
      plain(sim.spawnOn(north, 110, 1), 8), // a=(0,0) → b=(0,-150): this one leaves; use b→a below
    ];
    sim.clear();
    cars.length = 0;
    const A = plain(sim.spawnOn(south, 110, 1), 8); // from S
    const B = plain(sim.spawnOn(north, 40, -1), 8); // from N, southbound
    const C = plain(sim.spawnOn(east, 40, -1), 8); // from E, westbound
    const D = plain(sim.spawnOn(west, 110, 1), 8); // from W, eastbound
    sim.setRoute(A, [north.id]);
    sim.setRoute(B, [south.id]);
    sim.setRoute(C, [west.id]);
    sim.setRoute(D, [east.id]);
    const r = runThrough(sim, [A, B, C, D], 0, 0, 60, 4);
    expect(r.overlaps).toBe(0);
    for (const t of r.t) expect(t).toBeLessThan(60);
  });

  it('a car on the minor road waits for the player approaching on the main road', () => {
    const g = cross(true, 5);
    const { sim, actors } = makeSim(g);
    const west = edgeAt(g, -75, 0).edge;
    const south = edgeAt(g, 0, 75).edge;
    const pl = actors.add(makeActor('player', 2.2, 0.9));
    pl.x = -70;
    pl.z = 1.875;
    pl.heading = Math.PI / 2;
    pl.vx = 12;
    const A = plain(sim.spawnOn(south, 150 - 30, 1), 8);
    sim.setRoute(A, [west.id]);
    let tA = Infinity, tP = Infinity;
    for (let k = 0; k < 30 * 30; k++) {
      pl.x += pl.vx / 30;
      sim.step(1 / 30, HIDDEN);
      if (tA === Infinity && Math.hypot(A.x, A.z) < 4) tA = k;
      if (tP === Infinity && pl.x > 0) tP = k;
      expect(obbOverlap(A.x, A.z, A.tx, A.tz, A.hl, A.hw, pl.x, pl.z, 1, 0, pl.halfLength, pl.halfWidth)).toBe(false);
    }
    expect(tP).toBeLessThan(tA);
    expect(tA).toBeLessThan(30 * 30);
  });

  it('cars in the roundabout have priority over entering cars', () => {
    const g = new WorldGraph();
    const R = 16;
    g.addEdges('r', [
      arc(0, 0, R, Math.PI, Math.PI / 2, RING), // W → S
      arc(0, 0, R, Math.PI / 2, 0, RING), // S → E
      arc(0, 0, R, 0, -Math.PI / 2, RING), // E → N
      arc(0, 0, R, -Math.PI / 2, -Math.PI, RING), // N → W
      road(-150, 0, -R, 0, MAIN),
      road(R, 0, 150, 0, MINOR),
      road(0, -R, 0, -150, MINOR),
      road(0, R, 0, 150, MINOR),
    ]);
    const { sim } = makeSim(g);
    const nw = edgeAt(g, -R * 0.7071, -R * 0.7071).edge;
    const ws = edgeAt(g, -R * 0.7071, R * 0.7071).edge;
    const west = edgeAt(g, -75, 0).edge;
    const Rc = plain(sim.spawnOn(nw, 2, 1), 6); // on the ring, heading for the west node
    sim.setRoute(Rc, [ws.id]);
    const E = plain(sim.spawnOn(west, 150 - R - 28, 1), 8); // entering from the west
    sim.setRoute(E, [ws.id]);
    const node = { x: -R, z: 0 };
    const r = runThrough(sim, [Rc, E], node.x, node.z, 30, 4.5);
    expect(r.overlaps).toBe(0);
    expect(r.t[0]).toBeLessThan(r.t[1]);
    expect(r.t[1]).toBeLessThan(30);
  });
});

describe('lifecycle', () => {
  it('spawns up to the target on drivable roads, despawns and clears with clean bookkeeping', () => {
    const g = buildTown();
    const removed: SimCar[] = [];
    const actors = new ActorRegistry();
    const sim = new TrafficSim({
      graph: g, actors, leftHandTraffic: false, styles: STYLE, rng: TrafficSim.seeded(7),
      onRemove: (c) => removed.push(c),
    });
    sim.target = 20;
    for (let k = 0; k < 60; k++) sim.step(1 / 30, HIDDEN);
    expect(sim.cars.length).toBe(20);
    expect(actors.actors.filter((a) => a.kind === 'car').length).toBe(20);
    for (const c of sim.cars) {
      const hit = g.nearestEdge(c.x, c.z, 10)!;
      expect(hit).toBeTruthy();
      expect(hit.dist).toBeLessThan(hit.edge.halfWidth);
      expect(Math.hypot(c.x, c.z)).toBeGreaterThan(50);
    }
    // visible near spots are not used
    const spawnD: number[] = [];
    const sim2 = new TrafficSim({
      graph: g, actors: new ActorRegistry(), leftHandTraffic: false, styles: STYLE, rng: TrafficSim.seeded(7),
      onSpawn: (c) => spawnD.push(Math.hypot(c.x, c.z)),
    });
    sim2.target = 30;
    sim2.spawnRadius = 300;
    for (let k = 0; k < 60; k++) sim2.step(1 / 30, { x: 0, z: 0, visible: () => true });
    expect(spawnD.length).toBe(30);
    for (const d of spawnD) expect(d).toBeGreaterThan(140);

    // lower the density: hidden cars beyond 120 m go
    sim.target = 0;
    sim.step(1 / 30, HIDDEN);
    for (const c of sim.cars) expect(Math.hypot(c.x, c.z)).toBeLessThan(121);
    sim.clear();
    expect(sim.cars.length).toBe(0);
    expect(actors.actors.length).toBe(0);
    expect(removed.length).toBe(sim.stats.spawned);

    // unloading the chunk under the cars removes them
    sim.target = 15;
    for (let k = 0; k < 30; k++) sim.step(1 / 30, HIDDEN);
    expect(sim.cars.length).toBe(15);
    g.removeEdges('town');
    sim.step(1 / 30, HIDDEN);
    expect(sim.cars.length).toBe(0);
    expect(actors.actors.length).toBe(0);
    for (let k = 0; k < 30; k++) sim.step(1 / 30, HIDDEN); // empty graph: nothing happens
    expect(sim.cars.length).toBe(0);
  });

  it('re-plans when a chunk ahead unloads and handles tiny graphs', () => {
    const g = new WorldGraph();
    g.addEdges('a', [road(0, 0, 200, 0, MINOR)]);
    g.addEdges('b', [road(200, 0, 400, 0, MINOR), road(200, 0, 200, 200, MINOR)]);
    const { sim } = makeSim(g);
    const e = edgeAt(g, 100, 0).edge;
    const c = plain(sim.spawnOn(e, 30, 1), 8);
    for (let k = 0; k < 30; k++) sim.step(1 / 30, HIDDEN);
    g.removeEdges('b');
    for (let k = 0; k < 60 * 30; k++) {
      sim.step(1 / 30, HIDDEN);
      for (const p of c.pieces.slice(0, c.np)) if (p.edge) expect(p.edge.alive).toBe(true);
    }
    // a dead end now: the car turned round and is still fine
    expect(c.alive).toBe(true);
    expect(Number.isFinite(c.x + c.z)).toBe(true);
    // a single 10 m edge: nothing spawns, nothing breaks
    const g2 = new WorldGraph();
    g2.addEdges('t', [road(0, 0, 10, 0, MINOR)]);
    const s2 = makeSim(g2).sim;
    s2.target = 10;
    for (let k = 0; k < 30; k++) s2.step(1 / 30, HIDDEN);
    expect(s2.cars.length).toBe(0);
    // a scripted car on it shuttles back and forth (U-turns at both dead ends)
    const t = s2.spawnOn(edgeAt(g2, 5, 0).edge as GraphEdge, 3, 1)!;
    expect(t).toBeTruthy();
    for (let k = 0; k < 20 * 30; k++) s2.step(1 / 30, { x: 0, z: 0, visible: () => true });
    expect(Number.isFinite(t.x + t.z)).toBe(true);
    expect(Math.abs(t.z)).toBeLessThan(6);
    expect(t.x).toBeGreaterThan(-4);
    expect(t.x).toBeLessThan(14);
  });
});

describe('mixed fleet', () => {
  it('real body dimensions (cars, vans, lorries): 3 simulated minutes without overlaps', async () => {
    const { buildStyles } = await import('./models');
    const styles = buildStyles().map((b) => ({
      halfLength: b.length / 2, halfWidth: b.width / 2, wheelbase: b.wheelbase, weight: b.weight, accel: b.accel, speed: b.speed,
    }));
    const g = buildTown((x, z) => 6 * Math.sin(x / 90) + 3 * Math.cos(z / 70));
    const actors = new ActorRegistry();
    const sim = new TrafficSim({ graph: g, actors, leftHandTraffic: false, styles, rng: TrafficSim.seeded(21) });
    sim.target = 30;
    let overlaps = 0;
    for (let k = 0; k < 180 * 30; k++) {
      sim.step(1 / 30, HIDDEN);
      overlaps += countOverlaps(sim);
    }
    expect(overlaps).toBe(0);
    expect(sim.stats.despawnStuck).toBeLessThanOrEqual(2);
  });
});

describe('town run', () => {
  it.each([
    [false, 3, 300, 30],
    [true, 5, 120, 30],
    [false, 11, 120, 40],
  ])('lht=%s seed=%i: %i simulated s with %i cars: no overlaps, nobody stuck, no NaNs', (lht, seed, secs, n) => {
    const g = buildTown((x, z) => 6 * Math.sin(x / 90) + 3 * Math.cos(z / 70));
    const { sim } = makeSim(g, lht, seed);
    sim.target = n;
    let overlaps = 0;
    let maxStuck = 0;
    const dt = 1 / 30;
    let maxCount = 0;
    for (let k = 0; k < secs * 30; k++) {
      sim.step(dt, HIDDEN);
      const o = countOverlaps(sim);
      if (o && overlaps === 0) {
        const cs = sim.cars;
        for (let i = 0; i < cs.length; i++)
          for (let j = i + 1; j < cs.length; j++)
            if (TrafficSim.overlap(cs[i], cs[j]))
              console.log('overlap', k * dt, cs[i].id, cs[i].x.toFixed(1), cs[i].z.toFixed(1), cs[j].id, cs[j].x.toFixed(1), cs[j].z.toFixed(1));
      }
      overlaps += o;
      maxCount = Math.max(maxCount, sim.cars.length);
      for (const c of sim.cars) {
        expect(Number.isFinite(c.x + c.y + c.z + c.v)).toBe(true);
        if (c.stuck > maxStuck) maxStuck = c.stuck;
      }
    }
    console.log('town run', JSON.stringify(sim.stats), 'maxStuck', maxStuck.toFixed(1));
    expect(maxCount).toBe(n);
    expect(overlaps).toBe(0);
    expect(sim.stats.despawnStuck).toBe(0);
    expect(maxStuck).toBeLessThan(45);
  });
});
