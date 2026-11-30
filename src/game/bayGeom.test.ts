import { describe, expect, it } from 'vitest';
import { DEG, carCorners } from './parkingGeom';
import {
  bayAlignment,
  bayGaps,
  formatBayResult,
  gapsInside,
  makePerpBay,
  perpHeading,
  perpWX,
  perpWZ,
  perpX,
  perpY,
  rowOffsets,
  scoreBay,
  vergeOk,
  type BayAttempt,
  type BayGaps,
} from './bayGeom';

const L = 4.25, W = 1.78;
const gaps = (): BayGaps => ({ left: 0, right: 0, back: 0, mouth: 0 });

describe('perpendicular bay frame', () => {
  it('right kerb: bay extends to the right of travel; left kerb mirrored', () => {
    // road heading east (+X): right = south (+Z)
    const b = makePerpBay(0, 0, Math.PI / 2, true, 2.5, 5);
    expect(b.cx).toBeCloseTo(0);
    expect(b.cz).toBeCloseTo(2.5);
    expect(b.ax).toBeCloseTo(1);
    expect(b.dz).toBeCloseTo(1);
    expect(perpY(b, 0, 0)).toBeCloseTo(-2.5); // mouth
    expect(perpX(b, perpWX(b, 0.7, 1.1), perpWZ(b, 0.7, 1.1))).toBeCloseTo(0.7);
    expect(perpY(b, perpWX(b, 0.7, 1.1), perpWZ(b, 0.7, 1.1))).toBeCloseTo(1.1);
    const l = makePerpBay(0, 0, Math.PI / 2, false, 2.5, 5);
    expect(l.cz).toBeCloseTo(-2.5);
  });

  it('headings: reversed in faces the road', () => {
    const b = makePerpBay(0, 0, Math.PI / 2, true, 2.5, 5);
    const a = { angleDeg: 0, reversed: false };
    bayAlignment(b, perpHeading(b, true), a);
    expect(a.reversed).toBe(true);
    expect(a.angleDeg).toBeCloseTo(0);
    // facing north = towards the road (bay lies to the south)
    expect(Math.abs(Math.sin(perpHeading(b, true)))).toBeLessThan(1e-9);
    bayAlignment(b, perpHeading(b, false) + 7 * DEG, a);
    expect(a.reversed).toBe(false);
    expect(a.angleDeg).toBeCloseTo(7);
    bayAlignment(b, Math.PI / 2, a); // parallel to the road
    expect(a.angleDeg).toBeCloseTo(90);
  });

  it('gaps, inside and line tests', () => {
    const b = makePerpBay(10, -4, 0.4, true, 2.5, 5);
    const c = new Float64Array(8);
    const pose = (x: number, y: number, dh: number, rev = true) =>
      carCorners(perpWX(b, x, y), perpWZ(b, x, y), perpHeading(b, rev) + dh * DEG, L / 2, W / 2, c);
    const g = gaps();
    // centred, 30 cm from the back line
    pose(0, 2.5 - 0.3 - L / 2, 0);
    bayGaps(b, c, g);
    expect(g.left).toBeCloseTo((2.5 - W) / 2);
    expect(g.right).toBeCloseTo((2.5 - W) / 2);
    expect(g.back).toBeCloseTo(0.3);
    expect(g.mouth).toBeCloseTo(5 - 0.3 - L);
    expect(gapsInside(g)).toBe(true);
    // shifted 0.5 m → over the right line
    pose(0.5, 0.3, 0);
    bayGaps(b, c, g);
    expect(g.right).toBeLessThan(0);
    expect(gapsInside(g)).toBe(false);
    // crooked 14° → corners over a line in a 2.5 m bay
    pose(0, 0, 14);
    expect(gapsInside(bayGaps(b, c, g))).toBe(false);
    // not reversed in far enough: 1 m out of the mouth
    pose(0, -1.4, 0);
    bayGaps(b, c, g);
    expect(g.mouth).toBeLessThan(-0.3);
    expect(gapsInside(g)).toBe(false);
    // forward in is inside as well
    pose(0, 0, 0, false);
    expect(gapsInside(bayGaps(b, c, g))).toBe(true);
  });

  it('row offsets and verge test', () => {
    expect(rowOffsets(5, 2, 2.5)).toEqual([-5, -2.5, 0, 2.5, 5]);
    const n = 20;
    const h = new Float64Array(n).fill(500.05), e = new Float64Array(n).fill(500), bad = new Uint8Array(n);
    expect(vergeOk(h, e, bad)).toBe(true);
    h[3] = 500.4; // > 0.3 m above the road edge
    expect(vergeOk(h, e, bad)).toBe(false);
    h[3] = 500.18;
    h[4] = 499.85; // within ±0.2 but range 0.33 < 0.35
    expect(vergeOk(h, e, bad)).toBe(true);
    h[4] = 499.81; // range 0.37
    expect(vergeOk(h, e, bad)).toBe(false);
    h[4] = 500;
    bad[7] = 1; // water / other road
    expect(vergeOk(h, e, bad)).toBe(false);
  });
});

describe('bay scoring', () => {
  const good: BayAttempt = {
    centreErr: 0.03, centreMax: 0.56, angleDeg: 0.8, back: 0.3, mouth: 0.45, lineGap: 0.5,
    collisions: 0, moves: 1, time: 30, reversed: true,
  };
  it('perfect reverse-in scores 100', () => {
    const s = scoreBay(good);
    expect(s.total).toBe(100);
    expect(s.tip).toBe('');
    expect(formatBayResult(good, s)).toBe('Parked! 100/100 — 3 cm off centre · 0.8° off · 30 cm to back line · 1 move · 30 s');
  });
  it('forwards in scores lower with a reversing tip', () => {
    const s = scoreBay({ ...good, reversed: false });
    expect(s.total).toBe(80);
    expect(s.tip).toMatch(/reverse in/i);
  });
  it('crooked / off-centre / on a line / over the back line score lower', () => {
    const crooked = scoreBay({ ...good, angleDeg: 6, centreErr: 0.3, lineGap: 0.12 });
    expect(crooked.total).toBeLessThan(80);
    const online = scoreBay({ ...good, centreErr: 0.6, lineGap: -0.05 });
    expect(online.lines).toBe(0);
    expect(online.total).toBeLessThan(70);
    const over = scoreBay({ ...good, back: -0.1 });
    expect(over.depth).toBe(3);
    const out = scoreBay({ ...good, back: 1.0, mouth: -0.25 });
    expect(out.depth).toBeLessThan(6);
    expect(out.tip).toMatch(/further in/);
    const bumped = scoreBay({ ...good, collisions: 1, moves: 5, time: 120 });
    expect(bumped.total).toBeLessThanOrEqual(80);
  });
});
