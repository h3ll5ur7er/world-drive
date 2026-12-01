// Airport surfaces harness: real DEM + vector tiles around a dataset airport, stand-in terrain
// deformed by the airport module, fixed camera views and numeric checks.
//   ?iata=BRN|ZRH|…  &view=top|approach|eye|apron|taxi  &q=low|medium|high  &night=1
//   &cam=x,y,z&look=x,y,z (override)
import * as THREE from 'three';
import { CHUNK_ZOOM, GeoFrame } from '../src/core/geo';
import { makeGroundHit, type Quality, type VectorChunk } from '../src/core/types';
import { ElevationSource } from '../src/data/elevation';
import { VectorTileSource } from '../src/data/vectorTiles';
import { findAirport } from '../src/flight/airports';
import { airportLayout, buildAirportChunk, refineStand, type AirportChunk } from '../src/world/airport';
import { rectCorners, runwayGeo } from '../src/world/airport/runways';

const P = new URLSearchParams(location.search);
const logEl = document.getElementById('log')!;
const log = (s: string) => ((logEl.textContent += s + '\n'), console.log(s));
const TERRAIN_RES: Record<Quality, number> = { low: 128, medium: 256, high: 384 };

async function main() {
  const ap = findAirport(P.get('iata') ?? 'BRN');
  if (!ap) throw new Error('unknown airport');
  const frame = new GeoFrame(ap.lat, ap.lon);
  const elev = new ElevationSource(frame);
  const vec = new VectorTileSource(frame);
  const quality = (P.get('q') as Quality) ?? 'medium';
  const layout = airportLayout(ap, frame)!;
  const main = runwayGeo(ap, ap.runways.indexOf(ap.runways.reduce((a, b) => (b.length > a.length ? b : a))), frame);

  // tiles touched by any runway (+ one ring for context when asked)
  const keys = new Set<string>();
  for (let i = 0; i < ap.runways.length; i++) {
    const c = rectCorners(runwayGeo(ap, i, frame), 60);
    const xs = [c[0], c[2], c[4], c[6]], zs = [c[1], c[3], c[5], c[7]];
    const a = frame.tileAt(Math.min(...xs), Math.min(...zs), CHUNK_ZOOM), b = frame.tileAt(Math.max(...xs), Math.max(...zs), CHUNK_ZOOM);
    const ring = P.get('ring') === '0' ? 0 : 1;
    for (let ty = a.y - ring; ty <= b.y + ring; ty++) for (let tx = a.x - ring; tx <= b.x + ring; tx++) keys.add(`${tx},${ty}`);
  }
  const tiles = [...keys].map((k) => k.split(',').map(Number) as [number, number]);
  log(`${ap.iata} ${ap.name}: ${ap.runways.length} runways, ${tiles.length} chunks: ${[...keys].join(' ')}`);
  const tileSize = frame.tileSize(CHUNK_ZOOM);
  const cell = tileSize / TERRAIN_RES[quality];
  await Promise.all(tiles.map(([tx, ty]) => {
    const b = frame.tileBounds(CHUNK_ZOOM, tx, ty);
    const m = tileSize * 0.9;
    return elev.ensureArea(b.minX - m, b.minZ - m, b.maxX + m, b.maxZ + m);
  }));
  const vcs = (await Promise.all(tiles.map(([tx, ty]) => vec.load(tx, ty)))) as VectorChunk[];

  const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  document.body.appendChild(renderer.domElement);
  const night = !!P.get('night');
  const scene = new THREE.Scene();
  const sky = night ? 0x0a1020 : 0x9fc4e8;
  scene.background = new THREE.Color(sky);
  scene.fog = new THREE.Fog(sky, 600, 9000);
  scene.add(new THREE.HemisphereLight(0xcfe6ff, 0x5a5040, night ? 0.08 : 1.1));
  const sun = new THREE.DirectionalLight(0xfff2dd, night ? 0.05 : 2.4);
  sun.position.set(-300, 500, 250);
  scene.add(sun);

  const chunks: { vc: VectorChunk; ac: AirportChunk | null }[] = [];
  const terrMat = new THREE.MeshStandardMaterial({ color: P.get('red') ? 0xff0000 : 0x5f7d3a, roughness: 1 });
  for (const vc of vcs) {
    const times: number[] = [];
    let ac: AirportChunk | null = null;
    for (let k = 0; k < Number(P.get('builds') ?? 2); k++) {
      ac?.dispose();
      const t0 = performance.now();
      ac = buildAirportChunk(vc, elev, frame, { terrainCellSize: cell, quality });
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const ae = vc.aeroways ?? [];
    const cls: Record<string, number> = {};
    for (const a of ae) cls[a.cls] = (cls[a.cls] ?? 0) + 1;
    for (const l of vc.aerowayLines ?? []) cls['line:' + l.cls] = (cls['line:' + l.cls] ?? 0) + 1;
    log(`chunk ${vc.tx}/${vc.ty}: osm ${JSON.stringify(cls)}; build min ${times[0].toFixed(1)} ms / max ${times[times.length - 1].toFixed(1)}; ${JSON.stringify(ac?.stats ? Object.fromEntries(Object.entries(ac.stats).map(([k, v]) => [k, Math.round(v * 10) / 10])) : null)}`);
    if (ac) {
      const kinds: Record<number, number> = {};
      ac.group.traverse((o: any) => { const a = o.geometry?.attributes?.aPave; if (a) for (let i = 0; i < a.count; i++) kinds[a.getX(i)] = (kinds[a.getX(i)] ?? 0) + 1; });
      log('  vertices per kind ' + JSON.stringify(kinds));
      scene.add(ac.group);
      ac.setNight?.(night);
    }
    chunks.push({ vc, ac });
    // stand-in terrain on the game's lattice, deformed by the airport module
    const b = vc.bounds;
    const N = TERRAIN_RES[quality];
    const V = N + 1;
    const pos = new Float32Array(V * V * 3);
    for (let j = 0; j < V; j++)
      for (let i = 0; i < V; i++) {
        const x = b.minX + i * cell, z = b.minZ + j * cell;
        let h = elev.sampleRaw(x, z);
        if (ac) h = ac.deform(x, z, h) - Number(P.get('extra') ?? 0);
        pos.set([x, h, z], (j * V + i) * 3);
      }
    if (ac) {
      const hh = makeGroundHit();
      let bad = 0, worst = 0, wx = 0, wz = 0, under = 0;
      for (let j = 0; j < V; j++)
        for (let i = 0; i < V; i++) {
          const x = pos[(j * V + i) * 3], y = pos[(j * V + i) * 3 + 1], z = pos[(j * V + i) * 3 + 2];
          if (!ac.sample(x, z, hh)) continue;
          under++;
          const d = y - hh.height;
          if (d > -0.025) { bad++; if (d > worst) { worst = d; wx = x; wz = z; } }
        }
      log(`  lattice: ${under} vertices under pavement, ${bad} not ≥2.5 cm below (worst ${(worst * 100).toFixed(1)} cm at ${wx.toFixed(1)},${wz.toFixed(1)})`);
    }
    const idx: number[] = [];
    for (let j = 0; j < N; j++)
      for (let i = 0; i < N; i++) {
        const a = j * V + i, bb = a + 1, c = a + V, d = c + 1;
        idx.push(a, d, bb, a, c, d);
      }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, terrMat);
    m.receiveShadow = true;
    if (!P.get('noterrain')) scene.add(m);
  }

  // ── checks: random points inside OSM aprons are pavement, and the terrain there is flush ──
  {
    const { pointInRings } = await import('../src/world/airport/geom');
    let n = 0, miss = 0, bad = 0, seed = 7;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    const h2 = makeGroundHit();
    const ex: string[] = [];
    for (const { vc, ac } of chunks) {
      if (!ac) continue;
      const b = vc.bounds;
      for (const a of vc.aeroways ?? []) {
        if (a.cls !== 'apron') continue;
        for (const rings of a.polygons) {
          for (let k = 0; k < 400; k++) {
            const x = b.minX + rnd() * (b.maxX - b.minX), z = b.minZ + rnd() * (b.maxZ - b.minZ);
            if (!pointInRings(rings, x, z)) continue;
            n++;
            if (!ac.sample(x, z, h2)) { miss++; if (ex.length < 5) ex.push(`${x.toFixed(1)},${z.toFixed(1)}`); continue; }
            const d = ac.deform(x, z, elev.sampleRaw(x, z));
            if (Math.abs(d - (h2.height - 0.03)) > 0.002) bad++;
          }
        }
      }
    }
    // ray-cast the rendered meshes: does the stand-in terrain rise above the pavement mesh?
    const rc = new THREE.Raycaster();
    const paveMeshes: THREE.Object3D[] = [], terrMeshes: THREE.Object3D[] = [];
    for (const o of scene.children) { if ((o as any).isMesh && (o as any).material === terrMat) terrMeshes.push(o); else if ((o as any).isGroup) o.traverse((q) => { if (q.name === 'airport-pavement') paveMeshes.push(q); }); }
    let pokes = 0, rays = 0, worstPoke = 0, wx = 0, wz = 0;
    if (P.get('ray')) for (const { vc, ac } of chunks) {
      if (!ac) continue;
      const b = vc.bounds;
      for (let k = 0; k < 6000; k++) {
        const x = b.minX + rnd() * (b.maxX - b.minX), z = b.minZ + rnd() * (b.maxZ - b.minZ);
        if (!ac.sample(x, z, h2)) continue;
        rc.set(new THREE.Vector3(x, h2.height + 50, z), new THREE.Vector3(0, -1, 0));
        const hp = rc.intersectObjects(paveMeshes, false)[0], ht = rc.intersectObjects(terrMeshes, false)[0];
        if (!hp || !ht) continue;
        rays++;
        const d = hp.distance - ht.distance; // > 0: terrain above pavement
        if (d > 0) { pokes++; if (d > worstPoke) { worstPoke = d; wx = x; wz = z; } }
      }
    }
    if (P.get('ray')) log(`raycast: ${rays} rays, terrain above pavement mesh at ${pokes}, worst ${(worstPoke * 100).toFixed(1)} cm at ${wx.toFixed(1)},${wz.toFixed(1)}`);
    {
      let holes = 0, small = 0;
      for (const { vc } of chunks) for (const a of vc.aeroways ?? []) if (a.cls === 'apron') for (const rings of a.polygons) { holes += rings.length - 1; for (let r = 1; r < rings.length; r++) { let ar = 0; const q = rings[r]; for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) ar += q[j] * q[i + 1] - q[i] * q[j + 1]; if (Math.abs(ar / 2) < 400) small++; } }
      log(`apron holes: ${holes} (${small} < 400 m²)`);
    }
    log(`apron check: ${n} points, not pavement ${miss} ${ex.join(' ')}, terrain not flush ${bad}`);
  }
  // ── checks: walk every runway centreline in 0.5 m steps through the chunks ──
  const hit = makeGroundHit();
  const sampleWorld = (x: number, z: number): number => {
    const t = frame.tileAt(x, z, CHUNK_ZOOM);
    const c = chunks.find((q) => q.vc.tx === t.x && q.vc.ty === t.y);
    if (!c?.ac) return NaN;
    return c.ac.sample(x, z, hit) ? hit.height : NaN;
  };
  for (let i = 0; i < ap.runways.length; i++) {
    const g = runwayGeo(ap, i, frame);
    let prev = NaN, prevG = NaN, maxStep = 0, maxDG = 0, maxGrade = 0, miss = 0, hmin = Infinity, hmax = -Infinity;
    for (let s = 0; s <= g.L; s += 0.5) {
      const x = g.ax + g.ux * s, z = g.az + g.uz * s;
      const h = sampleWorld(x, z);
      if (h !== h) { miss++; prev = NaN; prevG = NaN; continue; }
      hmin = Math.min(hmin, h); hmax = Math.max(hmax, h);
      if (prev === prev) {
        const gr = (h - prev) / 0.5;
        maxStep = Math.max(maxStep, Math.abs(h - prev));
        maxGrade = Math.max(maxGrade, Math.abs(gr));
        if (prevG === prevG) maxDG = Math.max(maxDG, Math.abs(gr - prevG));
        prevG = gr;
      }
      prev = h;
    }
    // DEM vs pavement along the axis
    let dmax = 0;
    for (let s = 0; s <= g.L; s += 25) {
      const x = g.ax + g.ux * s, z = g.az + g.uz * s;
      const d = sampleWorld(x, z) - elev.sampleRaw(x, z);
      if (d === d) dmax = Math.max(dmax, Math.abs(d));
    }
    log(`runway ${g.identA}/${g.identB} L ${g.L.toFixed(0)} m W ${(g.hw * 2).toFixed(0)}: centreline step max ${(maxStep * 100).toFixed(2)} cm, grade max ${(maxGrade * 100).toFixed(2)} %, grade change/0.5 m max ${(maxDG * 100).toFixed(4)} %, h ${hmin.toFixed(1)}…${hmax.toFixed(1)}, |pavement−DEM| max ${dmax.toFixed(2)} m, misses ${miss}`);
  }
  let stand = layout.stand;
  for (const { vc } of chunks) {
    const r = refineStand(layout, vc, frame);
    if (r.stand !== layout.stand) { stand = r.stand; break; }
  }
  log(`stand (layout) ${layout.stand.x.toFixed(0)},${layout.stand.z.toFixed(0)}; refined ${stand.x.toFixed(0)},${stand.z.toFixed(0)} hdg ${((stand.heading * 180) / Math.PI).toFixed(0)}°`);
  for (const [s, col] of [[layout.stand, 0xff2020], [stand, 0x20a0ff]] as const) {
    const h = sampleWorld(s.x, s.z);
    const mk = new THREE.Mesh(new THREE.BoxGeometry(4, 6, 30), new THREE.MeshBasicMaterial({ color: col }));
    mk.position.set(s.x, (h === h ? h : elev.sampleRaw(s.x, s.z)) + 3, s.z);
    mk.rotation.y = -s.heading;
    scene.add(mk);
  }

  // ── camera ──
  const camera = new THREE.PerspectiveCamera(Number(P.get('fov') ?? 55), innerWidth / innerHeight, 0.3, 40000);
  const view = P.get('view') ?? 'approach';
  const end = P.get('end') === 'b';
  const ax = end ? main.bx : main.ax, az = end ? main.bz : main.az;
  const ux = end ? -main.ux : main.ux, uz = end ? -main.uz : main.uz;
  const hT = sampleWorld(ax + ux * 5, az + uz * 5);
  let cam: number[], look: number[];
  if (view === 'top') {
    cam = [main.cx + 1, hT + main.L * 0.9, main.cz + main.L * 0.25];
    look = [main.cx, hT, main.cz];
  } else if (view === 'eye') {
    cam = [ax + ux * 20, hT + 1.2, az + uz * 20];
    look = [ax + ux * 400, hT + 1.2, az + uz * 400];
  } else if (view === 'end') {
    // low oblique view of the threshold markings
    cam = [ax - ux * 60, hT + 25, az - uz * 60];
    look = [ax + ux * 90, hT, az + uz * 90];
  } else if (view === 'apron') {
    cam = [stand.x - Math.sin(stand.heading) * 150, (sampleWorld(stand.x, stand.z) || hT) + 60, stand.z + Math.cos(stand.heading) * 150];
    look = [stand.x, (sampleWorld(stand.x, stand.z) || hT), stand.z];
  } else {
    const d = Number(P.get('dist') ?? 1200);
    cam = [ax - ux * d, hT + d * Math.tan((3 * Math.PI) / 180) + 15, az - uz * d];
    look = [ax + ux * 600, hT, az + uz * 600];
  }
  if (P.get('cam')) cam = P.get('cam')!.split(',').map(Number);
  if (P.get('look')) look = P.get('look')!.split(',').map(Number);
  camera.position.set(cam[0], cam[1], cam[2]);
  camera.lookAt(look[0], look[1], look[2]);
  sun.target.position.set(look[0], look[1], look[2]);
  sun.position.set(look[0] - 300, look[1] + 500, look[2] + 250);
  scene.add(sun.target);
  renderer.render(scene, camera);
  if (P.get('pick')) {
    const [px, py] = P.get('pick')!.split(',').map(Number);
    const rc = new THREE.Raycaster();
    camera.updateMatrixWorld();
    rc.setFromCamera(new THREE.Vector2((px / innerWidth) * 2 - 1, -(py / innerHeight) * 2 + 1), camera);
    for (const hitp of rc.intersectObjects(scene.children, true).slice(0, 4)) {
      const pt = hitp.point;
      const okp = sampleWorld(pt.x, pt.z);
      log(`pick: ${hitp.object.name || (hitp.object as any).material?.name || 'terrain'} at ${pt.x.toFixed(2)},${pt.y.toFixed(3)},${pt.z.toFixed(2)} dist ${hitp.distance.toFixed(2)} sample ${okp.toFixed(3)}`);
    }
  }
  if (P.get('nolog')) logEl.style.display = 'none';
  log(`view ${view} cam ${cam.map((v) => v.toFixed(0)).join(',')}`);
  (window as any).__ready = true;
}
main().catch((e) => { log('ERROR ' + e.stack); (window as any).__ready = true; });
