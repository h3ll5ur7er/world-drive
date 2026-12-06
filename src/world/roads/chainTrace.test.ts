import { describe, expect, it } from 'vitest';
import { GeoFrame, tileKey } from '../../core/geo';
import type { AreaFeature, RoadClass, RoadFeature, VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
import { buildRoadChunk, type RoadChunk } from './index';
import { traceChainHints, type ChainHints } from './chainTrace';
import type { Edge, RoadNet } from './network';

// Long bridges and tunnels: every chunk a structure passes through must compute the same profile,
// although it only sees ROAD_CONTEXT (100 m) beyond its own tile. The tracer follows the structure
// through further tiles to its real ends.

const frame = new GeoFrame(46.7548, 7.6296);
const Z = 14;
const T0 = frame.tileAt(0, 0, Z);
const b0 = frame.tileBounds(Z, T0.x, T0.y);
const size = b0.maxX - b0.minX;
const cell = size / 256;
const cz = (b0.minZ + b0.maxZ) / 2;

function makeElevation(demH: (x: number, z: number) => number): ElevationSource {
  const es = new ElevationSource(frame);
  const ts = es.tileSize;
  const pxPerMerc = 2 ** Z * ts;
  for (let ty = T0.y - 2; ty <= T0.y + 2; ty++)
    for (let tx = T0.x - 3; tx <= T0.x + 3; tx++) {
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

interface Spec { cls: RoadClass; pts: number[]; brunnel?: 'bridge' | 'tunnel'; layer?: number }

/** the world's features cut into tiles (tile + 1.56 % buffer, as the tile server does) */
function world(all: Spec[], water: number[][] = [], jitter = 0) {
  const tiles = new Map<string, VectorChunk>();
  const get = (tx: number, ty: number): VectorChunk => {
    const k = tx + '/' + ty;
    let t = tiles.get(k);
    if (t) return t;
    const b = frame.tileBounds(Z, tx, ty);
    const buf = (b.maxX - b.minX) * 0.0156;
    const roads: RoadFeature[] = [];
    for (const s of all) {
      const pts: number[] = [];
      for (let i = 0; i + 3 < s.pts.length; i += 2)
        for (let k2 = 0; k2 <= 400; k2++) {
          if (k2 === 0 && i > 0) continue;
          const x = s.pts[i] + ((s.pts[i + 2] - s.pts[i]) * k2) / 400, z = s.pts[i + 1] + ((s.pts[i + 3] - s.pts[i + 1]) * k2) / 400;
          // (jitter: every other tile's geometry slightly off, as independently quantized tiles are)
          const jx = jitter * (((tx % 2) + 2) % 2), jz = jitter * 0.7 * (((ty % 2) + 2) % 2);
          if (x >= b.minX - buf && x <= b.maxX + buf && z >= b.minZ - buf && z <= b.maxZ + buf) pts.push(Math.fround(x + jx), Math.fround(z + jz));
        }
      if (pts.length >= 4)
        roads.push({
          id: roads.length, cls: s.cls, subclass: '', brunnel: s.brunnel ?? 'none', oneway: 0, ramp: false,
          layer: s.layer ?? (s.brunnel === 'bridge' ? 1 : s.brunnel === 'tunnel' ? -1 : 0), surface: 'paved', name: '', points: Float32Array.from(pts),
        });
    }
    const wa: AreaFeature[] = water.map((r, i) => ({ id: i, cls: 'river', subclass: '', polygons: [[Float32Array.from(r)]] }));
    t = { z: Z, tx, ty, bounds: b, roads, buildings: [], landcover: [], landuse: [], water: wa, waterways: [], places: [] };
    tiles.set(k, t);
    return t;
  };
  const loads: string[] = [];
  const load = async (tx: number, ty: number) => {
    loads.push(tx + '/' + ty);
    return Math.abs(ty - T0.y) <= 2 && Math.abs(tx - T0.x) <= 3 ? get(tx, ty) : null;
  };
  const nb = (tx: number, ty: number) => {
    const out: VectorChunk[] = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) out.push(get(tx + dx, ty + dy));
    return out;
  };
  return { get, load, nb, loads };
}

async function build(w: ReturnType<typeof world>, es: ElevationSource, tx: number, hinted = true): Promise<{ rc: RoadChunk; hints: ChainHints | undefined }> {
  const vc = w.get(tx, T0.y);
  const neighbours = w.nb(tx, T0.y);
  const hints = hinted ? await traceChainHints(vc, neighbours, es, w.load) : undefined;
  const rc = buildRoadChunk(vc, es, { terrainCellSize: cell, quality: 'medium', neighbours, chainHints: hints });
  return { rc, hints };
}

/** height of the structure (chain edge) of `rc` nearest to (x, z) */
function chainH(rc: RoadChunk, x: number, z: number): number {
  const net = (rc as any).net as RoadNet;
  let bd = 2, bh = NaN;
  for (const e of net.edges as Edge[]) {
    if (!e.chain || e.hidden) continue;
    for (let i = 0; i + 1 < e.n; i++) {
      const dx = e.x[i + 1] - e.x[i], dz = e.z[i + 1] - e.z[i], L2 = dx * dx + dz * dz;
      if (!L2) continue;
      let t = ((x - e.x[i]) * dx + (z - e.z[i]) * dz) / L2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = Math.hypot(e.x[i] + dx * t - x, e.z[i] + dz * t - z);
      if (d < bd) { bd = d; bh = e.h[i] + (e.h[i + 1] - e.h[i]) * t; }
    }
  }
  return bh;
}

/** the anchors' hint heights at the two ends */
function endH(hints: ChainHints | undefined, x: number, z: number): number {
  const f = hints!.fixed.find((q) => !q.pin && Math.hypot(q.x - x, q.z - z) < 1);
  expect(f, `anchor at ${x.toFixed(0)}`).toBeTruthy();
  return f!.h;
}

describe('long bridges and tunnels across chunks', () => {
  for (const nChunks of [2, 3]) {
    it(`a bridge over a valley spanning ${nChunks} chunks, ends far outside the context: continuous and straight`, async () => {
      // deep valley along z, centred between the ends
      const xL = nChunks === 3 ? b0.minX - 400 : b0.minX - size + 500;
      const xR = nChunks === 3 ? b0.maxX + 400 : b0.minX + 500;
      const xm = (xL + xR) / 2;
      const es = makeElevation((x, z) => 600 + 0.03 * (x - xm) - 80 * Math.exp(-(((x - xm) / 500) ** 2)) + 3 * Math.sin(z / 90));
      const w = world([
        { cls: 'minor', pts: [xL - 300, cz, xL, cz] },
        { cls: 'minor', brunnel: 'bridge', pts: [xL, cz, xR, cz + 30] },
        { cls: 'minor', pts: [xR, cz + 30, xR + 300, cz + 30] },
      ]);
      const txs = nChunks === 3 ? [T0.x - 1, T0.x, T0.x + 1] : [T0.x - 1, T0.x];
      const built = [];
      for (const tx of txs) built.push(await build(w, es, tx));
      const hL = endH(built[0].hints, xL, cz), hR = endH(built[0].hints, xR, cz + 30);
      const L = Math.hypot(xR - xL, 30);
      const lin = (x: number) => hL + ((hR - hL) * (x - xL)) / (xR - xL);
      // straight between the ends in every chunk (inside its own tile)
      let worst = 0;
      built.forEach(({ rc }, i) => {
        const b = frame.tileBounds(Z, txs[i], T0.y);
        for (let x = Math.max(b.minX, xL + 5); x <= Math.min(b.maxX, xR - 5); x += 10) {
          const h = chainH(rc, x, cz + (30 * (x - xL)) / (xR - xL));
          expect(h === h).toBe(true);
          worst = Math.max(worst, Math.abs(h - lin(x)));
        }
      });
      expect(worst, `deviation from the straight deck (L ${L.toFixed(0)} m)`).toBeLessThan(0.1);
      // continuous at the chunk borders
      for (let i = 0; i + 1 < built.length; i++) {
        const xb = frame.tileBounds(Z, txs[i], T0.y).maxX;
        for (const dx of [-20, 0, 20]) {
          const x = xb + dx, z = cz + (30 * (x - xL)) / (xR - xL);
          expect(Math.abs(chainH(built[i].rc, x, z) - chainH(built[i + 1].rc, x, z))).toBeLessThan(0.02);
        }
      }
      // without the tracer, the deck sags into the valley (the defect this guards against)
      const plain = await build(w, es, txs[1], false);
      const xb = frame.tileBounds(Z, txs[0], T0.y).maxX;
      expect(Math.abs(chainH(plain.rc, xb, cz + (30 * (xb - xL)) / (xR - xL)) - lin(xb))).toBeGreaterThan(1);
      for (const { rc } of built) rc.dispose();
      plain.rc.dispose();
    });
  }

  it('a footway bridge ending next to the middle of a long road bridge does not pull the road deck (no join to a mere vertex)', async () => {
    const xL = b0.minX - size + 500, xR = b0.minX + 500, xm = (xL + xR) / 2;
    const es = makeElevation((x) => 600 + 0.03 * (x - xm) - 80 * Math.exp(-(((x - xm) / 500) ** 2)));
    const zm = cz + 15; // the road bridge's z at xm
    const w = world([
      { cls: 'minor', pts: [xL - 300, cz, xL, cz] },
      { cls: 'minor', brunnel: 'bridge', pts: [xL, cz, xR, cz + 30] },
      { cls: 'minor', pts: [xR, cz + 30, xR + 300, cz + 30] },
      { cls: 'path', pts: [xm - 400, zm + 300, xm - 60, zm + 80] },
      { cls: 'path', brunnel: 'bridge', pts: [xm - 60, zm + 80, xm + 3, zm + 4] },
    ]);
    const txs = [T0.x - 1, T0.x];
    const built = [];
    for (const tx of txs) built.push(await build(w, es, tx));
    const hL = endH(built[0].hints, xL, cz), hR = endH(built[0].hints, xR, cz + 30);
    const lin = (x: number) => hL + ((hR - hL) * (x - xL)) / (xR - xL);
    const xb = frame.tileBounds(Z, txs[0], T0.y).maxX;
    for (const dx of [-300, -20, 0, 20, 300]) {
      const x = xb + dx, z = cz + (30 * (x - xL)) / (xR - xL);
      built.forEach(({ rc }, i) => {
        const b = frame.tileBounds(Z, txs[i], T0.y);
        if (x >= b.minX - 30 && x <= b.maxX + 30) expect(Math.abs(chainH(rc, x, z) - lin(x)), `chunk ${i} at ${dx}`).toBeLessThan(0.1);
      });
    }
    for (const { rc } of built) rc.dispose();
  });

  it('a tunnel through a mountain spanning 3 chunks: continuous, straight, below ground', async () => {
    const xL = b0.minX - 500, xR = b0.maxX + 450;
    const xm = (xL + xR) / 2;
    const es = makeElevation((x) => 600 + 500 * Math.exp(-(((x - xm) / 900) ** 2)) - 0.01 * x);
    const w = world([
      { cls: 'primary', pts: [xL - 300, cz, xL, cz] },
      { cls: 'primary', brunnel: 'tunnel', pts: [xL, cz, xm, cz - 60, xR, cz] },
      { cls: 'primary', pts: [xR, cz, xR + 300, cz] },
    ]);
    const txs = [T0.x - 1, T0.x, T0.x + 1];
    const built = [];
    for (const tx of txs) built.push(await build(w, es, tx));
    const hL = endH(built[1].hints, xL, cz), hR = endH(built[1].hints, xR, cz);
    expect(Math.abs(hL - (600 + 500 * Math.exp(-(((xL - xm) / 900) ** 2)) - 0.01 * xL))).toBeLessThan(3);
    // arc length along the polyline
    const L1 = Math.hypot(xm - xL, 60), L2 = Math.hypot(xR - xm, 60);
    const at = (x: number): [number, number, number] => {
      const s = x < xm ? ((x - xL) / (xm - xL)) * L1 : L1 + ((x - xm) / (xR - xm)) * L2;
      const z = x < xm ? cz - (60 * (x - xL)) / (xm - xL) : cz - 60 + (60 * (x - xm)) / (xR - xm);
      return [z, s, hL + ((hR - hL) * s) / (L1 + L2)];
    };
    let worst = 0;
    built.forEach(({ rc }, i) => {
      const b = frame.tileBounds(Z, txs[i], T0.y);
      for (let x = Math.max(b.minX, xL + 30); x <= Math.min(b.maxX, xR - 30); x += 15) {
        const [z, , hl] = at(x);
        const h = chainH(rc, x, z);
        worst = Math.max(worst, Math.abs(h - hl));
        expect(h).toBeLessThan(es.sampleRaw(x, z) - 4.9);
      }
    });
    expect(worst).toBeLessThan(0.1);
    for (let i = 0; i + 1 < built.length; i++) {
      const xb = frame.tileBounds(Z, txs[i], T0.y).maxX;
      for (const dx of [-20, 0, 20]) {
        const [z] = at(xb + dx);
        expect(Math.abs(chainH(built[i].rc, xb + dx, z) - chainH(built[i + 1].rc, xb + dx, z))).toBeLessThan(0.02);
      }
    }
    // the tracer loaded no tile beyond the 3×3 around each chunk that it did not need
    expect(w.loads.every((k) => Math.abs(Number(k.split('/')[1]) - T0.y) <= 1)).toBe(true);
    for (const { rc } of built) rc.dispose();
  });

  it('a tunnel under a dip in the terrain and under water keeps its cover; a long bridge over water gets clearance', async () => {
    // flat land at 5 m with a 400 m wide river (DEM 0) in the middle of the tile
    const xc = (b0.minX + b0.maxX) / 2;
    const es = makeElevation((x) => (Math.abs(x - xc) < 200 ? 0 : 5));
    const river = [xc - 200, b0.minZ - 50, xc + 200, b0.minZ - 50, xc + 200, b0.maxZ + 50, xc - 200, b0.maxZ + 50];
    const zt = cz - 300, zb = cz + 300;
    const w = world(
      [
        { cls: 'primary', pts: [xc - 900, zt, xc - 500, zt] },
        { cls: 'primary', brunnel: 'tunnel', pts: [xc - 500, zt, xc + 500, zt] },
        { cls: 'primary', pts: [xc + 500, zt, xc + 900, zt] },
        { cls: 'primary', pts: [xc - 900, zb, xc - 300, zb] },
        { cls: 'primary', brunnel: 'bridge', pts: [xc - 300, zb, xc + 300, zb] },
        { cls: 'primary', pts: [xc + 300, zb, xc + 900, zb] },
      ],
      [river],
    );
    const { rc, hints } = await build(w, es, T0.x);
    expect(hints!.fixed.some((f) => f.pin)).toBe(true);
    // tunnel: under the river floor ≤ water − bed − tube; on land ≥ tube + cover below ground away from the portals
    expect(chainH(rc, xc, zt)).toBeLessThan(0 - 8 - 4.9 + 0.1);
    expect(chainH(rc, xc - 250, zt)).toBeLessThan(5 - 4.9 - 1.5 + 0.1);
    // under water no trench is cut into the bed and no lid raised above the water
    expect(rc.deform(xc + 2, zt + 1, -1)).toBeCloseTo(-1, 3);
    expect(Number.isNaN(rc.lidHeight!(xc + 2, zt + 1))).toBe(true);
    // portals untouched
    expect(Math.abs(chainH(rc, xc - 499, zt) - 5)).toBeLessThan(1);
    // grade limited
    let g = 0;
    for (let x = xc - 495; x < xc + 495; x += 5) g = Math.max(g, Math.abs(chainH(rc, x + 5, zt) - chainH(rc, x, zt)) / 5);
    expect(g).toBeLessThan(0.085);
    // bridge: 400 m over water → clearance 1.5 + 400²/8000 = 21.5 m, limited by ≤ 5 % from the abutments (5 + 0.05·300 = 20)
    expect(chainH(rc, xc, zb)).toBeGreaterThan(19.5);
    g = 0;
    for (let x = xc - 295; x < xc + 295; x += 5) g = Math.max(g, Math.abs(chainH(rc, x + 5, zb) - chainH(rc, x, zb)) / 5);
    expect(g).toBeLessThan(0.055);
    rc.dispose();
  });

  it('a short bridge over a narrow river is left alone', async () => {
    const xc = (b0.minX + b0.maxX) / 2;
    const es = makeElevation((x) => (Math.abs(x - xc) < 10 ? 395 : 400));
    const river = [xc - 10, b0.minZ - 50, xc + 10, b0.minZ - 50, xc + 10, b0.maxZ + 50, xc - 10, b0.maxZ + 50];
    const w = world(
      [
        { cls: 'minor', pts: [xc - 300, cz, xc - 20, cz] },
        { cls: 'minor', brunnel: 'bridge', pts: [xc - 20, cz, xc + 20, cz] },
        { cls: 'minor', pts: [xc + 20, cz, xc + 300, cz] },
      ],
      [river],
    );
    const { rc, hints } = await build(w, es, T0.x);
    expect(hints!.fixed.some((f) => f.pin)).toBe(false);
    expect(Math.abs(chainH(rc, xc, cz) - 400)).toBeLessThan(0.5);
    rc.dispose();
  });

  it('a tunnel made of two ways whose ends do not quite meet is one floor', async () => {
    const es = makeElevation((x) => 600 + 300 * Math.exp(-(((x - (b0.minX + b0.maxX) / 2) / 400) ** 2)));
    const x0 = b0.minX + 300, x1 = b0.maxX - 300, xj = (x0 + x1) / 2;
    const w = world([
      { cls: 'primary', pts: [x0 - 200, cz, x0, cz] },
      { cls: 'primary', brunnel: 'tunnel', pts: [x0, cz, xj, cz] },
      { cls: 'primary', brunnel: 'tunnel', pts: [xj + 1.2, cz + 0.4, x1, cz] },
      { cls: 'primary', pts: [x1, cz, x1 + 200, cz] },
    ]);
    for (const hinted of [false, true]) {
      const { rc } = await build(w, es, T0.x, hinted);
      expect(Math.abs(chainH(rc, xj - 0.5, cz) - chainH(rc, xj + 1.7, cz + 0.4))).toBeLessThan(0.1);
      rc.dispose();
    }
  });

  it('a footway bridge right beside a road bridge shares its deck', async () => {
    const xc = (b0.minX + b0.maxX) / 2;
    // valley along x, steep cross-slope along z (the footway's own ends lie higher)
    const es = makeElevation((x, z) => 500 + 0.4 * (z - cz) - 30 * Math.exp(-(((x - xc) / 120) ** 2)));
    const zf = cz + 5.5;
    const w = world([
      { cls: 'minor', pts: [xc - 500, cz, xc - 200, cz] },
      { cls: 'minor', brunnel: 'bridge', pts: [xc - 200, cz, xc + 200, cz] },
      { cls: 'minor', pts: [xc + 200, cz, xc + 500, cz] },
      { cls: 'path', pts: [xc - 500, zf, xc - 200, zf] },
      { cls: 'path', brunnel: 'bridge', pts: [xc - 200, zf, xc + 200, zf] },
      { cls: 'path', pts: [xc + 200, zf, xc + 500, zf] },
    ]);
    const { rc } = await build(w, es, T0.x);
    expect(Math.abs(chainH(rc, xc, zf) - chainH(rc, xc, cz))).toBeLessThan(0.05);
    expect(Math.abs(chainH(rc, xc - 120, zf) - chainH(rc, xc - 120, cz))).toBeLessThan(0.05);
    rc.dispose();
  });

  it('roads cut at a tile border with slightly different geometry in the two tiles are welded (no dangling ends)', async () => {
    const es = makeElevation((x, z) => 500 + 0.02 * x + 3 * Math.sin(z / 50));
    const xb = b0.minX;
    const w = world(
      [
        { cls: 'primary', pts: [xb - 400, cz, xb - 100, cz + 10] },
        { cls: 'primary', brunnel: 'bridge', pts: [xb - 100, cz + 10, xb + 100, cz + 20] },
        { cls: 'primary', pts: [xb + 100, cz + 20, xb + 400, cz + 20] },
        { cls: 'minor', pts: [xb - 300, cz - 200, xb + 300, cz - 150] },
      ],
      [],
      0.35,
    );
    const A = await build(w, es, T0.x - 1), B = await build(w, es, T0.x);
    for (const { rc } of [A, B]) {
      const net = (rc as any).net as RoadNet;
      const dangling = net.nodes.filter((nd) => !nd.clip && nd.ends.length === 1 && Math.abs(nd.x - xb) < 2);
      expect(dangling.length).toBe(0);
    }
    const zAt = cz + 15;
    expect(Math.abs(chainH(A.rc, xb, zAt) - chainH(B.rc, xb, zAt))).toBeLessThan(0.05);
    A.rc.dispose();
    B.rc.dispose();
  });

  it('a viaduct running along a narrow river gets the clearance of the river width, not of its length', async () => {
    const xc = (b0.minX + b0.maxX) / 2;
    // a 40 m wide river along x at 400 m, banks at 402 m; the viaduct follows the river 600 m
    const es = makeElevation((x, z) => (Math.abs(z - cz) < 20 ? 400 : 402));
    const river = [b0.minX - 50, cz - 20, b0.maxX + 50, cz - 20, b0.maxX + 50, cz + 20, b0.minX - 50, cz + 20];
    const w = world(
      [
        { cls: 'primary', pts: [xc - 700, cz + 60, xc - 300, cz + 5] },
        { cls: 'primary', brunnel: 'bridge', pts: [xc - 300, cz + 5, xc + 300, cz + 5] },
        { cls: 'primary', pts: [xc + 300, cz + 5, xc + 700, cz + 60] },
      ],
      [river],
    );
    const { rc } = await build(w, es, T0.x);
    const h = chainH(rc, xc, cz + 5);
    expect(h).toBeGreaterThan(400 + 1.5);
    expect(h).toBeLessThan(400 + 4);
    rc.dispose();
  });
  it('a road crossing a tunnel right at its portal (thin cover) stands on a lid, not over the open cutting', async () => {
    const xc = (b0.minX + b0.maxX) / 2;
    const x0 = xc - 300, x1 = xc + 300;
    // a hill between the portals: a 4.2 m step up right after each portal, a gentle stretch, then 25 % up to a top 40 m up
    const f = (d: number) => (d < 0 ? 0 : d < 8 ? (4.2 * d) / 8 : d < 40 ? 4.2 + 0.01 * (d - 8) : Math.min(40, 4.52 + 0.25 * (d - 40)));
    const es = makeElevation((x) => 500 + Math.min(f(x - x0), f(x1 - x)));
    const xr = x0 + 14.3; // ground ≈ 504.3: less than tube + LID_MIN_COVER above the floor (≈ 498.9)
    const w = world([
      { cls: 'primary', pts: [x0 - 300, cz, x0, cz] },
      { cls: 'primary', brunnel: 'tunnel', pts: [x0, cz, x1, cz] },
      { cls: 'primary', pts: [x1, cz, x1 + 300, cz] },
      { cls: 'minor', pts: [xr, cz - 200, xr, cz + 200] },
    ]);
    const { rc } = await build(w, es, T0.x);
    const floor = chainH(rc, xr, cz);
    expect(floor).toBeLessThan(500.5);
    expect(rc.lidHeight!(xr, cz)).toBeGreaterThan(floor + 4.9);
    rc.dispose();
  });
  it('a deck bent by deck sharing / stacking carries the ramp that joins it (no step at the junction)', async () => {
    const xc = (b0.minX + b0.maxX) / 2;
    const es = makeElevation(() => 400);
    const w = world([
      // lower viaduct along x (layer 1) and the upper one right on top of it (layer 2)
      { cls: 'primary', pts: [xc - 700, cz, xc - 400, cz] },
      { cls: 'primary', brunnel: 'bridge', pts: [xc - 400, cz, xc + 400, cz] },
      { cls: 'primary', pts: [xc + 400, cz, xc + 700, cz] },
      { cls: 'motorway', pts: [xc - 700, cz + 0.5, xc - 380, cz + 0.5] },
      { cls: 'motorway', brunnel: 'bridge', layer: 2, pts: [xc - 380, cz + 0.5, xc + 20.3, cz + 0.5, xc + 380, cz + 0.5] },
      { cls: 'motorway', pts: [xc + 380, cz + 0.5, xc + 700, cz + 0.5] },
      // a ramp leaving the upper deck at xc + 20.3 down to the ground to the south
      { cls: 'motorway', brunnel: 'bridge', layer: 2, pts: [xc + 20.3, cz + 0.5, xc + 20.3, cz + 200] },
      { cls: 'motorway', pts: [xc + 20.3, cz + 200, xc + 20.3, cz + 400] },
    ]);
    const { rc } = await build(w, es, T0.x);
    const net = (rc as any).net as RoadNet;
    // the junction node: every structure edge ending there has the same height
    const nd = net.nodes.findIndex((n) => Math.hypot(n.x - (xc + 20.3), n.z - (cz + 0.5)) < 0.5);
    expect(nd).toBeGreaterThanOrEqual(0);
    // a deck bend on the through edges only (as stackDecks / shareDecks make), then the node pass
    const chainEdges = net.edges.filter((e) => e.chain && !e.hidden);
    const before = new Map(chainEdges.map((e) => [e, Float64Array.from(e.h)]));
    const ramp = net.nodes[nd].ends.map((r) => net.edges[r >> 1]).find((e) => Math.abs(e.x[e.n - 1] - e.x[0]) < 1)!;
    for (const r of net.nodes[nd].ends) {
      const e = net.edges[r >> 1];
      if (e !== ramp) for (let i = 0; i < e.n; i++) e.h[i] += 3;
    }
    (net as any).nodeConsistent(chainEdges, before, new Map());
    const hs = net.nodes[nd].ends.map((r) => { const e = net.edges[r >> 1]; return r & 1 ? e.h[e.n - 1] : e.h[0]; });
    expect(hs.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...hs) - Math.min(...hs)).toBeLessThan(0.01);
    // the ramp rose with the deck at the junction and is back on its own profile 100 m on
    expect(ramp.h[0] - before.get(ramp)![0]).toBeGreaterThan(2.9);
    expect(Math.abs(ramp.h[ramp.n - 1] - before.get(ramp)![ramp.n - 1])).toBeLessThan(0.01);
    rc.dispose();
  });
});
