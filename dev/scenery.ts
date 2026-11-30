// Scenery + environment harness on the real Thun chunk with a stand-in terrain.
// URL params: view=<preset>|custom, t=<hours>, q=low|medium|high, log=1,
//   custom camera: ex,ey,ez (eye; ey = metres above ground) tx,ty,tz (target; ty above ground), fov
//   far=0 to skip the distant terrain, frames=<n>
import * as THREE from 'three';
import { DEFAULT_START, SOURCES, fillUrl } from '../src/core/config';
import { CHUNK_ZOOM, GeoFrame } from '../src/core/geo';
import type { GroundHit, GroundSampler, Quality } from '../src/core/types';
import { ElevationSource } from '../src/data/elevation';
import { VectorTileSource } from '../src/data/vectorTiles';
import { buildScenery, buildWater } from '../src/world/scenery';
import { Environment } from '../src/world/environment';
import { GridSpec, rasterizePolyline } from '../src/world/scenery/util';

const params = new URLSearchParams(location.search);
const logEl = document.getElementById('log')!;
if (params.get('log')) document.body.classList.add('showlog');
const log = (s: string) => {
  logEl.textContent += s + '\n';
  console.log(s);
};
const num = (k: string, d: number) => (params.has(k) ? Number(params.get(k)) : d);

/** view presets: eye/target world x,z with heights above ground */
const VIEWS: Record<string, { e: [number, number, number]; t: [number, number, number]; fov?: number }> = {
  overview: { e: [-500, 700, 1900], t: [500, 0, 700], fov: 50 },
  map: { e: [450, 2600, 826], t: [450, 0, 825], fov: 40 },
  station: { e: [-60, 2.5, 160], t: [40, 5, 60] },
  res: { e: [960, 2.5, 980], t: [1040, 5, 900] },
  lake: { e: [300, 3, 1150], t: [700, 0, 1450] },
  river: { e: [380, 14, 330], t: [560, 0, 560] },
  forest: { e: [860, 3, 640], t: [930, 8, 720] },
  east: { e: [600, 180, 1300], t: [1100, 0, 500] },
  car: { e: [-8, 2.2, 8], t: [0, 0.8, 0] },
};

async function main() {
  const q = (params.get('q') ?? 'medium') as Quality;
  const frame = new GeoFrame(DEFAULT_START.lat, DEFAULT_START.lon);
  const elev = new ElevationSource(frame);
  const vec = new VectorTileSource(frame);
  const tile = frame.tileAt(0, 0, CHUNK_ZOOM);
  const b = frame.tileBounds(CHUNK_ZOOM, tile.x, tile.y);
  log(`tile ${tile.z}/${tile.x}/${tile.y} bounds x ${b.minX.toFixed(0)}..${b.maxX.toFixed(0)} z ${b.minZ.toFixed(0)}..${b.maxZ.toFixed(0)}`);

  const wantFar = params.get('far') !== '0';
  const farElev = new ElevationSource(frame, 10);
  const R = 45000;
  const [, vc] = await Promise.all([
    elev.ensureArea(b.minX - 100, b.minZ - 100, b.maxX + 100, b.maxZ + 100),
    vec.load(tile.x, tile.y),
    wantFar ? farElev.ensureArea(-R, -R, R, R) : Promise.resolve(),
  ]);
  if (!vc) throw new Error('no vector chunk');
  log(`buildings ${vc.buildings.length} (core ${vc.buildings.filter((f) => f.inCore).length}) roads ${vc.roads.length} water ${vc.water.length} landcover ${vc.landcover.length}`);

  // ── water ── (bench=1: build twice, report the warm second run)
  if (params.get('bench') === '1') {
    const w0 = buildWater(vc, elev, { quality: q });
    log(`water (cold): ${w0.stats.ms.toFixed(1)} ms`);
    w0.dispose();
  }
  const water = buildWater(vc, elev, { quality: q });
  log(`water: ${water.stats.ms.toFixed(1)} ms, ${water.stats.triangles} tris, ${water.stats.polygons} polys, ${water.stats.waterCells} cells ${JSON.stringify(water.stats.timings, (k, v) => (typeof v === 'number' ? +v.toFixed(1) : v))}`);

  // ── stand-in terrain ──
  const N = 257;
  const size = b.maxX - b.minX;
  const step = size / (N - 1);
  const heights = new Float32Array(N * N);
  const td = performance.now();
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      const x = b.minX + i * step;
      const z = b.minZ + j * step;
      heights[j * N + i] = water.deform(x, z, elev.sampleRaw(x, z));
    }
  log(`deform for ${N * N} verts: ${(performance.now() - td).toFixed(1)} ms`);
  const heightAt = (x: number, z: number) => {
    const fx = Math.min(N - 1.001, Math.max(0, (x - b.minX) / step));
    const fz = Math.min(N - 1.001, Math.max(0, (z - b.minZ) / step));
    const i = Math.floor(fx);
    const j = Math.floor(fz);
    const u = fx - i;
    const v = fz - j;
    const k = j * N + i;
    // match the mesh triangulation (diagonal from (i,j+1) to (i+1,j))
    if (u + v <= 1) return heights[k] + (heights[k + 1] - heights[k]) * u + (heights[k + N] - heights[k]) * v;
    return heights[k + N + 1] + (heights[k + N] - heights[k + N + 1]) * (1 - u) + (heights[k + 1] - heights[k + N + 1]) * (1 - v);
  };
  const ground: GroundSampler = {
    heightAt,
    sample(x: number, z: number, out: GroundHit) {
      out.height = heightAt(x, z);
      const dx = heightAt(x + 1, z) - heightAt(x - 1, z);
      const dz = heightAt(x, z + 1) - heightAt(x, z - 1);
      const l = Math.hypot(dx, 2, dz);
      out.nx = -dx / l;
      out.ny = 2 / l;
      out.nz = -dz / l;
      return true;
    },
  };

  // road mask for isBlocked
  const rg = new GridSpec(b.minX - 30, b.minZ - 30, b.maxX + 30, b.maxZ + 30, 2);
  const rmask = new Uint8Array(rg.nx * rg.nz);
  const HW: Record<string, number> = { motorway: 12, trunk: 9, primary: 6, secondary: 5.5, tertiary: 4.5, minor: 3.5, service: 2.5, track: 2, path: 1, rail: 2.5 };
  for (const r of vc.roads) if (r.brunnel !== 'tunnel') rasterizePolyline(rg, rmask, r.points, HW[r.cls] ?? 2, 1);
  let blockedCalls = 0;
  const isBlocked = (x: number, z: number, r: number) => {
    blockedCalls++;
    for (const [dx, dz] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]) {
      const k = rg.index(x + dx, z + dz);
      if (k >= 0 && rmask[k]) return true;
      if (water.isWater(x + dx, z + dz)) return true;
    }
    return false;
  };

  // ── renderer / scene ──
  const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: params.get('logdepth') === '1' });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(num('fov', 55), innerWidth / innerHeight, 1, 150000);
  const env = new Environment(scene, renderer, { quality: q, lat: DEFAULT_START.lat, lon: DEFAULT_START.lon });
  env.setTimeOfDay(num('t', 14));

  // terrain mesh
  const tgeo = new THREE.PlaneGeometry(size, size, N - 1, N - 1);
  tgeo.rotateX(-Math.PI / 2);
  const tp = tgeo.getAttribute('position');
  const tuv = tgeo.getAttribute('uv');
  for (let k = 0; k < tp.count; k++) {
    const i = k % N;
    const j = Math.floor(k / N);
    tp.setXYZ(k, b.minX + i * step, heights[j * N + i], b.minZ + j * step);
    tuv.setXY(k, i / (N - 1), 1 - j / (N - 1));
  }
  tgeo.computeVertexNormals();
  const imgCanvas = document.createElement('canvas');
  imgCanvas.width = imgCanvas.height = 1024;
  const ictx = imgCanvas.getContext('2d')!;
  ictx.fillStyle = '#6a7a50';
  ictx.fillRect(0, 0, 1024, 1024);
  const imgTex = new THREE.CanvasTexture(imgCanvas);
  imgTex.colorSpace = THREE.SRGBColorSpace;
  imgTex.anisotropy = 8;
  const imgJobs: Promise<void>[] = [];
  for (let dy = 0; dy < 4; dy++)
    for (let dx = 0; dx < 4; dx++) {
      const url = fillUrl(SOURCES.imagery.swissimage.url, 16, tile.x * 4 + dx, tile.y * 4 + dy);
      imgJobs.push(
        fetch(url)
          .then((r) => r.blob())
          .then((bl) => createImageBitmap(bl))
          .then((bmp) => {
            ictx.drawImage(bmp, dx * 256, dy * 256, 256, 256);
          })
          .catch(() => {}),
      );
    }
  await Promise.all(imgJobs);
  imgTex.needsUpdate = true;
  const terrain = new THREE.Mesh(tgeo, new THREE.MeshStandardMaterial({ map: imgTex, roughness: 1, metalness: 0 }));
  terrain.receiveShadow = true;
  terrain.castShadow = true;
  scene.add(terrain);

  // distant terrain (zoom-10 DEM), lowered under the near chunk
  if (wantFar) {
    const FN = 220;
    const fgeo = new THREE.PlaneGeometry(2 * R, 2 * R, FN - 1, FN - 1);
    fgeo.rotateX(-Math.PI / 2);
    const fp = fgeo.getAttribute('position');
    const cols = new Float32Array(fp.count * 3);
    const cc = new THREE.Color();
    for (let k = 0; k < fp.count; k++) {
      const x = fp.getX(k);
      const z = fp.getZ(k);
      let h = farElev.sampleRaw(x, z);
      if (!(h === h)) h = 500;
      const inside = x > b.minX - 300 && x < b.maxX + 300 && z > b.minZ - 300 && z < b.maxZ + 300;
      fp.setY(k, inside ? h - 60 : h);
      if (h > 2600) cc.setHex(0xf2f4f8);
      else if (h > 1900) cc.setHex(0x8a8a84);
      else if (h < 560) cc.setHex(0x3a6a7a);
      else cc.setHex(0x52683a).lerp(new THREE.Color(0x30442a), Math.min(1, (h - 560) / 900));
      cols[k * 3] = cc.r;
      cols[k * 3 + 1] = cc.g;
      cols[k * 3 + 2] = cc.b;
    }
    fgeo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    fgeo.computeVertexNormals();
    const far = new THREE.Mesh(fgeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1 }));
    scene.add(far);
  }

  scene.add(water.group);

  // ── scenery ──
  // longest gap between animation frames during the build (main-thread blocking)
  let maxGap = 0;
  let last = performance.now();
  let watching = true;
  const tick = () => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    if (watching) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  if (params.get('bench') === '1') {
    const s0 = await buildScenery(vc, ground, { quality: q, isBlocked });
    log(`scenery (cold): busy ${s0.stats.busyMs.toFixed(1)} ms, buildings ${s0.stats.buildings.ms.toFixed(1)} trees ${s0.stats.trees.ms.toFixed(1)}`);
    s0.dispose();
    maxGap = 0;
  }
  const sc = await buildScenery(vc, ground, { quality: q, isBlocked });
  watching = false;
  scene.add(sc.group);
  const s = sc.stats;
  log(
    `scenery: busy ${s.busyMs.toFixed(1)} ms (wall ${s.wallMs.toFixed(0)} ms) in ${s.slices} slices, max slice ${s.maxSliceMs.toFixed(1)} ms (${s.maxSliceStep}), max rAF gap ${maxGap.toFixed(1)} ms`,
  );
  log(
    `buildings: ${s.buildings.buildings} (${s.buildings.pitched} pitched) walls ${s.buildings.wallTris} tris, roofs ${s.buildings.roofTris} tris, ${s.buildings.ms.toFixed(1)} ms`,
  );
  log(
    `trees: ${s.trees.instances} [${s.trees.perSpecies.join('/')}] of ${s.trees.candidates} cand, ${s.trees.meshes} meshes, ${s.trees.trisPerFrame} tris, colliders ${s.trees.colliders}, ${s.trees.ms.toFixed(1)} ms; isBlocked calls ${blockedCalls}`,
  );
  log(`prisms ${sc.prisms.length} cylinders ${sc.cylinders.length}`);
  // geometry sanity: NaNs, roof triangle facing, degenerate prisms
  {
    let nan = 0;
    let down = 0;
    let tris = 0;
    let badArea = 0;
    sc.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || (m as THREE.InstancedMesh).isInstancedMesh) return;
      const p = m.geometry.getAttribute('position');
      for (let i = 0; i < p.array.length; i++) if (!Number.isFinite(p.array[i])) nan++;
      if (m.name !== 'building-roofs') return;
      const idx = m.geometry.index!;
      const n = m.geometry.getAttribute('normal');
      const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
      for (let t = 0; t < idx.count; t += 3) {
        A.fromBufferAttribute(p, idx.getX(t));
        B.fromBufferAttribute(p, idx.getX(t + 1));
        C.fromBufferAttribute(p, idx.getX(t + 2));
        const fn = B.sub(A).cross(C.sub(A));
        if (fn.lengthSq() < 1e-10) continue;
        tris++;
        if (fn.dot(new THREE.Vector3().fromBufferAttribute(n, idx.getX(t))) <= 0) {
          down++;
          badArea = Math.max(badArea, fn.length() / 2);
        }
      }
    });
    const badPrism = sc.prisms.filter((p) => !(p.y1 > p.y0) || p.ring.length < 6).length;
    log(`check: NaN coords ${nan}, roof tris with winding against normal ${down}/${tris} (max area ${badArea.toExponential(1)} m²), bad prisms ${badPrism}`);
  }

  // ── camera ──
  const name = params.get('view') ?? 'overview';
  const v = VIEWS[name] ?? VIEWS.overview;
  const e = [num('ex', v.e[0]), num('ey', v.e[1]), num('ez', v.e[2])];
  const t = [num('tx', v.t[0]), num('ty', v.t[1]), num('tz', v.t[2])];
  if (v.fov && !params.has('fov')) camera.fov = v.fov;
  camera.position.set(e[0], heightAt(e[0], e[2]) + e[1], e[2]);
  camera.lookAt(t[0], heightAt(t[0], t[2]) + t[1], t[2]);
  camera.updateProjectionMatrix();

  // a car-sized box at the target to judge shadows
  const focus = new THREE.Vector3(t[0], heightAt(t[0], t[2]), t[2]);
  if (params.get('box') !== '0') {
    const box = new THREE.Mesh(new THREE.BoxGeometry(1.78, 1.4, 4.25), new THREE.MeshStandardMaterial({ color: 0xc02020, roughness: 0.35, metalness: 0.3 }));
    box.position.set(focus.x, focus.y + 0.75, focus.z);
    box.castShadow = box.receiveShadow = true;
    scene.add(box);
  }

  const info = renderer.info;
  const frames = num('frames', 3);
  let tPrev = performance.now();
  for (let f = 0; f < frames; f++) {
    const now = performance.now();
    env.update(focus, camera, f === 0 ? 0.6 : (now - tPrev) / 1000);
    tPrev = now;
    renderer.render(scene, camera);
    await new Promise((r) => requestAnimationFrame(r));
  }
  const t1 = performance.now();
  env.update(focus, camera, 0.016);
  renderer.render(scene, camera);
  renderer.getContext().finish();
  log(`frame: ${(performance.now() - t1).toFixed(0)} ms (software GL), calls ${info.render.calls}, tris ${info.render.triangles}`);
  log(`sun ${env.sunDirection.toArray().map((x) => x.toFixed(2)).join(',')} night ${env.isNight}`);
  if (params.get('stab') === '1') {
    // shadow stability: moving the focus must not change static shadows (texel snapping)
    const gl = renderer.getContext();
    const W = gl.drawingBufferWidth, Hh = gl.drawingBufferHeight;
    const grab = () => {
      renderer.render(scene, camera);
      const px = new Uint8Array(W * Hh * 4);
      gl.readPixels(0, 0, W, Hh, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const scene2 = scene;
    scene2.traverse((o) => {
      if ((o as THREE.Mesh).geometry instanceof THREE.BoxGeometry) o.visible = false;
    });
    env.update(focus, camera, 0);
    const a0 = grab();
    for (const [dx, dz] of [[0.011, 0.007], [0.37, -0.23], [1.913, 2.71], [40, 30]]) {
      const f2 = focus.clone().add(new THREE.Vector3(dx, 0, dz));
      env.update(f2, camera, 0);
      const a1 = grab();
      let diff = 0;
      for (let i = 0; i < a0.length; i += 4) if (Math.abs(a0[i] - a1[i]) + Math.abs(a0[i + 1] - a1[i + 1]) + Math.abs(a0[i + 2] - a1[i + 2]) > 6) diff++;
      log(`shadow stability: focus moved ${dx},${dz} m → ${diff} of ${W * Hh} pixels changed`);
    }
  }
  (window as unknown as { __stats: unknown }).__stats = { ...s, water: water.stats, calls: info.render.calls, tris: info.render.triangles };
  (window as unknown as { __ready: boolean }).__ready = true;
}

main().catch((e) => {
  log('ERROR ' + (e as Error).stack);
  (window as unknown as { __ready: boolean }).__ready = true;
});
