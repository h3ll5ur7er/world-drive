/**
 * AI traffic harness: the synthetic town from src/traffic/testgraph.ts (5×5 grid,
 * main road, roundabout, one-way, dead end) on a hilly stand-in ground.
 *
 * URL params:
 *   view=junction|roundabout|corner|overview|cars   camera preset (default junction)
 *   cam=x,y,z,tx,ty,tz      explicit camera
 *   t=seconds               pre-simulate before the first frame (default 40)
 *   density=light|normal|busy   (default busy)   q=low|medium|high
 *   night=1   lht=1   flat=1   seed=n
 *   player=1                put a stationary player car on the main road west of the junction (cars queue behind it)
 *   live=1                  keep simulating in real time (default: frozen after warm-up, for screenshots)
 *   bench=1                 measure update() CPU time over 600 frames
 * Exposes window.__traffic, window.__stats, window.__ready.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { DEFAULT_CAR } from '../src/core/config';
import type { Density, GroundHit, GroundSampler, Quality, VehicleTelemetry } from '../src/core/types';
import { ActorRegistry, makeActor } from '../src/sim/actors';
import { Traffic } from '../src/traffic';
import { buildTown } from '../src/traffic/testgraph';

const P = new URLSearchParams(location.search);
const night = P.get('night') === '1';
const flat = P.get('flat') === '1';
const h = flat ? () => 0 : (x: number, z: number) => 5 * Math.sin(x / 90) + 3 * Math.cos(z / 70);
const log = document.getElementById('log')!;

await RAPIER.init();

const renderer = new THREE.WebGLRenderer({ antialias: true });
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
scene.fog = new THREE.Fog(sky, 250, 1200);
const pm = new THREE.PMREMGenerator(renderer);
scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = night ? 0.03 : 0.6;
scene.add(new THREE.HemisphereLight(night ? 0x223355 : 0xcfe2ff, night ? 0x050505 : 0x50524a, night ? 0.05 : 0.9));
const sun = new THREE.DirectionalLight(night ? 0x8899cc : 0xfff3e0, night ? 0.05 : 2.4);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
const sc = sun.shadow.camera;
sc.left = sc.bottom = -70;
sc.right = sc.top = 70;
sc.far = 400;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.03;
scene.add(sun, sun.target);

// ── graph + ground + road ribbons
const graph = buildTown(h);
const ground: GroundSampler = {
  sample(x: number, z: number, out: GroundHit): boolean {
    const e = 0.05;
    const dx = (h(x + e, z) - h(x - e, z)) / (2 * e), dz = (h(x, z + e) - h(x, z - e)) / (2 * e);
    const l = Math.hypot(dx, 1, dz);
    out.height = h(x, z); out.nx = -dx / l; out.ny = 1 / l; out.nz = -dz / l; out.onRoad = true;
    return true;
  },
  heightAt: (x, z) => h(x, z),
};
{
  // terrain
  const g = new THREE.PlaneGeometry(1000, 700, 200, 140);
  g.rotateX(-Math.PI / 2);
  g.translate(100, 0, 0);
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) p.setY(i, h(p.getX(i), p.getZ(i)) - 0.05);
  g.computeVertexNormals();
  const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: night ? 0x1c2418 : 0x55704a, roughness: 1 }));
  m.receiveShadow = true;
  scene.add(m);
  // roads: a ribbon per edge + a disc per junction node
  const pos: number[] = [];
  for (const e of graph.edges.values()) {
    for (let i = 0; i + 1 < e.n; i++) {
      const dx = e.x[i + 1] - e.x[i], dz = e.z[i + 1] - e.z[i];
      const l = Math.hypot(dx, dz) || 1;
      const nx = (-dz / l) * e.halfWidth, nz = (dx / l) * e.halfWidth;
      const a = [e.x[i] - nx, e.y[i] + 0.02, e.z[i] - nz], b = [e.x[i] + nx, e.y[i] + 0.02, e.z[i] + nz];
      const c = [e.x[i + 1] + nx, e.y[i + 1] + 0.02, e.z[i + 1] + nz], d = [e.x[i + 1] - nx, e.y[i + 1] + 0.02, e.z[i + 1] - nz];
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
      pos.push(n.x, n.y + 0.025, n.z, n.x + Math.cos(a1) * r, n.y + 0.025, n.z + Math.sin(a1) * r, n.x + Math.cos(a0) * r, n.y + 0.025, n.z + Math.sin(a0) * r);
    }
  }
  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  rg.computeVertexNormals();
  const road = new THREE.Mesh(rg, new THREE.MeshStandardMaterial({ color: 0x3a3c40, roughness: 0.9, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 }));
  road.receiveShadow = true;
  scene.add(road);
}

// ── camera
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.5, 3000);
const VIEWS: Record<string, number[]> = {
  junction: [128, 22, 28, 100, 0, 0],
  roundabout: [330, 30, 40, 300, 0, 0],
  corner: [222, 18, -178, 200, 0, -200],
  overview: [60, 260, 330, 60, 0, -20],
  cars: [108, 4.5, 9, 100, 0.5, 1],
  showroom: [62, 4, 12, 52, 0.6, 0],
  showroom2: [30, 4, -14, 50, 0.8, 0],
};
const cam = P.get('cam')?.split(',').map(Number) ?? VIEWS[P.get('view') ?? 'junction'] ?? VIEWS.junction;
const [cx, cy, cz, tx, ty, tz] = cam;
camera.position.set(cx, h(cx, cz) + cy, cz);
camera.lookAt(tx, h(tx, tz) + ty, tz);
camera.updateMatrixWorld();
sun.position.set(tx + 60, 120, tz + 40);
sun.target.position.set(tx, 0, tz);
sun.target.updateMatrixWorld();

// ── traffic
const physics = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
const actors = new ActorRegistry();
const toasts: string[] = [];
const traffic = new Traffic({
  scene, rapier: RAPIER, physics, graph, ground, actors,
  quality: (P.get('q') as Quality) ?? 'high',
  density: (P.get('density') as Density) ?? 'busy',
  leftHandTraffic: P.get('lht') === '1',
  toast: (t) => toasts.push(t),
});
traffic.setNight(night);
const tel = {
  spec: DEFAULT_CAR,
  position: new THREE.Vector3(tx, h(tx, tz) - 100, tz), // no player car unless player=1 (below ground: no contacts)
  quaternion: new THREE.Quaternion(),
  velocity: new THREE.Vector3(),
} as unknown as VehicleTelemetry;
if (P.get('player') === '1') {
  // a stationary "player" car in the eastbound lane, 25 m west of the junction at (100,0)
  const pl = actors.add(makeActor('player', DEFAULT_CAR.length / 2, DEFAULT_CAR.width / 2));
  pl.x = 75; pl.z = 1.875; pl.heading = Math.PI / 2;
  tel.position.set(pl.x, h(pl.x, pl.z) + 0.7, pl.z);
  tel.quaternion.setFromEuler(new THREE.Euler(0, -Math.PI / 2, 0));
  const box = new THREE.Mesh(new THREE.BoxGeometry(DEFAULT_CAR.width, 1.4, DEFAULT_CAR.length), new THREE.MeshStandardMaterial({ color: 0xd02020 }));
  box.position.set(pl.x, h(pl.x, pl.z) + 0.75, pl.z);
  box.rotation.y = -Math.PI / 2;
  box.castShadow = true;
  scene.add(box);
}
const W = window as unknown as Record<string, unknown>;
W.__traffic = traffic;

if (P.get('showroom') === '1') {
  // one parked car of each style on the main road west of x=100, alternating directions
  const sim = traffic.simulation;
  sim.target = -1;
  const e = graph.nearestEdge(50, 0, 5)!.edge;
  const st = (traffic as unknown as { renderer: { styles: unknown[] } }).renderer.styles.length;
  for (let i = 0; i < st; i++) {
    const c = sim.spawnOn(e, 18 + i * 11, i % 2 ? -1 : 1, 0, 0, i);
    if (c) c.speedFactor = 0;
  }
}
const warm = Number(P.get('t') ?? (P.get('showroom') === '1' ? 0.1 : 40));
for (let k = 0; k < warm * 30; k++) {
  traffic.update(tel, 1 / 30, camera);
  physics.step();
}
if (P.get('showroom') === '1') {
  // show the lamp states: indicators left / right / hazards, brake lights on all (stopped)
  const R = (traffic as unknown as { renderer: { update(t: number): void } }).renderer;
  traffic.simulation.cars.forEach((c, i) => (c.indicator = [-1, 1, 2, 0, 1][i % 5]));
  R.update(Number(P.get('blink') ?? 0.1));
}
const stats: Record<string, unknown> = { ...traffic.stats() };
if (P.get('bench') === '1') {
  const N = 600;
  const t0 = performance.now();
  for (let k = 0; k < N; k++) traffic.update(tel, 1 / 60, camera);
  stats.benchMsPerUpdate = Math.round(((performance.now() - t0) / N) * 1000) / 1000;
}
renderer.render(scene, camera);
renderer.info.autoReset = false;
renderer.info.reset();
renderer.render(scene, camera);
stats.frameCalls = renderer.info.render.calls;
stats.frameTriangles = renderer.info.render.triangles;
stats.toasts = toasts.length;
W.__stats = stats;
log.textContent = JSON.stringify(stats);
W.__ready = true;

let last = performance.now();
function frame(now: number) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (P.get('live') === '1') {
    traffic.update(tel, dt, camera);
    physics.step();
  }
  renderer.info.reset();
  renderer.render(scene, camera);
  log.textContent = `${JSON.stringify(traffic.stats())} calls ${renderer.info.render.calls} tris ${renderer.info.render.triangles}`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
addEventListener('resize', () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
});
