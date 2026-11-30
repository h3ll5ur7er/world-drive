/**
 * Synthetic road graphs for traffic tests and the dev harness (dev/traffic.ts).
 * Not used by the game at runtime.
 */
import type { RoadClass } from '../core/types';
import { WorldGraph, type EdgeInput } from '../world/graph';

export type HeightFn = (x: number, z: number) => number;

export interface RoadOpts {
  cls?: RoadClass;
  rank?: number;
  speed?: number;
  halfWidth?: number;
  lanes?: number;
  oneway?: boolean;
  roundabout?: boolean;
  name?: string;
}

const DEF: Required<RoadOpts> = {
  cls: 'minor', rank: 3, speed: 10, halfWidth: 2.75, lanes: 1, oneway: false, roundabout: false, name: '',
};

export const MAIN: RoadOpts = { cls: 'primary', rank: 5, speed: 14, halfWidth: 3.75, name: 'Hauptstrasse' };
export const MINOR: RoadOpts = { cls: 'minor', rank: 3, speed: 10, halfWidth: 2.75 };
export const RING: RoadOpts = { cls: 'tertiary', rank: 4, speed: 7, halfWidth: 3.5, oneway: true, roundabout: true, name: 'Kreisel' };

/** A straight road from (x0,z0) to (x1,z1), sampled every ~10 m. */
export function road(x0: number, z0: number, x1: number, z1: number, o: RoadOpts = {}, h: HeightFn = () => 0): EdgeInput {
  const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 10));
  const pts: number[] = [];
  for (let i = 0; i <= n; i++) {
    const x = x0 + ((x1 - x0) * i) / n;
    const z = z0 + ((z1 - z0) * i) / n;
    pts.push(x, h(x, z), z);
  }
  return input(pts, o);
}

/** Arc around (cx,cz) of radius r from angle a0 to a1 (radians, x = cos, z = sin). */
export function arc(cx: number, cz: number, r: number, a0: number, a1: number, o: RoadOpts = {}, h: HeightFn = () => 0): EdgeInput {
  const n = Math.max(2, Math.ceil(Math.abs(a1 - a0) / 0.15));
  const pts: number[] = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    const x = cx + Math.cos(a) * r;
    const z = cz + Math.sin(a) * r;
    pts.push(x, h(x, z), z);
  }
  return input(pts, o);
}

export function input(pts: number[], o: RoadOpts): EdgeInput {
  const q = { ...DEF, ...o };
  return {
    cls: q.cls,
    kind: 'road',
    subclass: '',
    name: q.name,
    oneway: q.oneway,
    roundabout: q.roundabout,
    brunnel: 'none',
    halfWidth: q.halfWidth,
    lanes: q.lanes,
    speed: q.speed,
    rank: q.rank,
    points: new Float32Array(pts),
    borderA: false,
    borderB: false,
  };
}

/**
 * A small town (≈ 600 × 400 m around the origin):
 * - a 5 × 5 grid of minor streets 100 m apart (x, z ∈ {-200 … 200}),
 * - the row z = 0 is a main road (primary, rank 5) that continues east into
 * - a roundabout at (300, 0) (radius 16) with arms north and south that loop back
 *   into the grid's outer streets and an arm east that ends in a dead end,
 * - the column x = -100 is a one-way street (southbound).
 */
export function buildTown(h: HeightFn = () => 0): WorldGraph {
  const g = new WorldGraph();
  const E: EdgeInput[] = [];
  const xs = [-200, -100, 0, 100, 200];
  for (const z of xs)
    for (let i = 0; i < 4; i++) {
      const o = z === 0 ? MAIN : { ...MINOR, name: `Gasse ${z}` };
      E.push(road(xs[i], z, xs[i + 1], z, o, h));
    }
  for (const x of xs)
    for (let i = 0; i < 4; i++) {
      const o = x === -100 ? { ...MINOR, oneway: true, name: 'Einbahn' } : { ...MINOR, name: `Weg ${x}` };
      E.push(road(x, xs[i], x, xs[i + 1], o, h));
    }
  // main road east to the roundabout
  E.push(road(200, 0, 284, 0, MAIN, h));
  // roundabout: counter-clockwise on the map (north up) for right-hand traffic: W → S → E → N → W
  const R = 16;
  const W = Math.PI, S = Math.PI / 2, Ea = 0, N = -Math.PI / 2;
  E.push(arc(300, 0, R, W, S, RING, h));
  E.push(arc(300, 0, R, S + Math.PI * 2, Ea + Math.PI * 2, RING, h));
  E.push(arc(300, 0, R, Ea, N, RING, h));
  E.push(arc(300, 0, R, N, -W, RING, h));
  // arms
  E.push(road(300, -16, 300, -200, MINOR, h));
  E.push(road(200, -200, 300, -200, MINOR, h));
  E.push(road(300, 16, 300, 200, MINOR, h));
  E.push(road(200, 200, 300, 200, MINOR, h));
  E.push(road(316, 0, 400, 0, { ...MINOR, name: 'Sackgasse' }, h));
  g.addEdges('town', E);
  return g;
}

/** Find the edge whose centreline passes closest to (x,z). */
export function edgeAt(g: WorldGraph, x: number, z: number) {
  const hit = g.nearestEdge(x, z, 30);
  if (!hit) throw new Error(`no edge near ${x},${z}`);
  return hit;
}
