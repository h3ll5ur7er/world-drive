/**
 * Pedestrians harness: synthetic town (grid of streets, a footpath, a
 * pedestrian street), flat or hilly stand-in ground, a "player" car box and a
 * few AI car boxes registered in the ActorRegistry.
 *
 * URL params:
 *   scene=town|lineup|kerb      town = free simulation; lineup = figures at fixed gait phases; kerb = group crossing
 *   t=seconds                   simulate this long before the screenshot (default 20)
 *   cam=driver|orbit|top        (town/kerb) camera; orbit uses tx,tz,az(deg),el(deg),dist
 *   view=side|front|back|three  (lineup) camera direction;  phase=0..1 offset added to all figures
 *   night=1  hilly=1  density=light|normal|busy  quality=low|medium|high  v=player speed m/s  cars=n  seed=n
 *   live=1                      keep simulating in real time after the fast-forward
 */
import * as THREE from 'three';
import { ActorRegistry, makeActor, type Actor } from '../src/sim/actors';
import type { Density, Quality, VehicleTelemetry } from '../src/core/types';
import type { EdgePoint, GraphEdge, WorldGraph } from '../src/world/graph';
import { Pedestrians } from '../src/pedestrians';
import { NO_RULES, type RoadRules } from '../src/sim/rules';

let clock: (t: number) => void = () => {};
import { FigureRenderer, type PoseInput } from '../src/pedestrians/figure';
import { BLOCK, buildTown, mulberry32, N, SynthGround, synthHeight } from '../src/pedestrians/synthetic';

const Q = new URLSearchParams(location.search);
const num = (k: string, d: number) => (Q.has(k) ? Number(Q.get(k)) : d);
const sceneKind = Q.get('scene') ?? 'town';
const night = Q.get('night') === '1';
const hilly = Q.get('hilly') === '1';
const quality = (Q.get('quality') ?? 'high') as Quality;
const density = (Q.get('density') ?? 'normal') as Density;
const deg = Math.PI / 180;
const log = document.getElementById('log')!;

// ── renderer / scene / lights ──
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.info.autoReset = false;
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const sky = new THREE.Color(night ? 0x0a1020 : 0x9cc3e6);
scene.background = sky;
scene.fog = new THREE.Fog(sky, 200, 900);
const hemi = new THREE.HemisphereLight(night ? 0x334466 : 0xcfe2ff, night ? 0x0a0a0a : 0x5a5040, night ? 0.35 : 0.9);
scene.add(hemi);
const sun = new THREE.DirectionalLight(night ? 0x8899cc : 0xfff1dc, night ? 0.25 : 2.6);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
const sc = sun.shadow.camera;
sc.left = sc.bottom = -60;
sc.right = sc.top = 60;
sc.near = 1;
sc.far = 400;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.03;
scene.add(sun, sun.target);
if (night) {
  // a few street lamps
  for (let i = 0; i <= N; i++)
    for (let j = 0; j <= N; j++) {
      const l = new THREE.PointLight(0xffd9a0, 30, 40, 1.6);
      l.position.set(i * BLOCK + 6, synthHeight(i * BLOCK, j * BLOCK, hilly) + 6, j * BLOCK + 6);
      if ((i + j) % 2 === 0) scene.add(l);
    }
}
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 2000);

function setSun(tx: number, tz: number) {
  sun.position.set(tx - 40, 80, tz + 25);
  sun.target.position.set(tx, 0, tz);
}

// ───────────────────────────── lineup scene ─────────────────────────────
if (sceneKind === 'lineup') {
  const n = 8;
  const fig = new FigureRenderer(n + 4, true);
  scene.add(fig.group);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshLambertMaterial({ color: night ? 0x303030 : 0x8d8a84 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);
  const view = Q.get('view') ?? 'side';
  const off = num('phase', 0);
  const speed = num('speed', 1.4);
  const q: PoseInput = { x: 0, y: 0, z: 0, yaw: Math.PI / 2, h: 1, w: 1, phase: 0, walk: 1, speed, look: 0, t: 3, seed: 0 };
  fig.begin(n + 4);
  const rng = mulberry32(num('seed', 11));
  for (let i = 0; i < n + 4; i++) {
    const seed = Math.floor(rng() * 1e9);
    fig.setLook(i, seed, 0.5);
    q.seed = seed;
    q.h = 0.9 + 0.18 * rng();
    q.w = 0.9 + 0.25 * rng();
    if (i < n) {
      q.x = (i - (n - 1) / 2) * 1.1;
      q.z = 0;
      q.phase = (((i / n + off) % 1) + 1) % 1 * Math.PI * 2;
      q.walk = 1;
      q.look = 0;
      q.yaw = Math.PI / 2; // facing east (+X): seen from the side by a camera on +Z
    } else {
      // idle row behind: waiting, looking left/right
      q.x = (i - n - 1.5) * 1.3;
      q.z = -2.5;
      q.walk = 0;
      q.speed = 0;
      q.look = (i - n - 1.5) * 0.5;
      q.yaw = Math.PI; // facing south (towards the camera on +Z)
      q.t = i * 1.7;
    }
    fig.pose(i, q);
    q.speed = speed;
  }
  fig.end();
  setSun(0, 0);
  sun.position.set(-6, 10, 8);
  sc.left = sc.bottom = -8;
  sc.right = sc.top = 8;
  const target = new THREE.Vector3(0, 0.95, -1);
  const cd = num('cd', 8.5);
  if (view === 'side') camera.position.set(0, 1.1, cd);
  else if (view === 'front') camera.position.set(cd, 1.3, 0.3);
  else if (view === 'back') camera.position.set(-cd, 1.3, 0.3);
  else camera.position.set(cd * 0.55, 1.8, cd * 0.75);
  camera.lookAt(target);
  renderer.render(scene, camera);
  log.textContent = `lineup: ${fig.trianglesPerPerson} tris/person (all optional pieces), calls ${renderer.info.render.calls}`;
  (window as unknown as { __ready: boolean }).__ready = true;
} else {
  queueMicrotask(() => runTown());
}

// ───────────────────────────── town scene ─────────────────────────────
function runTown() {
  const graph = buildTown(hilly);
  const ground = new SynthGround(hilly);
  buildTownMeshes(graph);
  const actors = new ActorRegistry();
  const rng = mulberry32(num('seed', 5));
  const toasts: string[] = [];
  const peds = new Pedestrians({
    scene,
    rapier: {} as never,
    physics: {} as never,
    graph,
    ground,
    actors,
    quality,
    density,
    leftHandTraffic: false,
    toast: (t) => toasts.push(t),
  });
  peds.setNight(night);
  const sim = peds.sim as unknown as { rng: () => number };
  sim.rng = rng;

  // player car: east along the tertiary street (row 2) in the right-hand lane
  const tert = [...graph.edges.values()].filter((e) => e.cls === 'tertiary' && Math.abs(e.z[0] - 2 * BLOCK) < 1 && Math.abs(e.z[e.n - 1] - 2 * BLOCK) < 1);
  tert.sort((a, b) => a.x[0] - b.x[0]);
  const player = new CarBox(actors, 'player', 0xb02a2a, graph, rng);
  player.route = tert;
  player.e = tert[0];
  player.dir = 1;
  player.v0 = num('v', 8);
  player.s = num('px', 40);
  const cars: CarBox[] = [];
  for (let i = 0; i < num('cars', 6); i++) cars.push(new CarBox(actors, 'car', [0x2d4f7a, 0x9a9da2, 0x1d1d1f, 0xe8e6df, 0x3a5a3a][i % 5], graph, rng));

  const tel = { position: new THREE.Vector3() } as unknown as VehicleTelemetry;
  const camMode = Q.get('cam') ?? 'driver';
  const placeCamera = () => {
    const a = player.actor;
    if (camMode === 'driver') {
      const fx = Math.sin(a.heading);
      const fz = -Math.cos(a.heading);
      camera.position.set(a.x + fx * 0.3 - fz * -0.35, a.y + 1.15, a.z + fz * 0.3 + fx * -0.35);
      camera.lookAt(a.x + fx * 30, a.y + 0.6, a.z + fz * 30);
    } else if (camMode === 'top') {
      camera.position.set(num('tx', 140), 260, num('tz', 140) + 1);
      camera.lookAt(num('tx', 140), 0, num('tz', 140));
    } else {
      const tx = num('tx', a.x);
      const tz = num('tz', a.z);
      const az = num('az', 30) * deg;
      const el = num('el', 20) * deg;
      const d = num('dist', 25);
      const ty = synthHeight(tx, tz, hilly) + 1;
      camera.position.set(tx + Math.sin(az) * Math.cos(el) * d, ty + Math.sin(el) * d, tz + Math.cos(az) * Math.cos(el) * d);
      camera.lookAt(tx, ty, tz);
    }
    camera.updateMatrixWorld();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    setSun(camera.position.x, camera.position.z);
  };

  // kerb scenario: a group at the kerb ahead of the player car, crossing the tertiary street
  if (sceneKind === 'kerb') {
    const e = tert[1];
    const sx = num('ks', 30);
    if (Q.has('zebra') || Q.has('light')) {
      // marked crossing at sx (zebra, or with a pedestrian light cycling 12 s red / 8 s green)
      const t0 = performance.now();
      let simT = 0;
      const light = Q.has('light');
      const rules: RoadRules = {
        ...NO_RULES,
        version: 1,
        crossings: (x) => (x === e ? [sx] : []),
        pedestrianSignal: (_n, id) => (light && id === e.id ? (simT % 20 < 12 ? 'red' : 'green') : 'off'),
      };
      peds.sim.rules = rules;
      clock = (t) => (simT = t);
      void t0;
      // stripes
      const m = new THREE.MeshLambertMaterial({ color: 0xf2f2ee });
      for (let k = -2; k <= 2; k++) {
        graph.pointAt(e, sx + k * 0.8, 0, EP);
        const b = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.02, e.halfWidth * 2 - 0.4), m);
        b.position.set(EP.x, EP.y + 0.05, EP.z);
        scene.add(b);
      }
    }
    const group: ReturnType<typeof peds.sim.debugSpawn>[] = [];
    for (let i = 0; i < 5; i++) {
      const p = peds.sim.debugSpawn(e, sx + i * 0.9 - 1.8, 1, -1);
      if (p) group.push(p);
    }
    for (let i = 0; i < 3; i++) peds.sim.debugSpawn(e, sx + 4 + i * 1.1, -1, 1, true);
    for (const p of group) if (p) peds.sim.debugCross(p);
  }

  // taxi fare scene: one person hailing at the kerb, the player car approaching in the lane beside them
  if (sceneKind === 'fare') {
    for (let i = 0; i < 40; i++) peds.update(tel, 1 / 30, camera);
    const fares = peds.requestFares(140, 140, 20, 120, 3);
    const f = fares[0];
    if (f) {
      const hit = graph.nearestEdge(f.position.x, f.position.z, 10, 'road')!;
      const sideSign = hit.lateral >= 0 ? 1 : -1;
      player.route = null;
      player.e = hit.edge;
      player.dir = sideSign; // right-hand traffic: the lane on the fare's side runs this way
      player.s = Math.max(1, Math.min(hit.edge.length - 1, hit.s - sideSign * num('back', 45)));
      player.v0 = num('v', 6);
      (window as unknown as Record<string, unknown>).__fare = f;
    }
  }

  const dt = 1 / 30;
  const T = num('t', 20);
  let simTime = 0;
  let ms = 0;
  let nUpd = 0;
  let maxMs = 0;
  const stepAll = (h: number) => {
    simTime += h;
    clock(simTime);
    player.step(h, actors);
    for (const c of cars) c.step(h, actors);
    placeCamera();
    tel.position.set(player.actor.x, player.actor.y, player.actor.z);
    peds.update(tel, h, camera);
    ms += peds.lastMs;
    maxMs = Math.max(maxMs, peds.lastMs);
    nUpd++;
  };
  for (let t = 0; t < T; t += dt) stepAll(dt);
  ms = 0;
  nUpd = 0;
  maxMs = 0;
  for (let i = 0; i < 60; i++) stepAll(dt);
  placeCamera();
  // draw calls / triangles with and without pedestrians
  const g = (peds as unknown as { fig: { group: THREE.Group } }).fig.group;
  g.visible = false;
  renderer.info.reset();
  renderer.render(scene, camera);
  const base = { calls: renderer.info.render.calls, tris: renderer.info.render.triangles };
  g.visible = true;
  renderer.info.reset();
  renderer.render(scene, camera);
  const withP = { calls: renderer.info.render.calls, tris: renderer.info.render.triangles };
  const st = peds.sim;
  const info = () =>
    `peds ${peds.count} (drawn ${peds.drawn})  update ${(ms / nUpd).toFixed(3)} ms avg / ${maxMs.toFixed(2)} max  ` +
    `crossings ${st.crossings} dodges ${st.dodges} contacts ${st.contacts}\n` +
    `+calls ${withP.calls - base.calls} (incl. shadow pass)  +tris ${withP.tris - base.tris}  ` +
    `${peds.trianglesPerPerson} tris/person max  toasts ${toasts.length}`;
  log.textContent = info();
  (window as unknown as Record<string, unknown>).__peds = { peds, sim: st, ms: ms / nUpd, maxMs, base, withP, actors };
  (window as unknown as { __ready: boolean }).__ready = true;
  if (Q.get('live') === '1') {
    let last = performance.now();
    const loop = () => {
      const now = performance.now();
      stepAll(Math.min(0.05, (now - last) / 1000));
      last = now;
      renderer.info.reset();
      renderer.render(scene, camera);
      log.textContent = info();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
}

// ───────────────────────────── helpers ─────────────────────────────

const EP: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };

/** Box car following the right-hand lane; brakes for registered pedestrians ahead in its lane. */
class CarBox {
  actor: Actor;
  mesh: THREE.Mesh;
  e: GraphEdge;
  s = 0;
  dir = 1;
  v = 0;
  v0: number;
  route: GraphEdge[] | null = null;
  ri = 0;
  constructor(actors: ActorRegistry, kind: 'player' | 'car', color: number, private g: WorldGraph, private rng: () => number) {
    this.actor = actors.add(makeActor(kind, 2.2, 0.9));
    this.mesh = new THREE.Mesh(new THREE.BoxGeometry(1.8, 1.45, 4.4), new THREE.MeshLambertMaterial({ color }));
    this.mesh.castShadow = true;
    scene.add(this.mesh);
    const roads = [...g.edges.values()].filter((e) => e.kind === 'road' && e.cls !== 'trunk');
    this.e = roads[Math.floor(rng() * roads.length)];
    this.s = rng() * this.e.length;
    this.v0 = 7 + rng() * 6;
    this.v = this.v0;
  }
  step(dt: number, actors: ActorRegistry) {
    // brake for pedestrians in (or stepping into) the lane ahead
    const a = this.actor;
    const fx = Math.sin(a.heading);
    const fz = -Math.cos(a.heading);
    let want = this.v0;
    for (const p of actors.actors) {
      if (p.kind !== 'pedestrian') continue;
      const dx = p.x - a.x;
      const dz = p.z - a.z;
      const f = dx * fx + dz * fz;
      const r = dx * -fz + dz * fx;
      if (f > 0 && f < 30 && Math.abs(r) < 3.5) want = Math.min(want, Math.max(0, (f - 6) * 0.5));
    }
    this.v += Math.max(-6 * dt, Math.min(2 * dt, want - this.v));
    this.s += this.dir * this.v * dt;
    if (this.s > this.e.length || this.s < 0) this.next();
    this.g.pointAt(this.e, this.s, (this.dir * this.e.halfWidth) / 2, EP);
    a.vx = EP.tx * this.dir * this.v;
    a.vz = EP.tz * this.dir * this.v;
    a.x = EP.x;
    a.z = EP.z;
    a.y = EP.y;
    a.heading = Math.atan2(EP.tx * this.dir, -EP.tz * this.dir);
    this.mesh.position.set(a.x, a.y + 0.8, a.z);
    this.mesh.rotation.y = -a.heading;
  }
  private next() {
    if (this.route) {
      this.ri = (this.ri + 1) % this.route.length;
      this.e = this.route[this.ri];
      this.dir = 1;
      this.s = 0;
      return;
    }
    const node = this.g.nodes.get(this.s > 0 ? this.e.b : this.e.a)!;
    const opts = node.edges.map((id) => this.g.edges.get(id)!).filter((e) => e.kind === 'road' && e.cls !== 'trunk' && e !== this.e);
    const e = opts.length ? opts[Math.floor(this.rng() * opts.length)] : this.e;
    if (e.a === node.id) {
      this.dir = 1;
      this.s = 0;
    } else {
      this.dir = -1;
      this.s = e.length;
    }
    this.e = e;
  }
}

function buildTownMeshes(graph: WorldGraph) {
  // terrain
  const size = N * BLOCK + 200;
  const tg = new THREE.PlaneGeometry(size, size, 120, 120);
  tg.rotateX(-Math.PI / 2);
  tg.translate((N * BLOCK) / 2, 0, (N * BLOCK) / 2);
  const tp = tg.getAttribute('position');
  for (let i = 0; i < tp.count; i++) tp.setY(i, synthHeight(tp.getX(i), tp.getZ(i), hilly) - 0.05);
  tg.computeVertexNormals();
  const terrain = new THREE.Mesh(tg, new THREE.MeshLambertMaterial({ color: night ? 0x1e2a18 : 0x56703f }));
  terrain.receiveShadow = true;
  scene.add(terrain);
  // ribbons
  const pos: number[] = [];
  const col: number[] = [];
  const c = new THREE.Color();
  const ribbon = (e: GraphEdge, l0: number, l1: number, hex: number, dy: number) => {
    c.setHex(hex, THREE.SRGBColorSpace);
    const n = Math.max(2, Math.ceil(e.length / 2));
    const A: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
    const B: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
    for (let i = 0; i < n; i++) {
      const s0 = (e.length * i) / n;
      const s1 = (e.length * (i + 1)) / n;
      const q = [
        [s0, l0], [s0, l1], [s1, l1], [s0, l0], [s1, l1], [s1, l0],
      ];
      for (const [s, l] of q) {
        graph.pointAt(e, s, l, A);
        void B;
        pos.push(A.x, synthHeight(A.x, A.z, hilly) + dy, A.z);
        col.push(c.r, c.g, c.b);
      }
    }
  };
  for (const e of graph.edges.values()) {
    if (e.kind === 'road') {
      ribbon(e, -e.halfWidth - 2.2, -e.halfWidth, 0x9c978d, 0.04);
      ribbon(e, e.halfWidth, e.halfWidth + 2.2, 0x9c978d, 0.04);
      ribbon(e, -e.halfWidth, e.halfWidth, 0x47474a, 0.03);
    } else ribbon(e, -e.halfWidth, e.halfWidth, e.subclass === 'pedestrian' ? 0xa39b8c : 0xb3a68a, 0.035);
  }
  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  rg.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  rg.computeVertexNormals();
  const rm = new THREE.Mesh(rg, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
  rm.receiveShadow = true;
  scene.add(rm);
  // houses inside the blocks
  const rng = mulberry32(77);
  const hm = new THREE.MeshLambertMaterial({ color: 0xd8cdb8 });
  for (let i = 0; i < N; i++)
    for (let j = 0; j < N; j++) {
      if ((i === 1 && j === 1) || (i === 2 && j === 3)) continue; // park with the footpath, pedestrian street
      for (let k = 0; k < 4; k++) {
        const x0 = i * BLOCK + 10 + (k % 2) * 28;
        const z0 = j * BLOCK + 10 + Math.floor(k / 2) * 28;
        const h = 6 + rng() * 10;
        const b = new THREE.Mesh(new THREE.BoxGeometry(20, h, 20), hm);
        b.position.set(x0 + 10, synthHeight(x0 + 10, z0 + 10, hilly) + h / 2 - 1, z0 + 10);
        b.castShadow = b.receiveShadow = true;
        scene.add(b);
      }
    }
}
