/**
 * CameraRig: chase / cockpit / hood / top-down parking / orbit cameras.
 *
 * Depth assumption: a standard (non-logarithmic) depth buffer. Near/far are
 * set per mode: exterior near 0.3, hood 0.1, cockpit 0.06, top-down near
 * scales with height; far 90 km everywhere except top-down.
 */
import * as THREE from 'three';
import type { CarSpec, DriveInput, GroundSampler, VehicleTelemetry } from '../core/types';
import { carAnchors } from '../car/shape';

export type CameraMode = 'chase' | 'cockpit' | 'hood' | 'top' | 'orbit';
const ORDER: CameraMode[] = ['chase', 'cockpit', 'hood', 'top', 'orbit'];

const FAR = 200000;
/** shortest chase boom (m) in front of a wall: the camera stays just behind the car's tail */
const CHASE_MIN_BOOM = 2.9;
const TAU = Math.PI * 2;

const _f = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _s1 = new THREE.Vector3();
const _s2 = new THREE.Vector3();

function wrap(a: number): number {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
/** frame-rate independent exponential approach factor */
function k(rate: number, dt: number): number {
  return 1 - Math.exp(-rate * dt);
}

/** critically damped spring on a vector (position + velocity state) */
class Spring {
  readonly x = new THREE.Vector3();
  readonly v = new THREE.Vector3();
  constructor(public omega: number) {}
  snap(p: THREE.Vector3) {
    this.x.copy(p);
    this.v.set(0, 0, 0);
  }
  step(target: THREE.Vector3, dt: number) {
    const w = this.omega;
    const e = Math.exp(-w * dt);
    const y0 = _s1.copy(this.x).sub(target);
    const c = _s2.copy(this.v).addScaledVector(y0, w);
    this.v.addScaledVector(c, -w * dt).multiplyScalar(e);
    y0.addScaledVector(c, dt).multiplyScalar(e);
    this.x.copy(target).add(y0);
  }
}

const ZERO_INPUT: Pick<DriveInput, 'lookX' | 'lookY' | 'lookBack'> = { lookX: 0, lookY: 0, lookBack: false };

export class CameraRig {
  mode: CameraMode = 'chase';
  private lastMode: CameraMode | null = null;
  private snapNext = true;
  private lastCar = new THREE.Vector3(1e9, 0, 0);
  private spec: CarSpec | null = null;
  private anchors: ReturnType<typeof carAnchors> | null = null;

  // chase
  private pivot = new Spring(9);
  private az = 0;
  private fov = 60;
  private revTimer = 0;
  private reversing = false;
  private camY = 0;
  /** chase boom length (m) after walls, and for how long (s) something has been in its way */
  private boom = 99;
  private blocked = 0;
  // cockpit
  private head = new Spring(7);
  private headTarget = new THREE.Vector3();
  private yaw = 0;
  private pitch = 0;
  private lean = new THREE.Vector3();
  // top
  private topH = 20;
  private topAhead = new THREE.Vector3();
  // orbit
  private oAz = 0;
  private oEl = 0.25;
  private oDist = 7;

  private near = -1;
  private far = -1;
  private fovSet = -1;

  constructor(
    readonly camera: THREE.PerspectiveCamera,
    private ground: GroundSampler,
    /** free length (m, at most `max`) of a ray from (ox,oy,oz) along the unit vector (dx,dy,dz) before it hits something solid */
    private obstacle?: (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number) => number,
  ) {
    this.camera.rotation.order = 'YXZ';
  }

  /** true if the current mode is inside the cabin */
  get interior(): boolean {
    return this.mode === 'cockpit';
  }

  cycle(): CameraMode {
    const i = ORDER.indexOf(this.mode);
    this.mode = ORDER[(i + 1) % ORDER.length];
    return this.mode;
  }

  /** orbit mode: set the view (azimuth relative to the car's rear, elevation, distance) */
  setOrbit(azFromRear: number, elevation: number, distance = 7): void {
    this.orbitPreset = { az: azFromRear, el: elevation, dist: distance };
  }
  private orbitPreset: { az: number; el: number; dist: number } | null = null;

  reset(tel: VehicleTelemetry): void {
    this.snapNext = true;
    this.update(tel, ZERO_INPUT as DriveInput, 0);
  }

  update(tel: VehicleTelemetry, input: DriveInput, dt: number): void {
    dt = Math.min(Math.max(dt, 0), 0.1);
    if (this.spec !== tel.spec) {
      this.spec = tel.spec;
      this.anchors = carAnchors(tel.spec);
    }
    let snap = this.snapNext || this.mode !== this.lastMode;
    if (tel.position.distanceToSquared(this.lastCar) > 30 * 30) snap = true;
    this.lastCar.copy(tel.position);
    this.snapNext = false;
    this.lastMode = this.mode;

    _f.set(0, 0, -1).applyQuaternion(tel.quaternion);
    const heading = Math.atan2(_f.x, -_f.z);

    switch (this.mode) {
      case 'chase':
        this.chase(tel, input, dt, heading, snap);
        break;
      case 'cockpit':
        this.cockpit(tel, input, dt, snap);
        break;
      case 'hood':
        this.hood(tel, input, dt, snap);
        break;
      case 'top':
        this.top(tel, input, dt, heading, snap);
        break;
      case 'orbit':
        this.orbit(tel, input, dt, heading, snap);
        break;
    }
    this.camera.updateMatrixWorld();
  }

  private setLens(fov: number, near: number, far: number) {
    if (Math.abs(fov - this.fovSet) > 1e-3 || near !== this.near || far !== this.far) {
      this.camera.fov = this.fovSet = fov;
      this.camera.near = this.near = near;
      this.camera.far = this.far = far;
      this.camera.updateProjectionMatrix();
    }
  }

  private groundAt(x: number, z: number): number {
    return this.ground.heightAt(x, z);
  }

  // ───────────────────────────── chase ─────────────────────────────
  private chase(tel: VehicleTelemetry, input: DriveInput, dt: number, heading: number, snap: boolean) {
    const speed = tel.speed;
    // reverse view after backing up for a while
    if (speed < -1) this.revTimer += dt;
    else if (speed > 0.5) this.revTimer = 0;
    if (!this.reversing && this.revTimer > 1.6) this.reversing = true;
    if (this.reversing && speed > 1.0) this.reversing = false;
    if (snap && speed >= -0.5) this.reversing = false;

    const look = input.lookX * Math.PI * 0.95;
    const azTarget = heading + look + (input.lookBack ? Math.PI : 0) + (this.reversing ? Math.PI : 0);
    const freeLook = Math.abs(input.lookX) > 0.05 || input.lookBack;
    if (snap) this.az = azTarget;
    else this.az = wrap(this.az + wrap(azTarget - this.az) * k(freeLook ? 9 : 3.2, dt));

    const sAbs = Math.min(Math.abs(speed), 45);
    const dist = 5.4 + sAbs * 0.03;
    const el = THREE.MathUtils.clamp(0.17 - input.lookY * 0.45, -0.15, 1.2);
    // spring target leads by v·2/ω so steady motion has no lag; only accelerations swing the camera
    _w.copy(tel.velocity).multiplyScalar(2 / this.pivot.omega).add(tel.position);
    if (snap) this.pivot.snap(tel.position);
    else this.pivot.step(_w, dt);
    const pv = this.pivot.x;
    const dx = Math.sin(this.az);
    const dz = -Math.cos(this.az);
    // Walls: nothing solid (house, tunnel wall) may stand between the car and the camera, or the picture is the
    // inside of a building. The boom shortens after a moment (a tree trunk sweeping through it does not count)
    // and grows back slowly.
    let boom = dist;
    if (this.obstacle) {
      const ce = Math.cos(el);
      const free = this.obstacle(pv.x, pv.y + 0.85, pv.z, -dx * ce, Math.sin(el), -dz * ce, dist + 0.5) - 0.5;
      const want = THREE.MathUtils.clamp(free, CHASE_MIN_BOOM, dist);
      if (snap) {
        this.boom = want;
        this.blocked = 0;
      } else if (want < this.boom - 0.2) {
        this.blocked += dt;
        if (this.blocked > 0.1) this.boom += (want - this.boom) * k(14, dt);
      } else {
        this.blocked = 0;
        this.boom += (want - this.boom) * k(2.2, dt);
      }
      boom = Math.min(dist, this.boom);
    }
    const hd = boom * Math.cos(el);
    const cx = pv.x - dx * hd;
    const cz = pv.z - dz * hd;
    let cy = pv.y + 0.85 + boom * Math.sin(el);
    // keep above the terrain (camera point and the midpoint of the sight line)
    const g0 = this.groundAt(cx, cz) + 0.45;
    const g1 = this.groundAt((cx + pv.x) / 2, (cz + pv.z) / 2) + 0.35;
    const minY = Math.max(g0, 2 * g1 - (pv.y + 0.85));
    cy = Math.max(cy, minY);
    if (snap) this.camY = cy;
    else this.camY = cy > this.camY ? cy : this.camY + (cy - this.camY) * k(6, dt);
    this.camera.position.set(cx, Math.max(this.camY, g0), cz);
    // look slightly ahead of the car in the viewing direction
    _v.set(pv.x + dx * 1.6, pv.y + 0.5, pv.z + dz * 1.6);
    this.lookAt(_v);
    const fovT = 60 + sAbs * 0.22;
    this.fov = snap ? fovT : this.fov + (fovT - this.fov) * k(2, dt);
    this.setLens(this.fov, 0.3, FAR);
  }

  private lookAt(target: THREE.Vector3) {
    _m.lookAt(this.camera.position, target, THREE.Object3D.DEFAULT_UP);
    this.camera.quaternion.setFromRotationMatrix(_m);
  }

  // ───────────────────────────── cockpit ─────────────────────────────
  private cockpit(tel: VehicleTelemetry, input: DriveInput, dt: number, snap: boolean) {
    const a = this.anchors!;
    // head sways with the accelerations
    this.headTarget.set(
      THREE.MathUtils.clamp(-tel.accelLat * 0.03, -0.05, 0.05),
      THREE.MathUtils.clamp(-Math.abs(tel.accelLat) * 0.006, -0.02, 0),
      THREE.MathUtils.clamp(tel.accelLong * 0.035, -0.05, 0.05),
    );
    if (snap) this.head.snap(this.headTarget);
    else this.head.step(this.headTarget, dt);

    let yawT = -input.lookX * 2.62 - THREE.MathUtils.clamp(tel.steer, -1, 1) * 0.12;
    let pitchT = input.lookY * 1.1 - 0.04;
    if (input.lookBack) {
      yawT = -(Math.PI - 0.22); // turn over the right shoulder to the rear window
      pitchT = -0.06;
    }
    if (snap) {
      this.yaw = yawT;
      this.pitch = pitchT;
    } else {
      this.yaw += (yawT - this.yaw) * k(9, dt);
      this.pitch += (pitchT - this.pitch) * k(9, dt);
    }
    // lean towards the centre when looking right/back, towards the window when looking left
    const rightLook = THREE.MathUtils.smoothstep(-this.yaw, 1.0, 2.6);
    const leftLook = THREE.MathUtils.smoothstep(this.yaw, 1.0, 2.6);
    this.lean.set(0.3 * rightLook - 0.05 * leftLook, 0.07 * rightLook, 0.02 * rightLook - 0.04 * leftLook);

    _v.set(a.eye.x, a.eye.y, a.eye.z).add(this.head.x).add(this.lean);
    _v.applyQuaternion(tel.quaternion).add(tel.position);
    this.camera.position.copy(_v);
    _e.set(this.pitch - tel.accelLong * 0.012, this.yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    this.camera.quaternion.copy(tel.quaternion).multiply(_q);
    this.setLens(68, 0.06, FAR);
  }

  // ───────────────────────────── hood ─────────────────────────────
  private hood(tel: VehicleTelemetry, input: DriveInput, dt: number, snap: boolean) {
    const a = this.anchors!;
    let yawT = -input.lookX * 2.62;
    if (input.lookBack) yawT = Math.PI;
    const pitchT = input.lookY * 0.9 - 0.035;
    if (snap) {
      this.yaw = yawT;
      this.pitch = pitchT;
    } else {
      this.yaw += wrap(yawT - this.yaw) * k(10, dt);
      this.pitch += (pitchT - this.pitch) * k(10, dt);
    }
    _v.set(a.hood.x, a.hood.y, a.hood.z).applyQuaternion(tel.quaternion).add(tel.position);
    this.camera.position.copy(_v);
    _e.set(this.pitch, this.yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    this.camera.quaternion.copy(tel.quaternion).multiply(_q);
    this.setLens(62, 0.1, FAR);
  }

  // ───────────────────────────── top-down ─────────────────────────────
  private top(tel: VehicleTelemetry, input: DriveInput, dt: number, heading: number, snap: boolean) {
    const sAbs = Math.min(Math.abs(tel.speed), 25);
    const hT = THREE.MathUtils.clamp(17 + sAbs * 0.9 - input.lookY * 10, 7, 70);
    this.topH = snap ? hT : this.topH + (hT - this.topH) * k(1.5, dt);
    // look a little ahead in the direction of travel
    _v.copy(tel.velocity).setY(0).multiplyScalar(0.25);
    if (_v.lengthSq() > 16) _v.setLength(4);
    if (snap) this.topAhead.copy(_v);
    else this.topAhead.lerp(_v, k(2, dt));
    const x = tel.position.x + this.topAhead.x;
    const z = tel.position.z + this.topAhead.z;
    const y = Math.max(tel.position.y + this.topH, this.groundAt(x, z) + 5);
    this.camera.position.set(x, y, z);
    // straight down, car forward = screen up
    _y.set(Math.sin(heading), 0, -Math.cos(heading));
    _z.set(0, 1, 0);
    _x.crossVectors(_y, _z);
    _m.makeBasis(_x, _y, _z);
    this.camera.quaternion.setFromRotationMatrix(_m);
    const near = Math.max(0.5, this.topH * 0.4);
    this.setLens(24, near, this.topH + 2000);
  }

  // ───────────────────────────── orbit ─────────────────────────────
  private orbit(tel: VehicleTelemetry, input: DriveInput, dt: number, heading: number, snap: boolean) {
    if (snap || this.orbitPreset) {
      const pr = this.orbitPreset;
      this.oAz = heading + (pr ? pr.az : Math.PI * 0.78);
      this.oEl = pr ? pr.el : 0.22;
      if (pr) this.oDist = pr.dist;
      this.orbitPreset = null;
    }
    this.oAz = wrap(this.oAz + input.lookX * 2.2 * dt);
    this.oEl = THREE.MathUtils.clamp(this.oEl + input.lookY * 1.4 * dt, -0.05, 1.45);
    if (input.lookBack) this.oDist = Math.min(this.oDist + dt * 6, 14);
    else if (!input.lookBack && this.oDist > 7) this.oDist += (7 - this.oDist) * k(1, dt);
    const p = tel.position;
    const hd = this.oDist * Math.cos(this.oEl);
    const cx = p.x - Math.sin(this.oAz) * hd;
    const cz = p.z + Math.cos(this.oAz) * hd;
    const cy = Math.max(p.y + 0.2 + this.oDist * Math.sin(this.oEl), this.groundAt(cx, cz) + 0.35);
    this.camera.position.set(cx, cy, cz);
    _v.set(p.x, p.y + 0.1, p.z);
    this.lookAt(_v);
    this.setLens(50, 0.3, FAR);
  }
}
