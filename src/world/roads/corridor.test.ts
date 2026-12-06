import { describe, expect, it } from 'vitest';
import type { BuildingFeature, RoadFeature, VectorChunk } from '../../core/types';
import { corridorWidth, WIDTH_STEP } from './corridor';
import { styleFor } from './classes';

const B = { minX: 0, minZ: 0, maxX: 1000, maxZ: 1000 };

function road(id: number, cls: RoadFeature['cls'], pts: number[], oneway: 0 | 1 = 0, name = ''): RoadFeature {
  return {
    id, cls, subclass: '', brunnel: 'none', oneway, ramp: false, layer: 0, surface: 'paved', name,
    points: Float32Array.from(pts),
  };
}

function box(id: number, x0: number, z0: number, x1: number, z1: number): BuildingFeature {
  return { id, rings: [Float32Array.from([x0, z0, x1, z0, x1, z1, x0, z1])], height: 15, minHeight: 0, colour: '', inCore: true };
}

function tile(roads: RoadFeature[], buildings: BuildingFeature[]): VectorChunk {
  return { z: 14, tx: 0, ty: 0, bounds: B, roads, buildings, landcover: [], landuse: [], water: [], waterways: [], places: [] };
}

/** a row of buildings along x from x0 to x1 between z0 and z1, `len` m long with `gap` m between them */
function row(id0: number, x0: number, x1: number, z0: number, z1: number, len: number, gap: number): BuildingFeature[] {
  const out: BuildingFeature[] = [];
  for (let x = x0; x + len <= x1; x += len + gap) out.push(box(id0 + out.length, x, z0, x + len, z1));
  return out;
}

describe('street width from the building corridor', () => {
  it('a city street canyon gets a wide roadway; the class width stays outside canyons', () => {
    // secondary along z = 500, building fronts 15 m either side (30 m corridor), continuous rows
    const f = road(0, 'secondary', [200, 500, 800, 500]);
    const t = tile([f], [...row(0, 150, 850, 470, 485, 60, 0), ...row(100, 150, 850, 515, 530, 60, 0)]);
    const w = corridorWidth(t, f);
    // corridor 30 - 2 × 4.5 sidewalks = 21 m (capped at 3 × 7 m class width)
    expect(w).toBeGreaterThanOrEqual(18);
    expect(w).toBeLessThanOrEqual(21);
    expect(w % WIDTH_STEP).toBeCloseTo(0, 6);
    const st = styleFor(f, w)!;
    expect(st.hw).toBeCloseTo(w / 2, 6);
    expect(st.key).not.toBe(styleFor(f)!.key);
    // no buildings: class width
    const open = road(0, 'secondary', [200, 500, 800, 500]);
    expect(corridorWidth(tile([open], []), open)).toBe(0);
  });

  it('a suburb street (detached houses, gardens and gaps) keeps the class width', () => {
    const f = road(0, 'minor', [200, 500, 800, 500]);
    // 12 m houses with 14 m gaps, 8 m front gardens
    const t = tile([f], [...row(0, 150, 850, 478, 490, 12, 14), ...row(100, 157, 850, 510, 522, 12, 14)]);
    expect(corridorWidth(t, f)).toBe(0);
    // a street with buildings on one side only (a park on the other) also keeps it
    const g = road(0, 'secondary', [200, 500, 800, 500]);
    expect(corridorWidth(tile([g], row(0, 150, 850, 515, 530, 60, 0)), g)).toBe(0);
  });

  it('the two one-way halves of a boulevard share the corridor', () => {
    // halves at z = 494 and z = 506 (12 m apart), fronts at z = 480 / 520 (40 m corridor)
    const a = road(0, 'primary', [200, 494, 800, 494], 1);
    const b = road(1, 'primary', [800, 506, 200, 506], 1);
    const t = tile([a, b], [...row(0, 150, 850, 460, 480, 60, 0), ...row(100, 150, 850, 520, 540, 60, 0)]);
    for (const f of [a, b]) {
      const w = corridorWidth(t, f);
      expect(w).toBeGreaterThan(6); // wider than the class width ...
      expect(w / 2).toBeLessThanOrEqual(6 - 0.6 + 1e-6); // ... but each half ends before the median
    }
  });

  it('the width depends on the tile data only (same data, fresh objects → same result)', () => {
    const mk = () => {
      const f = road(3, 'tertiary', [200, 500, 450, 520, 800, 505]);
      return { f, t: tile([road(0, 'minor', [500, 300, 500, 700]), road(1, 'service', [0, 0, 5, 5]), road(2, 'path', [1, 1, 2, 2]), f],
        [...row(0, 150, 850, 470, 488, 40, 2), ...row(100, 150, 850, 522, 540, 40, 2)]) };
    };
    const p = mk(), q = mk();
    const w1 = corridorWidth(p.t, p.f);
    expect(corridorWidth(q.t, q.f)).toBe(w1);
    expect(corridorWidth(p.t, p.f)).toBe(w1); // cached
  });

  it('dual carriageways closer than two class widths leave a median between them', () => {
    // motorway carriageways 10 m apart (class width 10.5 each: they would overlap)
    const a = road(0, 'motorway', [100, 495, 900, 495], 1);
    const b = road(1, 'motorway', [900, 505, 100, 505], 1);
    const t = tile([a, b], []);
    for (const f of [a, b]) {
      const w = corridorWidth(t, f);
      expect(w).toBeGreaterThan(0);
      expect(w / 2).toBeLessThanOrEqual(5 - 0.6 + 1e-6);
      expect(styleFor(f, w)!.hw).toBeCloseTo(w / 2, 6);
    }
    // far apart, same direction, or mapped too close to open a median: class width
    const c = road(1, 'motorway', [900, 530, 100, 530], 1);
    expect(corridorWidth(tile([a, c], []), a)).toBe(0);
    const d = road(1, 'motorway', [100, 505, 900, 505], 1);
    expect(corridorWidth(tile([a, d], []), a)).toBe(0);
    const e = road(1, 'motorway', [900, 500, 100, 500], 1);
    expect(corridorWidth(tile([a, e], []), a)).toBe(0);
  });

  it('bridges, tunnels, ramps and motorways keep the class width', () => {
    const blds = [...row(0, 150, 850, 470, 485, 60, 0), ...row(100, 150, 850, 515, 530, 60, 0)];
    for (const f of [
      { ...road(0, 'secondary', [200, 500, 800, 500]), brunnel: 'bridge' as const },
      { ...road(0, 'secondary', [200, 500, 800, 500]), brunnel: 'tunnel' as const },
      { ...road(0, 'primary', [200, 500, 800, 500]), ramp: true },
      road(0, 'motorway', [200, 500, 800, 500], 1),
    ]) expect(corridorWidth(tile([f], blds), f)).toBe(0);
  });
});
