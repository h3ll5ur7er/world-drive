import { describe, expect, it } from 'vitest';
import { airportsNear, allAirports, bearingDeg, destinationPoint, distanceKm, findAirport, searchAirports } from './airports';

describe('airport data', () => {
  it('has the world covered, with sane runways', () => {
    const all = allAirports();
    expect(all.length).toBeGreaterThan(2500);
    for (const a of all) {
      expect(Math.abs(a.lat)).toBeLessThanOrEqual(90);
      expect(a.runways.length).toBeGreaterThan(0);
      const r = a.runways[0];
      // the stored length is the distance between the two ends
      const d = distanceKm(r.leLat, r.leLon, r.heLat, r.heLon) * 1000;
      expect(Math.abs(d - r.length) / r.length).toBeLessThan(0.02);
    }
  });

  it('finds airports by code, text and proximity', () => {
    expect(findAirport('zrh')?.city).toBe('Zurich');
    expect(searchAirports('tokyo').some((a) => a.iata === 'HND')).toBe(true);
    const near = airportsNear(46.7548, 7.6296, 60); // Thun
    expect(near[0].airport.iata).toBe('BRN');
    expect(near[0].km).toBeGreaterThan(15);
    expect(near[0].km).toBeLessThan(25);
  });

  it('great-circle helpers agree with each other', () => {
    const zrh = findAirport('ZRH')!;
    const jfk = findAirport('JFK')!;
    const km = distanceKm(zrh.lat, zrh.lon, jfk.lat, jfk.lon);
    expect(km).toBeGreaterThan(6200);
    expect(km).toBeLessThan(6400);
    const b = bearingDeg(zrh.lat, zrh.lon, jfk.lat, jfk.lon);
    const p = destinationPoint(zrh.lat, zrh.lon, b, km);
    expect(distanceKm(p.lat, p.lon, jfk.lat, jfk.lon)).toBeLessThan(5);
  });
});
