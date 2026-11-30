import { describe, expect, it } from 'vitest';
import { GeoFrame } from '../core/geo';
import type { GroundHit, GroundSampler, VehicleTelemetry } from '../core/types';
import { ActorRegistry, makeActor } from '../sim/actors';
import { buildTown, input, MAIN, MINOR, road } from '../traffic/testgraph';
import { WorldGraph, type EdgeInput, type GraphEdge } from '../world/graph';
import { RoadSigns } from './index';
import { compactOverpass, expandCompact, parseOverpass, type OsmCtl, type OsmWay, type TileData } from './overpass';
import { parseMaxspeed, regionAt, signNumber } from './region';
import { buildRules } from './ruleset';
import { AMBER, SignalCtrl } from './signals';
import fixtureRaw from './fixtures/thun-8539-5779.json?raw';

const FRAME = new GeoFrame(46.7548, 7.6296);
const KMH = 1 / 3.6;
const ground: GroundSampler = {
  sample(_x: number, _z: number, out: GroundHit) {
    out.height = 0;
    return true;
  },
  heightAt: () => 0,
};
const CAM = { matrixWorld: { elements: new Array(16).fill(0) } } as never;

function nodeAt(g: WorldGraph, x: number, z: number): number {
  for (const n of g.nodes.values()) if (Math.hypot(n.x - x, n.z - z) < 0.5) return n.id;
  throw new Error(`no node at ${x},${z}`);
}
function edgeBetween(g: WorldGraph, x0: number, z0: number, x1: number, z1: number): GraphEdge {
  const a = nodeAt(g, x0, z0), b = nodeAt(g, x1, z1);
  for (const e of g.edges.values()) if ((e.a === a && e.b === b) || (e.a === b && e.b === a)) return e;
  throw new Error('no edge');
}
const ctl = (id: number, x: number, z: number, kind: OsmCtl['kind'], extra: Partial<OsmCtl> = {}): OsmCtl => ({ id, x, z, kind, crossing: 'none', dir: 0, ...extra });
function way(id: number, pts: number[], fwd: number, back = fwd, ids?: number[], name = ''): OsmWay {
  return { id, xz: new Float32Array(pts), ids: ids ?? pts.filter((_, i) => i % 2 === 0).map((_, i) => id * 100 + i), fwd, back, name, highway: 'primary' };
}

/** cross junction at the origin: main road (rank 5) along x, minor street (rank 3) along z */
function crossGraph(): WorldGraph {
  const g = new WorldGraph();
  g.addEdges('x', [
    road(-200, 0, 0, 0, MAIN),
    road(0, 0, 200, 0, MAIN),
    road(0, -150, 0, 0, MINOR),
    road(0, 0, 0, 150, MINOR),
  ]);
  return g;
}

function makeSigns(g: WorldGraph, data: TileData | null, toasts: string[] = [], actors = new ActorRegistry()): RoadSigns {
  const t0 = FRAME.tileAt(0, 0, 14);
  return new RoadSigns(
    { scene: null as never, frame: FRAME, graph: g, ground, actors, quality: 'high', leftHandTraffic: false, toast: (t) => toasts.push(t) },
    { data: (tx, ty) => (tx === t0.x && ty === t0.y ? data : null), render: false },
  );
}

function tel(x: number, z: number, heading: number, speed: number): VehicleTelemetry {
  const th = -heading;
  return {
    position: { x, y: 0, z },
    quaternion: { x: 0, y: Math.sin(th / 2), z: 0, w: Math.cos(th / 2) },
    velocity: { x: Math.sin(heading) * speed, y: 0, z: -Math.cos(heading) * speed },
    speed,
    spec: { length: 4.4 },
  } as unknown as VehicleTelemetry;
}

describe('region + maxspeed', () => {
  it('parses OSM maxspeed values', () => {
    expect(parseMaxspeed('50')).toBeCloseTo(50 * KMH);
    expect(parseMaxspeed('30 mph')).toBeCloseTo(30 * 0.44704);
    expect(parseMaxspeed('CH:urban')).toBeCloseTo(50 * KMH);
    expect(parseMaxspeed('DE:zone30')).toBeCloseTo(30 * KMH);
    expect(parseMaxspeed('50;30')).toBeCloseTo(30 * KMH);
    expect(parseMaxspeed('none')).toBe(0);
    expect(parseMaxspeed(undefined)).toBe(0);
  });
  it('picks regional styles and units', () => {
    expect(regionAt(46.75, 7.63)).toMatchObject({ code: 'CH', style: 'eu', mph: false, redAmber: true, yellowZebra: true });
    expect(regionAt(51.5, -0.12)).toMatchObject({ code: 'GB', style: 'eu', mph: true });
    expect(regionAt(40.7, -74)).toMatchObject({ code: 'US', style: 'us', mph: true, redAmber: false });
    expect(regionAt(45.5, -73.6)).toMatchObject({ code: 'CA', style: 'us', mph: false });
    expect(signNumber(regionAt(46.75, 7.63), 50 * KMH)).toBe(50);
    expect(signNumber(regionAt(40.7, -74), 25 * 0.44704)).toBe(25);
  });
});

describe('signal controller', () => {
  it('never shows green to two phases at once; every phase gets green; pedestrians never overlap their arm', () => {
    for (const ra of [true, false]) {
      const c = new SignalCtrl([25, 19, 15], 7.3, ra);
      const greens = [0, 0, 0];
      for (let t = 0; t < c.cycle * 2; t += 0.1) {
        let n = 0;
        for (let p = 0; p < 3; p++) {
          const col = c.color(p, t);
          if (col === 'green' || col === 'amber' || col === 'redamber') n++;
          if (col === 'green') greens[p]++;
          // pedestrians crossing arm p never walk while p's vehicles may move
          if (c.pedColor(p, t) !== 'red') expect(col).toBe('red');
          if (!ra) expect(col).not.toBe('redamber');
        }
        expect(n).toBeLessThanOrEqual(1);
      }
      for (const g of greens) expect(g).toBeGreaterThan(0);
    }
  });
  it('reports consistent change times', () => {
    const c = new SignalCtrl([20, 20], 0, true);
    for (let t = 0; t < c.cycle; t += 0.37) {
      const col = c.color(0, t);
      const dt = c.changeIn(0, t);
      expect(dt).toBeGreaterThan(0);
      expect(c.color(0, t + dt - 0.01)).toBe(col);
      expect(c.color(0, t + dt + 0.01)).not.toBe(col);
    }
  });
});

describe('OSM → graph matching', () => {
  it('signals control the junction; opposite approaches share a phase; no conflicting greens', () => {
    const g = crossGraph();
    const data: TileData = { nodes: [ctl(1, -14, 2, 'signals'), ctl(2, 1.5, 12, 'signals')], ways: [] };
    const s = makeSigns(g, data);
    s.update(tel(-100, 2, Math.PI / 2, 0), 0.016, CAM);
    const j = nodeAt(g, 0, 0);
    const W = edgeBetween(g, -200, 0, 0, 0), E = edgeBetween(g, 0, 0, 200, 0), N = edgeBetween(g, 0, -150, 0, 0), S = edgeBetween(g, 0, 0, 0, 150);
    for (const e of [W, E, N, S]) expect(s.controlAt(j, e.id)).toBe('signal');
    const R = s.ruleSet;
    const ph = (e: GraphEdge) => R.approaches.get(j * 16777216 + e.id)!.phase;
    expect(ph(W)).toBe(ph(E));
    expect(ph(N)).toBe(ph(S));
    expect(ph(W)).not.toBe(ph(N));
    let sawW = false, sawN = false;
    for (let t = 0; t < 120; t += 0.25) {
      s.advance(0.25);
      const gw = s.signalAt(j, W.id) === 'green' || s.signalAt(j, E.id) === 'green';
      const gn = s.signalAt(j, N.id) === 'green' || s.signalAt(j, S.id) === 'green';
      expect(gw && gn).toBe(false);
      sawW ||= gw;
      sawN ||= gn;
      // pedestrian lights crossing the main road are red while main-road traffic has green
      if (s.signalAt(j, W.id) === 'green') expect(s.pedestrianSignal(j, W.id)).toBe('red');
    }
    expect(sawW && sawN).toBe(true);
    // stop line behind the crossing, beyond the crossing road
    expect(s.stopDistance(j, W.id)).toBeGreaterThan(MINOR.halfWidth! + 2);
    // signalised arm crossings are listed with a pedestrian signal
    expect(s.crossings(W).length).toBe(1);
    expect(s.crossingSignal(W, s.crossings(W)[0])).not.toBe('off');
    expect(s.crossings(W)).toBe(s.crossings(W)); // same cached instance
  });

  it('stop / give-way apply to the approach towards the nearest junction, honour direction tags', () => {
    const g = new WorldGraph();
    // main road along x with junctions at x=0 and x=40 (side streets to the south)
    g.addEdges('t', [
      road(-200, 0, 0, 0, MAIN), road(0, 0, 40, 0, MINOR), road(40, 0, 200, 0, MAIN),
      road(0, 0, 0, 100, MINOR), road(40, 0, 40, 100, MINOR),
    ]);
    const j0 = nodeAt(g, 0, 0), j1 = nodeAt(g, 40, 0);
    const mid = edgeBetween(g, 0, 0, 40, 0);
    const side0 = edgeBetween(g, 0, 0, 0, 100);
    // stop sign on the side street 7 m south of the junction; give-way on the link street 12 m from j0 —
    // but tagged backward on a way drawn west→east, i.e. for traffic travelling west... towards j0 (same)
    // and a second give-way 15 m from j0 tagged "forward" on a way drawn west→east → applies towards j1 (farther)
    const wayW2E: OsmWay = way(9, [-1, 0, 41, 0], 30 * KMH, 30 * KMH, [500, 501, 502, 503]);
    wayW2E.xz = new Float32Array([-1, 0, 12, 0, 15, 0, 41, 0]);
    const data: TileData = {
      nodes: [ctl(10, 1.8, 7, 'stop'), ctl(501, 12, 0.5, 'giveway', { dir: -1 }), ctl(502, 15, 0.5, 'giveway', { dir: 1 })],
      ways: [wayW2E],
    };
    const s = makeSigns(g, data);
    s.update(tel(-100, 2, Math.PI / 2, 0), 0.016, CAM);
    expect(s.controlAt(j0, side0.id)).toBe('stop');
    expect(s.controlAt(j0, mid.id)).toBe('giveway');
    expect(s.controlAt(j1, mid.id)).toBe('giveway');
    // the main road is the priority road at j0
    expect(s.controlAt(j0, edgeBetween(g, -200, 0, 0, 0).id)).toBe('priority');
    // stop line at the junction mouth: crossing half-width + 1.5
    expect(s.stopDistance(j0, side0.id)).toBeCloseTo(MAIN.halfWidth! + 1.5, 1);
    // stop distance never beyond the sign position
    expect(s.stopDistance(j0, mid.id)).toBeLessThanOrEqual(12.01);
  });

  it('assigns maxspeed ways to edges by geometry and direction', () => {
    const g = crossGraph();
    const W = edgeBetween(g, -200, 0, 0, 0), N = edgeBetween(g, 0, -150, 0, 0);
    // the way along the main road is drawn east→west with forward 60 / backward 50
    const data: TileData = {
      nodes: [ctl(1, 3, 3, 'giveway')],
      ways: [way(1, [0, 0.5, -200, 0.5], 60 * KMH, 50 * KMH), way(2, [0.3, -150, 0.3, 0], 30 * KMH)],
    };
    const s = makeSigns(g, data);
    s.update(tel(-100, 2, Math.PI / 2, 0), 0.016, CAM);
    const dirW = W.a === nodeAt(g, -200, 0) ? 1 : -1; // a→b = eastward?
    expect(s.speedLimit(W, 50, dirW as 1 | -1)).toBeCloseTo(50 * KMH); // eastward = against the way
    expect(s.speedLimit(W, 50, -dirW as 1 | -1)).toBeCloseTo(60 * KMH);
    expect(s.speedLimit(N, 50, 1)).toBeCloseTo(30 * KMH);
    expect(s.ruleSet.edges.get(W.id)!.osm).toBe(true);
    // the east arm has no way: guessed from the class (urban density is low here → rural 80)
    expect(s.ruleSet.edges.get(edgeBetween(g, 0, 0, 200, 0).id)!.osm).toBe(false);
  });

  it('matches the recorded Thun tile against a graph built from its own ways', () => {
    const json = JSON.parse(fixtureRaw);
    const data = parseOverpass(json, FRAME);
    const kinds: Record<string, number> = {};
    for (const n of data.nodes) kinds[n.kind] = (kinds[n.kind] ?? 0) + 1;
    expect(kinds.signals).toBeGreaterThan(3);
    expect(kinds.giveway).toBeGreaterThan(20);
    expect(data.ways.length).toBeGreaterThan(150);
    // compact form round trip
    expect(expandCompact(compactOverpass(json), FRAME).nodes.length).toBe(data.nodes.length);
    // a road graph from the maxspeed ways, split at shared OSM nodes
    const use = new Map<number, number>();
    for (const w of data.ways) for (const id of w.ids) use.set(id, (use.get(id) ?? 0) + 1);
    const inputs: EdgeInput[] = [];
    for (const w of data.ways) {
      if (/footway|path|cycleway/.test(w.highway)) continue;
      let cur: number[] = [];
      for (let i = 0; i < w.ids.length; i++) {
        cur.push(w.xz[i * 2], 0, w.xz[i * 2 + 1]);
        if (i > 0 && (i === w.ids.length - 1 || (use.get(w.ids[i]) ?? 0) > 1)) {
          const major = /primary|secondary|trunk/.test(w.highway);
          inputs.push(input(cur, major ? { ...MAIN, name: w.name } : { ...MINOR, name: w.name }));
          cur = [w.xz[i * 2], 0, w.xz[i * 2 + 1]];
        }
      }
    }
    const g = new WorldGraph();
    g.addEdges('thun', inputs);
    let R = buildRules({ graph: g, region: regionAt(46.75, 7.63), leftHand: false, nodes: data.nodes, ways: data.ways, tileMode: () => 'osm' });
    for (let k = 0; k < 4; k++) R = buildRules({ graph: g, region: regionAt(46.75, 7.63), leftHand: false, nodes: data.nodes, ways: data.ways, tileMode: () => 'osm' });
    const o = R.stats.osm;
    // the synthetic graph lacks the roads without a maxspeed tag, so not everything can match
    expect(o.givewayMatched / o.giveway).toBeGreaterThan(0.5);
    expect(R.stats.edgesLimitOsm / (R.stats.edgesLimitOsm + R.stats.edgesLimitGuess)).toBeGreaterThan(0.9);
    expect(R.stats.signalised).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log('thun fixture', JSON.stringify(R.stats));
  });
});

describe('fallback rules (no OSM data)', () => {
  it('gives way on minor approaches and at roundabout entries; signals at big crossings', () => {
    const g = buildTown();
    const s = makeSigns(g, null);
    s.update(tel(0, 0, 0, 0), 0.016, CAM);
    // grid junction on the main road: minor arms give way, main arms priority
    const j = nodeAt(g, 0, 0);
    expect(s.controlAt(j, edgeBetween(g, 0, -100, 0, 0).id)).toBe('giveway');
    expect(s.controlAt(j, edgeBetween(g, -100, 0, 0, 0).id)).toBe('priority');
    // roundabout entry from the west
    const rj = nodeAt(g, 284, 0);
    expect(s.controlAt(rj, edgeBetween(g, 200, 0, 284, 0).id)).toBe('giveway');
    expect(s.ruleSet.approaches.get(rj * 16777216 + edgeBetween(g, 200, 0, 284, 0).id)!.roundabout).toBe(true);
    // limits guessed by class
    expect(s.speedLimit(edgeBetween(g, -100, 0, 0, 0), 10, 1)).toBeGreaterThan(0);

    // two rank-4 roads crossing (4 arms) → traffic lights
    const g2 = new WorldGraph();
    const T = { cls: 'tertiary' as const, rank: 4, halfWidth: 3.5, speed: 12 };
    g2.addEdges('c', [road(-100, 0, 0, 0, T), road(0, 0, 100, 0, T), road(0, -100, 0, 0, T), road(0, 0, 0, 100, T)]);
    const s2 = makeSigns(g2, null);
    s2.update(tel(0, 0, 0, 0), 0.016, CAM);
    expect(s2.controlAt(nodeAt(g2, 0, 0), edgeBetween(g2, -100, 0, 0, 0).id)).toBe('signal');
  });

  it('drops rules for unloaded chunks and frees everything on dispose', () => {
    const g = new WorldGraph();
    g.addEdges('a', [road(-200, 0, 0, 0, MAIN), road(0, 0, 200, 0, MAIN)]);
    g.addEdges('b', [road(0, 0, 0, 100, MINOR)]);
    const s = makeSigns(g, null);
    s.update(tel(0, 0, 0, 0), 0.016, CAM);
    const j = nodeAt(g, 0, 0);
    const side = edgeBetween(g, 0, 0, 0, 100);
    expect(s.controlAt(j, side.id)).toBe('giveway');
    const v = s.version;
    g.removeEdges('b');
    for (let i = 0; i < 100; i++) s.update(tel(0, 0, 0, 0), 0.016, CAM);
    expect(s.version).toBeGreaterThan(v);
    expect(s.controlAt(j, side.id)).toBe('none');
    expect(s.ruleSet.approaches.size).toBe(0); // no junction left
    s.dispose();
    expect(s.speedLimit(edgeBetween(g, -200, 0, 0, 0), 10, 1)).toBe(0);
  });
});

describe('player checks', () => {
  function signalSetup() {
    const g = crossGraph();
    const toasts: string[] = [];
    const data: TileData = { nodes: [ctl(1, -14, 2, 'signals')], ways: [way(1, [-200, 0.4, 200, 0.4], 50 * KMH)] };
    const s = makeSigns(g, data, toasts);
    s.update(tel(-100, 1.9, Math.PI / 2, 0), 0.016, CAM);
    const j = nodeAt(g, 0, 0);
    const W = edgeBetween(g, -200, 0, 0, 0);
    return { g, s, j, W, toasts };
  }
  /** drive east along z = 1.9 from x0 at v m/s for `t` seconds */
  function drive(s: RoadSigns, x0: number, v: number, t: number, dt = 0.05): number {
    let x = x0;
    for (let k = 0; k < t / dt; k++) {
      x += v * dt;
      s.update(tel(x, 1.9, Math.PI / 2, v), dt, CAM);
    }
    return x;
  }

  it('detects a red-light run and tolerates amber', () => {
    const { s, j, W, toasts } = signalSetup();
    const line = -s.stopDistance(j, W.id);
    // wait (parked far back) until the light has just turned red with plenty of red left
    for (let k = 0; k < 4000 && !(s.signalAt(j, W.id) === 'red' && s.signalChangeIn(j, W.id) > 12); k++) s.update(tel(-150, 1.9, Math.PI / 2, 0), 0.05, CAM);
    expect(s.signalAt(j, W.id)).toBe('red');
    // run it at 10 m/s from 30 m before the line (front bumper = centre + 2.2)
    drive(s, line - 2.2 - 30, 10, 4);
    expect(s.player.infringements).toBe(1);
    expect(s.player.infringement).toBe('Red light');
    expect(toasts.length).toBe(1);

    // amber: arrive exactly when it turns amber
    const b = signalSetup();
    const line2 = -b.s.stopDistance(b.j, b.W.id);
    for (let k = 0; k < 4000 && !(b.s.signalAt(b.j, b.W.id) === 'green' && b.s.signalChangeIn(b.j, b.W.id) < 2.05 && b.s.signalChangeIn(b.j, b.W.id) > 1.95); k++)
      b.s.update(tel(-150, 1.9, Math.PI / 2, 0), 0.05, CAM);
    // in 2 s it turns amber; we reach the line ~2.5 s from now (within the 3 s amber)
    drive(b.s, line2 - 2.2 - 25, 10, 4.5);
    expect(AMBER).toBe(3);
    expect(b.s.player.infringements).toBe(0);
  });

  it('detects rolling through a stop sign, accepts a full stop', () => {
    const mk = () => {
      const g = crossGraph();
      const toasts: string[] = [];
      const s = makeSigns(g, { nodes: [ctl(1, -8, 2, 'stop')], ways: [] }, toasts);
      s.update(tel(-100, 1.9, Math.PI / 2, 0), 0.016, CAM);
      return { s, line: -s.stopDistance(nodeAt(g, 0, 0), edgeBetween(g, -200, 0, 0, 0).id), toasts };
    };
    const a = mk();
    expect(a.s.controlAt(nodeAt(crossGraph(), 0, 0), 0)).toBe('none');
    drive(a.s, a.line - 2.2 - 30, 4, 12);
    expect(a.s.player.infringement).toBe('Stop sign');
    // full stop 1 m before the line, then go
    const b = mk();
    let x = drive(b.s, b.line - 2.2 - 30, 4, (30 - 1) / 4);
    for (let k = 0; k < 20; k++) b.s.update(tel(x, 1.9, Math.PI / 2, 0), 0.05, CAM);
    x = drive(b.s, x, 3, 6);
    expect(b.s.player.infringements).toBe(0);
  });

  it('speeding needs a sustained excess, with hysteresis', () => {
    const { s } = signalSetup();
    s.resetPlayer();
    let x = drive(s, -190, 13, 3); // 47 km/h on a 50 road
    expect(s.player.speedLimit).toBeCloseTo(50 * KMH);
    expect(s.player.speeding).toBe(false);
    // the cross junction is at x=0: stay west of it
    x = -190;
    x = drive(s, x, 17.5, 2); // 63 km/h: over 50*1.1+3 = 58
    expect(s.player.speeding).toBe(false);
    x = drive(s, x, 17.5, 2);
    expect(s.player.speeding).toBe(true);
    x = drive(s, x, 14.5, 0.5); // 52 km/h, still above 50+2
    expect(s.player.speeding).toBe(true);
    drive(s, x, 13, 1.5);
    expect(s.player.speeding).toBe(false);
  });

  it('notices driving the wrong way down a one-way street and through a busy zebra', () => {
    const g = new WorldGraph();
    g.addEdges('o', [input([0, 0, 0, 200, 0, 0], { ...MINOR, oneway: true })]);
    const actors = new ActorRegistry();
    const toasts: string[] = [];
    const s = makeSigns(g, { nodes: [ctl(1, 100, 0, 'crossing', { crossing: 'zebra' }), ctl(2, 300, 300, 'stop')], ways: [] }, toasts, actors);
    s.update(tel(190, 1, -Math.PI / 2, 0), 0.05, CAM);
    expect(s.crossings(g.edges.values().next().value!)).toEqual([expect.closeTo(100, 0)]);
    const ped = actors.add(makeActor('pedestrian', 0.3, 0.3));
    ped.x = 100;
    ped.z = 1;
    let x = 190;
    for (let k = 0; k < 60; k++) {
      x -= 8 * 0.05; // westbound against a one-way drawn west→east
      s.update(tel(x, -1, -Math.PI / 2, 8), 0.05, CAM);
    }
    expect(s.player.infringements).toBe(1);
    expect(s.player.infringement).toBe('Wrong way');
    for (let k = 0; k < 200; k++) {
      x -= 8 * 0.05;
      s.update(tel(x, -1, -Math.PI / 2, 8), 0.05, CAM);
    }
    expect(s.player.infringements).toBe(2);
    expect(s.player.infringement).toBe('Pedestrian crossing');
  });
});
