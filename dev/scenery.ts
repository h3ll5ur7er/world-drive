// Scenery + environment harness on real chunks with a stand-in terrain.
// URL params:
//   view=<preset>|custom, t=<hours>, q=low|medium|high, log=1, far=0 (no distant terrain), frames=<n>
//   custom camera: ex,ey,ez (eye; ey = metres above ground) tx,ty,tz (target; ty above ground), fov
//   at=lat,lon  centre chunk (default: Thun station); grid=1|3 chunks per side; with `at`, ex/ez/tx/tz are relative to it
//   before=1    use the pre-LOD modules (dev/scenery.before/) as a baseline
//   measure=1   per-pass counts (main / trees / shadow) via renderer.info
//   path=auto   drive along the most wooded road of the centre chunk: steps=<n>, spacing=<m>
//   bench=1, stab=1 (shadow stability), logdepth=0 to disable the logarithmic depth buffer
import * as THREE from 'three';
import { DEFAULT_START, SOURCES, fillUrl } from '../src/core/config';
import { CHUNK_ZOOM, GeoFrame } from '../src/core/geo';
import type { GroundHit, GroundSampler, Quality, VectorChunk } from '../src/core/types';
import { ElevationSource } from '../src/data/elevation';
import { VectorTileSource } from '../src/data/vectorTiles';
import * as NewScenery from '../src/world/scenery';
import * as NewEnv from '../src/world/environment';
import { GridSpec, pointInRing, rasterizePolyline } from '../src/world/scenery/util';
import { liveLodCount } from '../src/world/scenery/lodState';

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
  custom: { e: [0, 3, 0], t: [50, 3, 0] },
};

interface ChunkData {
  tx: number;
  ty: number;
  b: { minX: number; minZ: number; maxX: number; maxZ: number };
  vc: VectorChunk;
  heightAt(x: number, z: number): number;
  ground: GroundSampler;
  sc: { group: THREE.Group; stats: any; prisms: unknown[]; cylinders: unknown[]; dispose(): void; lodInfo?(): { treeTriangles: number; shadowBuildingTriangles: number } };
}

async function main() {
  const q = (params.get('q') ?? 'medium') as Quality;
  const before = params.get('before') === '1';
  const S: any = before ? await import('./scenery.before/world/scenery/index') : NewScenery;
  const E: any = before ? await import('./scenery.before/world/environment/index') : NewEnv;
  const frame = new GeoFrame(DEFAULT_START.lat, DEFAULT_START.lon);
  const elev = new ElevationSource(frame);
  const vec = new VectorTileSource(frame);
  let ox = 0;
  let oz = 0;
  if (params.has('at')) {
    const [la, lo] = params.get('at')!.split(',').map(Number);
    const p = frame.toLocal(la, lo);
    ox = p.x;
    oz = p.z;
  }
  const gridN = num('grid', 1);
  const half = (gridN - 1) >> 1;
  const centre = frame.tileAt(ox, oz, CHUNK_ZOOM);
  log(`${before ? 'BEFORE (pre-LOD)' : 'AFTER'} q=${q} centre tile ${centre.x}/${centre.y} grid ${gridN}×${gridN}`);

  const wantFar = params.get('far') !== '0';
  const farElev = new ElevationSource(frame, 10);
  const R = 45000;
  const tiles: { tx: number; ty: number }[] = [];
  for (let dy = -half; dy <= half; dy++) for (let dx = -half; dx <= half; dx++) tiles.push({ tx: centre.x + dx, ty: centre.y + dy });
  const all = frame.tileBounds(CHUNK_ZOOM, centre.x - half, centre.y - half);
  const all2 = frame.tileBounds(CHUNK_ZOOM, centre.x + half, centre.y + half);
  const vcs = await Promise.all([
    elev.ensureArea(all.minX - 100, all.minZ - 100, all2.maxX + 100, all2.maxZ + 100),
    wantFar ? farElev.ensureArea(ox - R, oz - R, ox + R, oz + R) : Promise.resolve(),
    ...tiles.map((t) => vec.load(t.tx, t.ty)),
  ]);

  // ── renderer / scene ──
  const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: params.get('logdepth') !== '0' });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(num('fov', 55), innerWidth / innerHeight, 0.3, 200000);
  const env = new E.Environment(scene, renderer, { quality: q, lat: DEFAULT_START.lat, lon: DEFAULT_START.lon });
  env.setTimeOfDay(num('t', 14));

  const chunks: ChunkData[] = [];
  const HW: Record<string, number> = { motorway: 12, trunk: 9, primary: 6, secondary: 5.5, tertiary: 4.5, minor: 3.5, service: 2.5, track: 2, path: 1, rail: 2.5 };
  let blockedCalls = 0;
  for (let ci = 0; ci < tiles.length; ci++) {
    const { tx, ty } = tiles[ci];
    const vc = vcs[ci + 2] as VectorChunk | null;
    if (!vc) throw new Error('no vector chunk');
    const b = vc.bounds;
    const water = S.buildWater(vc, elev, { quality: q });
    // stand-in terrain
    const N = 257;
    const size = b.maxX - b.minX;
    const step = size / (N - 1);
    const heights = new Float32Array(N * N);
    for (let j = 0; j < N; j++)
      for (let i = 0; i < N; i++) {
        const x = b.minX + i * step;
        const z = b.minZ + j * step;
        heights[j * N + i] = water.deform(x, z, elev.sampleRaw(x, z));
      }
    const heightAt = (x: number, z: number) => {
      const fx = Math.min(N - 1.001, Math.max(0, (x - b.minX) / step));
      const fz = Math.min(N - 1.001, Math.max(0, (z - b.minZ) / step));
      const i = Math.floor(fx);
      const j = Math.floor(fz);
      const u = fx - i;
      const v = fz - j;
      const k = j * N + i;
      if (u + v <= 1) return heights[k] + (heights[k + 1] - heights[k]) * u + (heights[k + N] - heights[k]) * v;
      return heights[k + N + 1] + (heights[k + N] - heights[k + N + 1]) * (1 - u) + (heights[k + 1] - heights[k + N + 1]) * (1 - v);
    };
    const ground: GroundSampler = {
      heightAt,
      sample(x: number, z: number, out: GroundHit) {
        out.height = heightAt(x, z);
        out.nx = 0;
        out.ny = 1;
        out.nz = 0;
        return true;
      },
    };
    const rg = new GridSpec(b.minX - 30, b.minZ - 30, b.maxX + 30, b.maxZ + 30, 2);
    const rmask = new Uint8Array(rg.nx * rg.nz);
    for (const r of vc.roads) if (r.brunnel !== 'tunnel') rasterizePolyline(rg, rmask, r.points, HW[r.cls] ?? 2, 1);
    const isBlocked = (x: number, z: number, r: number) => {
      blockedCalls++;
      for (const [dx, dz] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]) {
        const k = rg.index(x + dx, z + dz);
        if (k >= 0 && rmask[k]) return true;
        if (water.isWater(x + dx, z + dz)) return true;
      }
      return false;
    };

    // terrain mesh with imagery (z16 for a single chunk, z15 for a grid)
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
    const iz = gridN > 1 ? 15 : 16;
    const nt = 2 ** (iz - CHUNK_ZOOM);
    const imgCanvas = document.createElement('canvas');
    imgCanvas.width = imgCanvas.height = nt * 256;
    const ictx = imgCanvas.getContext('2d')!;
    ictx.fillStyle = '#6a7a50';
    ictx.fillRect(0, 0, nt * 256, nt * 256);
    const jobs: Promise<void>[] = [];
    for (let dy = 0; dy < nt; dy++)
      for (let dx = 0; dx < nt; dx++)
        jobs.push(
          fetch(fillUrl(SOURCES.imagery.swissimage.url, iz, tx * nt + dx, ty * nt + dy))
            .then((r) => r.blob())
            .then((bl) => createImageBitmap(bl))
            .then((bmp) => ictx.drawImage(bmp, dx * 256, dy * 256, 256, 256))
            .catch(() => {}),
        );
    await Promise.all(jobs);
    const imgTex = new THREE.CanvasTexture(imgCanvas);
    imgTex.colorSpace = THREE.SRGBColorSpace;
    imgTex.anisotropy = 8;
    const terrain = new THREE.Mesh(tgeo, new THREE.MeshStandardMaterial({ map: imgTex, roughness: 1, metalness: 0 }));
    terrain.name = 'terrain';
    terrain.receiveShadow = true;
    scene.add(terrain);
    scene.add(water.group);

    if (params.get('bench') === '1') {
      const s0 = await S.buildScenery(vc, ground, { quality: q, isBlocked });
      log(`scenery (cold): busy ${s0.stats.busyMs.toFixed(1)} ms, buildings ${s0.stats.buildings.ms.toFixed(1)} trees ${s0.stats.trees.ms.toFixed(1)}`);
      s0.dispose();
    }
    const sc = await S.buildScenery(vc, ground, { quality: q, isBlocked });
    scene.add(sc.group);
    const s = sc.stats;
    log(
      `chunk ${tx}/${ty}: water ${water.stats.ms.toFixed(0)} ms; scenery busy ${s.busyMs.toFixed(1)} ms, max slice ${s.maxSliceMs.toFixed(1)} ms; buildings ${s.buildings.buildings} (${s.buildings.wallTris + s.buildings.roofTris} tris, ${s.buildings.ms.toFixed(0)} ms); trees ${s.trees.instances} [${s.trees.perSpecies.join('/')}] ${s.trees.ms.toFixed(0)} ms, colliders ${s.trees.colliders}`,
    );
    chunks.push({ tx, ty, b, vc, heightAt, ground, sc });
  }
  const chunkAt = (x: number, z: number) => chunks.find((c) => x >= c.b.minX && x < c.b.maxX && z >= c.b.minZ && z < c.b.maxZ) ?? chunks[(chunks.length - 1) >> 1];
  const heightAt = (x: number, z: number) => chunkAt(x, z).heightAt(x, z);

  if (wantFar) {
    const FN = 220;
    const fgeo = new THREE.PlaneGeometry(2 * R, 2 * R, FN - 1, FN - 1);
    fgeo.rotateX(-Math.PI / 2);
    fgeo.translate(ox, 0, oz);
    const fp = fgeo.getAttribute('position');
    const cols = new Float32Array(fp.count * 3);
    const cc = new THREE.Color();
    for (let k = 0; k < fp.count; k++) {
      const x = fp.getX(k);
      const z = fp.getZ(k);
      let h = farElev.sampleRaw(x, z);
      if (!(h === h)) h = 500;
      const inside = x > all.minX - 300 && x < all2.maxX + 300 && z > all.minZ - 300 && z < all2.maxZ + 300;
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
    far.name = 'far-terrain';
    scene.add(far);
  }

  // ── camera ──
  const name = params.get('view') ?? (params.has('at') ? 'custom' : 'overview');
  const v = VIEWS[name] ?? VIEWS.overview;
  const e = [ox + num('ex', v.e[0]), num('ey', v.e[1]), oz + num('ez', v.e[2])];
  const t = [ox + num('tx', v.t[0]), num('ty', v.t[1]), oz + num('tz', v.t[2])];
  if (v.fov && !params.has('fov')) camera.fov = v.fov;
  const place = (ex: number, ey: number, ez: number, tx: number, ty: number, tz: number) => {
    camera.position.set(ex, heightAt(ex, ez) + ey, ez);
    camera.lookAt(tx, heightAt(tx, tz) + ty, tz);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  };
  place(e[0], e[1], e[2], t[0], t[1], t[2]);

  const focus = new THREE.Vector3(t[0], heightAt(t[0], t[2]), t[2]);
  const box = new THREE.Mesh(new THREE.BoxGeometry(1.78, 1.4, 4.25), new THREE.MeshStandardMaterial({ color: 0xc02020, roughness: 0.35, metalness: 0.3 }));
  box.castShadow = box.receiveShadow = true;
  box.visible = params.get('box') !== '0';
  scene.add(box);
  const setFocus = (x: number, z: number) => {
    focus.set(x, heightAt(x, z), z);
    box.position.set(focus.x, focus.y + 0.75, focus.z);
  };
  setFocus(t[0], t[2]);

  if (params.has('only')) {
    // debug: show a single tree LOD (shared materials → all chunks)
    const only = params.get('only')!;
    scene.traverse((o) => {
      if (!o.name.startsWith('trees')) return;
      const m = (o as THREE.Mesh).material as THREE.Material;
      const lod = o.name.startsWith('trees-near') ? 'near' : o.name === 'trees-mid' ? 'mid' : 'far';
      m.visible = lod === only;
    });
  }
  const info = renderer.info;
  const isTree = (o: THREE.Object3D) => o.name.startsWith('trees');
  const treeObjs: THREE.Object3D[] = [];
  scene.traverse((o) => isTree(o) && treeObjs.push(o));
  const measure = (label: string) => {
    env.update(focus, camera, 1 / 60);
    const sm = renderer.shadowMap;
    const auto = sm.autoUpdate;
    sm.autoUpdate = false;
    const vis = treeObjs.map((o) => o.visible);
    const run = (shadow: boolean, trees: boolean) => {
      treeObjs.forEach((o, i) => (o.visible = trees && vis[i]));
      sm.needsUpdate = shadow;
      renderer.render(scene, camera);
      return { calls: info.render.calls, tris: info.render.triangles };
    };
    const a = run(true, true); // full frame incl. shadow pass
    const m = run(false, true); // main pass only
    const sn = run(true, false);
    const mn = run(false, false);
    treeObjs.forEach((o, i) => (o.visible = vis[i]));
    sm.autoUpdate = auto;
    const r = {
      label,
      main: m,
      shadow: { calls: a.calls - m.calls, tris: a.tris - m.tris },
      trees: { calls: m.calls - mn.calls, tris: m.tris - mn.tris },
      treeShadow: { calls: a.calls - m.calls - (sn.calls - mn.calls), tris: a.tris - m.tris - (sn.tris - mn.tris) },
      treeSubmitted: chunks.reduce((s, c) => s + (c.sc.lodInfo ? c.sc.lodInfo().treeTriangles : 0), 0),
      shadowBuildingProxyTris: chunks.reduce((s, c) => s + (c.sc.lodInfo ? c.sc.lodInfo().shadowBuildingTriangles : 0), 0),
    };
    log(`[measure] ${JSON.stringify(r)}`);
    return r;
  };

  const results: unknown[] = [];
  if (params.get('path') === 'auto') {
    // the most wooded drivable road of the centre chunk
    const cc = chunks[(chunks.length - 1) >> 1];
    const woods = cc.vc.landcover.filter((a) => a.cls === 'wood').flatMap((a) => a.polygons);
    const inWood = (x: number, z: number) => woods.some((p) => pointInRing(p[0], x, z) && !p.slice(1).some((h) => pointInRing(h, x, z)));
    let best: Float32Array | null = null;
    let bestScore = 0;
    for (const r of cc.vc.roads) {
      if (!['secondary', 'tertiary', 'minor', 'service', 'track'].includes(r.cls) || r.brunnel !== 'none') continue;
      let sc = 0;
      for (let i = 0; i + 3 < r.points.length; i += 2) {
        const l = Math.hypot(r.points[i + 2] - r.points[i], r.points[i + 3] - r.points[i + 1]);
        if (inWood(r.points[i], r.points[i + 1])) sc += l;
      }
      if (sc > bestScore) (bestScore = sc), (best = r.points);
    }
    if (!best) throw new Error('no wooded road');
    log(`path: wooded road with ${bestScore.toFixed(0)} m inside wood, starts at ${best[0].toFixed(0)},${best[1].toFixed(0)}`);
    // resample along the polyline
    const steps = num('steps', 5);
    const spacing = num('spacing', 40);
    const pts: number[] = [];
    let acc = 0;
    let want = 0;
    for (let i = 0; i + 3 < best.length && pts.length < (steps + 1) * 2; i += 2) {
      const x0 = best[i], z0 = best[i + 1], x1 = best[i + 2], z1 = best[i + 3];
      const l = Math.hypot(x1 - x0, z1 - z0);
      while (want <= acc + l && pts.length < (steps + 1) * 2) {
        const u = (want - acc) / l;
        pts.push(x0 + (x1 - x0) * u, z0 + (z1 - z0) * u);
        want += spacing;
      }
      acc += l;
    }
    for (let k = 0; k + 3 < pts.length; k += 2) {
      const x = pts[k], z = pts[k + 1], nx = pts[k + 2], nz = pts[k + 3];
      const d = Math.hypot(nx - x, nz - z) || 1;
      setFocus(x, z);
      place(x - ((nx - x) / d) * 7, 2.6, z - ((nz - z) / d) * 7, x + ((nx - x) / d) * 60, 2, z + ((nz - z) / d) * 60);
      for (let f = 0; f < 2; f++) {
        env.update(focus, camera, 1 / 60);
        renderer.render(scene, camera);
      }
      results.push(measure(`step ${k / 2} @ ${x.toFixed(0)},${z.toFixed(0)}`));
      if (params.has('shots')) {
        const url = renderer.domElement.toDataURL('image/jpeg', 0.8);
        (window as any).__frames = (window as any).__frames ?? [];
        (window as any).__frames.push(url);
      }
    }
  }

  const frames = num('frames', 3);
  let tPrev = performance.now();
  for (let f = 0; f < frames; f++) {
    const now = performance.now();
    env.update(focus, camera, f === 0 ? 0.6 : (now - tPrev) / 1000);
    tPrev = now;
    renderer.render(scene, camera);
    await new Promise((r) => requestAnimationFrame(r));
  }
  if (params.get('measure') === '1') results.push(measure('final'));
  env.update(focus, camera, 0.016);
  renderer.render(scene, camera);
  log(`frame: calls ${info.render.calls}, tris ${info.render.triangles}; sun ${env.sunDirection.toArray().map((x: number) => x.toFixed(2)).join(',')} night ${env.isNight}`);

  if (params.get('stab') === '1') {
    const gl = renderer.getContext();
    const W = gl.drawingBufferWidth, Hh = gl.drawingBufferHeight;
    const grab = () => {
      renderer.shadowMap.needsUpdate = true;
      renderer.render(scene, camera);
      const px = new Uint8Array(W * Hh * 4);
      gl.readPixels(0, 0, W, Hh, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    box.visible = false;
    env.update(focus, camera, 0);
    const a0 = grab();
    for (const [dx, dz] of [[0.011, 0.007], [0.37, -0.23], [1.913, 2.71], [40, 30]]) {
      env.update(focus.clone().add(new THREE.Vector3(dx, 0, dz)), camera, 0);
      const a1 = grab();
      let diff = 0;
      for (let i = 0; i < a0.length; i += 4) if (Math.abs(a0[i] - a1[i]) + Math.abs(a0[i + 1] - a1[i + 1]) + Math.abs(a0[i + 2] - a1[i + 2]) > 6) diff++;
      log(`shadow stability: focus moved ${dx},${dz} m → ${diff} of ${W * Hh} pixels changed`);
    }
  }
  (window as any).__stats = { results, chunks: chunks.map((c) => c.sc.stats), blockedCalls };
  (window as any).__dispose = () => {
    const before = { ...renderer.info.memory };
    for (const c of chunks) c.sc.dispose();
    renderer.render(scene, camera);
    return { before, after: { ...renderer.info.memory }, liveLod: liveLodCount() };
  };
  (window as any).__ready = true;
}

main().catch((e) => {
  log('ERROR ' + (e as Error).stack);
  (window as unknown as { __ready: boolean }).__ready = true;
});
