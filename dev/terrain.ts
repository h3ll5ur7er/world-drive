// Terrain module harness.
//   /dev/terrain.html?view=ground|city|overview|top&lat=..&lon=..&quality=medium&imagery=auto&r=1&heading=135&pitch=-2&hud=1
import * as THREE from 'three';
import { DEFAULT_START } from '../src/core/config';
import { CHUNK_ZOOM, GeoFrame } from '../src/core/geo';
import { makeGroundHit, type ImageryChoice, type Quality } from '../src/core/types';
import { ElevationSource } from '../src/data/elevation';
import { Terrain, type TerrainChunk } from '../src/world/terrain';
import type { NearChunk } from '../src/world/terrain/nearChunk';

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
  if (P.get('lod') === '0') terrain.lodEnabled = false;
  if (P.get('wire') === '1') {
    const orig = THREE.Mesh.prototype.onBeforeRender;
    void orig;
    terrain.group.traverse(() => {});
    setInterval(() => terrain.group.traverse((o) => {
      const m = o as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
      if (m.isMesh && o.name.startsWith('terrain-chunk')) m.material.wireframe = true;
    }), 500);
  }
  if (P.has('flatten')) terrain.setLook({ flatten: num('flatten', 0.55) });
  scene.add(terrain.group);

  const h0 = elevation.sampleRaw(0, 0);
  const focus = new THREE.Vector3(num('fx', 0), h0, num('fz', 0));

  // ── optional synthetic tunnel: trench (10 m wide, 8 m deep) cut by deform, lid via addOverlay ──
  let trench: { x0: number; z0: number; x1: number; z1: number } | null = null;
  if (P.has('tline')) {
    const [x0, z0, x1, z1] = P.get('tline')!.split(',').map(Number);
    trench = { x0, z0, x1, z1 };
  } else if (P.has('trench')) {
    // steepest spot in the loaded area (away from the outer edge), trench runs up the slope through it
    const ext = frame.tileSize(CHUNK_ZOOM) * (R + 0.5) - 350;
    const target = num('tslope', 0.4);
    let best = 0, bestScore = Infinity, bx = 0, bz = 0, gx = 1, gz = 0;
    for (let z = -ext; z <= ext; z += 40)
      for (let x = -ext; x <= ext; x += 40) {
        const dx = (elevation.sampleRaw(x + 30, z) - elevation.sampleRaw(x - 30, z)) / 60;
        const dz = (elevation.sampleRaw(x, z + 30) - elevation.sampleRaw(x, z - 30)) / 60;
        const g = Math.hypot(dx, dz);
        // hillside with the target slope that stays sloped along the trench (smooth, not a cliff)
        const g2 = Math.hypot(
          (elevation.sampleRaw(x + 120, z) - elevation.sampleRaw(x - 120, z)) / 240,
          (elevation.sampleRaw(x, z + 120) - elevation.sampleRaw(x, z - 120)) / 240,
        );
        const score = Math.abs(g - target) + Math.abs(g2 - target);
        if (g > 0 && score < bestScore) (bestScore = score), (best = g), (bx = x), (bz = z), (gx = dx / g), (gz = dz / g);
      }
    const L = num('tlen', 360) / 2;
    trench = { x0: bx - gx * L, z0: bz - gz * L, x1: bx + gx * L, z1: bz + gz * L };
    log(`trench through hillside spot (${bx},${bz}) slope ${(best * 100).toFixed(0)} %`);
  }
  const trenchT = (x: number, z: number) => {
    const t = trench!;
    const ux = t.x1 - t.x0, uz = t.z1 - t.z0, l2 = ux * ux + uz * uz;
    const u = Math.max(0, Math.min(1, ((x - t.x0) * ux + (z - t.z0) * uz) / l2));
    return { u, d: Math.hypot(x - t.x0 - ux * u, z - t.z0 - uz * u) };
  };
  const deform = (x: number, z: number, h: number) => (trench && trenchT(x, z).d < 5 ? h - 8 : h);
  trenchRef = trench;
  trenchHeight = (x, z) => elevation.sampleRaw(x, z);
  if (trench && !P.has('fx')) {
    focus.set((trench.x0 + trench.x1) / 2, 0, (trench.z0 + trench.z1) / 2);
    focus.y = elevation.sampleRaw(focus.x, focus.z);
  }
  if (trench) {
    log(`trench ${trench.x0.toFixed(0)},${trench.z0.toFixed(0)} → ${trench.x1.toFixed(0)},${trench.z1.toFixed(0)}`);
  }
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
    const ch = await terrain.addChunk(c.x + i, c.y + j, deform);
    buildTimes.push(`${((ch as unknown as { buildMs: number }).buildMs).toFixed(1)}/${(performance.now() - tb).toFixed(0)}`);
    chunks.push(ch);
  }
  log(`near chunks built (busy ms / wall ms): ${buildTimes.join(' ')}`);
  const centre = terrain.getChunk(c.x, c.y)!;
  placeCamera(camera, view, centre.heightAt(focus.x, focus.z));

  // tunnel lids: cells touching the cut, middle 70 % of the trench (ends stay open as portals), raw DEM heights
  const lidChunks: TerrainChunk[] = [];
  if (trench && P.get('lid') !== '0') {
    let tris = 0;
    for (const ch of chunks) {
      const nc = ch as unknown as NearChunk;
      const N = nc.N, cell = nc.cell, b = ch.bounds;
      const X = (i: number) => (i === N ? b.maxX : b.minX + i * cell);
      const Z = (j: number) => (j === N ? b.maxZ : b.minZ + j * cell);
      const out: number[] = [];
      for (let j = 0; j < N; j++)
        for (let i = 0; i < N; i++) {
          let cut = false;
          for (const [a, bb] of [[0, 0], [1, 0], [0, 1], [1, 1]]) if (trenchT(X(i + a), Z(j + bb)).d < 5) cut = true;
          if (!cut) continue;
          const u = trenchT((X(i) + X(i + 1)) / 2, (Z(j) + Z(j + 1)) / 2).u;
          if (u < 0.15 || u > 0.85) continue;
          const v = (a: number, bb: number) => out.push(X(i + a), elevation.sampleRaw(X(i + a), Z(j + bb)), Z(j + bb));
          // same split as terrain/grid.ts: (a,d,b) and (a,c,d)
          v(0, 0); v(1, 1); v(1, 0);
          v(0, 0); v(0, 1); v(1, 1);
        }
      if (!out.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
      terrain.addOverlay(ch.tx, ch.ty, g);
      lidChunks.push(ch);
      tris += out.length / 9;
    }
    log(`lids: ${tris} triangles on chunks ${lidChunks.map((c) => `${c.tx},${c.ty}`).join(' ')}`);
  }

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
  if (terrain.getChunk(fcc.x, fcc.y)) {
    c.x = fcc.x;
    c.y = fcc.y;
  }
  const centre2 = terrain.getChunk(c.x, c.y)!;
  // the raycast check compares heightAt with the full-resolution triangles (render LOD is visual only)
  (centre2 as unknown as NearChunk).setUniformLod(1);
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
  (centre2 as unknown as NearChunk).updateLod(focus.x, focus.z, 150, 600, 40);
  log(`seam check: max height mismatch on shared edges ${(seam * 1000).toFixed(3)} mm`);
  // heightAt cost
  const tq = performance.now();
  let acc = 0;
  for (let k = 0; k < 200000; k++) acc += centre2.heightAt(b.minX + rnd() * 1600, b.minZ + rnd() * 1600);
  log(`heightAt: ${(((performance.now() - tq) / 200000) * 1e6).toFixed(0)} ns/call (${acc > 0 ? 'ok' : ''})`);

  if (trench) {
    const mx = (trench.x0 + trench.x1) / 2, mz = (trench.z0 + trench.z1) / 2;
    const tc = terrain.chunkAt(mx, mz)!;
    log(`trench mid: heightAt ${tc.heightAt(mx, mz).toFixed(2)} (raw DEM ${elevation.sampleRaw(mx, mz).toFixed(2)}) → physics keeps the cut`);
    // shading seam check: overlay normals and chunk rim normals vs. the intact (raw DEM) height-field normals
    let maxOv = 0, maxRim = 0, nOv = 0, nRim = 0;
    for (const ch of lidChunks) {
      const nc = ch as unknown as NearChunk;
      const N = nc.N, V = N + 1, cell = nc.cell, b = ch.bounds;
      const X = (i: number) => (i === N ? b.maxX : b.minX + i * cell);
      const Z = (j: number) => (j === N ? b.maxZ : b.minZ + j * cell);
      const ref = (i: number, j: number) => {
        const dx = (elevation.sampleRaw(X(i + 1), Z(j)) - elevation.sampleRaw(X(i - 1), Z(j))) / (2 * cell);
        const dz = (elevation.sampleRaw(X(i), Z(j + 1)) - elevation.sampleRaw(X(i), Z(j - 1))) / (2 * cell);
        const l = Math.hypot(dx, 1, dz);
        return [-dx / l, 1 / l, -dz / l];
      };
      const ov = nc.overlay!;
      const op = ov.geometry.getAttribute('position'), on = ov.geometry.getAttribute('normal');
      const half = (b.maxX - b.minX) / 2;
      const ovSet = new Set<number>();
      for (let k = 0; k < op.count; k++) {
        const i = Math.round((op.getX(k) + half) / cell), j = Math.round((op.getZ(k) + half) / cell);
        ovSet.add(j * V + i);
        const tu = trenchT(X(i), Z(j)).u;
        if (tu < 0.2 || tu > 0.8) continue; // next to the open portal ends the cut is visible on purpose
        const r = ref(i, j);
        maxOv = Math.max(maxOv, Math.abs(on.getX(k) - r[0]) + Math.abs(on.getY(k) - r[1]) + Math.abs(on.getZ(k) - r[2]));
        nOv++;
      }
      // rim: uncut chunk vertices that are overlay vertices (shared by lid and visible chunk triangles)
      const cn = nc.mesh.geometry.getAttribute('normal');
      for (const k of ovSet) {
        const i = k % V, j = Math.floor(k / V);
        const tt = trenchT(X(i), Z(j));
        if (tt.d < 5 || tt.u < 0.2 || tt.u > 0.8) continue; // skip cut verts and the open portal ends
        const r = ref(i, j);
        maxRim = Math.max(maxRim, Math.abs(cn.getX(k) - r[0]) + Math.abs(cn.getY(k) - r[1]) + Math.abs(cn.getZ(k) - r[2]));
        nRim++;
      }
      log(`overlay ${ch.tx},${ch.ty}: shares chunk material ${ov.material === nc.mesh.material}, map is current chunk texture ${ov.material.map === nc.mesh.material.map}, chunk imagery z${nc.texZoom}, visible ${nc.mesh.visible}`);
    }
    log(`seam normals vs intact hill: overlay max err ${maxOv.toExponential(2)} (${nOv} verts), rim chunk verts max err ${maxRim.toExponential(2)} (${nRim} verts)`);
  }
  // split rendered triangles near / far (frustum-culled, as drawn)
  {
    const nearG = terrain.group.getObjectByName('terrain-near')!, farG = terrain.group.getObjectByName('terrain-far')!;
    renderer.info.autoReset = false;
    const measure = () => {
      renderer.info.reset();
      renderer.render(scene, camera);
      return renderer.info.render.triangles;
    };
    farG.visible = false;
    const tn = measure();
    farG.visible = true;
    nearG.visible = false;
    const tf = measure();
    nearG.visible = true;
    renderer.info.autoReset = true;
    log(`drawn triangles: near ${tn}, far ${tf} (lod ${terrain.lodEnabled ? 'on' : 'off'})`);
  }
  // overdraw (fragments rasterised per pixel, depth test off — what log depth shades) per group
  {
    const nearG = terrain.group.getObjectByName('terrain-near')!, farG = terrain.group.getObjectByName('terrain-far')!;
    const W = 320, Hh = Math.round((320 * innerHeight) / innerWidth);
    const rt = new THREE.WebGLRenderTarget(W, Hh, { depthBuffer: false });
    const flat = new THREE.MeshBasicMaterial({
      color: new THREE.Color().setRGB(1 / 255, 1 / 255, 1 / 255, THREE.LinearSRGBColorSpace),
      blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false, transparent: true, fog: false, toneMapped: false,
    });
    const od = (show: THREE.Object3D, mat: (m: THREE.Mesh) => THREE.Material) => {
      const swapped: [THREE.Mesh, THREE.Material][] = [];
      show.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) (swapped.push([m, m.material as THREE.Material]), (m.material = mat(m)));
      });
      const hide = [nearG, farG].filter((g) => g !== show);
      hide.forEach((g) => (g.visible = false));
      const bg = scene.background;
      scene.background = null;
      renderer.setRenderTarget(rt);
      renderer.setClearColor(0, 0);
      renderer.clear();
      renderer.render(scene, camera);
      const px = new Uint8Array(W * Hh * 4);
      renderer.readRenderTargetPixels(rt, 0, 0, W, Hh, px);
      renderer.setRenderTarget(null);
      scene.background = bg;
      hide.forEach((g) => (g.visible = true));
      for (const [m, mm] of swapped) m.material = mm;
      let sum = 0, cov = 0;
      for (let i = 0; i < px.length; i += 4) (sum += px[i]), (cov += px[i] ? 1 : 0);
      return `${(sum / (W * Hh)).toFixed(2)} layers (cover ${((100 * cov) / (W * Hh)).toFixed(0)}%)`;
    };
    log(`overdraw: near ${od(nearG, () => flat)}, far (real vertex shader) ${od(farG, (m) => terrain.debugFarOverdrawMaterial(m))}, far (flat, like the game audit) ${od(farG, () => flat)}`);
    rt.dispose();
  }
  // conservative LOD sink statistics (how much coarse chunks are lowered)
  {
    const all: number[][] = [[], []];
    for (const ch of chunks) {
      const nc = ch as unknown as NearChunk;
      const a = nc.mesh.geometry.getAttribute('lodSink').array as Uint16Array;
      const V = nc.N + 1;
      for (let j = 0; j <= nc.N; j += 2)
        for (let i = 0; i <= nc.N; i += 2) {
          const v = j * V + i;
          all[0].push(a[v * 2] / 1000);
          if (i % 4 === 0 && j % 4 === 0) all[1].push(a[v * 2 + 1] / 1000);
        }
    }
    const q = (v: number[], p: number) => v.sort((x, y) => x - y)[Math.floor((v.length - 1) * p)];
    log(`LOD sink over coarse vertices (m) stride2: median ${q(all[0], 0.5).toFixed(3)} p90 ${q(all[0], 0.9).toFixed(3)} p99 ${q(all[0], 0.99).toFixed(2)} p95 ${q(all[0], 0.95).toFixed(3)} max ${q(all[0], 1).toFixed(2)}; stride4: median ${q(all[1], 0.5).toFixed(3)} p90 ${q(all[1], 0.9).toFixed(3)} p99 ${q(all[1], 0.99).toFixed(2)} p95 ${q(all[1], 0.95).toFixed(3)} max ${q(all[1], 1).toFixed(2)}`);
  }
  // idle check: nothing should be uploaded while the focus stands still
  {
    const u0 = terrain.stats().uploads;
    await new Promise((r) => setTimeout(r, 5000));
    log(`idle 5 s: texture copies ${terrain.stats().uploads - u0}, queued ${terrain.stats().queued}`);
  }
  if (P.get('lodcolor') === '1') {
    terrain.group.traverse((o) => {
      const m = o as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
      if (!m.isMesh || !o.name.startsWith('terrain-chunk')) return;
      const [, , tx, ty] = o.name.split('-').map(Number);
      // vertex colours per block stride: white 1, red 2, blue 4
      const nc = terrain.getChunk(tx, ty) as unknown as NearChunk;
      const nb = nc.N / 32, V = nc.N + 1;
      const uv = m.geometry.getAttribute('uv');
      const col = new Float32Array(uv.count * 3);
      for (let v = 0; v < uv.count; v++) {
        const i = Math.min(nb - 1, Math.floor((uv.getX(v) * nc.N) / 32)), j = Math.min(nb - 1, Math.floor((uv.getY(v) * nc.N) / 32));
        const st = nc.blockStride[j * nb + i];
        col.set(st === 1 ? [1, 1, 1] : st === 2 ? [1, 0.55, 0.55] : [0.55, 0.55, 1], v * 3);
      }
      void V;
      m.geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
      m.material.vertexColors = true;
      m.material.needsUpdate = true;
    });
  }
  const st = terrain.stats();
  log(`stats ${JSON.stringify(st)}`);
  log(`renderer: calls ${renderer.info.render.calls} tris ${renderer.info.render.triangles} textures ${renderer.info.memory.textures} geometries ${renderer.info.memory.geometries}`);
  log(`frames ${frames}, max update() ${updMs.toFixed(2)} ms`);
  log(`attribution: ${terrain.attribution()}`);
  (window as unknown as Record<string, unknown>).__terrain = terrain;
  (window as unknown as Record<string, unknown>).__stats = st;
  if (P.get('removeLid') === '1' && lidChunks.length) {
    const ch = lidChunks[0] as unknown as NearChunk;
    let disposed = false;
    ch.overlay!.geometry.addEventListener('dispose', () => (disposed = true));
    const g0 = renderer.info.memory.geometries;
    terrain.removeChunk(ch.tx, ch.ty);
    renderer.render(scene, camera);
    log(`removeChunk(${ch.tx},${ch.ty}): overlay geometry disposed ${disposed}, overlay detached ${ch.overlay === null}, geometries ${g0} → ${renderer.info.memory.geometries}`);
  }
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

let trenchRef: { x0: number; z0: number; x1: number; z1: number } | null = null;
let trenchHeight: ((x: number, z: number) => number) | null = null;
function placeCamera(camera: THREE.PerspectiveCamera, v: string, h: number, ox = 0, oz = 0) {
  const heading = (num('heading', v === 'ground' ? 140 : 150) * Math.PI) / 180;
  const pitch = (num('pitch', v === 'ground' ? -1 : v === 'city' ? -25 : -22) * Math.PI) / 180;
  const fwd = new THREE.Vector3(Math.sin(heading) * Math.cos(pitch), Math.sin(pitch), -Math.cos(heading) * Math.cos(pitch));
  let pos: THREE.Vector3;
  if ((v === 'trench' || v === 'trenchg') && trenchRef) {
    const t = trenchRef;
    const mx = (t.x0 + t.x1) / 2, mz = (t.z0 + t.z1) / 2;
    const ux = t.x1 - t.x0, uz = t.z1 - t.z0, l = Math.hypot(ux, uz);
    const side = num('side', 1);
    const px = (-uz / l) * side, pz = (ux / l) * side; // perpendicular
    const back = num('back', v === 'trench' ? 220 : 60);
    const ca = num('camAlong', num('along', 0));
    const ex = mx + px * back + (ux / l) * ca, ez = mz + pz * back + (uz / l) * ca;
    const ground = trenchHeight!(ex, ez);
    pos = new THREE.Vector3(ex, ground + num('alt', v === 'trench' ? 140 : 1.6), ez);
    camera.position.copy(pos);
    const lx = mx + (ux / l) * num('along', 0), lz = mz + (uz / l) * num('along', 0);
    camera.lookAt(lx, trenchHeight!(lx, lz) + num('lookUp', 0), lz);
    return;
  }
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
