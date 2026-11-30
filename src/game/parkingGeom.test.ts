import { describe, expect, it } from 'vitest';
import {
  DEG,
  bayA,
  bayU,
  bayX,
  bayZ,
  carCorners,
  findStretch,
  footprintInBay,
  formatResult,
  makeBay,
  rectGap,
  scoreAttempt,
  type AttemptResult,
  type Station,
} from './parkingGeom';

const L = 4.25, W = 1.78;

describe('bay frame', () => {
  it('maps local ↔ world for right and left kerbs', () => {
    // heading east (+X), kerb on the right = south (+Z) → inward = -Z
    const b = makeBay(10, 20, Math.PI / 2, true, 6.8, 2.4);
    expect(b.fx).toBeCloseTo(1);
    expect(b.iz).toBeCloseTo(-1);
    const x = bayX(b, 1.5, 0.8), z = bayZ(b, 1.5, 0.8);
    expect(x).toBeCloseTo(11.5);
    expect(z).toBeCloseTo(19.2);
    expect(bayA(b, x, z)).toBeCloseTo(1.5);
    expect(bayU(b, x, z)).toBeCloseTo(0.8);
    const lb = makeBay(0, 0, Math.PI / 2, false, 6.8, 2.4);
    expect(lb.iz).toBeCloseTo(1); // kerb on the left (north), inward = south
  });

  it('inside-bay test', () => {
    const b = makeBay(0, 0, 0.3, true, L * 1.6, W + 0.6);
    const c = new Float64Array(8);
    // well parked: centred, 0.25 m from the kerb, parallel
    const u = 0.25 + W / 2;
    carCorners(bayX(b, 0, u), bayZ(b, 0, u), 0.3, L / 2, W / 2, c);
    expect(footprintInBay(b, c)).toBe(true);
    // angled 20° → a corner sticks out
    carCorners(bayX(b, 0, u + 0.2), bayZ(b, 0, u + 0.2), 0.3 + 20 * DEG, L / 2, W / 2, c);
    expect(footprintInBay(b, c)).toBe(false);
    // too far forward
    carCorners(bayX(b, 2, u), bayZ(b, 2, u), 0.3, L / 2, W / 2, c);
    expect(footprintInBay(b, c)).toBe(false);
    // too far out in the road
    carCorners(bayX(b, 0, 1.6), bayZ(b, 0, 1.6), 0.3, L / 2, W / 2, c);
    expect(footprintInBay(b, c)).toBe(false);
    // facing backwards still fits
    carCorners(bayX(b, 0, u), bayZ(b, 0, u), 0.3 + Math.PI, L / 2, W / 2, c);
    expect(footprintInBay(b, c)).toBe(true);
  });

  it('rectGap: separation and overlap', () => {
    const a = carCorners(0, 0, 0, L / 2, W / 2, new Float64Array(8));
    const b = carCorners(0, -L - 0.5, 0, L / 2, W / 2, new Float64Array(8));
    expect(rectGap(a, b)).toBeCloseTo(0.5);
    const c = carCorners(0.5, -1, 0.2, L / 2, W / 2, new Float64Array(8));
    expect(rectGap(a, c)).toBeLessThan(0);
  });
});

describe('findStretch', () => {
  // straight road heading north, lane points at x = 0, kerb 1.4 m to the right (east)
  const make = (n: number, f?: (i: number, s: Station) => void): Station[] => {
    const st: Station[] = [];
    for (let i = 0; i < n; i++) {
      const s: Station = { x: 0, z: -i, y: 500 + i * 0.03, heading: 0, kerb: 1.4 };
      f?.(i, s);
      st.push(s);
    }
    return st;
  };
  const opt = { step: 1, kerbRight: true, need: 30, minStart: 16, maxStart: 150 };

  it('finds the first straight stretch with the kerb on the right', () => {
    const r = findStretch(make(200), opt)!;
    expect(r).not.toBeNull();
    expect(r.i0).toBe(16);
    expect(r.kx).toBeCloseTo(1.4);
    expect(r.kz).toBeCloseTo(-16);
    expect(r.heading).toBeCloseTo(0);
    const l = findStretch(make(200), { ...opt, kerbRight: false })!;
    expect(l.kx).toBeCloseTo(-1.4);
  });

  it('skips a junction mouth (kerb distance jumps) and curves', () => {
    const st = make(200, (i, s) => {
      if (i >= 30 && i < 42) s.kerb = 6; // side road
      if (i >= 60 && i < 70) s.kerb = NaN;
    });
    const r = findStretch(st, opt)!;
    expect(r.i0).toBe(70);
    const bend = make(200, (i, s) => {
      s.heading = i * 0.5 * DEG; // gentle constant curve
      s.x = 0;
    });
    expect(findStretch(bend, opt)).toBeNull();
  });

  it('rejects steep roads and returns null if nothing fits', () => {
    expect(findStretch(make(200, (i, s) => (s.y = i * 0.15)), opt)).toBeNull();
    expect(findStretch(make(40), opt)).toBeNull();
  });
});

describe('scoring', () => {
  const good: AttemptResult = {
    kerbDist: 0.2, mounted: false, kerbTouches: 0, angleDeg: 0.8, centreErr: 0.1, centreMax: 1.27,
    collisions: 0, moves: 2, time: 25,
  };
  it('perfect attempt scores 100 and needs no tip', () => {
    const s = scoreAttempt(good);
    expect(s.total).toBe(100);
    expect(s.tip).toBe('');
    expect(formatResult(good, s)).toBe('Parked! 100/100 — 20 cm from kerb · 0.8° off · 2 moves · 25 s');
  });
  it('sloppy attempts score lower, weakest aspect gets the tip', () => {
    const far = scoreAttempt({ ...good, kerbDist: 0.75 });
    expect(far.total).toBeLessThan(90);
    expect(far.tip).toMatch(/closer|later/);
    const sloppy = scoreAttempt({ ...good, kerbDist: 0.55, angleDeg: 7, centreErr: 0.9, collisions: 1, moves: 6, time: 95 });
    expect(sloppy.total).toBeLessThan(45);
    const mounted = scoreAttempt({ ...good, mounted: true, kerbDist: -0.05 });
    expect(mounted.kerb).toBeLessThan(10);
    expect(mounted.tip).toMatch(/kerb/);
    const bumps = scoreAttempt({ ...good, collisions: 2 });
    expect(bumps.collisions).toBe(0);
    expect(bumps.tip).toMatch(/slower/);
  });
  it('scores are monotonic in each aspect', () => {
    let prev = 101;
    for (const a of [0, 2, 4, 6, 8, 10, 15]) {
      const t = scoreAttempt({ ...good, angleDeg: a }).total;
      expect(t).toBeLessThanOrEqual(prev);
      prev = t;
    }
  });
});
