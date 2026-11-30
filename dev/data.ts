// Data-layer smoke test: draws a top-down map of one chunk (hillshade + OSM features).
import { DEFAULT_START } from '../src/core/config';
import { CHUNK_ZOOM, GeoFrame } from '../src/core/geo';
import { ElevationSource } from '../src/data/elevation';
import { VectorTileSource } from '../src/data/vectorTiles';

const log = (s: string) => ((document.getElementById('log')!.textContent += s + '\n'), console.log(s));

async function main() {
  const frame = new GeoFrame(DEFAULT_START.lat, DEFAULT_START.lon);
  const elev = new ElevationSource(frame);
  const vec = new VectorTileSource(frame);
  const t = frame.tileAt(0, 0, CHUNK_ZOOM);
  const b = frame.tileBounds(CHUNK_ZOOM, t.x, t.y);
  log(`tile ${t.z}/${t.x}/${t.y} size ${(b.maxX - b.minX).toFixed(1)} m, DEM px ${elev.pixelSize.toFixed(2)} m`);
  const t0 = performance.now();
  const [, vc] = await Promise.all([elev.ensureArea(b.minX - 50, b.minZ - 50, b.maxX + 50, b.maxZ + 50), vec.load(t.x, t.y)]);
  log(`loaded in ${(performance.now() - t0).toFixed(0)} ms`);
  if (!vc) throw new Error('no vector chunk');
  log(`roads ${vc.roads.length} buildings ${vc.buildings.length} landcover ${vc.landcover.length} landuse ${vc.landuse.length} water ${vc.water.length} places ${vc.places.map((p) => p.name).join(',')}`);
  log(`origin height raw ${elev.sampleRaw(0, 0).toFixed(2)} smooth ${elev.sampleSmooth(0, 0).toFixed(2)}`);

  const cv = document.getElementById('c') as HTMLCanvasElement;
  const ctx = cv.getContext('2d')!;
  const N = cv.width;
  const img = ctx.createImageData(N, N);
  const s = (b.maxX - b.minX) / N;
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      const x = b.minX + (i + 0.5) * s, z = b.minZ + (j + 0.5) * s;
      const h = elev.sampleRaw(x, z);
      const dx = (elev.sampleRaw(x + 2, z) - elev.sampleRaw(x - 2, z)) / 4;
      const dz = (elev.sampleRaw(x, z + 2) - elev.sampleRaw(x, z - 2)) / 4;
      const shade = Math.max(0, Math.min(1, 0.6 - dx * 0.8 - dz * 0.8));
      const p = (j * N + i) * 4;
      const e = Math.max(0, Math.min(1, (h - 540) / 200));
      img.data[p] = shade * (120 + e * 100); img.data[p + 1] = shade * (150 + e * 60); img.data[p + 2] = shade * 110; img.data[p + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
  const X = (x: number) => (x - b.minX) / s, Z = (z: number) => (z - b.minZ) / s;
  const poly = (rings: Float32Array[]) => { ctx.beginPath(); for (const r of rings) { for (let i = 0; i < r.length; i += 2) i ? ctx.lineTo(X(r[i]), Z(r[i + 1])) : ctx.moveTo(X(r[i]), Z(r[i + 1])); ctx.closePath(); } };
  ctx.globalAlpha = 0.5;
  for (const a of vc.landcover) { ctx.fillStyle = a.cls === 'wood' ? '#1c5c1c' : '#7fbf5f'; for (const pg of a.polygons) { poly(pg); ctx.fill('evenodd'); } }
  ctx.globalAlpha = 0.8;
  for (const a of vc.water) { ctx.fillStyle = '#3070d0'; for (const pg of a.polygons) { poly(pg); ctx.fill('evenodd'); } }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#d8c8b0';
  for (const bd of vc.buildings) { poly(bd.rings); ctx.fill('evenodd'); }
  const widths: Record<string, number> = { motorway: 4, trunk: 3.5, primary: 3, secondary: 2.5, tertiary: 2, minor: 1.5, service: 1, track: 0.7, path: 0.4, rail: 0.8 };
  for (const r of vc.roads) {
    ctx.strokeStyle = r.cls === 'rail' ? '#402020' : r.cls === 'path' ? '#a08060' : r.brunnel === 'bridge' ? '#ff4040' : r.brunnel === 'tunnel' ? '#40ffff' : '#ffffff';
    ctx.lineWidth = widths[r.cls] ?? 0.5;
    ctx.beginPath();
    for (let i = 0; i < r.points.length; i += 2) i ? ctx.lineTo(X(r.points[i]), Z(r.points[i + 1])) : ctx.moveTo(X(r.points[i]), Z(r.points[i + 1]));
    ctx.stroke();
  }
  ctx.fillStyle = '#ff0'; ctx.fillRect(X(0) - 3, Z(0) - 3, 6, 6);
  const cls: Record<string, number> = {};
  for (const r of vc.roads) cls[r.cls + (r.brunnel !== 'none' ? ':' + r.brunnel : '')] = (cls[r.cls + (r.brunnel !== 'none' ? ':' + r.brunnel : '')] ?? 0) + 1;
  log(JSON.stringify(cls));
  log(`named roads: ${[...new Set(vc.roads.map((r) => r.name).filter(Boolean))].slice(0, 12).join(', ')}`);
  (window as any).__ready = true;
}
main().catch((e) => { log('ERROR ' + e.stack); (window as any).__ready = true; });
