import { describe, expect, it } from 'vitest';
import { GeoFrame } from '../core/geo';
import { findAirport } from '../flight/airports';
import { angleDiff, approachGuide, cruiseSeconds, emptyGuide, landingScore, pickRunway, runwayEnds } from './flightGuide';

describe('flight guide', () => {
  const brn = findAirport('BRN')!;
  const frame = new GeoFrame(brn.lat, brn.lon);

  it('runway ends match the designators', () => {
    const [le, he] = runwayEnds(brn.runways[0], frame);
    expect(le.ident).toBe('14');
    expect((le.heading * 180) / Math.PI).toBeGreaterThan(125);
    expect((le.heading * 180) / Math.PI).toBeLessThan(155);
    expect(angleDiff(le.heading, he.heading)).toBeCloseTo(Math.PI, 5);
    expect(le.length).toBeGreaterThan(1600);
    expect(le.length).toBeLessThan(1850);
  });

  it('picks the end that suits the arrival direction', () => {
    // arriving from the north-west heading south-east → runway 14
    expect(pickRunway(brn, frame, (140 * Math.PI) / 180).ident).toBe('14');
    expect(pickRunway(brn, frame, (320 * Math.PI) / 180).ident).toBe('32');
  });

  it('approach deviations have the right signs', () => {
    const rw = pickRunway(brn, frame, (140 * Math.PI) / 180);
    const g = emptyGuide();
    // 3 km before the threshold on the centreline, on the glide path
    const bx = rw.x - Math.sin(rw.heading) * 3000;
    const bz = rw.z + Math.cos(rw.heading) * 3000;
    const onPath = 500 + 3200 * Math.tan((3 * Math.PI) / 180);
    approachGuide(g, rw, bx, onPath, bz, 500);
    expect(g.thresholdDistance).toBeCloseTo(3000, 0);
    expect(Math.abs(g.lateralDeviation)).toBeLessThan(1);
    expect(Math.abs(g.glideDeviation)).toBeLessThan(1);
    // 100 m to the right of the centreline (right when looking along the landing direction)
    approachGuide(g, rw, bx + Math.cos(rw.heading) * 100, onPath + 50, bz + Math.sin(rw.heading) * 100, 500);
    expect(g.lateralDeviation).toBeCloseTo(100, 0);
    expect(g.glideDeviation).toBeCloseTo(50, 0);
  });

  it('scores landings', () => {
    const base = { lateral: 2, along: 500, runwayLength: 1700, runwayWidth: 30, crashed: false };
    const butter = landingScore({ ...base, touchdownRate: 0.8 });
    const firm = landingScore({ ...base, touchdownRate: 3.5 });
    expect(butter).toBeGreaterThan(85);
    expect(firm).toBeLessThan(butter - 25);
    expect(landingScore({ ...base, touchdownRate: 1, lateral: 60 })).toBeLessThanOrEqual(40);
    expect(landingScore({ ...base, touchdownRate: 1, crashed: true })).toBe(0);
  });

  it('cruise takes a sensible time', () => {
    expect(cruiseSeconds(100)).toBeGreaterThanOrEqual(6);
    expect(cruiseSeconds(9600)).toBeLessThanOrEqual(22);
  });
});
