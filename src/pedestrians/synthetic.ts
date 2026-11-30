/**
 * Synthetic street network for tests and the dev harness: a small town grid
 * (residential + tertiary streets, one primary), a footpath across a block, a
 * pedestrian street and a trunk road nobody walks along.
 */
import type { GroundHit, GroundSampler, RoadClass } from '../core/types';
import { WorldGraph, type EdgeInput } from '../world/graph';

export function edgeInput(pts: number[], extra: Partial<EdgeInput> = {}): EdgeInput {
  return {
    cls: 'minor',
    kind: 'road',
    subclass: 'residential',
    name: '',
    oneway: false,
    roundabout: false,
    brunnel: 'none',
    halfWidth: 2.75,
    lanes: 1,
    speed: 10,
    rank: 3,
    points: new Float32Array(pts),
    borderA: false,
    borderB: false,
    ...extra,
  };
}

/** Grid spacing, m */
export const BLOCK = 70;
/** grid lines 0..N (N+1 streets each way) */
export const N = 4;

/** Height of the synthetic terrain (gentle slope + a hill) at (x, z). */
export function synthHeight(x: number, z: number, hilly: boolean): number {
  if (!hilly) return 0;
  return 0.06 * x + 6 * Math.exp(-((x - 150) ** 2 + (z - 150) ** 2) / (2 * 60 * 60));
}

export function buildTown(hilly = false): WorldGraph {
  const g = new WorldGraph();
  const inputs: EdgeInput[] = [];
  const h = (x: number, z: number) => synthHeight(x, z, hilly);
  const seg = (x0: number, z0: number, x1: number, z1: number, cls: RoadClass, extra: Partial<EdgeInput> = {}) => {
    const pts: number[] = [];
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 10));
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n;
      const z = z0 + ((z1 - z0) * i) / n;
      pts.push(x, h(x, z), z);
    }
    const hw = cls === 'tertiary' ? 3.25 : cls === 'primary' ? 3.75 : cls === 'trunk' ? 4.5 : 2.75;
    inputs.push(edgeInput(pts, { cls, halfWidth: hw, speed: cls === 'primary' ? 14 : cls === 'trunk' ? 24 : 10, rank: cls === 'minor' ? 3 : 4, ...extra }));
  };
  for (let j = 0; j <= N; j++)
    for (let i = 0; i < N; i++) {
      // east-west streets (row 2 is a tertiary, row 0 a primary)
      const cls: RoadClass = j === 2 ? 'tertiary' : j === 0 ? 'primary' : 'minor';
      seg(i * BLOCK, j * BLOCK, (i + 1) * BLOCK, j * BLOCK, cls);
      // north-south streets
      seg(j * BLOCK, i * BLOCK, j * BLOCK, (i + 1) * BLOCK, j === 2 ? 'tertiary' : 'minor');
    }
  // footpath diagonally across block (1,1) and a pedestrian street across block (2,3)
  seg(BLOCK, BLOCK, 2 * BLOCK, 2 * BLOCK, 'path', { kind: 'path', subclass: 'footway', halfWidth: 0.9, speed: 1.4, rank: 1 });
  seg(2 * BLOCK, 3 * BLOCK, 3 * BLOCK, 4 * BLOCK, 'path', { kind: 'path', subclass: 'pedestrian', halfWidth: 2.25, speed: 1.4, rank: 1 });
  // footway crossing the street x = 70 mid-block without a junction node (dead ends both sides)
  seg(BLOCK - 12, 1.5 * BLOCK, BLOCK + 35, 1.5 * BLOCK, 'path', { kind: 'path', subclass: 'footway', halfWidth: 0.9, speed: 1.4, rank: 1 });
  // trunk road along the east edge, off the grid
  seg(N * BLOCK + 40, -40, N * BLOCK + 40, N * BLOCK + 40, 'trunk');
  g.addEdges('town', inputs);
  return g;
}

/** Flat / hilly stand-in ground. */
export class SynthGround implements GroundSampler {
  hilly: boolean;
  constructor(hilly = false) {
    this.hilly = hilly;
  }
  sample(x: number, z: number, out: GroundHit): boolean {
    out.height = synthHeight(x, z, this.hilly);
    out.nx = 0;
    out.ny = 1;
    out.nz = 0;
    out.surface = 0;
    out.onRoad = false;
    return true;
  }
  heightAt(x: number, z: number): number {
    return synthHeight(x, z, this.hilly);
  }
}

/** Small deterministic RNG. */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
