/**
 * Third-person follow camera for the walking driver: behind and above the
 * figure, looking a little ahead, orbit with lookX / lookY (springs back with
 * the input), pulled in when a wall (static colliders) or the ground is
 * between the camera and the figure. Blends in from the previous camera pose.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { makeGroundHit, type GroundSampler } from '../core/types';

/** pivot height above the feet (about the eyes / neck) */
const PIVOT_H = 1.55;
/** boom length from the pivot */
const BOOM = 3.6;
/** default elevation of the boom (rad): camera ≈ 1.9 m above the feet */
const PITCH0 = 0.1;
/** collision groups for the camera ray: static world only (membership 0x0008, filter 0x0001) */
const RAY_GROUPS = (0x0008 << 16) | 0x0001;
const BLEND_TIME = 0.6;
export const FOOT_FOV = 60;
export const FOOT_NEAR = 0.2;

const TARGET = new THREE.Vector3();
const POS = new THREE.Vector3();
const M = new THREE.Matrix4();
const Q = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

export class FollowCamera {
  /** compass yaw the camera looks along (without the free-look offset) */
  yaw = 0;
  /** current free-look yaw offset (rad), included in `viewYaw` */
  private lookYaw = 0;
  private pitch = PITCH0;
  private dist = BOOM;
  private pivotY = 0;
  private blend = 1;
  private readonly fromPos = new THREE.Vector3();
  private readonly fromQuat = new THREE.Quaternion();
  private readonly hit = makeGroundHit();
  private readonly ray: RAPIER.Ray;
  private saved: { fov: number; near: number; far: number } | null = null;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly rapier: typeof RAPIER,
    private readonly physics: RAPIER.World,
    private readonly ground: GroundSampler,
  ) {
    this.ray = new rapier.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  }

  /** compass yaw of the actual view direction (follow yaw + free look) */
  get viewYaw(): number {
    return this.yaw + this.lookYaw;
  }

  /** Take over the camera behind a walker at (x,y,z) facing `heading`; blends in from the current pose. */
  begin(x: number, y: number, z: number, heading: number): void {
    const c = this.camera;
    this.saved = { fov: c.fov, near: c.near, far: c.far };
    c.fov = FOOT_FOV;
    c.near = FOOT_NEAR;
    c.updateProjectionMatrix();
    this.yaw = heading;
    this.lookYaw = 0;
    this.pitch = PITCH0;
    this.dist = BOOM;
    this.pivotY = y + PIVOT_H;
    const ok = Number.isFinite(c.position.x + c.position.y + c.position.z) && c.position.distanceToSquared(POS.set(x, y, z)) < 400 * 400;
    this.blend = ok ? 0 : 1;
    this.fromPos.copy(c.position);
    this.fromQuat.copy(c.quaternion);
  }

  /** Give the camera back: restore the lens the previous owner had set. */
  end(): void {
    const s = this.saved;
    if (!s) return;
    this.saved = null;
    const c = this.camera;
    c.fov = s.fov;
    c.near = s.near;
    c.far = s.far;
    c.updateProjectionMatrix();
  }

  /**
   * Per frame. `follow` = how strongly the yaw swings behind the walker's heading (1/s);
   * `lookX/lookY` free look (−1..1), `lookBack` look behind.
   */
  update(x: number, y: number, z: number, heading: number, follow: number, lookX: number, lookY: number, lookBack: boolean, dt: number): void {
    const c = this.camera;
    // follow yaw: swing towards the heading
    let d = heading - this.yaw;
    d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
    this.yaw += d * (1 - Math.exp(-dt * follow));
    this.yaw -= Math.round(this.yaw / (Math.PI * 2)) * Math.PI * 2;
    const lookT = lookBack ? Math.PI : lookX * Math.PI * 0.95;
    this.lookYaw += (lookT - this.lookYaw) * (1 - Math.exp(-dt * (lookBack ? 20 : 10)));
    const pitchT = Math.min(1.2, Math.max(-0.35, PITCH0 - lookY * 0.6));
    this.pitch += (pitchT - this.pitch) * (1 - Math.exp(-dt * 10));
    // pivot: x/z locked to the walker, height eased (steps, kerbs)
    const py = y + PIVOT_H;
    if (Math.abs(py - this.pivotY) > 5) this.pivotY = py;
    else this.pivotY += (py - this.pivotY) * (1 - Math.exp(-dt * 12));

    const yaw = this.yaw + this.lookYaw;
    const fx = Math.sin(yaw);
    const fz = -Math.cos(yaw);
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    // boom direction (pivot → camera)
    const bx = -fx * cp;
    const by = sp;
    const bz = -fz * cp;
    // walls: cast from the pivot towards the wanted camera position
    let want = BOOM;
    const r = this.ray;
    r.origin.x = x;
    r.origin.y = this.pivotY;
    r.origin.z = z;
    r.dir.x = bx;
    r.dir.y = by;
    r.dir.z = bz;
    const h = this.physics.castRay(r, BOOM + 0.3, true, undefined, RAY_GROUPS);
    if (h) want = Math.max(0.35, h.timeOfImpact - 0.3);
    // pull in at once, ease back out
    if (want < this.dist) this.dist = want;
    else this.dist += (want - this.dist) * (1 - Math.exp(-dt * 2.5));
    POS.set(x + bx * this.dist, this.pivotY + by * this.dist, z + bz * this.dist);
    // ground: stay above the surface under the camera and under the boom's middle
    const gy = this.groundAt(POS.x, POS.z, POS.y);
    if (POS.y < gy + 0.35) POS.y = gy + 0.35;
    const mx = x + bx * this.dist * 0.5;
    const mz = z + bz * this.dist * 0.5;
    const gm = this.groundAt(mx, mz, this.pivotY + by * this.dist * 0.5);
    const midY = (POS.y + this.pivotY) * 0.5;
    if (midY < gm + 0.25) POS.y += (gm + 0.25 - midY) * 2;
    // look a little ahead of the walker, slightly below the pivot
    TARGET.set(x + fx * 1.2, this.pivotY - 0.15, z + fz * 1.2);
    if (TARGET.distanceToSquared(POS) < 1e-4) TARGET.y -= 0.1;
    M.lookAt(POS, TARGET, UP);
    Q.setFromRotationMatrix(M);
    if (this.blend < 1) {
      this.blend = Math.min(1, this.blend + dt / BLEND_TIME);
      const t = this.blend * this.blend * (3 - 2 * this.blend);
      c.position.lerpVectors(this.fromPos, POS, t);
      c.quaternion.slerpQuaternions(this.fromQuat, Q, t);
    } else {
      c.position.copy(POS);
      c.quaternion.copy(Q);
    }
    c.updateMatrixWorld();
  }

  private groundAt(x: number, z: number, yHint: number): number {
    return this.ground.sample(x, z, this.hit, yHint) ? this.hit.height : -Infinity;
  }
}
