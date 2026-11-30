// Terrain module harness.
//   /dev/terrain.html?view=ground|city|overview|top&lat=..&lon=..&quality=medium&imagery=auto&r=1&heading=135&pitch=-2&hud=1
import * as THREE from 'three';
import { DEFAULT_START } from '../src/core/config';
import { CHUNK_ZOOM, GeoFrame } from '../src/core/geo';
import { makeGroundHit, type ImageryChoice, type Quality } from '../src/core/types';
import { ElevationSource } from '../src/data/elevation';
import { Terrain, type TerrainChunk } from '../src/world/terrain';

const P = new URLSearchParams(location.search);
const num = (k: string, d: number) => (P.has(k) ? Number(P.get(k)) : d);
const view = P.get('view') ?? 'ground';
const lat = num('lat', DEFAULT_START.lat);
const lon = num('lon', DEFAULT_START.lon);
const quality = (P.get('quality') ?? 'medium') as Quality;
const imagery = (P.get('imagery') ?? 'auto') as ImageryChoice;
const R = num('r', 1);
const hud = P.get('hud') !== '0';
const maxWait = num('wait', 150000);

const logEl = document.getElementById('log')!;
const log = (s: string) => {
  console.log(s);
  if (hud) logEl.textContent += s + '\n';
};

async function main() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, logarithmicDepthBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = num('exposure', 1);
  renderer.shadowMap.enabled = true;
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const sky = new THREE.Color(0x8fb7e0);
  scene.background = sky;
  scene.fog = new THREE.FogExp2(0xb4c8dc, num('fog', 1.1e-5));
  const sun = new THREE.DirectionalLight(0xfff4e0, num('sun', 3.0));
  const sunEl = (num('sunEl', 40) * Math.PI) / 180, sunAz = (num('sunAz', 200) * Math.PI) / 180; // azimuth from north, clockwise
  sun.position.set(Math.sin(sunAz) * Math.cos(sunEl), Math.sin(sunEl), -Math.cos(sunAz) * Math.cos(sunEl)).multiplyScalar(1000);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  scene.add(sun, sun.target);
  scene.add(new THREE.HemisphereLight(0xc8dcff, 0x6a6050, num('hemi', 1.0)));

  const camera = new THREE.PerspectiveCamera(num('fov', 60), innerWidth / innerHeight, 0.5, 400000);

  const frame = new GeoFrame(lat, lon);
  const elevation = new ElevationSource(frame);
  const c = frame.tileAt(0, 0, CHUNK_ZOOM);
  log(`view=${view} quality=${quality} imagery=${imagery} at ${lat},${lon} chunk ${c.x},${c.y} size ${frame.tileSize(CHUNK_ZOOM).toFixed(1)} m`);

  const t0 = performance.now();
  const dem: Promise<unknown>[] = [];
  for (let j = -R - 1; j <= R + 1; j++) for (let i = -R - 1; i <= R + 1; i++) dem.push(elevation.ensureTile(c.x + i, c.y + j));
  await Promise.all(dem);
  log(`DEM ${dem.length} tiles in ${(performance.now() - t0).toFixed(0)} ms`);

  renderer.render(scene, camera);
  log(`baseline renderer textures before terrain: ${renderer.info.memory.textures}`);
  if (P.get('probe') === '1') {
    const tex = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    tex.needsUpdate = true;
    const pm = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ map: tex }));
    pm.receiveShadow = true;
    scene.add(pm);
    renderer.render(scene, camera);
    const a = renderer.info.memory.textures;
    scene.remove(pm);
    pm.material.dispose();
    pm.geometry.dispose();
    tex.dispose();
    renderer.render(scene, camera);
    log(`probe: plain receiveShadow mesh → textures ${a}, after disposing it ${renderer.info.memory.textures}`);
  }
  const terrain = new Terrain({ frame, elevation, renderer, imagery, quality });
  if (P.has('flatten')) terrain.setLook({ flatten: num('flatten', 0.55) });
  scene.add(terrain.group);

  const h0 = elevation.sampleRaw(0, 0);
  const focus = new THREE.Vector3(num('fx', 0), h0, num('fz', 0));
  terrain.update(focus, 0);

  // build near chunks (centre first), keep rendering while doing so
  let running = true;
  let frames = 0;
  let maxFrameMs = 0;
  let last = performance.now();
  // Software WebGL renders slowly; while streaming, update often but render at most every `renderMs`
  // (the main thread must stay free to process tile loads). After settling, render every frame.
  let renderMs = num('renderMs', 1500);
  let lastRender = 0;
  const loop = () => {
    if (!running) return;
    const now = performance.now();
    const dt = now - last;
    last = now;
    if (frames > 5) maxFrameMs = Math.max(maxFrameMs, dt);
    const tu = performance.now();
    terrain.update(focus, dt / 1000);
    updMs = Math.max(updMs, performance.now() - tu);
    if (now - lastRender >= renderMs) {
      renderer.render(scene, camera);
      lastRender = performance.now();
    }
    frames++;
    setTimeout(loop, 16);
  };
  let updMs = 0;
  placeCamera(camera, view, h0);
  loop();

  const order: [number, number][] = [];
  for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) order.push([i, j]);
  order.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]));
  const chunks: TerrainChunk[] = [];
  const buildTimes: string[] = [];
  for (const [i, j] of order) {
    const tb = performance.now();
    const ch = await terrain.addChunk(c.x + i, c.y + j, (x, z, h) => h);
    buildTimes.push(`${((ch as unknown as { buildMs: number }).buildMs).toFixed(1)}/${(performance.now() - tb).toFixed(0)}`);
    chunks.push(ch);
  }
  log(`near chunks built (busy ms / wall ms): ${buildTimes.join(' ')}`);
  const centre = terrain.getChunk(c.x, c.y)!;
  placeCamera(camera, view, centre.heightAt(focus.x, focus.z));

  // wait for streaming to settle
  const settle = async (what: string) => {
    const tw = performance.now();
    while (terrain.busy && performance.now() - tw < maxWait) {
      await new Promise((r) => setTimeout(r, 500));
      if (((performance.now() - tw) | 0) % 10000 < 500) log(`  streaming… ${JSON.stringify(terrain.stats())}`);
    }
    log(`${what}: streaming settled after ${((performance.now() - tw) / 1000).toFixed(1)} s (busy=${terrain.busy})`);
  };
  await settle('initial');

  // optional: switch imagery at runtime
  if (P.get('switch')) {
    terrain.setImagery(P.get('switch') as ImageryChoice);
    await settle(`switched to ${P.get('switch')}`);
  }

  // optional: drive the focus somewhere else, streaming chunks like the integrator would (3×3 around focus)
  if (P.get('move')) {
    const [mx, mz] = P.get('move')!.split(',').map(Number);
    const steps = num('steps', 40);
    const start = focus.clone();
    let removed = 0, added = 0;
    for (let k = 1; k <= steps; k++) {
      focus.set(start.x + (mx * k) / steps, focus.y, start.z + (mz * k) / steps);
      const fc = frame.tileAt(focus.x, focus.z, CHUNK_ZOOM);
      const want = new Set<string>();
      for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) want.add(`${fc.x + i},${fc.y + j}`);
      for (const ch of [...chunks]) if (!want.has(`${ch.tx},${ch.ty}`)) {
        terrain.removeChunk(ch.tx, ch.ty);
        chunks.splice(chunks.indexOf(ch), 1);
        removed++;
      }
      for (const key of want) {
        const [tx, ty] = key.split(',').map(Number);
        if (terrain.getChunk(tx, ty)) continue;
        const dems: Promise<unknown>[] = [];
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) dems.push(elevation.ensureTile(tx + i, ty + j));
        await Promise.all(dems);
        chunks.push(await terrain.addChunk(tx, ty, (x, z, h) => h));
        added++;
      }
      const ch = terrain.chunkAt(focus.x, focus.z);
      if (ch) focus.y = ch.heightAt(focus.x, focus.z);
      await new Promise((r) => setTimeout(r, num('stepMs', 150)));
    }
    log(`moved focus by ${mx},${mz} m: chunks added ${added}, removed ${removed}`);
    placeCamera(camera, view, focus.y, focus.x, focus.z);
    await settle('after move');
  }
  renderMs = 0;
  await new Promise((r) => setTimeout(r, 800));

  // ── numeric checks ──
  const fcc = frame.tileAt(focus.x, focus.z, CHUNK_ZOOM);
  c.x = fcc.x;
  c.y = fcc.y;
  const centre2 = terrain.getChunk(c.x, c.y)!;
  const ray = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  const mesh = terrain.group.getObjectByName(`terrain-chunk-${c.x}-${c.y}`) as THREE.Mesh;
  const b = centre2.bounds;
  let maxErr = 0, misses = 0, maxNormErr = 0;
  const hit = makeGroundHit();
  let seed = 12345;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const tr = performance.now();
  for (let k = 0; k < 100; k++) {
    const x = b.minX + rnd() * (b.maxX - b.minX), z = b.minZ + rnd() * (b.maxZ - b.minZ);
    ray.set(new THREE.Vector3(x, 9000, z), down);
    const hits = ray.intersectObject(mesh, false);
    if (!hits.length) {
      misses++;
      continue;
    }
    const hy = hits[0].point.y;
    maxErr = Math.max(maxErr, Math.abs(hy - centre2.heightAt(x, z)));
    centre2.sample(x, z, hit);
    const fn = hits[0].face!.normal.clone().transformDirection(mesh.matrixWorld);
    maxNormErr = Math.max(maxNormErr, Math.abs(fn.x - hit.nx) + Math.abs(fn.y - hit.ny) + Math.abs(fn.z - hit.nz));
  }
  log(`raycast check: 100 pts, max |heightAt - ray| = ${(maxErr * 100).toFixed(4)} cm, max normal err ${maxNormErr.toExponential(2)}, misses ${misses} (${(performance.now() - tr).toFixed(0)} ms)`);
  // seam check between centre and east / south neighbour
  let seam = 0;
  const east = terrain.getChunk(c.x + 1, c.y), south = terrain.getChunk(c.x, c.y + 1);
  for (let k = 0; k <= 200; k++) {
    const z = b.minZ + ((b.maxZ - b.minZ) * k) / 200;
    if (east) seam = Math.max(seam, Math.abs(centre2.heightAt(b.maxX, z) - east.heightAt(b.maxX, z)));
    const x = b.minX + ((b.maxX - b.minX) * k) / 200;
    if (south) seam = Math.max(seam, Math.abs(centre2.heightAt(x, b.maxZ) - south.heightAt(x, b.maxZ)));
  }
  log(`seam check: max height mismatch on shared edges ${(seam * 1000).toFixed(3)} mm`);
  // heightAt cost
  const tq = performance.now();
  let acc = 0;
  for (let k = 0; k < 200000; k++) acc += centre2.heightAt(b.minX + rnd() * 1600, b.minZ + rnd() * 1600);
  log(`heightAt: ${(((performance.now() - tq) / 200000) * 1e6).toFixed(0)} ns/call (${acc > 0 ? 'ok' : ''})`);

  const st = terrain.stats();
  log(`stats ${JSON.stringify(st)}`);
  log(`renderer: calls ${renderer.info.render.calls} tris ${renderer.info.render.triangles} textures ${renderer.info.memory.textures} geometries ${renderer.info.memory.geometries}`);
  log(`frames ${frames}, max update() ${updMs.toFixed(2)} ms`);
  log(`attribution: ${terrain.attribution()}`);
  (window as unknown as Record<string, unknown>).__terrain = terrain;
  (window as unknown as Record<string, unknown>).__stats = st;
  if (P.get('dispose') === '1') {
    const before = { ...renderer.info.memory };
    terrain.dispose();
    renderer.render(scene, camera);
    log(`dispose: textures ${before.textures} → ${renderer.info.memory.textures}, geometries ${before.geometries} → ${renderer.info.memory.geometries}`);
  }
  if (P.get('hudAfter') === '0') logEl.textContent = '';
  await new Promise((r) => setTimeout(r, 300));
  (window as unknown as Record<string, unknown>).__ready = true;
  if (P.get('stop') === '1') running = false;
}

function placeCamera(camera: THREE.PerspectiveCamera, v: string, h: number, ox = 0, oz = 0) {
  const heading = (num('heading', v === 'ground' ? 140 : 150) * Math.PI) / 180;
  const pitch = (num('pitch', v === 'ground' ? -1 : v === 'city' ? -25 : -22) * Math.PI) / 180;
  const fwd = new THREE.Vector3(Math.sin(heading) * Math.cos(pitch), Math.sin(pitch), -Math.cos(heading) * Math.cos(pitch));
  let pos: THREE.Vector3;
  if (v === 'ground') pos = new THREE.Vector3(num('cx', 0), h + num('alt', 1.6), num('cz', 0));
  else if (v === 'city') {
    const alt = num('alt', 300);
    pos = new THREE.Vector3(0, h + alt, 0).addScaledVector(new THREE.Vector3(fwd.x, 0, fwd.z).normalize(), -alt / Math.tan(-pitch));
  } else if (v === 'top') {
    pos = new THREE.Vector3(0, h + num('alt', 9000), 0);
    fwd.set(0, -1, -0.0001).normalize();
  } else {
    const alt = num('alt', 5000);
    pos = new THREE.Vector3(0, h + alt, 0).addScaledVector(new THREE.Vector3(fwd.x, 0, fwd.z).normalize(), -alt / Math.tan(-pitch) * 0.4);
  }
  pos.x += ox;
  pos.z += oz;
  camera.position.copy(pos);
  camera.lookAt(pos.clone().add(fwd));
}

main().catch((e) => {
  log('ERROR ' + (e as Error).stack);
  (window as unknown as Record<string, unknown>).__ready = true;
});
