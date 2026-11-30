/**
 * Signs / signals harness.
 *
 * URL params:
 *   view=junction|sheet|atlas     (default junction)
 *   cam=driver|overview|roundabout|zebra|slope|side|x,y,z,tx,ty,tz   camera for view=junction (default driver)
 *   region=ch|us|gb               region (sign style, units, red+amber)   night=1   lht=1   flat=1
 *   t=seconds                     signal clock (default 2)
 *   data=0                        no injected OSM data (graph fallback rules)
 * Exposes window.__signs, window.__stats, window.__ready.
 */
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GeoFrame } from '../src/core/geo';
import type { GroundHit, GroundSampler, VehicleTelemetry } from '../src/core/types';
import { RoadSigns } from '../src/signs';
import { buildAtlas } from '../src/signs/atlas';
import type { OsmCtl, OsmWay, TileData } from '../src/signs/overpass';
import { regionAt } from '../src/signs/region';
import { SignsRenderer } from '../src/signs/render';
import { RuleSet } from '../src/signs/ruleset';
import { ActorRegistry } from '../src/sim/actors';
import { buildTown } from '../src/traffic/testgraph';

const P = new URLSearchParams(location.search);
const night = P.get('night') === '1';
const flat = P.get('flat') === '1';
const view = P.get('view') ?? 'junction';
const regionName = P.get('region') ?? 'ch';
const ORIGINS: Record<string, [number, number]> = { ch: [46.7548, 7.6296], us: [40.7128, -74.006], gb: [51.5072, -0.1276] };
const [lat0, lon0] = ORIGINS[regionName] ?? ORIGINS.ch;
const frame = new GeoFrame(lat0, lon0);
const region = regionAt(lat0, lon0);
const h = flat ? () => 0 : (x: number, z: number) => 5 * Math.sin(x / 90) + 3 * Math.cos(z / 70);
const log = document.getElementById('log')!;
const W = window as unknown as Record<string, unknown>;

if (view === 'atlas') {
  const div = document.createElement('div');
  div.id = 'atlas';
  document.body.appendChild(div);
  for (const [st, mph] of [['eu', false], ['eu', true], ['us', true]] as const) {
    const a = buildAtlas(st, mph);
    a.canvas.title = `${st} ${mph ? 'mph' : 'km/h'}`;
    div.appendChild(a.canvas);
  }
  W.__ready = true;
} else {
  await run();
}

async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = night ? 1.5 : 1.0;
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const sky = new THREE.Color(night ? 0x05070d : 0x9cc3e6);
  scene.background = sky;
  scene.fog = new THREE.Fog(sky, 300, 1400);
  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = night ? 0.03 : 0.6;
  scene.add(new THREE.HemisphereLight(night ? 0x223355 : 0xcfe2ff, night ? 0x050505 : 0x50524a, night ? 0.06 : 0.9));
  const sun = new THREE.DirectionalLight(night ? 0x8899cc : 0xfff3e0, night ? 0.05 : 2.4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const sc = sun.shadow.camera;
  sc.left = sc.bottom = -80;
  sc.right = sc.top = 80;
  sc.far = 400;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  scene.add(sun, sun.target);
  const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.3, 3000);
  const ground: GroundSampler = {
    sample(x: number, z: number, out: GroundHit): boolean {
      out.height = h(x, z);
      out.nx = 0; out.ny = 1; out.nz = 0; out.onRoad = true;
      return true;
    },
    heightAt: (x, z) => h(x, z),
  };
  const stats: Record<string, unknown> = { region: region.code };

  if (view === 'sheet') {
    // every face of the region's set on its own post, in rows facing the camera
    const r = new SignsRenderer(scene, ground, region.style, region.mph, 'high');
    const R = new RuleSet();
    const faces = r.atlas.faces;
    const cols = 9;
    faces.forEach((f, i) => {
      const c = i % cols, row = Math.floor(i / cols);
      const size = f.startsWith('limit') && region.style === 'us' ? 0.8 : f === 'giveway' || f === 'yield' ? 0.9 : 0.7;
      R.posts.push({ x: (c - (cols - 1) / 2) * 1.05, y: 0, z: -row * 0.02, h: 0.4 + row * 1.0 + size, yaw: 0, faces: [{ face: f, size, cy: 0.4 + (row * 1.0) + size / 2 }] });
    });
    r.build(R);
    r.setNight(night);
    const g = new THREE.Mesh(new THREE.PlaneGeometry(60, 30), new THREE.MeshStandardMaterial({ color: 0x55704a }));
    g.rotateX(-Math.PI / 2);
    scene.add(g);
    const rows = Math.ceil(faces.length / cols);
    camera.position.set(0, 0.4 + rows * 0.5, 7.5);
    camera.lookAt(0, 0.4 + rows * 0.5, 0);
    sun.position.set(10, 30, 40);
    stats.faces = faces.length;
  } else {
    const graph = buildTown(h);
    // terrain + road ribbons
    {
      const g = new THREE.PlaneGeometry(1000, 700, 200, 140);
      g.rotateX(-Math.PI / 2);
      g.translate(100, 0, 0);
      const p = g.getAttribute('position');
      for (let i = 0; i < p.count; i++) p.setY(i, h(p.getX(i), p.getZ(i)) - 0.05);
      g.computeVertexNormals();
      const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: night ? 0x1c2418 : 0x55704a, roughness: 1 }));
      m.receiveShadow = true;
      scene.add(m);
      const pos: number[] = [];
      for (const e of graph.edges.values()) {
        for (let i = 0; i + 1 < e.n; i++) {
          const dx = e.x[i + 1] - e.x[i], dz = e.z[i + 1] - e.z[i];
          const l = Math.hypot(dx, dz) || 1;
          const nx = (-dz / l) * e.halfWidth, nz = (dx / l) * e.halfWidth;
          const a = [e.x[i] - nx, e.y[i], e.z[i] - nz], b = [e.x[i] + nx, e.y[i], e.z[i] + nz];
          const c = [e.x[i + 1] + nx, e.y[i + 1], e.z[i + 1] + nz], d = [e.x[i + 1] - nx, e.y[i + 1], e.z[i + 1] - nz];
          pos.push(...a, ...c, ...b, ...a, ...d, ...c);
        }
      }
      for (const n of graph.nodes.values()) {
        if (n.edges.length < 2) continue;
        let r = 0;
        for (const id of n.edges) r = Math.max(r, graph.edges.get(id)!.halfWidth);
        const N = 16;
        for (let i = 0; i < N; i++) {
          const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
          pos.push(n.x, n.y + 0.005, n.z, n.x + Math.cos(a1) * r, n.y + 0.005, n.z + Math.sin(a1) * r, n.x + Math.cos(a0) * r, n.y + 0.005, n.z + Math.sin(a0) * r);
        }
      }
      const rg = new THREE.BufferGeometry();
      rg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      rg.computeVertexNormals();
      const road = new THREE.Mesh(rg, new THREE.MeshStandardMaterial({ color: 0x3a3c40, roughness: 0.9, side: THREE.DoubleSide }));
      road.receiveShadow = true;
      scene.add(road);
    }
    // OSM-like data for the town
    const n = (id: number, x: number, z: number, kind: OsmCtl['kind'], extra: Partial<OsmCtl> = {}): OsmCtl => ({ id, x, z, kind, crossing: 'none', dir: 0, ...extra });
    const w = (id: number, pts: number[], kmh: number): OsmWay => ({ id, xz: new Float32Array(pts), ids: pts.filter((_, i) => i % 2 === 0).map((_, i) => id * 100 + i), fwd: kmh / 3.6, back: kmh / 3.6, name: '', highway: 'x' });
    const ways: OsmWay[] = [w(1, [-200, 0, 284, 0], 50)];
    let id = 2;
    for (const x of [-200, -100, 0, 100, 200]) ways.push(w(id++, [x, -200, x, 200], 30));
    for (const z of [-200, -100, 100, 200]) ways.push(w(id++, [-200, z, 200, z], 30));
    const data: TileData = {
      nodes: [
        n(1, 92, 2, 'signals'), // junction (100,0)
        n(2, 1.5, -108, 'stop'), // Weg 0 southbound into (0,-100)
        n(3, -98.5, -9, 'giveway'), // one-way Einbahn into the main road
        n(4, 101.5, -9, 'giveway'),
        n(5, 50, 0.5, 'crossing', { crossing: 'zebra' }),
        n(6, 150, 0, 'crossing', { crossing: 'signals' }),
        n(7, 0, 100, 'mini_roundabout'),
      ],
      ways,
    };
    const toasts: string[] = [];
    const signs = new RoadSigns(
      { scene, frame, graph, ground, actors: new ActorRegistry(), quality: 'high', leftHandTraffic: P.get('lht') === '1', toast: (t) => toasts.push(t) },
      { data: P.get('data') === '0' ? () => null : () => data },
    );
    signs.setNight(night);
    W.__signs = signs;
    const CAMS: Record<string, number[]> = {
      driver: [62, 1.25, 1.9, 100, 1.6, 1.0],
      far: [20, 1.25, 1.9, 100, 1.6, 1.0],
      overview: [60, 70, 60, 100, 0, 0],
      side: [112, 3, 14, 96, 1.5, -2],
      roundabout: [255, 1.3, 1.9, 300, 1.5, 0],
      zebra: [30, 1.3, 1.9, 60, 1.0, 0],
      slope: [0, 1.3, -60, 0, 1.6, -100],
      west: [-140, 1.3, 1.9, -100, 1.5, 0],
    };
    const cam = P.get('cam') ?? 'driver';
    const [cx, cy, cz, tx, ty, tz] = CAMS[cam] ?? cam.split(',').map(Number);
    camera.position.set(cx, h(cx, cz) + cy, cz);
    camera.lookAt(tx, h(tx, tz) + ty, tz);
    camera.updateMatrixWorld();
    sun.position.set(tx + 60, h(tx, tz) + 120, tz + 40);
    sun.target.position.set(tx, h(tx, tz), tz);
    sun.target.updateMatrixWorld();
    const tel = {
      spec: { length: 4.4 },
      position: new THREE.Vector3(cx, h(cx, cz), cz),
      quaternion: new THREE.Quaternion(),
      velocity: new THREE.Vector3(),
      speed: 0,
    } as unknown as VehicleTelemetry;
    signs.update(tel, 0.016, camera);
    signs.advance(Number(P.get('t') ?? 2));
    signs.update(tel, 0.016, camera);
    const st = signs.stats();
    stats.rules = st.rules;
    stats.render = st.render;
    const j = [...graph.nodes.values()].find((q) => Math.hypot(q.x - 100, q.z) < 1)!;
    stats.lights = j.edges.map((e) => `${e}:${signs.controlAt(j.id, e)}/${signs.signalAt(j.id, e)}`);
    stats.limitMain = Math.round(signs.speedLimit(graph.nearestEdge(60, 0, 5)!.edge, 0, 1) * 3.6);
    if (P.get('bench') === '1') {
      const N = 2000;
      const t0 = performance.now();
      for (let k = 0; k < N; k++) signs.update(tel, 1 / 60, camera);
      stats.updateMs = Math.round(((performance.now() - t0) / N) * 1000) / 1000;
      const t1 = performance.now();
      signs.rebuild();
      stats.rebuildMs = Math.round((performance.now() - t1) * 10) / 10;
    }
    let last = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (P.get('live') === '1') signs.update(tel, dt, camera);
      renderer.render(scene, camera);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
  renderer.info.autoReset = false;
  renderer.info.reset();
  renderer.render(scene, camera);
  stats.calls = renderer.info.render.calls;
  stats.tris = renderer.info.render.triangles;
  W.__stats = stats;
  log.textContent = JSON.stringify(stats).slice(0, 600);
  W.__ready = true;
}
