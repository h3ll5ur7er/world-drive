/**
 * Car visual + camera test harness.
 *
 * URL params (all optional):
 *   cam=chase|cockpit|hood|top|orbit   speed=m/s (neg = reverse)  steer=-1..1  t=seconds simulated
 *   x,z,heading(deg) start pose   night=1  lights=1  brake=1  ind=left|right|hazard  lit=0|1
 *   gear=-1..6  hb=0..1  lookX lookY back=1  color=#rrggbb  mirrors=0  env=0  skid=0..1
 *   y0=ground height  live=1 (keyboard: arrows drive, C camera, L lights, B look back)
 */
import * as THREE from 'three';
import { DEFAULT_CAR } from '../src/core/config';
import type { DriveInput, GroundHit, GroundSampler, VehicleTelemetry, WheelTelemetry } from '../src/core/types';
import { CarVisual } from '../src/car';
import { CameraRig, type CameraMode } from '../src/camera';

const P = new URLSearchParams(location.search);
const num = (k: string, d: number) => (P.has(k) ? Number(P.get(k)) : d);
const spec = DEFAULT_CAR;
const y0 = num('y0', 0);
const night = P.get('night') === '1';

// ── renderer / scene ──
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = night ? 1.2 : 1.0;
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const sky = new THREE.Color(night ? 0x060a14 : 0x9cc3e6);
scene.background = sky;
scene.fog = new THREE.Fog(sky, 150, 1500);

if (P.get('env') !== '0') {
  // simple gradient sky environment for reflections
  const envScene = new THREE.Scene();
  const g = new THREE.SphereGeometry(10, 32, 16);
  const cols: number[] = [];
  const p = g.getAttribute('position');
  const top = new THREE.Color(night ? 0x0a0f1c : 0x6fa4dc);
  const hor = new THREE.Color(night ? 0x1a1e28 : 0xe8eef4);
  const gnd = new THREE.Color(night ? 0x050505 : 0x4a4d48);
  const c = new THREE.Color();
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i) / 10;
    if (y > 0) c.copy(hor).lerp(top, Math.pow(y, 0.6));
    else c.copy(hor).lerp(gnd, Math.min(1, -y * 4));
    cols.push(c.r, c.g, c.b);
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  envScene.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
  if (!night) {
    const sun = new THREE.Mesh(new THREE.SphereGeometry(0.8, 8, 8), new THREE.MeshBasicMaterial({ color: new THREE.Color(30, 28, 25) }));
    sun.position.set(5, 6, 4);
    envScene.add(sun);
  }
  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromScene(envScene, 0.02).texture;
  scene.environmentIntensity = night ? 0.15 : 0.9;
}

const hemi = new THREE.HemisphereLight(night ? 0x223355 : 0xcfe2ff, night ? 0x050505 : 0x50524a, night ? 0.08 : 0.9);
scene.add(hemi);
const sun = new THREE.DirectionalLight(night ? 0x8899cc : 0xfff3e0, night ? 0.08 : 2.6);
sun.position.set(30, 50, 20);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = sun.shadow.camera.bottom = -14;
sun.shadow.camera.right = sun.shadow.camera.top = 14;
sun.shadow.camera.far = 150;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.02;
scene.add(sun, sun.target);

// ── ground with a parking lot ──
{
  const cv = document.createElement('canvas');
  cv.width = 2048;
  cv.height = 2048; // 64 m × 64 m → 3.2 cm/px
  const ctx = cv.getContext('2d')!;
  ctx.fillStyle = '#4b4d4f';
  ctx.fillRect(0, 0, 2048, 2048);
  for (let i = 0; i < 40000; i++) {
    const v = 60 + Math.random() * 30;
    ctx.fillStyle = `rgb(${v},${v},${v + 2})`;
    ctx.fillRect(Math.random() * 2048, Math.random() * 2048, 3, 3);
  }
  const m = 2048 / 64;
  ctx.strokeStyle = '#e8e8e2';
  ctx.lineWidth = 0.12 * m;
  // two rows of bays (2.5 m × 5 m) facing each other along x, around z = -6 and z = +6
  for (const [zc, dir] of [[-8.5, 1], [8.5, -1]] as const) {
    for (let i = -6; i <= 6; i++) {
      const x = 32 + i * 2.5;
      ctx.beginPath();
      ctx.moveTo(x * m, (32 + zc) * m);
      ctx.lineTo(x * m, (32 + zc + dir * 5) * m);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo((32 - 15) * m, (32 + zc) * m);
    ctx.lineTo((32 + 15) * m, (32 + zc) * m);
    ctx.stroke();
  }
  // a parallel-parking lane along x at z = 20
  ctx.setLineDash([1 * m, 0.6 * m]);
  ctx.beginPath();
  ctx.moveTo(4 * m, 52 * m);
  ctx.lineTo(60 * m, 52 * m);
  ctx.stroke();
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const lot = new THREE.Mesh(new THREE.PlaneGeometry(64, 64), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95 }));
  lot.rotation.x = -Math.PI / 2;
  lot.position.y = y0 + 0.005;
  lot.receiveShadow = true;
  scene.add(lot);
  const grass = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000), new THREE.MeshStandardMaterial({ color: 0x4f6b37, roughness: 1 }));
  grass.rotation.x = -Math.PI / 2;
  grass.position.y = y0;
  grass.receiveShadow = true;
  scene.add(grass);
  const boxMat = (c: number) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.5, metalness: 0.2 });
  const parked: [number, number, number][] = [[-5, -11, 0x2d4f7a], [2.5, -11, 0x9a9da2], [-2.5, 11, 0x1d1d1f], [5, 11, 0xe8e6df]];
  for (const [x, z, c] of parked) {
    const b = new THREE.Mesh(new THREE.BoxGeometry(1.8, 1.45, 4.3), boxMat(c));
    b.position.set(x, y0 + 0.75, z);
    b.castShadow = b.receiveShadow = true;
    scene.add(b);
  }
  const bld = new THREE.Mesh(new THREE.BoxGeometry(30, 9, 10), boxMat(0xc9b9a0));
  bld.position.set(0, y0 + 4.5, -28);
  bld.castShadow = bld.receiveShadow = true;
  scene.add(bld);
  const bld2 = new THREE.Mesh(new THREE.BoxGeometry(8, 14, 8), boxMat(0x8f9aa6));
  bld2.position.set(-25, y0 + 7, 15);
  bld2.castShadow = bld2.receiveShadow = true;
  scene.add(bld2);
  for (let i = 0; i < 6; i++) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 2.5, 8), boxMat(0xd0a020));
    pole.position.set(-12 + i * 5, y0 + 1.25, 20.5);
    pole.castShadow = true;
    scene.add(pole);
  }
}

const ground: GroundSampler = {
  sample(_x: number, _z: number, out: GroundHit) {
    out.height = y0;
    out.nx = 0; out.ny = 1; out.nz = 0;
    return true;
  },
  heightAt: () => y0,
};

// ── car + camera ──
const car = new CarVisual(spec, { color: P.get('color') ?? undefined, mirrors: P.get('mirrors') !== '0' });
scene.add(car.group);
(window as unknown as { __car: CarVisual }).__car = car;
car.setNight(night);
const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.3, 90000);
const rig = new CameraRig(camera, ground);
rig.mode = (P.get('cam') as CameraMode) ?? 'chase';

// ── fake telemetry (kinematic bicycle model) ──
const wheel = (): WheelTelemetry => ({ position: new THREE.Vector3(), spin: 0, steer: 0, compression: 0.4, onGround: true, surface: 0, slipRatio: 0, slipAngle: 0, skid: 0 });
const tel: VehicleTelemetry = {
  spec, position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), velocity: new THREE.Vector3(), angularVelocity: new THREE.Vector3(),
  speed: 0, accelLong: 0, accelLat: 0, rpm: 850, gear: 1, engineRunning: true, stalled: false, engineLoad: 0.2, transmission: 'manual',
  throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, indicators: 'off', indicatorLit: false, headlights: false, brakeLights: false,
  reverseLights: false, horn: false, wheels: [wheel(), wheel(), wheel(), wheel()], odometer: 0, impact: 0,
};
const input: DriveInput = {
  throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, steerAnalog: false, shiftUp: false, shiftDown: false, gearSelect: null,
  toggleEngine: false, indicatorLeft: false, indicatorRight: false, hazard: false, toggleLights: false, horn: false, cycleCamera: false,
  reset: false, cycleTransmission: false, enterExit: false, lookBack: P.get('back') === '1', lookX: num('lookX', 0), lookY: num('lookY', 0), pause: false,
};
const st = { x: num('x', 0), z: num('z', 0), h: (num('heading', 0) * Math.PI) / 180, v: num('speed', 0), steer: num('steer', 0), spin: 0, time: 0 };
const ind = (P.get('ind') ?? 'off') as VehicleTelemetry['indicators'];
tel.indicators = ind;
tel.headlights = P.get('lights') === '1' || (night && P.get('lights') !== '0');
tel.handbrake = num('hb', 0);
tel.brake = P.get('brake') === '1' ? 1 : 0;
const skid = num('skid', 0);
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();

function step(dt: number) {
  st.time += dt;
  const delta = st.steer * spec.maxSteer;
  const yawRate = (st.v * Math.tan(delta)) / spec.wheelbase;
  st.h += yawRate * dt;
  st.x += Math.sin(st.h) * st.v * dt;
  st.z += -Math.cos(st.h) * st.v * dt;
  st.spin += (st.v * dt) / spec.wheelRadius;
  tel.speed = st.v;
  tel.velocity.set(Math.sin(st.h) * st.v, 0, -Math.cos(st.h) * st.v);
  tel.accelLat = (st.v * yawRate) / 9.81;
  tel.accelLong = tel.brake ? -0.6 : 0;
  tel.steer = st.steer;
  const gear = P.has('gear') ? num('gear', 1) : st.v < -0.1 ? -1 : st.v < 0.1 ? 0 : Math.min(5, 1 + Math.floor(Math.abs(st.v) / 8));
  tel.gear = gear;
  tel.rpm = P.has('rpm') ? num('rpm', 850) : Math.max(850, Math.abs(st.v) * (gear > 0 ? spec.gearRatios[gear - 1] : spec.reverseRatio) * spec.finalDrive / spec.wheelRadius * 60 / (2 * Math.PI));
  tel.brakeLights = tel.brake > 0;
  tel.reverseLights = gear === -1;
  tel.indicatorLit = P.has('lit') ? P.get('lit') === '1' : Math.floor(st.time / 0.4) % 2 === 0;
  _e.set(tel.accelLong * 0.02, -st.h, tel.accelLat * 0.035, 'YXZ');
  tel.quaternion.setFromEuler(_e);
  const clearance = spec.wheelRadius - spec.rideHeight;
  tel.position.set(st.x, y0 + clearance + spec.height / 2 - 0.01, st.z);
  const wy = -spec.height / 2 + spec.rideHeight - 0.01;
  for (let i = 0; i < 4; i++) {
    const w = tel.wheels[i];
    const sx = i % 2 === 0 ? -1 : 1;
    const sz = i < 2 ? -1 : 1;
    _v.set((sx * spec.track) / 2, wy, (sz * spec.wheelbase) / 2).applyQuaternion(tel.quaternion).add(tel.position);
    w.position.copy(_v);
    w.position.y = y0 + spec.wheelRadius; // tyres on the ground
    w.spin = st.spin;
    w.steer = i < 2 ? -delta : 0;
    w.skid = skid;
  }
}

const N = Math.round(num('t', 2) * 60);
const dt = 1 / 60;
step(0);
rig.reset(tel);
if (P.has('oaz')) rig.setOrbit((num('oaz', 0) * Math.PI) / 180, (num('oel', 12) * Math.PI) / 180, num('od', 7));
for (let i = 0; i < N; i++) {
  step(dt);
  car.update(tel, dt);
  rig.update(tel, input, dt);
}
car.update(tel, dt);
rig.update(tel, input, dt);
car.setInteriorView(rig.interior);

function frame() {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  sun.position.copy(tel.position).add(_v.set(18, 30, 12));
  sun.target.position.copy(tel.position);
  car.renderMirrors(renderer, scene);
  renderer.render(scene, camera);
  if (P.get('mdbg') === '1') {
    // show the raw mirror render targets (unflipped camera images) along the bottom
    const list = (car as unknown as { mirrors: { list: { rt: THREE.WebGLRenderTarget }[] } }).mirrors.list;
    renderer.autoClear = false;
    let x = 0;
    for (const m of list) {
      const w = m.rt.width * 1.5;
      const h = m.rt.height * 1.5;
      dbgMat.map = m.rt.texture;
      renderer.setViewport(x, 0, w, h);
      renderer.render(dbgScene, dbgCam);
      x += w + 6;
    }
    renderer.setViewport(0, 0, innerWidth, innerHeight);
    renderer.autoClear = true;
  }
}
const dbgMat = new THREE.MeshBasicMaterial();
const dbgScene = new THREE.Scene();
dbgScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), dbgMat));
const dbgCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

// statistics for the report
function stats() {
  let calls = 0;
  let tris = 0;
  car.group.traverseVisible((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const g = m.geometry;
    const inst = (m as unknown as THREE.InstancedMesh).isInstancedMesh ? (m as unknown as THREE.InstancedMesh).count : 1;
    const n = g.index ? g.index.count : g.getAttribute('position').count;
    calls += Array.isArray(m.material) ? g.groups.length : 1;
    tris += (n / 3) * inst;
  });
  return { calls, tris: Math.round(tris) };
}

if (P.get('live') === '1') {
  const keys = new Set<string>();
  addEventListener('keydown', (e) => {
    keys.add(e.code);
    if (e.code === 'KeyC') car.setInteriorView((rig.cycle(), rig.interior));
    if (e.code === 'KeyL') tel.headlights = !tel.headlights;
  });
  addEventListener('keyup', (e) => keys.delete(e.code));
  let last = performance.now();
  const loop = () => {
    const now = performance.now();
    const d = Math.min(0.05, (now - last) / 1000);
    last = now;
    const acc = (keys.has('ArrowUp') ? 1 : 0) - (keys.has('ArrowDown') ? 1 : 0);
    st.v += acc * 4 * d;
    if (!acc) st.v *= Math.exp(-d * 0.5);
    const s = (keys.has('ArrowRight') ? 1 : 0) - (keys.has('ArrowLeft') ? 1 : 0);
    st.steer += (s - st.steer) * Math.min(1, d * 4);
    input.lookBack = keys.has('KeyB');
    input.lookX = (keys.has('KeyE') ? 1 : 0) - (keys.has('KeyQ') ? 1 : 0);
    step(d);
    car.update(tel, d);
    rig.update(tel, input, d);
    frame();
    const s2 = stats();
    document.getElementById('info')!.textContent = `${rig.mode}  ${(st.v * 3.6).toFixed(0)} km/h  calls ${renderer.info.render.calls}  car calls ${s2.calls} tris ${s2.tris}`;
    requestAnimationFrame(loop);
  };
  loop();
} else {
  frame();
  frame();
  const s = stats();
  console.log(`[car] mode ${rig.mode} interior ${rig.interior} car draw calls ${s.calls} car tris ${s.tris} | frame calls ${renderer.info.render.calls} tris ${renderer.info.render.triangles}`);
  requestAnimationFrame(() => {
    frame();
    (window as unknown as { __ready: boolean }).__ready = true;
  });
}
