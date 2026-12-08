import { describe, expect, it } from 'vitest';
import { GeoFrame, tileKey } from '../../core/geo';
import { makeGroundHit, type RoadFeature, type VectorChunk } from '../../core/types';
import { ElevationSource } from '../../data/elevation';
// real roads around the Salisbury Road Underpass, Kowloon (Hong Kong): a shallow underpass with slip
// roads and at-grade lanes right beside it, footbridges, service tunnels — on synthetic, gently rolling ground
import fixture from './fixtures/hongkong-salisbury.json';
import { buildRoadChunk } from './index';

const fx = fixture as unknown as {
  lat: number; lon: number; z: number; tx: number; ty: number; bounds: VectorChunk['bounds']; box: number[];
  roads: [RoadFeature['cls'], string, RoadFeature['brunnel'], -1 | 0 | 1, number, number, RoadFeature['surface'], string, number[]][];
};
const frame = new GeoFrame(fx.lat, fx.lon);
const demH = (x: number, z: number) => 6 + 0.004 * x + 0.003 * z + 1.2 * Math.sin(x / 83) * Math.cos(z / 71);
const es = new ElevationSource(frame);
{
  const ts = es.tileSize, pxPerMerc = 2 ** fx.z * ts;
  for (let ty = fx.ty - 1; ty <= fx.ty + 1; ty++)
    for (let tx = fx.tx - 1; tx <= fx.tx + 1; tx++) {
      const data = new Float32Array(ts * ts);
      for (let j = 0; j < ts; j++)
        for (let i = 0; i < ts; i++)
          data[j * ts + i] = demH(frame.mercToX((tx * ts + i + 0.5) / pxPerMerc), frame.mercToZ((ty * ts + j + 0.5) / pxPerMerc));
      (es as any).tiles.set(tileKey(fx.z, tx, ty), { z: fx.z, x: tx, y: ty, size: ts, data, min: 0, max: 0 });
    }
}
const vc: VectorChunk = {
  z: fx.z, tx: fx.tx, ty: fx.ty, bounds: fx.bounds,
  roads: fx.roads.map(([cls, subclass, brunnel, oneway, ramp, layer, surface, name, pts], id) => ({
    id, cls, subclass, brunnel, oneway, ramp: ramp === 1, layer, surface, name, points: Float32Array.from(pts),
  })),
  buildings: [], landcover: [], landuse: [], water: [], waterways: [], places: [],
};

describe('road barriers', () => {
  it('never stand across a lane (underpass tube walls, portal walls, parapets, railings, guard rails)', () => {
    const rc = buildRoadChunk(vc, es, { terrainCellSize: (fx.bounds.maxX - fx.bounds.minX) / 256, quality: 'medium', leftHandTraffic: true });
    const barriers = rc.barriers!;
    expect(barriers.length).toBeGreaterThan(50); // the structures do have walls, parapets, railings …
    // … but none across a wheel track of any car road, in the height range of a car on that road
    const crossed = (ax: number, az: number, bx: number, bz: number, y: number) => {
      for (const p of barriers) {
        if (p.y0 > y + 1.2 || p.y1 < y + 0.4) continue;
        const r = p.ring, n = r.length / 2;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n, x0 = r[i * 2], z0 = r[i * 2 + 1], x1 = r[j * 2], z1 = r[j * 2 + 1];
          const d1x = bx - ax, d1z = bz - az, d2x = x1 - x0, d2z = z1 - z0;
          const den = d1x * d2z - d1z * d2x;
          if (Math.abs(den) < 1e-12) continue;
          const t = ((x0 - ax) * d2z - (z0 - az) * d2x) / den, u = ((x0 - ax) * d1z - (z0 - az) * d1x) / den;
          if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return p;
        }
      }
      return null;
    };
    const net = (rc as any).net, hit = makeGroundHit();
    const [bx0, bx1, bz0, bz1] = fx.box;
    let hits = 0, n = 0;
    const where: string[] = [];
    for (const e of net.edges) {
      if (e.hidden || e.style.kind !== 'road' || !e.style.drivable) continue;
      for (const lat of [-1.2, 1.2]) {
        let px = NaN, pz = NaN;
        for (let i = 0; i + 1 < e.n; i++) {
          const L = e.s[i + 1] - e.s[i];
          if (L < 1e-6) continue;
          const ux = (e.x[i + 1] - e.x[i]) / L, uz = (e.z[i + 1] - e.z[i]) / L;
          for (let d = 0; d < L; d += 0.5) {
            const x = e.x[i] + ux * d - uz * lat, z = e.z[i] + uz * d + ux * lat;
            const h = e.h[i] + ((e.h[i + 1] - e.h[i]) * d) / L;
            const inBox = x > bx0 && x < bx1 && z > bz0 && z < bz1;
            if (!inBox || !rc.sample(x, z, hit, h + 0.4) || Math.abs(hit.height - h) > 0.6) { px = NaN; continue; }
            const p = px === px && Math.hypot(x - px, z - pz) < 1.5 ? crossed(px, pz, x, z, hit.height) : null;
            if (p) {
              hits++;
              const o = p.edge !== undefined && p.edge >= 0 ? net.edges[p.edge] : null;
              if (where.length < 8) where.push(`${p.kind} of ${o ? `${o.style.key} ${o.chain ?? ''}` : '?'} (y ${p.y0.toFixed(1)}…${p.y1.toFixed(1)}) across ${e.style.key} ${e.chain ?? ''} "${e.name}" at ${x.toFixed(0)},${z.toFixed(0)} y ${hit.height.toFixed(1)}`);
            }
            px = x; pz = z;
            n++;
          }
        }
      }
    }
    expect(n).toBeGreaterThan(5000);
    expect(where).toEqual([]);
    expect(hits).toBe(0);
    rc.dispose();
  });
});
