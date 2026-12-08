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

describe('enlargeDem in a tower district', () => {
  // ancestor pixels of ~18 m: the wide cleaning reaches 16 pixels, "the surroundings" 12
  const R = 16, REACH = 12, MB = 2 * R + 12, IN = 64, SB = IN + 2 * MB, F = 4, N = IN * F;
  const slope = (x: number, y: number): number => 20 + 0.5 * x + 0.2 * y;
  /** a quarter of towers, 30 × 26 pixels: far wider than the narrow cleaning (9 pixels) takes off */
  const inQuarter = (x: number, y: number): boolean => x >= 14 && x < 44 && y >= 20 && y < 46;
  const city = (x: number, y: number): number => slope(x, y) + (inQuarter(x, y) ? 45 : 0);
  const towers = (x0: number, y0: number, f: (x: number, y: number) => boolean): Float32Array => {
    const t = new Float32Array(SB * SB);
    for (let j = 0; j < SB; j++) for (let i = 0; i < SB; i++) t[j * SB + i] = f(x0 - MB + i, y0 - MB + j) ? 1 : 0;
    return t;
  };
  const at = (out: Float32Array, x: number, y: number): number => out[Math.round((y + 0.5) * F - 0.5) * N + Math.round((x + 0.5) * F - 0.5)];

  it('takes a plateau of towers off the slope it stands on, where the map knows them', () => {
    const region = cut(city, 0, 0, IN, MB);
    const plain = enlargeDem(region, SB, MB, F, 4);
    const out = enlargeDem(region, SB, MB, F, 4, { towers: towers(0, 0, inQuarter), radius: R, reach: REACH });
    // without the map the quarter stays a plateau; with it the slope underneath comes back
    expect(at(plain, 29, 33) - slope(29, 33)).toBeGreaterThan(35);
    for (const [x, y] of [[29, 33], [18, 24], [40, 42], [29, 22]]) expect(Math.abs(at(out, x, y) - slope(x, y))).toBeLessThan(6);
    // never raised anywhere, and the open slope away from the quarter is as it was
    for (let k = 0; k < out.length; k += 7) expect(out[k]).toBeLessThanOrEqual(plain[k] + 1e-4);
    expect(at(out, 60, 4)).toBeCloseTo(at(plain, 60, 4), 3);
    expect(Math.abs(at(out, 60, 4) - slope(60, 4))).toBeLessThan(0.5);
  });

  it('leaves everything alone where the map shows no towers (packed low houses on a real hill)', () => {
    const hill = (x: number, y: number): number => 30 + 70 * Math.exp(-((x - 30) ** 2 + (y - 30) ** 2) / (2 * 9 * 9));
    const region = cut(hill, 0, 0, IN, MB);
    const plain = enlargeDem(region, SB, MB, F, 4);
    const out = enlargeDem(region, SB, MB, F, 4, { towers: new Float32Array(SB * SB), radius: R, reach: REACH });
    expect(Array.from(out)).toEqual(Array.from(plain));
    expect(at(out, 30, 30)).toBeGreaterThan(85);
  });

  it('does not sink a waterfront to sea level', () => {
    // a headland 14 pixels wide in the sea: quay at 4 m all round, towers in the middle
    const onLand = (x: number, y: number): boolean => x >= 25 && x < 39 && y >= 10;
    const tower = (x: number, y: number): boolean => x >= 28 && x < 36 && y >= 14 && y < 60;
    const harbour = (x: number, y: number): number => (onLand(x, y) ? 4 + (tower(x, y) ? 60 : 0) : 0);
    const out = enlargeDem(cut(harbour, 0, 0, IN, MB), SB, MB, F, 4, { towers: towers(0, 0, tower), radius: R, reach: REACH });
    for (const [x, y] of [[32, 30], [32, 50], [30, 20]]) {
      expect(at(out, x, y)).toBeGreaterThan(3);
      expect(at(out, x, y)).toBeLessThan(9);
    }
  });

  it('gives the same values whichever cut-out they are computed from', () => {
    const rough = (x: number, y: number): number => {
      const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const noise = s - Math.floor(s);
      return 20 * Math.sin(x / 9) + 15 * Math.cos(y / 7) + (noise > 0.8 ? 30 * noise : 0) + (inQuarter(x - 100, y - 200) ? 40 : 0);
    };
    const tw = (x: number, y: number): boolean => inQuarter(x - 100, y - 200) && (x + y) % 3 !== 0;
    const a = enlargeDem(cut(rough, 100, 200, IN, MB), SB, MB, F, 4, { towers: towers(100, 200, tw), radius: R, reach: REACH });
    // the same ground, cut 8 ancestor pixels further right and 5 further down
    const b = enlargeDem(cut(rough, 108, 205, IN, MB), SB, MB, F, 4, { towers: towers(108, 205, tw), radius: R, reach: REACH });
    let changed = 0;
    for (let j = 5 * F; j < N; j += 3)
      for (let i = 8 * F; i < N; i += 3) {
        expect(b[(j - 5 * F) * N + (i - 8 * F)]).toBeCloseTo(a[j * N + i], 3);
        changed++;
      }
    expect(changed).toBeGreaterThan(1000);
  });
});
