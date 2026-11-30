/**
 * Vehicle physics harness: procedural rolling ground, a few static obstacles,
 * a box-and-cylinders car drawn from telemetry, keyboard/gamepad input.
 *
 * URL params:
 *   mode=manual|manual-autoclutch|automatic   transmission (default manual-autoclutch)
 *   script=launch|circle|hill|park            scripted input instead of the keyboard
 *   ff=seconds                                fast-forward the simulation before the first frame
 *   assist=0                                  steering assist off
 */
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { DEFAULT_CAR } from '../src/core/config';
import type { DriveInput, GroundHit, GroundSampler, TransmissionMode } from '../src/core/types';
import { Surface } from '../src/core/types';
import { InputManager } from '../src/input';
import { Vehicle } from '../src/vehicle';

const params = new URLSearchParams(location.search);
const H = 1 / 120;

// ── procedural ground ──
function heightFn(x: number, z: number): number {
  // flat-ish pad around the origin, a 12 % hill to the north, rolling terrain elsewhere
  const pad = Math.exp(-(x * x + z * z) / (2 * 60 * 60));
  let h = 3 * Math.sin(x * 0.013) * Math.cos(z * 0.011) + 1.2 * Math.sin(x * 0.041 + z * 0.023);
  h *= 1 - pad;
  if (z < -70 && Math.abs(x) < 12) h += Math.min(-70 - z, 60) * 0.12; // hill ramp
  return h;
}
function surfaceFn(x: number, z: number): Surface {
  if (Math.abs(x) < 4) return Surface.Asphalt; // road along Z
  if (x > 25 && x < 55 && z > -20 && z < 20) return Surface.Gravel;
  if (Math.hypot(x, z) < 22) return Surface.Asphalt; // round parking pad
  return Surface.Grass;
}
const ground: GroundSampler = {
  sample(x: number, z: number, out: GroundHit): boolean {
    const e = 0.1;
    const h = heightFn(x, z);
    const dx = (heightFn(x + e, z) - heightFn(x - e, z)) / (2 * e);
    const dz = (heightFn(x, z + e) - heightFn(x, z - e)) / (2 * e);
    const l = Math.hypot(dx, 1, dz);
    out.height = h; out.nx = -dx / l; out.ny = 1 / l; out.nz = -dz / l;
    out.surface = surfaceFn(x, z);
    out.onRoad = out.surface === Surface.Asphalt;
    return true;
  },
  heightAt: heightFn,
};

async function main() {
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = H;

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8fb7d9);
  scene.fog = new THREE.Fog(0x8fb7d9, 150, 450);
  const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 1000);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x445533, 1.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(50, 100, 30);
  scene.add(sun);
  addEventListener('resize', () => {
    renderer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  });

  // ground mesh with vertex colours by surface
  const N = 200, S = 600;
  const geo = new THREE.PlaneGeometry(S, S, N, N);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const cols = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    pos.setY(i, heightFn(x, z));
    const s = surfaceFn(x, z);
    const c = s === Surface.Asphalt ? [0.32, 0.32, 0.34] : s === Surface.Gravel ? [0.6, 0.55, 0.45] : [0.3, 0.55, 0.25];
    const checker = ((Math.floor(x / 5) + Math.floor(z / 5)) & 1) * 0.05;
    cols.set([c[0] + checker, c[1] + checker, c[2] + checker], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  geo.computeVertexNormals();
  scene.add(new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true })));

  // static obstacles
  const boxMat = new THREE.MeshLambertMaterial({ color: 0xb08060 });
  const addBox = (x: number, z: number, w: number, hgt: number, d: number) => {
    const y = heightFn(x, z) - 0.5;
    world.createCollider(RAPIER.ColliderDesc.cuboid(w / 2, hgt / 2, d / 2).setTranslation(x, y + hgt / 2, z));
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, hgt, d), boxMat);
    m.position.set(x, y + hgt / 2, z);
    scene.add(m);
  };
  addBox(-14, -10, 6, 3, 4);
  addBox(14, 8, 3, 2, 8);
  addBox(0, 60, 10, 3, 1);
  // parking bay: two "parked cars"
  addBox(-10, 12, 1.8, 1.4, 4.3);
  addBox(-10, 20.5, 1.8, 1.4, 4.3);
  const treeMat = new THREE.MeshLambertMaterial({ color: 0x5a3d22 });
  for (const [x, z] of [[8, -25], [-8, -32], [10, -40]]) {
    const y = heightFn(x, z);
    world.createCollider(RAPIER.ColliderDesc.cylinder(2, 0.25).setTranslation(x, y + 2, z));
    const m = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, 4), treeMat);
    m.position.set(x, y + 2, z);
    scene.add(m);
  }

  // vehicle
  const spec = DEFAULT_CAR;
  const car = new Vehicle(RAPIER, world, ground, spec);
  const mode = (params.get('mode') as TransmissionMode) || 'manual-autoclutch';
  car.setTransmission(mode);
  car.setSteeringAssist(params.get('assist') !== '0');
  const script = params.get('script');
  car.teleport(0, script === 'hill' ? -95 : 0, 0);
  const T = car.telemetry;

  const carGroup = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(spec.width, spec.height * 0.6, spec.length),
    new THREE.MeshLambertMaterial({ color: 0x2266cc }),
  );
  body.position.y = -spec.height * 0.2;
  const cabin = new THREE.Mesh(new THREE.BoxGeometry(spec.width * 0.9, spec.height * 0.4, spec.length * 0.5), new THREE.MeshLambertMaterial({ color: 0x99bbdd }));
  cabin.position.set(0, spec.height * 0.3, 0.2);
  carGroup.add(body, cabin);
  const lightMat = (c: number) => new THREE.MeshBasicMaterial({ color: c });
  const brakeL = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.12, 0.05), lightMat(0x330000));
  const brakeR = brakeL.clone();
  brakeR.material = brakeL.material;
  brakeL.position.set(-0.6, 0, spec.length / 2 + 0.01);
  brakeR.position.set(0.6, 0, spec.length / 2 + 0.01);
  carGroup.add(brakeL, brakeR);
  scene.add(carGroup);
  const wheelGeo = new THREE.CylinderGeometry(spec.wheelRadius, spec.wheelRadius, spec.wheelWidth, 16);
  wheelGeo.rotateZ(Math.PI / 2);
  const wheelMat = new THREE.MeshLambertMaterial({ color: 0x111111 });
  const spokeMat = new THREE.MeshLambertMaterial({ color: 0xdddddd });
  const wheels = T.wheels.map(() => {
    const g = new THREE.Group();
    const spin = new THREE.Group();
    spin.add(new THREE.Mesh(wheelGeo, wheelMat));
    const spoke = new THREE.Mesh(new THREE.BoxGeometry(spec.wheelWidth + 0.02, spec.wheelRadius * 1.6, 0.06), spokeMat);
    spin.add(spoke);
    g.add(spin);
    scene.add(g);
    return { g, spin };
  });

  // input
  const input = new InputManager(window);
  const scripted: DriveInput = { ...input.poll(0) };
  let simT = 0;
  const scriptInput = (): DriveInput => {
    const d = scripted;
    d.shiftUp = d.shiftDown = d.toggleEngine = false;
    d.gearSelect = null;
    switch (script) {
      case 'launch':
        d.throttle = 1;
        if (T.rpm > 6000 && T.gear < 6 && !car.extra.shifting) d.shiftUp = true;
        break;
      case 'circle':
        d.throttle = simT > 0.5 ? 0.15 : 0;
        d.steer = 1;
        break;
      case 'park':
        d.throttle = 0;
        d.brake = simT < 0.3 ? 1 : 0;
        d.steer = Math.sin(simT * 0.8);
        break;
      case 'hill':
        d.handbrake = simT < 1.5 ? 1 : 0;
        d.throttle = simT > 0.8 ? 0.4 : 0;
        if (simT > 1.5) d.brake = 0;
        break;
    }
    return d;
  };

  const hud = document.getElementById('hud')!;
  const camPos = new THREE.Vector3(0, 4, 10);
  const tmp = new THREE.Vector3();
  const stepOnce = () => {
    car.prePhysics(H);
    world.step();
    car.postPhysics(H);
    simT += H;
  };
  const ff = Number(params.get('ff') ?? 0);
  if (ff > 0) {
    while (simT < ff) {
      car.setInput(script ? scriptInput() : input.poll(H));
      stepOnce();
    }
  }

  let acc = 0;
  let last = performance.now();
  let frames = 0;
  let stepMs = 0;
  const frame = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const inp = script ? scriptInput() : input.poll(dt);
    if (inp.reset) car.teleport(0, 0, 0);
    if (inp.cycleTransmission) {
      const modes: TransmissionMode[] = ['manual', 'manual-autoclutch', 'automatic'];
      car.setTransmission(modes[(modes.indexOf(T.transmission) + 1) % 3]);
    }
    car.setInput(inp);
    acc += dt;
    let n = 0;
    const t0 = performance.now();
    while (acc >= H && n < 12) {
      stepOnce();
      acc -= H;
      n++;
    }
    if (n === 12) acc = 0;
    if (n) stepMs = (performance.now() - t0) / n;
    car.updateTelemetry(acc / H);

    carGroup.position.copy(T.position);
    carGroup.quaternion.copy(T.quaternion);
    (brakeL.material as THREE.MeshBasicMaterial).color.setHex(T.brakeLights ? 0xff2222 : 0x330000);
    for (let i = 0; i < 4; i++) {
      const w = T.wheels[i];
      wheels[i].g.position.copy(w.position);
      wheels[i].g.quaternion.copy(T.quaternion);
      wheels[i].g.rotateY(-w.steer);
      wheels[i].spin.rotation.x = -w.spin;
    }
    // chase camera
    const back = tmp.set(0, 2.2, 7).applyQuaternion(T.quaternion);
    back.y = Math.max(back.y, 1.8);
    const target = back.add(T.position);
    camPos.lerp(target, 1 - Math.exp(-dt * 4));
    camera.position.copy(camPos);
    camera.lookAt(T.position.x, T.position.y + 0.8, T.position.z);
    renderer.render(scene, camera);

    const x = car.extra;
    hud.textContent =
      `${T.transmission}${T.transmission === 'automatic' ? ' [' + x.selector + ']' : ''}  gear ${T.gear === -1 ? 'R' : T.gear === 0 ? 'N' : T.gear}  ${(T.speed * 3.6).toFixed(1)} km/h  ${T.rpm.toFixed(0)} rpm\n` +
      `engine ${T.engineRunning ? 'on' : 'OFF'}${T.stalled ? ' STALLED' : ''}${x.cranking ? ' cranking' : ''}  load ${T.engineLoad.toFixed(2)}  clutch pedal ${T.clutch.toFixed(2)} eng ${x.clutchEngagement.toFixed(2)} ${x.clutchSlipping ? 'slip ' + x.clutchSlipRpm.toFixed(0) : 'locked'}\n` +
      `thr ${T.throttle.toFixed(2)} brk ${T.brake.toFixed(2)} hb ${T.handbrake.toFixed(2)} steer ${T.steer.toFixed(2)}  acc ${T.accelLong.toFixed(2)}g / ${T.accelLat.toFixed(2)}g\n` +
      `wheels skid ${T.wheels.map((w) => w.skid.toFixed(1)).join(' ')}  comp ${T.wheels.map((w) => w.compression.toFixed(2)).join(' ')}\n` +
      `${x.shiftRefused ? 'SHIFT REFUSED (' + x.shiftRefusedReason + ')  ' : ''}${x.startRefused ? 'PRESS CLUTCH TO START  ' : ''}${x.autoHold ? 'HOLD  ' : ''}${x.absActive ? 'ABS  ' : ''}${T.impact ? 'impact ' + T.impact.toFixed(1) : ''}\n` +
      `odo ${T.odometer.toFixed(0)} m  t ${simT.toFixed(1)} s  step ${(stepMs * 1000).toFixed(0)} µs  pad ${input.usingGamepad}`;
    frames++;
    if (frames === 3) (window as unknown as { __ready: boolean }).__ready = true;
    requestAnimationFrame(frame);
  };
  (window as unknown as { __vehicle: Vehicle }).__vehicle = car;
  requestAnimationFrame(frame);
}

main().catch((e) => {
  document.getElementById('hud')!.textContent = String(e?.stack ?? e);
  throw e;
});
