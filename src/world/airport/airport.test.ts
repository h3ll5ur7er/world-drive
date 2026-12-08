import { describe, expect, it } from 'vitest';
import { CHUNK_ZOOM, GeoFrame, tileKey } from '../../core/geo';
import { makeGroundHit, type LineFeature, type VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
import { findAirport } from '../../flight/airports';
import { airportLayout, buildAirportChunk, refineStand, type AirportChunk } from './index';
import { rectDistance, runwayGeo } from './runways';
import { buildRoadChunk } from '../roads/index';

// ── synthetic world at Bern-Belp: real runway from the dataset, analytic rolling DEM ──
const BRN = findAirport('BRN')!;
const frame = new GeoFrame(BRN.lat, BRN.lon);
const Z = CHUNK_ZOOM;
const demH = (x: number, z: number) => 509 + 0.012 * x - 0.008 * z + 2.5 * Math.sin(x / 140) * Math.cos(z / 190) + 0.6 * Math.sin(x / 23 + z / 31);

function synthDem(frame: GeoFrame, demH: (x: number, z: number) => number): ElevationSource {
  const es = new ElevationSource(frame);
  const ts = es.tileSize;
  const pxPerMerc = 2 ** Z * ts;
  const t = frame.tileAt(0, 0, Z);
  for (let ty = t.y - 2; ty <= t.y + 2; ty++)
    for (let tx = t.x - 2; tx <= t.x + 2; tx++) {
      const data = new Float32Array(ts * ts);
      for (let j = 0; j < ts; j++) {
        const z = frame.mercToZ((ty * ts + j + 0.5) / pxPerMerc);
        for (let i = 0; i < ts; i++) data[j * ts + i] = demH(frame.mercToX((tx * ts + i + 0.5) / pxPerMerc), z);
      }
      (es as any).tiles.set(tileKey(Z, tx, ty), { z: Z, x: tx, y: ty, size: ts, data, min: 0, max: 0 });
    }
  return es;
}
const es = synthDem(frame, demH);

const rw = runwayGeo(BRN, 0, frame);

function emptyChunk(tx: number, ty: number, lines: LineFeature[] = [], fr: GeoFrame = frame): VectorChunk {
  return { z: Z, tx, ty, bounds: fr.tileBounds(Z, tx, ty), roads: [], buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [], aeroways: [], aerowayLines: lines, aerodromes: [] };
}

// a taxiway leaving the runway at right angles 500 m from end A, 300 m long
const tA = { x: rw.ax + rw.ux * 500, z: rw.az + rw.uz * 500 };
const taxi: LineFeature = { id: 0, cls: 'taxiway', name: 'A', points: Float32Array.from([tA.x, tA.z, tA.x + rw.rx * 300, tA.z + rw.rz * 300]) };

const tileA = frame.tileAt(rw.ax, rw.az, Z), tileB = frame.tileAt(rw.bx, rw.bz, Z);
const CELL = frame.tileSize(Z) / 256;
const opts = { terrainCellSize: CELL, quality: 'medium' as const };
const chunks = new Map<string, AirportChunk>();
function chunk(tx: number, ty: number): AirportChunk {
  const k = `${tx}/${ty}`;
  let c = chunks.get(k);
  if (!c) {
    c = buildAirportChunk(emptyChunk(tx, ty, [taxi]), es, frame, opts)!;
    chunks.set(k, c);
  }
  return c;
}
const hit = makeGroundHit();
function sampleWorld(x: number, z: number): number {
  const t = frame.tileAt(x, z, Z);
  const ok = chunk(t.x, t.y).sample(x, z, hit);
  return ok ? hit.height : NaN;
}

describe('airport surfaces', () => {
  it('dataset runway spans two chunks', () => {
    expect(tileA.x === tileB.x && tileA.y === tileB.y).toBe(false);
    expect(chunk(tileA.x, tileA.y)).not.toBeNull();
    expect(chunk(tileB.x, tileB.y)).not.toBeNull();
  });

  it('both chunks agree along their shared border and the profile is smooth', () => {
    const A = chunk(tileA.x, tileA.y), B = chunk(tileB.x, tileB.y);
    const bA = frame.tileBounds(Z, tileA.x, tileA.y);
    const xb = bA.maxX; // shared border (B is east of A)
    let n = 0, maxD = 0;
    const hA = makeGroundHit(), hB = makeGroundHit();
    for (let z = bA.minZ; z < bA.maxZ; z += 0.5) {
      const okA = A.sample(xb, z, hA), okB = B.sample(xb, z, hB);
      expect(okA).toBe(okB);
      if (!okA) continue;
      n++;
      maxD = Math.max(maxD, Math.abs(hA.height - hB.height), Math.abs(hA.nx - hB.nx) * 10);
    }
    expect(n).toBeGreaterThan(20);
    expect(maxD).toBeLessThan(0.02);
    // deform agrees on shared lattice vertices too
    for (let z = bA.minZ; z <= bA.maxZ; z += CELL) {
      const raw = demH(xb, z);
      expect(Math.abs(A.deform(xb, z, raw) - B.deform(xb, z, raw))).toBeLessThan(0.02);
    }
    // centreline walk across the whole runway (0.5 m steps): no steps, small grade changes
    let maxStep = 0, maxDG = 0, maxGrade = 0, prev = NaN, prevG = NaN;
    for (let s = 0; s <= rw.L; s += 0.5) {
      const h = sampleWorld(rw.ax + rw.ux * s, rw.az + rw.uz * s);
      expect(h === h).toBe(true);
      if (prev === prev) {
        const g = (h - prev) / 0.5;
        maxStep = Math.max(maxStep, Math.abs(h - prev));
        maxGrade = Math.max(maxGrade, Math.abs(g));
        if (prevG === prevG) maxDG = Math.max(maxDG, Math.abs(g - prevG));
        prevG = g;
      }
      prev = h;
    }
    console.log(`centreline: max step ${(maxStep * 100).toFixed(2)} cm, max grade ${(maxGrade * 100).toFixed(2)} %, max grade change per 0.5 m ${(maxDG * 100).toFixed(4)} %`);
    expect(maxStep).toBeLessThan(0.03);
    expect(maxGrade).toBeLessThan(0.03);
    expect(maxDG).toBeLessThan(0.0005);
  });

  it('runway is level across its width', () => {
    for (let s = 50; s < rw.L; s += 211) {
      const x = rw.ax + rw.ux * s, z = rw.az + rw.uz * s;
      const h0 = sampleWorld(x, z);
      for (const b of [-rw.half + 0.1, -rw.hw * 0.5, rw.hw * 0.5, rw.half - 0.1]) {
        const h = sampleWorld(x + rw.rx * b, z + rw.rz * b);
        expect(Math.abs(h - h0)).toBeLessThan(0.002);
      }
      sampleWorld(x, z);
      expect(Math.abs(hit.nx * rw.rx + hit.nz * rw.rz)).toBeLessThan(1e-4);
      expect(hit.onRoad).toBe(true);
    }
  });

  it('taxiway joins the runway without a step', () => {
    let prev = NaN, maxStep = 0, n = 0;
    for (let d = 0; d <= 300; d += 0.5) {
      const h = sampleWorld(tA.x + rw.rx * d, tA.z + rw.rz * d);
      expect(h === h).toBe(true);
      if (prev === prev) maxStep = Math.max(maxStep, Math.abs(h - prev));
      prev = h;
      n++;
    }
    console.log(`taxiway: max step ${(maxStep * 100).toFixed(2)} cm over ${n} samples`);
    expect(maxStep).toBeLessThan(0.03);
    // beside the taxiway: not pavement
    expect(sampleWorld(tA.x + rw.rx * 150 + rw.ux * 40, tA.z + rw.rz * 150 + rw.uz * 40)).toBeNaN();
  });

  it('roadGround: a service road across a taxiway lies on the pavement, on the plain DEM away from it', () => {
    // the road crosses the taxiway at its middle, parallel to the runway
    const cx = tA.x + rw.rx * 150, cz = tA.z + rw.rz * 150;
    const t = frame.tileAt(cx, cz, Z);
    const c = chunk(t.x, t.y);
    const vc = emptyChunk(t.x, t.y, [taxi]);
    vc.roads.push({
      id: 0, cls: 'service', subclass: '', brunnel: 'none', oneway: 0, ramp: false, layer: 0, surface: 'paved', name: '',
      points: Float32Array.from([cx - rw.ux * 180, cz - rw.uz * 180, cx - rw.ux * 60, cz - rw.uz * 60, cx, cz, cx + rw.ux * 60, cz + rw.uz * 60, cx + rw.ux * 180, cz + rw.uz * 180]),
    });
    const on = buildRoadChunk(vc, es, { terrainCellSize: CELL, quality: 'medium', ground: (x, z, h) => c.roadGround(x, z, h) });
    const off = buildRoadChunk(vc, es, { terrainCellSize: CELL, quality: 'medium' });
    const r = makeGroundHit(), a = makeGroundHit();
    let worstOn = 0, worstOff = 0, n = 0;
    for (let d = -40; d <= 40; d += 0.5) {
      const x = cx + rw.ux * d, z = cz + rw.uz * d;
      if (!c.sample(x, z, a)) continue;
      n++;
      expect(on.sample(x, z, r)).toBe(true);
      worstOn = Math.max(worstOn, Math.abs(r.height - a.height));
      expect(off.sample(x, z, r)).toBe(true);
      worstOff = Math.max(worstOff, Math.abs(r.height - a.height));
    }
    expect(n).toBeGreaterThan(15);
    expect(worstOn).toBeLessThan(0.08); // on the pavement (a hair above it)
    expect(worstOff).toBeGreaterThan(0.2); // … which the plain DEM is not: that was a step at every apron edge
    // well away from the pavement nothing changes
    for (const d of [-170, -120, 120, 170]) {
      const x = cx + rw.ux * d, z = cz + rw.uz * d;
      expect(c.sample(x, z, a)).toBe(false);
      on.sample(x, z, r);
      const h = r.height;
      off.sample(x, z, r);
      expect(Math.abs(h - r.height)).toBeLessThan(0.02);
    }
    on.dispose();
    off.dispose();
  });

  it('deform: flush under pavement, raw far away, terrain never above pavement', () => {
    const c = chunk(tileA.x, tileA.y);
    const b = frame.tileBounds(Z, tileA.x, tileA.y);
    const N = Math.round((b.maxX - b.minX) / CELL);
    const W = N + 1;
    const T = new Float64Array(W * W);
    let under = 0, far = 0;
    for (let j = 0; j < W; j++)
      for (let i = 0; i < W; i++) {
        const x = b.minX + i * CELL, z = b.minZ + j * CELL;
        const raw = demH(x, z);
        const v = (T[j * W + i] = c.deform(x, z, raw));
        if (c.sample(x, z, hit)) {
          expect(Math.abs(v - (hit.height - 0.03))).toBeLessThan(0.001);
          under++;
        } else if (rectDistance(rw, x, z) > 150 && Math.hypot(x - tA.x - rw.rx * 150, z - tA.z - rw.rz * 150) > 300) {
          expect(v).toBe(raw);
          far++;
        }
      }
    expect(under).toBeGreaterThan(100);
    expect(far).toBeGreaterThan(1000);
    // random points on the pavement: the terrain triangle below stays under the surface
    let worst = -Infinity, tests = 0;
    let seed = 1;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let k = 0; k < 20000; k++) {
      const s = rnd() * rw.L, l = (rnd() * 2 - 1) * rw.half;
      const x = rw.ax + rw.ux * s + rw.rx * l, z = rw.az + rw.uz * s + rw.rz * l;
      if (x < b.minX || x >= b.maxX || z < b.minZ || z >= b.maxZ) continue;
      if (!c.sample(x, z, hit)) continue;
      const fi = (x - b.minX) / CELL, fj = (z - b.minZ) / CELL;
      const i = Math.floor(fi), j = Math.floor(fj), u = fi - i, v = fj - j;
      const a = T[j * W + i], bb = T[j * W + i + 1], cc = T[(j + 1) * W + i], d = T[(j + 1) * W + i + 1];
      const ht = u >= v ? a * (1 - u) + bb * (u - v) + d * v : a * (1 - v) + cc * (v - u) + d * u;
      worst = Math.max(worst, ht - hit.height);
      tests++;
    }
    console.log(`terrain − pavement: worst ${(worst * 100).toFixed(2)} cm over ${tests} points`);
    expect(tests).toBeGreaterThan(1000);
    expect(worst).toBeLessThan(-0.01);
  });

  it('sample is fast', () => {
    const c = chunk(tileA.x, tileA.y);
    const t0 = performance.now();
    let n = 0;
    for (let k = 0; k < 200000; k++) {
      const s = (k % 1000) * 0.9, l = ((k * 7) % 41) - 20;
      if (c.sample(rw.ax + rw.ux * s + rw.rx * l, rw.az + rw.uz * s + rw.rz * l, hit)) n++;
    }
    const us = ((performance.now() - t0) * 1000) / 200000;
    console.log(`sample: ${us.toFixed(3)} µs per call (${n} hits)`);
    expect(us).toBeLessThan(3);
  });

  it('chunks without airports return null', () => {
    const t = frame.tileAt(0, 0, Z);
    // ~25 km away from any airport in the dataset? use a tile far north-east of Bern in the Emmental
    const far = new GeoFrame(BRN.lat, BRN.lon).toLocal(46.98, 7.85);
    const ft = frame.tileAt(far.x, far.z, Z);
    void t;
    const t0 = performance.now();
    expect(buildAirportChunk(emptyChunk(ft.x, ft.y), es, frame, opts)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(20);
  });
});

describe('crossing runways (ZRH, synthetic DEM)', () => {
  it('every centreline is smooth through crossings and chunk borders; mesh vertices lie on sample()', () => {
    const ap = findAirport('ZRH')!;
    const fr = new GeoFrame(ap.lat, ap.lon);
    const dem = (x: number, z: number) => 425 + 0.004 * x + 0.006 * z + 4 * Math.sin(x / 300) * Math.cos(z / 260) + 0.8 * Math.sin(x / 37 - z / 29);
    const e = synthDem(fr, dem);
    const built = new Map<string, AirportChunk | null>();
    const get = (x: number, z: number) => {
      const t = fr.tileAt(x, z, Z);
      const k = `${t.x}/${t.y}`;
      if (!built.has(k)) built.set(k, buildAirportChunk(emptyChunk(t.x, t.y, [], fr), e, fr, opts));
      return built.get(k)!;
    };
    void fr;
    const h = makeGroundHit();
    for (let i = 0; i < ap.runways.length; i++) {
      const g = runwayGeo(ap, i, fr);
      let prev = NaN, maxStep = 0;
      for (const lat of [0, g.hw * 0.8]) {
        prev = NaN;
        for (let s = 0; s <= g.L; s += 0.5) {
          const x = g.ax + g.ux * s + g.rx * lat, z = g.az + g.uz * s + g.rz * lat;
          const c = get(x, z);
          expect(c).not.toBeNull();
          expect(c!.sample(x, z, h)).toBe(true);
          if (prev === prev) maxStep = Math.max(maxStep, Math.abs(h.height - prev));
          prev = h.height;
        }
      }
      expect(maxStep).toBeLessThan(0.03);
    }
    // rendered pavement vertices sit on the sampled surface
    let worst = 0, n = 0;
    for (const c of built.values()) {
      if (!c) continue;
      c.group.traverse((o: any) => {
        const p = o.geometry?.attributes?.position;
        if (!p || o.name !== 'airport-pavement') return;
        for (let k = 0; k < p.count; k += 7) {
          const x = p.getX(k), z = p.getZ(k);
          const hh = c.heightAt!(x, z);
          worst = Math.max(worst, Math.abs(hh - p.getY(k)));
          n++;
        }
      });
    }
    expect(n).toBeGreaterThan(100);
    expect(worst).toBeLessThan(0.002);
  });
});

describe('airportLayout', () => {
  for (const iata of ['BRN', 'ZRH']) {
    it(`${iata}: runway ends, headings, stand`, () => {
      const ap = findAirport(iata)!;
      const fr = new GeoFrame(ap.lat, ap.lon);
      const lay = airportLayout(ap, fr)!;
      expect(lay.runwayEnds.length).toBe(ap.runways.length * 2);
      for (let i = 1; i < lay.runwayEnds.length; i++) expect(lay.runwayEnds[i].length).toBeLessThanOrEqual(lay.runwayEnds[i - 1].length + 1e-9);
      for (const e of lay.runwayEnds) {
        const r = ap.runways.find((q) => q.leIdent === e.ident || q.heIdent === e.ident)!;
        const d = Math.hypot(e.endX - e.x, e.endZ - e.z);
        expect(Math.abs(d - r.length) / r.length).toBeLessThan(0.03);
        const des = parseInt(e.ident, 10) * 10;
        let diff = Math.abs(((e.heading * 180) / Math.PI - des + 540) % 360 - 180);
        expect(diff).toBeLessThan(10);
      }
      const geos = ap.runways.map((_, i) => runwayGeo(ap, i, fr));
      for (const g of geos) expect(rectDistance(g, lay.stand.x, lay.stand.z)).toBeGreaterThan(40);
      const main = geos.sort((a, b) => b.L - a.L)[0];
      const off = Math.abs((lay.stand.x - main.cx) * main.rx + (lay.stand.z - main.cz) * main.rz);
      expect(off).toBeGreaterThan(70);
      expect(off).toBeLessThan(125);
      expect(Math.abs(Math.sin(lay.stand.heading - main.heading))).toBeLessThan(1e-6);
    });
  }
  it('refineStand keeps the layout without aprons', () => {
    const lay = airportLayout(BRN, frame)!;
    expect(refineStand(lay, emptyChunk(tileA.x, tileA.y), frame)).toBe(lay);
  });
});
