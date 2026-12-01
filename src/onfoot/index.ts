/**
 * On-foot mode: the driver gets out of the car and walks around.
 *
 * Movement model
 * - Keyboard (input.steerAnalog false): tank controls — steer turns, throttle walks forward, brake walks
 *   backward, clutch (Shift) runs.
 * - Analogue (stick / touch joystick): (steer, throttle − brake) is a move vector relative to the camera;
 *   the figure turns towards it, speed follows the stick deflection (full deflection or clutch = run).
 * - Walls: Rapier KinematicCharacterController with a capsule (r 0.3 m) spanning 0.4 … 1.75 m above the
 *   feet against the static world trimeshes, the parked taxi and nearby traffic (sliding along them).
 *   Everything lower than 0.4 m (kerbs, steps) is left to the ground sampler.
 * - Ground: `ground.sample` with the current feet height as yHint (stays on a bridge / in a tunnel);
 *   rises up to 0.45 m per step are climbed, higher ones block; drops up to 0.45 m are followed, larger
 *   ones are fallen down with gravity. Unloaded ground and water deeper than knee height block.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { makeGroundHit, Surface, type DriveInput, type GroundSampler } from '../core/types';
import { DriverAvatar } from './avatar';
import { FollowCamera } from './camera';

export interface WalkerContext {
  scene: THREE.Scene;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  ground: GroundSampler;
  /** the game camera: the walker steers it (third person) while active */
  camera: THREE.PerspectiveCamera;
}

export const WALK_SPEED = 1.5;
export const RUN_SPEED = 4.5;
export const BACK_SPEED = 1.1;
/** largest rise taken in one step (kerb, stair) */
export const STEP_UP = 0.45;
/** water deeper than this (m) is not entered */
export const WADE_DEPTH = 0.5;
export const RADIUS = 0.3;
export const HEIGHT = 1.75;
/** capsule bottom above the feet (lower obstacles are the ground sampler's business) */
const CAPSULE_BOTTOM = 0.4;
const CAPSULE_HALF = (HEIGHT - CAPSULE_BOTTOM - 2 * RADIUS) / 2;
const CAPSULE_CENTER = CAPSULE_BOTTOM + RADIUS + CAPSULE_HALF;
/** membership 0x0008 (walker); collides with static (0x0001), the player car (0x0002) and traffic (0x0004).
 *  The query also claims 0x0002 so traffic colliders (filter = 0x0002 only) are seen. */
const QUERY_GROUPS = (0x000a << 16) | 0x0007;
/** the walker's own collider takes part in nothing (contacts or other queries) */
const SELF_GROUPS = 0x0008 << 16;
const GRAVITY = 9.81;
const TURN_RATE = 2.8; // rad/s, keyboard
const TWO_PI = Math.PI * 2;

const wrap = (a: number) => a - Math.round(a / TWO_PI) * TWO_PI;
const fin = (v: number) => (v === v && v !== Infinity && v !== -Infinity ? v : 0);
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** optional extra of the world sampler: water surface height (−∞ where none) */
type WaterSampler = { waterLevelAt?: (x: number, z: number) => number };

export class Walker {
  /** feet position (world) */
  readonly position: THREE.Vector3;
  /** compass heading in radians: 0 = north (-Z), +π/2 = east */
  heading = 0;
  /** horizontal speed, m/s (signed along `heading`: negative = walking backwards) */
  speed = 0;
  /** vertical speed (m/s), non-zero only while falling */
  vy = 0;
  /** the figure (exposed for night lighting / debugging) */
  readonly avatar: DriverAvatar;
  /** false: update() moves the walker but leaves the camera alone (tests, cut-scenes) */
  driveCamera = true;

  private readonly ctx: WalkerContext;
  private readonly cam: FollowCamera;
  private readonly hit = makeGroundHit();
  private readonly hit2 = makeGroundHit();
  private kcc: RAPIER.KinematicCharacterController | null = null;
  private collider: RAPIER.Collider | null = null;
  private readonly vec = { x: 0, y: 0, z: 0 };
  private readonly moved = { x: 0, y: 0, z: 0 };
  private isActive = false;
  /** smoothed commanded speed (signed) and turn rate */
  private cmdSpeed = 0;
  private turnRate = 0;
  private time = 0;
  private analogMode = false;
  private readonly last = new THREE.Vector3();

  constructor(ctx: WalkerContext, position: THREE.Vector3) {
    this.ctx = ctx;
    this.position = position;
    this.avatar = new DriverAvatar(true);
    ctx.scene.add(this.avatar.group);
    this.cam = new FollowCamera(ctx.camera, ctx.rapier, ctx.physics, ctx.ground);
  }

  /** true while the driver is walking (avatar visible, camera following) */
  get active(): boolean {
    return this.isActive;
  }

  /** compass yaw the follow camera currently looks along */
  get cameraYaw(): number {
    return this.cam.viewYaw;
  }

  /** Start walking at (x,z) facing `heading`; `y` = level to stand on (e.g. the road the car is on). */
  enter(x: number, z: number, heading: number, y: number): void {
    x = fin(x);
    z = fin(z);
    y = fin(y);
    heading = wrap(fin(heading));
    if (this.ctx.ground.sample(x, z, this.hit, y + 0.3) && Math.abs(this.hit.height - y) < 1.5) y = this.hit.height;
    this.position.set(x, y, z);
    this.last.copy(this.position);
    this.heading = heading;
    this.speed = 0;
    this.cmdSpeed = 0;
    this.turnRate = 0;
    this.vy = 0;
    this.ensurePhysics();
    this.collider!.setEnabled(true);
    this.placeCollider();
    this.isActive = true;
    this.avatar.reset(heading);
    this.avatar.visible = true;
    this.avatar.update(x, y, z, heading, 0, 0, 0, this.time);
    if (this.driveCamera) this.cam.begin(x, y, z, heading);
  }

  /** Stop walking (got into a vehicle): hide the avatar, release the camera. */
  leave(): void {
    if (!this.isActive) return;
    this.isActive = false;
    this.speed = 0;
    this.cmdSpeed = 0;
    this.vy = 0;
    this.avatar.visible = false;
    this.collider?.setEnabled(false);
    this.cam.end();
  }

  /** Per rendered frame while active: movement, collisions, animation, camera. */
  update(input: DriveInput, dt: number): void {
    if (!this.isActive) return;
    dt = fin(dt);
    if (dt <= 0) return;
    if (dt > 0.25) dt = 0.25;
    this.time += dt;
    const p = this.position;
    if (!Number.isFinite(p.x + p.y + p.z)) p.copy(this.last);
    this.last.copy(p);
    // fixed-size sub-steps (≤ 1/20 s) keep collisions and steps exact at low frame rates
    const n = Math.ceil(dt / 0.05 - 1e-9);
    let follow = 0;
    for (let i = 0; i < n; i++) follow = this.step(input, dt / n);

    // actual speed along the heading (walls stop the walker)
    const hx = Math.sin(this.heading);
    const hz = -Math.cos(this.heading);
    const dx = p.x - this.last.x;
    const dz = p.z - this.last.z;
    const along = dx * hx + dz * hz;
    const sp = Math.hypot(dx, dz) / dt;
    this.speed = along >= 0 ? sp : -sp;

    this.avatar.update(p.x, p.y, p.z, this.heading, along, sp, dt, this.time);
    if (this.driveCamera)
      this.cam.update(p.x, p.y, p.z, this.heading, follow, fin(input.lookX), fin(input.lookY), input.lookBack, dt);
  }

  /** One movement sub-step; returns the camera follow rate for this kind of control. */
  private step(input: DriveInput, dt: number): number {
    const p = this.position;
    const x0 = p.x;
    const y0 = p.y;
    const z0 = p.z;
    // ── intent ──
    const steer = Math.max(-1, Math.min(1, fin(input.steer)));
    const fwd = clamp01(fin(input.throttle)) - clamp01(fin(input.brake));
    const run = fin(input.clutch) >= 0.5;
    let targetSpeed = 0;
    let follow: number;
    if (input.steerAnalog) {
      // move vector relative to the camera
      this.analogMode = true;
      const m = Math.min(1, Math.hypot(steer, fwd));
      if (m > 0.08) {
        const yaw = this.cam.viewYaw + Math.atan2(steer, fwd);
        const d = wrap(yaw - this.heading);
        const maxTurn = 9 * dt;
        this.heading = wrap(this.heading + (d > maxTurn ? maxTurn : d < -maxTurn ? -maxTurn : d));
        const s = run || m >= 0.95 ? RUN_SPEED : m <= 0.85 ? (WALK_SPEED * m) / 0.85 : WALK_SPEED + ((RUN_SPEED - WALK_SPEED) * (m - 0.85)) / 0.1;
        // turning on the spot first when the wanted direction is behind
        targetSpeed = Math.min(RUN_SPEED, s) * clamp01(Math.cos(d) * 1.3 + 0.3);
      }
      this.turnRate = 0;
      follow = Math.abs(this.cmdSpeed) > 0.3 ? 1.2 : 0;
    } else {
      this.analogMode = false;
      // tank controls, with a little angular smoothing
      const rateT = steer * (run ? TURN_RATE * 0.8 : TURN_RATE);
      this.turnRate += (rateT - this.turnRate) * (1 - Math.exp(-dt * 12));
      this.heading = wrap(this.heading + this.turnRate * dt);
      targetSpeed = fwd > 0 ? fwd * (run ? RUN_SPEED : WALK_SPEED) : fwd * BACK_SPEED;
      follow = 4;
    }
    // smooth acceleration
    const dv = targetSpeed - this.cmdSpeed;
    const acc = (Math.abs(targetSpeed) > Math.abs(this.cmdSpeed) ? 7 : 10) * dt;
    this.cmdSpeed += dv > acc ? acc : dv < -acc ? -acc : dv;

    // ── horizontal move with wall collisions ──
    const hx = Math.sin(this.heading);
    const hz = -Math.cos(this.heading);
    let mx = hx * this.cmdSpeed * dt;
    let mz = hz * this.cmdSpeed * dt;
    if (mx !== 0 || mz !== 0) {
      const kcc = this.kcc!;
      const col = this.collider!;
      this.placeCollider();
      const v = this.vec;
      v.x = mx;
      v.y = 0;
      v.z = mz;
      kcc.computeColliderMovement(col, v, undefined, QUERY_GROUPS);
      const r = kcc.computedMovement(this.moved);
      mx = fin(r.x);
      mz = fin(r.z);
      // the ground decides whether the spot can be stood on; else try sliding along each axis
      if (!this.canStand(p.x + mx, p.z + mz)) {
        if (Math.abs(mx) >= Math.abs(mz) && this.canStand(p.x + mx, p.z)) mz = 0;
        else if (this.canStand(p.x, p.z + mz)) mx = 0;
        else if (this.canStand(p.x + mx, p.z)) mz = 0;
        else mx = mz = 0;
      }
      p.x += mx;
      p.z += mz;
    }

    // ── vertical: follow the ground, fall down drops ──
    const ground = this.ctx.ground;
    if (ground.sample(p.x, p.z, this.hit, p.y)) {
      const h = this.hit.height;
      if (h >= p.y - STEP_UP && this.vy >= -1) {
        p.y = h;
        this.vy = 0;
      } else if (h < p.y) {
        this.vy -= GRAVITY * dt;
        p.y += this.vy * dt;
        if (p.y <= h) {
          p.y = h;
          this.vy = 0;
        }
      } else {
        // standing below the surface (should not happen): pop up
        p.y = h;
        this.vy = 0;
      }
    } else this.vy = 0;
    if (!Number.isFinite(p.x + p.y + p.z)) p.set(x0, y0, z0);
    // pushing into a wall: let the commanded speed decay so walking away is immediate
    const sp = Math.hypot(p.x - x0, p.z - z0) / dt;
    if (sp < Math.abs(this.cmdSpeed) * 0.2) this.cmdSpeed *= Math.exp(-dt * 6);
    return follow;
  }

  /** true when the last update used camera-relative (analogue) movement */
  get analog(): boolean {
    return this.analogMode;
  }

  /** Night look (emissive tint like the pedestrians). */
  setNight(on: boolean): void {
    this.avatar.setNight(on);
  }

  dispose(): void {
    this.leave();
    this.avatar.dispose();
    const w = this.ctx.physics;
    if (this.collider) {
      try {
        w.removeCollider(this.collider, false);
      } catch {
        /* world already freed */
      }
      this.collider = null;
    }
    if (this.kcc) {
      try {
        w.removeCharacterController(this.kcc);
      } catch {
        /* world already freed */
      }
      this.kcc = null;
    }
  }

  // ───────────── internals ─────────────

  /** Can the feet go to (x,z) from the current height? Loaded, not too high a step, not deep water. */
  private canStand(x: number, z: number): boolean {
    const g = this.ctx.ground;
    const p = this.position;
    const hit = this.hit2;
    if (!g.sample(x, z, hit, p.y)) return false;
    if (hit.height > p.y + STEP_UP) return false;
    if (hit.surface === Surface.Water) {
      const level = (g as GroundSampler & WaterSampler).waterLevelAt?.(x, z);
      const depth = level !== undefined && Number.isFinite(level) ? level - hit.height : Infinity;
      if (depth > WADE_DEPTH) {
        // allowed only if it gets shallower than where we stand (walking out of water)
        const cur = this.depthAt(p.x, p.z);
        if (depth >= cur - 1e-4) return false;
      }
    }
    return true;
  }

  private depthAt(x: number, z: number): number {
    const g = this.ctx.ground;
    if (!g.sample(x, z, this.hit, this.position.y) || this.hit.surface !== Surface.Water) return 0;
    const level = (g as GroundSampler & WaterSampler).waterLevelAt?.(x, z);
    return level !== undefined && Number.isFinite(level) ? level - this.hit.height : Infinity;
  }

  private ensurePhysics(): void {
    if (this.kcc && this.collider) return;
    const R = this.ctx.rapier;
    const w = this.ctx.physics;
    const kcc = w.createCharacterController(0.02);
    kcc.setUp({ x: 0, y: 1, z: 0 });
    kcc.setSlideEnabled(true);
    kcc.disableAutostep();
    kcc.disableSnapToGround();
    // everything the capsule touches is a wall (slopes are the ground sampler's job)
    kcc.setMaxSlopeClimbAngle(0.02);
    kcc.setMinSlopeSlideAngle(1.5);
    kcc.setApplyImpulsesToDynamicBodies(false);
    this.kcc = kcc;
    const desc = R.ColliderDesc.capsule(CAPSULE_HALF, RADIUS)
      .setSensor(true)
      .setCollisionGroups(SELF_GROUPS)
      .setSolverGroups(SELF_GROUPS)
      .setTranslation(this.position.x, this.position.y + CAPSULE_CENTER, this.position.z);
    this.collider = w.createCollider(desc);
  }

  private placeCollider(): void {
    const v = this.vec;
    v.x = this.position.x;
    v.y = this.position.y + CAPSULE_CENTER;
    v.z = this.position.z;
    this.collider!.setTranslation(v);
  }
}
