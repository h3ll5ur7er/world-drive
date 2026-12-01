/**
 * Flight cameras: chase (behind / above, follows the flight path, rolls a little with the bank),
 * cockpit (pilot's eye, glare shield and nose in view) and fly-by (a fixed spot ahead of the
 * aircraft that it flies past; a slow orbit while taxiing). Never below the terrain.
 */
import * as THREE from 'three';
import type { GroundHit, GroundSampler } from '../core/types';
import { makeGroundHit } from '../core/types';

export type FlightCameraMode = 'chase' | 'cockpit' | 'flyby';
export const FLIGHT_CAMERA_MODES: FlightCameraMode[] = ['chase', 'cockpit', 'flyby'];
const FAR = 200000;

const _f = new THREE.Vector3();
const _u = new THREE.Vector3();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _hit: GroundHit = makeGroundHit();
const UP = new THREE.Vector3(0, 1, 0);

const k = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);

export class FlightCamera {
  mode: FlightCameraMode = 'chase';
  private snapNext = true;
  private readonly offset = new THREE.Vector3();
  private readonly look = new THREE.Vector3(0, 0, -1);
  private readonly camUp = new THREE.Vector3(0, 1, 0);
  private readonly flyPos = new THREE.Vector3();
  private flyValid = false;
  private orbitAz = 0;
  private fov = 65;

  constructor(
    readonly camera: THREE.PerspectiveCamera,
    private readonly ground: GroundSampler,
    /** aircraft size (span) for distances */
    private readonly size: number,
    private readonly eye: THREE.Vector3,
  ) {}

  cycle(): FlightCameraMode {
    const i = FLIGHT_CAMERA_MODES.indexOf(this.mode);
    this.setMode(FLIGHT_CAMERA_MODES[(i + 1) % FLIGHT_CAMERA_MODES.length]);
    return this.mode;
  }
  setMode(m: FlightCameraMode): void {
    if (m !== this.mode) this.snapNext = true;
    this.mode = m;
    this.flyValid = false;
  }
  snap(): void {
    this.snapNext = true;
    this.flyValid = false;
  }

  private lens(fov: number, near: number): void {
    const c = this.camera;
    if (Math.abs(c.fov - fov) > 1e-3 || c.near !== near || c.far !== FAR) {
      c.fov = fov;
      c.near = near;
      c.far = FAR;
      c.updateProjectionMatrix();
    }
  }

  /** keep the camera above the ground (topmost surface) */
  private clampGround(p: THREE.Vector3, margin: number): void {
    if (this.ground.sample(p.x, p.z, _hit) && p.y < _hit.height + margin) p.y = _hit.height + margin;
  }

  update(dt: number, obj: THREE.Object3D, vel: THREE.Vector3, onGround: boolean): void {
    dt = Math.min(Math.max(dt, 0), 0.1);
    const snap = this.snapNext;
    this.snapNext = false;
    const cam = this.camera;
    const pos = obj.position;
    _f.set(0, 0, -1).applyQuaternion(obj.quaternion);
    _u.set(0, 1, 0).applyQuaternion(obj.quaternion);
    const V = vel.length();

    if (this.mode === 'cockpit') {
      _p.copy(this.eye).applyQuaternion(obj.quaternion).add(pos);
      cam.position.copy(_p);
      // look a little down so the glare shield and the nose are in view
      _q.copy(obj.quaternion).multiply(_q2.setFromAxisAngle(_v.set(1, 0, 0), -0.06));
      cam.quaternion.copy(_q);
      this.lens(68, 0.1);
      return;
    }

    if (this.mode === 'chase') {
      // look direction: between the nose and the flight path
      _v.copy(_f);
      if (V > 12) _v.lerp(_t.copy(vel).divideScalar(V), onGround ? 0.2 : 0.6).normalize();
      if (snap) this.look.copy(_v);
      else this.look.lerp(_v, k(4, dt)).normalize();
      // horizon readable: camera up mostly world up, a third of the bank
      _t.copy(UP).lerp(_u, 0.3).normalize();
      if (snap) this.camUp.copy(_t);
      else this.camUp.lerp(_t, k(2.5, dt)).normalize();
      const dist = this.size * 1.15 + 7;
      const hgt = dist * 0.2 + 1;
      _p.copy(this.look).multiplyScalar(-dist).addScaledVector(UP, hgt);
      if (snap) this.offset.copy(_p);
      else this.offset.lerp(_p, k(5, dt));
      cam.position.copy(pos).add(this.offset);
      this.clampGround(cam.position, 1.2);
      _t.copy(pos).addScaledVector(this.look, dist * 0.6).addScaledVector(UP, hgt * 0.35);
      _m.lookAt(cam.position, _t, this.camUp);
      cam.quaternion.setFromRotationMatrix(_m);
      this.fov = 65;
      this.lens(65, 0.5);
      return;
    }

    // fly-by / ground orbit
    const span = this.size;
    if (onGround && V < 15) {
      this.orbitAz += dt * 0.15;
      const r = span * 1.5 + 6;
      cam.position.set(pos.x + Math.sin(this.orbitAz) * r, pos.y + span * 0.25 + 1, pos.z + Math.cos(this.orbitAz) * r);
      this.clampGround(cam.position, 1.2);
      _m.lookAt(cam.position, pos, UP);
      cam.quaternion.setFromRotationMatrix(_m);
      this.lens(55, 0.5);
      this.flyValid = false;
      return;
    }
    const d = this.flyPos.distanceTo(pos);
    _t.subVectors(pos, this.flyPos);
    const behind = this.flyValid && _t.dot(vel) > 0 && d > Math.max(250, V * 3);
    if (!this.flyValid || behind || d > 3000) {
      // new spot ahead along the path, off to one side, a little below / above
      _v.copy(V > 1 ? vel : _f).normalize();
      const side = _t.crossVectors(_v, UP).normalize();
      if (side.lengthSq() < 0.5) side.set(1, 0, 0);
      const ahead = Math.max(160, V * 4);
      this.flyPos.copy(pos).addScaledVector(_v, ahead).addScaledVector(side, span * 2.5 + 12).addScaledVector(UP, -4);
      this.clampGround(this.flyPos, 2);
      this.flyValid = true;
    }
    cam.position.copy(this.flyPos);
    _m.lookAt(cam.position, pos, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    const fovT = THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(2 * Math.atan((span * 1.6) / Math.max(d, 1))), 8, 65);
    this.fov = snap ? fovT : this.fov + (fovT - this.fov) * k(3, dt);
    this.lens(this.fov, 0.5);
  }
}
