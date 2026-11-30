import { describe, expect, it } from 'vitest';
import { GeoFrame, tileKey } from '../../core/geo';
import { makeGroundHit, type RoadClass, type RoadFeature, type VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
import { buildRoadChunk, type RoadChunk } from './index';
import type { Edge, RoadNet } from './network';

// Surface continuity guarantees: every edge meeting at a node ends at the same height, and the
// driving surface (sample()) has no steps along wheel tracks through junctions, onto bridges /
// into tunnels, or where ribbons overlap without a shared node.

const frame = new GeoFrame(46.7548, 7.6296);
const Z = 14;
const T0 = frame.tileAt(0, 0, Z);
const demHDefault = (x: number, z: number) => 560 + 0.05 * x - 0.04 * z + 6 * Math.sin(x / 53) * Math.cos(z / 71) + 2 * Math.sin(z / 23);

function makeElevation(demH: (x: number, z: number) => number = demHDefault): ElevationSource {
  const es = new ElevationSource(frame);
  const ts = es.tileSize;
  const pxPerMerc = 2 ** Z * ts;
  for (let ty = T0.y - 2; ty <= T0.y + 2; ty++)
    for (let tx = T0.x - 2; tx <= T0.x + 2; tx++) {
      const data = new Float32Array(ts * ts);
      for (let j = 0; j < ts; j++)
        for (let i = 0; i < ts; i++) {
          const x = frame.mercToX((tx * ts + i + 0.5) / pxPerMerc);
          const z = frame.mercToZ((ty * ts + j + 0.5) / pxPerMerc);
          data[j * ts + i] = demH(x, z);
        }
      (es as any).tiles.set(tileKey(Z, tx, ty), { z: Z, x: tx, y: ty, size: ts, data, min: 0, max: 0 });
    }
  return es;
}
const es = makeElevation();
const demH = demHDefault;

interface Spec { cls: RoadClass; pts: number[]; brunnel?: 'bridge' | 'tunnel'; name?: string; oneway?: 0 | 1 }

function chunk(tx: number, ty: number, specs: Spec[]): VectorChunk {
  const bounds = frame.tileBounds(Z, tx, ty);
  const roads: RoadFeature[] = specs.map((s, i) => ({
    id: i, cls: s.cls, subclass: '', brunnel: s.brunnel ?? 'none', oneway: s.oneway ?? 0, ramp: false,
    layer: s.brunnel === 'bridge' ? 1 : s.brunnel === 'tunnel' ? -1 : 0, surface: 'paved', name: s.name ?? '',
    points: Float32Array.from(s.pts.map((v) => Math.fround(v))),
  }));
  return { z: Z, tx, ty, bounds, roads, buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [] };
}

const b0 = frame.tileBounds(Z, T0.x, T0.y);
const cell = (b0.maxX - b0.minX) / 256;
const cx = (b0.minX + b0.maxX) / 2, cz = (b0.minZ + b0.maxZ) / 2;

/** max |change of rise per 0.25 m| along a wheel track (lateral `lat`) on the polyline, following the surface like a wheel */
function trackSteps(rc: RoadChunk, poly: number[], lat: number, y0: number): number {
  const cum = [0];
  for (let i = 2; i < poly.length; i += 2) cum.push(cum[cum.length - 1] + Math.hypot(poly[i] - poly[i - 2], poly[i + 1] - poly[i - 1]));
  const len = cum[cum.length - 1];
  const at = (s: number): [number, number] => {
    s = Math.max(0, Math.min(len, s));
    let k = 0;
    while (k + 2 < cum.length && cum[k + 1] < s) k++;
    const L = cum[k + 1] - cum[k] || 1, t = (s - cum[k]) / L;
    return [poly[2 * k] + (poly[2 * k + 2] - poly[2 * k]) * t, poly[2 * k + 1] + (poly[2 * k + 3] - poly[2 * k + 1]) * t];
  };
  const hit = makeGroundHit();
  let prev = NaN, prevDh = NaN, worst = 0;
  for (let d = 0; d <= len; d += 0.25) {
    const [x, z] = at(d), [ax, az] = at(d - 1.5), [bx, bz] = at(d + 1.5);
    const l = Math.hypot(bx - ax, bz - az) || 1;
    const px = x - ((bz - az) / l) * lat, pz = z + ((bx - ax) / l) * lat;
    if (!rc.sample(px, pz, hit, prev === prev ? prev + 0.4 : y0 + 0.4)) { prev = NaN; prevDh = NaN; continue; }
    const h = hit.height;
    if (prev === prev) {
      const dh = h - prev;
      if (prevDh === prevDh) worst = Math.max(worst, Math.abs(dh - prevDh));
      prevDh = dh;
    }
    prev = h;
  }
  return worst;
}

/** max vertical curvature along a wheel track: |grade change| per metre over a 4 m baseline (as scripts/diag/roadsteps.js) */
function trackKink4(rc: RoadChunk, poly: number[], lat: number, y0: number): number {
  const cum = [0];
  for (let i = 2; i < poly.length; i += 2) cum.push(cum[cum.length - 1] + Math.hypot(poly[i] - poly[i - 2], poly[i + 1] - poly[i - 1]));
  const len = cum[cum.length - 1];
  const at = (s: number): [number, number] => {
    s = Math.max(0, Math.min(len, s));
    let k = 0;
    while (k + 2 < cum.length && cum[k + 1] < s) k++;
    const L = cum[k + 1] - cum[k] || 1, t = (s - cum[k]) / L;
    return [poly[2 * k] + (poly[2 * k + 2] - poly[2 * k]) * t, poly[2 * k + 1] + (poly[2 * k + 3] - poly[2 * k + 1]) * t];
  };
  const hit = makeGroundHit();
  const hs: number[] = [];
  let prev = NaN, worst = 0;
  for (let d = 0; d <= len; d += 0.25) {
    const [x, z] = at(d), [ax, az] = at(d - 1.5), [bx, bz] = at(d + 1.5);
    const l = Math.hypot(bx - ax, bz - az) || 1;
    const px = x - ((bz - az) / l) * lat, pz = z + ((bx - ax) / l) * lat;
    const ok = rc.sample(px, pz, hit, prev === prev ? prev + 0.4 : y0 + 0.4);
    prev = ok ? hit.height : NaN;
    hs.push(prev);
    const k = hs.length - 1;
    if (k >= 32) {
      const a = hs[k - 32], b = hs[k - 16], c = hs[k];
      if (a === a && b === b && c === c) worst = Math.max(worst, Math.abs((c - b) / 4 - (b - a) / 4) / 4);
    }
  }
  return worst;
}

/** polyline through a node: the first `L` m of edge end ra (reversed, towards the node), then of end rb */
function through(net: RoadNet, ra: number, rb: number, L: number): number[] {
  const out: number[] = [];
  const p = { x: 0, z: 0, h: 0, i: 0 };
  const walk = (r: number, rev: boolean) => {
    const e: Edge = net.edges[r >> 1];
    const end = (r & 1) === 1;
    const n = Math.ceil(Math.min(L, e.len) / 0.5);
    for (let k = 0; k <= n; k++) {
      const d = rev ? ((n - k) / n) * Math.min(L, e.len) : (k / n) * Math.min(L, e.len);
      net.pointAt(e, end ? e.len - d : d, p);
      out.push(p.x, p.z);
    }
  };
  walk(ra, true);
  out.splice(out.length - 2, 2); // the node itself once
  walk(rb, false);
  return out;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/** bound on the 4 m-baseline grade change (per metre) through synthetic junctions */
const KINK_JUNCTION = 0.012;
/** … and along roads over / joining at a 10 % terrain grade break */
const KINK_BREAK = 0.017;

const classes: RoadClass[] = ['primary', 'secondary', 'tertiary', 'minor', 'service'];

describe('surface agreement', () => {
  it('random junctions with bridges / tunnels: all edge ends meet, wheel tracks through nodes have no steps', () => {
    let kinkWorst = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const R = rng(seed);
      const specs: Spec[] = [];
      const nBr = 3 + Math.floor(R() * 2);
      const a0 = R() * Math.PI * 2;
      for (let k = 0; k < nBr; k++) {
        const ang = a0 + (k / nBr) * Math.PI * 2 + (R() - 0.5) * 0.6;
        const dx = Math.cos(ang), dz = Math.sin(ang);
        const cls = classes[Math.floor(R() * classes.length)];
        const kind = R();
        const L = 90 + R() * 60;
        if (kind < 0.25) {
          // a short bridge right at the junction, then the approach road
          const bl = 6 + R() * 20;
          specs.push({ cls, brunnel: 'bridge', pts: [cx, cz, cx + dx * bl, cz + dz * bl] });
          specs.push({ cls, pts: [cx + dx * bl, cz + dz * bl, cx + dx * L, cz + dz * L] });
        } else if (kind < 0.4) {
          // a tunnel starting a little away from the junction
          const t0 = 8 + R() * 10, t1 = t0 + 30 + R() * 40;
          specs.push({ cls, pts: [cx, cz, cx + dx * t0, cz + dz * t0] });
          specs.push({ cls, brunnel: 'tunnel', pts: [cx + dx * t0, cz + dz * t0, cx + dx * t1, cz + dz * t1] });
          specs.push({ cls, pts: [cx + dx * t1, cz + dz * t1, cx + dx * (t1 + 60), cz + dz * (t1 + 60)] });
        } else if (kind < 0.55) {
          // a very short edge (3 m) between the junction and a second node
          specs.push({ cls, pts: [cx, cz, cx + dx * 3, cz + dz * 3] });
          specs.push({ cls, pts: [cx + dx * 3, cz + dz * 3, cx + dx * L, cz + dz * L] });
          specs.push({ cls: 'service', pts: [cx + dx * 3, cz + dz * 3, cx + dx * 3 - dz * 40, cz + dz * 3 + dx * 40] });
        } else {
          specs.push({ cls, pts: [cx, cz, cx + dx * L, cz + dz * L] });
        }
      }
      const rc = buildRoadChunk(chunk(T0.x, T0.y, specs), es, { terrainCellSize: cell, quality: 'medium' });
      const net = (rc as any).net as RoadNet;
      for (const nd of net.nodes) {
        if (nd.clip) continue;
        const ends = nd.ends.filter((r) => !net.edges[r >> 1].hidden && net.edges[r >> 1].n >= 2);
        const hs = ends.map((r) => { const e = net.edges[r >> 1]; return r & 1 ? e.h[e.n - 1] : e.h[0]; });
        if (hs.length >= 2) expect(Math.max(...hs) - Math.min(...hs), `seed ${seed}`).toBeLessThan(0.01);
        // wheel tracks through the node between every pair of car-road ends
        for (let i = 0; i < ends.length; i++)
          for (let j = i + 1; j < ends.length; j++) {
            const poly = through(net, ends[i], ends[j], 15);
            for (const lat of [-1.2, 1.2]) expect(trackSteps(rc, poly, lat, hs[i]), `seed ${seed} node ${nd.x.toFixed(0)},${nd.z.toFixed(0)}`).toBeLessThan(0.06);
            // vertical curvature through the junction between two at-grade roads (branches leave
            // the master surface tangentially): grade change per metre over 4 m bounded
            const ea = net.edges[ends[i] >> 1], eb = net.edges[ends[j] >> 1];
            if (ea.chain || eb.chain) continue;
            for (const lat of [-1.2, 1.2]) {
              const k = trackKink4(rc, poly, lat, hs[i]);
              kinkWorst = Math.max(kinkWorst, k);
              expect(k, `seed ${seed} node ${nd.x.toFixed(0)},${nd.z.toFixed(0)} kink`).toBeLessThan(KINK_JUNCTION);
            }
          }
      }
      rc.dispose();
    }
    console.log(`random junctions: worst 4 m kink ${(kinkWorst * 100).toFixed(2)} %/m`);
  });

  it('a 10 % grade break in the terrain becomes a vertical curve, also through a junction on it', () => {
    // flat, then a 10 % climb from x = cx on: a primary along x over the break, a minor road joining
    // it from the side right at the break, and one joining 30 m up the ramp
    const brk = (x: number, z: number) => 560 + 0.1 * Math.max(0, x - cx) + 0 * z;
    const es2 = makeElevation(brk);
    const specs: Spec[] = [
      { cls: 'primary', pts: [cx - 150, cz, cx + 150, cz] },
      { cls: 'minor', pts: [cx, cz, cx, cz + 120] },
      { cls: 'minor', pts: [cx + 30, cz, cx + 30, cz - 120] },
    ];
    const rc = buildRoadChunk(chunk(T0.x, T0.y, specs), es2, { terrainCellSize: cell, quality: 'medium' });
    let worst = 0;
    const tracks: number[][] = [
      [cx - 140, cz, cx + 140, cz],
      // straight across the junction onto the branch, and turning from the primary onto it
      [cx, cz - 6, cx, cz + 100],
      [cx - 40, cz, cx - 4, cz, cx, cz + 4, cx, cz + 60],
      [cx + 30, cz + 6, cx + 30, cz - 100],
    ];
    for (const poly of tracks)
      for (const lat of [-1.2, 1.2]) worst = Math.max(worst, trackKink4(rc, poly, lat, brk(poly[0], poly[1])));
    console.log(`grade break: worst 4 m kink ${(worst * 100).toFixed(2)} %/m`);
    expect(worst).toBeLessThan(KINK_BREAK);
    rc.dispose();
  });

  it('ribbons overlapping without a shared node are one surface (or ≥ 2.2 m apart)', () => {
    // a service road running alongside / merging into a secondary road, a footway across it
    const specs: Spec[] = [
      { cls: 'secondary', pts: [cx - 200, cz, cx + 200, cz] },
      { cls: 'service', pts: [cx - 150, cz + 30, cx - 60, cz + 4, cx + 60, cz + 3.5, cx + 150, cz + 30] },
      { cls: 'path', pts: [cx + 20, cz - 40, cx + 25, cz + 40] },
    ];
    const rc = buildRoadChunk(chunk(T0.x, T0.y, specs), es, { terrainCellSize: cell, quality: 'medium' });
    // walk straight across both ribbons and along the overlap: no step anywhere
    for (let x = cx - 50; x <= cx + 50; x += 10)
      expect(trackSteps(rc, [x, cz - 8, x, cz + 10], 0, demH(x, cz))).toBeLessThan(0.06);
    expect(trackSteps(rc, [cx - 100, cz + 2.5, cx + 100, cz + 2.5], 0, demH(cx - 100, cz))).toBeLessThan(0.06);
    // and no other surface hovers 0.3–2.2 m above the carriageway
    const hit = makeGroundHit(), up = makeGroundHit();
    for (let x = cx - 100; x <= cx + 100; x += 2) {
      for (const z of [cz - 2, cz, cz + 2, cz + 4]) {
        if (!rc.sample(x, z, hit, demH(x, z) + 0.4)) continue;
        rc.sample(x, z, up, hit.height + 2.6);
        const gap = up.height - hit.height;
        expect(gap < 0.3 || gap >= 2.2).toBe(true);
      }
    }
    rc.dispose();
  });

  it('with neighbour context, a junction and a bridge near the border come out the same in both chunks', () => {
    const zB = b0.minZ; // border between tile (T0.y) and the one north of it (T0.y − 1)
    const x0 = cx;
    const all: Spec[] = [
      { cls: 'secondary', pts: [x0 - 300, zB - 40, x0 - 20, zB - 15, x0 + 300, zB + 30] },
      { cls: 'minor', pts: [x0 - 20, zB - 15, x0 - 10, zB + 60, x0 - 30, zB + 200] },
      { cls: 'minor', brunnel: 'bridge', pts: [x0 + 80, zB - 70, x0 + 85, zB - 35] },
      { cls: 'minor', pts: [x0 + 85, zB - 35, x0 + 95, zB + 120] },
      { cls: 'minor', pts: [x0 + 70, zB - 200, x0 + 80, zB - 70] },
    ];
    // each tile gets the features clipped to its bounds + a small buffer, as the tile server does
    const clipTo = (tx: number, ty: number): VectorChunk => {
      const b = frame.tileBounds(Z, tx, ty);
      const buf = (b.maxX - b.minX) * 0.0156;
      const specs: Spec[] = [];
      for (const s of all) {
        const pts: number[] = [];
        // densify, keep the points inside the buffered tile (pieces are contiguous here)
        for (let i = 0; i + 3 < s.pts.length; i += 2)
          for (let k = 0; k <= 40; k++) {
            if (k === 0 && i > 0) continue;
            const x = s.pts[i] + ((s.pts[i + 2] - s.pts[i]) * k) / 40, z = s.pts[i + 1] + ((s.pts[i + 3] - s.pts[i + 1]) * k) / 40;
            if (x >= b.minX - buf && x <= b.maxX + buf && z >= b.minZ - buf && z <= b.maxZ + buf) pts.push(x, z);
          }
        if (pts.length >= 4) specs.push({ ...s, pts });
      }
      return chunk(tx, ty, specs);
    };
    const tiles: VectorChunk[] = [];
    for (let dy = -2; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) tiles.push(clipTo(T0.x + dx, T0.y + dy));
    const own = (tx: number, ty: number) => tiles.find((t) => t.tx === tx && t.ty === ty)!;
    const nb = (t: VectorChunk) => tiles.filter((o) => o !== t && Math.abs(o.tx - t.tx) <= 1 && Math.abs(o.ty - t.ty) <= 1);
    const A = buildRoadChunk(own(T0.x, T0.y), es, { terrainCellSize: cell, quality: 'medium', neighbours: nb(own(T0.x, T0.y)) });
    const B = buildRoadChunk(own(T0.x, T0.y - 1), es, { terrainCellSize: cell, quality: 'medium', neighbours: nb(own(T0.x, T0.y - 1)) });
    const hA = makeGroundHit(), hB = makeGroundHit();
    let n = 0, worst = 0;
    for (let x = b0.minX; x < b0.maxX; x += 0.25)
      for (const dz of [-1.5, 0, 1.5]) {
        if (A.sample(x, zB + dz, hA) && B.sample(x, zB + dz, hB)) {
          n++;
          worst = Math.max(worst, Math.abs(hA.height - hB.height));
        }
      }
    expect(n).toBeGreaterThan(10);
    expect(worst).toBeLessThan(0.02);
    A.dispose();
    B.dispose();
  });
});
