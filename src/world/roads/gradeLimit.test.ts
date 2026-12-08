import { describe, expect, it } from 'vitest';
import { GeoFrame, tileKey } from '../../core/geo';
import { makeGroundHit, type RoadFeature, type VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
import { buildRoadChunk, type RoadChunk } from './index';

// A street past a tower block, on ground the elevation source had to make from a coarse surface model
// (network.ts gradeLimit): the model has the tower in it as a 40 m lump, and the street must not climb it.
const frame = new GeoFrame(22.2988, 114.1722);
const Z = 14;
const T0 = frame.tileAt(0, 0, Z);
const b = frame.tileBounds(Z, T0.x, T0.y);
const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
const LUMP = 40, GROUND = 12;
/** flat ground with a 40 m roof, ~70 m across, standing on the street */
const demH = (x: number, z: number) => {
  const d = Math.hypot(x - cx, z - cz);
  return GROUND + LUMP / (1 + Math.exp((d - 35) / 4));
};

function makeElevation(from: number | undefined): ElevationSource {
  const es = new ElevationSource(frame);
  const ts = es.tileSize;
  const pxPerMerc = 2 ** Z * ts;
  for (let ty = T0.y - 2; ty <= T0.y + 2; ty++)
    for (let tx = T0.x - 2; tx <= T0.x + 2; tx++) {
      const data = new Float32Array(ts * ts);
      for (let j = 0; j < ts; j++)
        for (let i = 0; i < ts; i++)
          data[j * ts + i] = demH(frame.mercToX((tx * ts + i + 0.5) / pxPerMerc), frame.mercToZ((ty * ts + j + 0.5) / pxPerMerc));
      (es as any).tiles.set(tileKey(Z, tx, ty), { z: Z, x: tx, y: ty, size: ts, data, min: 0, max: 0, from });
    }
  return es;
}

const line = (x0: number, z0: number, x1: number, z1: number, step = 10): Float32Array => {
  const n = Math.max(1, Math.round(Math.hypot(x1 - x0, z1 - z0) / step));
  const p: number[] = [];
  for (let i = 0; i <= n; i++) p.push(x0 + ((x1 - x0) * i) / n, z0 + ((z1 - z0) * i) / n);
  return Float32Array.from(p);
};

/** x of the two ends of the bridge in the second scene: one on the lump, one beyond it */
const BR0 = cx + 20, BR1 = cx + 90;

function makeChunk(bridge = false): VectorChunk {
  const road = (id: number, cls: RoadFeature['cls'], points: Float32Array, brunnel: RoadFeature['brunnel'] = 'none'): RoadFeature =>
    ({ id, cls, subclass: '', brunnel, oneway: 0, ramp: false, layer: brunnel === 'bridge' ? 1 : 0, surface: 'paved', name: '', points });
  const roads = [
    // the street, west → east through the lump; a side street leaving it at the lump; a footpath joining there too
    road(0, 'secondary', line(cx - 400, cz, cx, cz)),
    ...(bridge
      ? [road(1, 'secondary', line(cx, cz, BR0, cz)), road(4, 'secondary', line(BR0, cz, BR1, cz), 'bridge'), road(5, 'secondary', line(BR1, cz, cx + 400, cz))]
      : [road(1, 'secondary', line(cx, cz, cx + 400, cz))]),
    road(2, 'minor', line(cx, cz, cx, cz + 300)),
    road(3, 'path', line(cx, cz, cx - 120, cz - 160)),
  ];
  return { z: Z, tx: T0.x, ty: T0.y, bounds: b, roads, buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [] };
}

const cell = (b.maxX - b.minX) / 256;
const build = (from: number | undefined, bridge = false): RoadChunk =>
  buildRoadChunk(makeChunk(bridge), makeElevation(from), {
    terrainCellSize: cell, quality: 'medium',
    // (the ends of the bridge as the structure tracer reports them: the elevation data at the end, roof and all)
    chainHints: bridge ? { fixed: [BR0, BR1].map((x) => ({ x, z: cz, h: demH(x, cz), pin: false })), ends: [] } : undefined,
  });

/** road heights along a line, every metre */
function profile(rc: RoadChunk, x0: number, z0: number, x1: number, z1: number): number[] {
  const hit = makeGroundHit(), out: number[] = [];
  const n = Math.round(Math.hypot(x1 - x0, z1 - z0));
  for (let i = 0; i <= n; i++) {
    const x = x0 + ((x1 - x0) * i) / n, z = z0 + ((z1 - z0) * i) / n;
    expect(rc.sample(x, z, hit)).toBe(true);
    out.push(hit.height);
  }
  return out;
}
/** steepest grade over 5 m */
const steepest = (h: number[]): number => {
  let g = 0;
  for (let i = 5; i < h.length; i++) g = Math.max(g, Math.abs(h[i] - h[i - 5]) / 5);
  return g;
};

describe('roads on a coarse surface model', () => {
  const coarse = build(12);
  const main = profile(coarse, cx - 380, cz, cx + 380, cz);
  const side = profile(coarse, cx, cz + 20, cx, cz + 280);

  it('a street does not climb a roof the elevation data has in it', () => {
    // the data says 52 m at the lump; the street stays near the ground it has on both sides
    expect(demH(cx, cz)).toBeGreaterThan(GROUND + LUMP - 1);
    // (a quarter of the way up at most: 25 % from the lump's foot on either side, rounded by the profile smoothing)
    expect(Math.max(...main)).toBeLessThan(GROUND + 13);
    expect(steepest(main)).toBeLessThan(0.4);
    expect(steepest(side)).toBeLessThan(0.4);
    // away from the lump nothing moved
    expect(Math.abs(main[0] - GROUND)).toBeLessThan(0.3);
    expect(Math.abs(side[side.length - 1] - GROUND)).toBeLessThan(0.3);
  });

  it('a footpath joining the lowered street comes down with it', () => {
    const hit = makeGroundHit();
    // 6 m along the path from the junction: on the path, at the street's level — not up on the lump
    const x = cx - 6 * 0.6, z = cz - 6 * 0.8;
    expect(coarse.sample(x, z, hit)).toBe(true);
    expect(hit.height).toBeLessThan(GROUND + 13);
    const street = main[380];
    expect(Math.abs(hit.height - street)).toBeLessThan(2.5);
  });

  it('the ground follows the lowered street', () => {
    // the terrain under the street is cut down to it (roads deform the terrain as everywhere)
    const raw = demH(cx + 3, cz);
    expect(coarse.deform(cx + 3, cz, raw)).toBeLessThan(GROUND + 13);
  });

  it('a bridge starting on the lump starts where the lowered street is', () => {
    const rc = build(12, true);
    expect(demH(BR0, cz)).toBeGreaterThan(GROUND + LUMP - 3);
    const p = profile(rc, cx - 380, cz, cx + 380, cz);
    // the whole street, deck included, stays off the roof (the deck end: 25 % up from the far end, 70 m away),
    // and there is no step where street and deck meet
    expect(Math.max(...p)).toBeLessThan(GROUND + 19);
    let step = 0;
    for (let i = 1; i < p.length; i++) step = Math.max(step, Math.abs(p[i] - p[i - 1]));
    expect(step).toBeLessThan(0.5);
  });

  it('real terrain data is left alone: the same hill in native data is climbed', () => {
    const native = build(undefined);
    const p = profile(native, cx - 380, cz, cx + 380, cz);
    expect(Math.max(...p)).toBeGreaterThan(GROUND + 22);
    expect((native as any).net.nodeDrop).toBeNull();
  });
});
