import { describe, expect, it } from 'vitest';
import { CHUNK_ZOOM, GeoFrame, headingDeg, latToMercY, mercYToLat } from './geo';

describe('GeoFrame', () => {
  const f = new GeoFrame(46.7548, 7.6296);

  it('round-trips lat/lon', () => {
    const p = f.toLocal(46.76, 7.64);
    const ll = f.toLatLon(p.x, p.z);
    expect(ll.lat).toBeCloseTo(46.76, 9);
    expect(ll.lon).toBeCloseTo(7.64, 9);
    expect(mercYToLat(latToMercY(-33.9))).toBeCloseTo(-33.9, 9);
  });

  it('is metric near the origin with north = -Z and east = +X', () => {
    // 0.01° of latitude ≈ 1111.9 m
    const n = f.toLocal(46.7648, 7.6296);
    expect(n.x).toBeCloseTo(0, 6);
    expect(n.z).toBeLessThan(0);
    expect(Math.abs(n.z)).toBeGreaterThan(1105);
    expect(Math.abs(n.z)).toBeLessThan(1118);
    const e = f.toLocal(46.7548, 7.6396);
    expect(e.x).toBeGreaterThan(755);
    expect(e.x).toBeLessThan(768);
  });

  it('tiles are axis-aligned squares containing their points', () => {
    const t = f.tileAt(0, 0, CHUNK_ZOOM);
    const b = f.tileBounds(CHUNK_ZOOM, t.x, t.y);
    expect(b.minX).toBeLessThanOrEqual(0);
    expect(b.maxX).toBeGreaterThan(0);
    expect(b.minZ).toBeLessThanOrEqual(0);
    expect(b.maxZ).toBeGreaterThan(0);
    expect(b.maxX - b.minX).toBeCloseTo(b.maxZ - b.minZ, 6);
    expect(b.maxX - b.minX).toBeCloseTo(f.tileSize(CHUNK_ZOOM), 6);
  });

  it('compass heading', () => {
    expect(headingDeg(0, -1)).toBeCloseTo(0);
    expect(headingDeg(1, 0)).toBeCloseTo(90);
    expect(headingDeg(0, 1)).toBeCloseTo(180);
    expect(headingDeg(-1, 0)).toBeCloseTo(270);
  });
});
