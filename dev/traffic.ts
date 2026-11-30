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
 *   signals=1               traffic lights at the main-road junction (100,0) (coloured markers = light state),
 *                           a zebra on the main road at x=60 with a pedestrian waiting (ped=0 to remove), 30 km/h on minor roads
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
import { armDir, trimAt } from '../src/traffic/path';
import type { Control, RoadRules, SignalColor } from '../src/sim/rules';
import type { GraphEdge } from '../src/world/graph';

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

// ── road rules (signals=1)
const signals = P.get('signals') === '1';
let rules: (RoadRules & { time: number }) | undefined;
const markers: { mesh: THREE.Mesh; node: number; edge: number }[] = [];
if (signals) {
  const node = [...graph.nodes.values()].find((n) => Math.hypot(n.x - 100, n.z) < 1)!;
  const D = { x: 0, z: 0 };
  const group = new Map<number, number>();
  for (const id of node.edges) {
    armDir(graph.edges.get(id)!, node.id, D);
    group.set(id, Math.abs(D.x) > Math.abs(D.z) ? 0 : 1); // main road (east-west) = group 0
  }
  const zebra = graph.nearestEdge(60, 0, 5)!;
  const phase = (t0: number, g: number): [SignalColor, number] => {
    const T = 50;
    const t = (((t0 - g * 25) % T) + T) % T;
    return t < 20 ? ['green', 20 - t] : t < 23 ? ['amber', 23 - t] : t < 48 ? ['red', 48 - t] : ['redamber', 50 - t];
  };
  const R = {
    version: 1,
    time: 0,
    controlAt: (n: number, e: number): Control => (n === node.id && group.has(e) ? 'signal' : 'none'),
    signalAt: (n: number, e: number): SignalColor => (n === node.id && group.has(e) ? phase(R.time, group.get(e)!)[0] : 'off'),
    signalChangeIn: (n: number, e: number) => (n === node.id && group.has(e) ? phase(R.time, group.get(e)!)[1] : Infinity),
    stopDistance: () => 0,
    speedLimit: (e: GraphEdge) => (e.rank < 4 ? 30 / 3.6 : 0),
    crossings: (e: GraphEdge) => (e === zebra.edge ? [zebra.s] : []),
    pedestrianSignal: (): SignalColor => 'off',
  };
  rules = R;
  // light markers: a post with a lamp on the right of each approach, at its stop line
  for (const id of node.edges) {
    const e = graph.edges.get(id)!;
    armDir(e, node.id, D);
    const d = trimAt(graph, node, e) + 1.5;
    const x = node.x + D.x * d + -D.z * -(e.halfWidth + 0.6), z = node.z + D.z * d + D.x * -(e.halfWidth + 0.6);
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 3), new THREE.MeshStandardMaterial({ color: 0x333333 }));
    post.position.set(x, h(x, z) + 1.5, z);
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.35, 12, 8), new THREE.MeshBasicMaterial({ color: 0x00ff00 }));
    lamp.position.set(x, h(x, z) + 3.2, z);
    scene.add(post, lamp);
    markers.push({ mesh: lamp, node: node.id, edge: id });
  }
  // zebra stripes
  const zp = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
  graph.pointAt(zebra.edge, zebra.s, 0, zp);
  const stripes = new THREE.Group();
  for (let i = -3; i <= 3; i++) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(3, 0.5), new THREE.MeshBasicMaterial({ color: 0xeeeeee }));
    m.rotation.x = -Math.PI / 2;
    m.position.set(zp.x, zp.y + 0.04, zp.z + i * 1.0);
    stripes.add(m);
  }
  scene.add(stripes);
}
const COLORS: Record<SignalColor, number> = { off: 0x222222, green: 0x00ff40, amber: 0xffa000, red: 0xff1010, redamber: 0xff5000 };
function updateMarkers() {
  if (!rules) return;
  for (const m of markers) (m.mesh.material as THREE.MeshBasicMaterial).color.setHex(COLORS[rules.signalAt(m.node, m.edge)]);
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
  rules,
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
// a pedestrian at the zebra on a 20 s cycle: waits at the south kerb 4 s, walks across, leaves
let movePed = (_t: number) => {};
if (signals && P.get('ped') !== '0') {
  const ped = actors.add(makeActor('pedestrian', 0.3, 0.3));
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, 1.75), new THREE.MeshStandardMaterial({ color: 0x2050c0 }));
  body.castShadow = true;
  scene.add(body);
  movePed = (t: number) => {
    const c = t % 20;
    ped.x = 60;
    ped.z = c < 4 ? 4.55 : c < 11 ? 4.55 - (c - 4) * 1.3 : -40;
    ped.vz = c >= 4 && c < 11 ? -1.3 : 0;
    ped.heading = 0;
    body.position.set(ped.x, h(ped.x, ped.z) + 0.9, ped.z);
    body.visible = c < 11;
  };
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
  if (rules) rules.time = k / 30;
  movePed(k / 30);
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
updateMarkers();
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
    if (rules) rules.time += dt;
    if (rules) movePed(rules.time);
    updateMarkers();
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
