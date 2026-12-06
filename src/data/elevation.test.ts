import { describe, expect, it } from 'vitest';
import { enlargeDem } from './elevation';

/** a cut-out of `field` (a function of ancestor pixel coordinates): `inner` pixels plus margin, starting at (x0, y0) */
function cut(field: (x: number, y: number) => number, x0: number, y0: number, inner: number, margin: number): Float32Array {
  const side = inner + 2 * margin;
  const r = new Float32Array(side * side);
  for (let j = 0; j < side; j++) for (let i = 0; i < side; i++) r[j * side + i] = field(x0 - margin + i, y0 - margin + j);
  return r;
}

const M = 16;
const INNER = 32;
const SIDE = INNER + 2 * M;

describe('enlargeDem', () => {
  it('keeps a plane a plane', () => {
    const plane = (x: number, y: number): number => 100 + 0.8 * x - 0.3 * y;
    for (const open of [0, 4]) {
      const out = enlargeDem(cut(plane, 0, 0, INNER, M), SIDE, M, 4, open);
      const n = INNER * 4;
      expect(out.length).toBe(n * n);
      let worst = 0;
      for (let j = 0; j < n; j += 7)
        for (let i = 0; i < n; i += 5) {
          const want = plane((i + 0.5) / 4 - 0.5, (j + 0.5) / 4 - 0.5);
          worst = Math.max(worst, Math.abs(out[j * n + i] - want));
        }
      // the opening of a plane lowers it by nothing in the interior
      expect(worst).toBeLessThan(0.01);
    }
  });

  it('removes a building from a surface model but keeps a hill', () => {
    const town = (x: number, y: number): number => {
      const hill = 60 * Math.exp(-((x - 16) ** 2 + (y - 16) ** 2) / (2 * 14 * 14));
      const block = x >= 6 && x <= 8 && y >= 22 && y <= 25 ? 25 : 0; // 3 × 4 pixels, 25 m tall
      return hill + block;
    };
    const hillOnly = (x: number, y: number): number => 60 * Math.exp(-((x - 16) ** 2 + (y - 16) ** 2) / (2 * 14 * 14));
    const out = enlargeDem(cut(town, 0, 0, INNER, M), SIDE, M, 4, 4);
    const n = INNER * 4;
    const at = (x: number, y: number): number => out[Math.round((y + 0.5) * 4 - 0.5) * n + Math.round((x + 0.5) * 4 - 0.5)];
    // on the building: within a few metres of the hillside below it instead of 25 m above
    expect(at(7, 23.5) - hillOnly(7, 23.5)).toBeLessThan(5);
    // the summit loses little
    expect(at(16, 16)).toBeGreaterThan(55);
  });

  it('gives the same values whichever cut-out they are computed from', () => {
    // rough ground with "buildings"
    const rough = (x: number, y: number): number => {
      const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const noise = s - Math.floor(s);
      return 20 * Math.sin(x / 9) + 15 * Math.cos(y / 7) + (noise > 0.8 ? 30 * noise : 0);
    };
    const f = 4;
    const n = INNER * f;
    const a = enlargeDem(cut(rough, 100, 200, INNER, M), SIDE, M, f, 5);
    // the same ground, cut 8 ancestor pixels further right and 5 further down
    const b = enlargeDem(cut(rough, 108, 205, INNER, M), SIDE, M, f, 5);
    for (let j = 5 * f; j < n; j += 3)
      for (let i = 8 * f; i < n; i += 3) expect(b[(j - 5 * f) * n + (i - 8 * f)]).toBe(a[j * n + i]);
  });
});
