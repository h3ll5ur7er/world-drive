/**
 * AI traffic: cars that drive along the road graph around the player.
 *
 * - sim.ts     kinematic driving on the WorldGraph: route choice, IDM car following
 *              (other cars, the player, pedestrians from the ActorRegistry), right of way
 *              and gap acceptance at junctions / roundabouts, spawning and despawning
 * - render.ts  one InstancedMesh per body style (models.ts), lamps lit in the shader
 * - here       ground fitting, Rapier kinematic bodies near the player, collision toasts
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { Density, GroundSampler, Quality, VehicleTelemetry } from '../core/types';
import { makeGroundHit } from '../core/types';
import type { ActorRegistry } from '../sim/actors';
import type { WorldGraph } from '../world/graph';
import { TrafficRenderer } from './render';
import { obbOverlap, TrafficSim, type SimCar, type SimView } from './sim';

export interface TrafficContext {
  scene: THREE.Scene;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  graph: WorldGraph;
  ground: GroundSampler;
  /** shared registry: add your cars, read the player and pedestrians from it */
  actors: ActorRegistry;
  quality: Quality;
  density: Density;
  /** traffic drives on the left here */
  leftHandTraffic: boolean;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
  /** signals, signs, speed limits and marked crossings (absent = none posted) */
  rules?: import('../sim/rules').RoadRules;
}

/** Cars kept alive around the player per density setting. */
export const TRAFFIC_TARGET: Record<Density, number> = { off: 0, light: 10, normal: 22, busy: 40 };
const CAPACITY = 48;
/** physics bodies only for cars this close to the player (hysteresis to BODY_OUT) */
const BODY_IN = 80;
const BODY_OUT = 95;
/** cars closer than this get their height / pitch / roll from the ground sampler */
const GROUND_FIT = 220;
/** collision group: membership 0x0004 (traffic), collides with the player's chassis (0x0002) only */
const GROUPS = (0x0004 << 16) | 0x0002;

interface BodyRec {
  body: RAPIER.RigidBody;
  hh: number;
  lift: number;
}

const Q = new THREE.Quaternion();
const E = new THREE.Euler(0, 0, 0, 'YXZ');
const FWD = new THREE.Vector3();

export class Traffic {
  private ctx: TrafficContext;
  private sim: TrafficSim;
  private renderer: TrafficRenderer;
  private frustum = new THREE.Frustum();
  private projScreen = new THREE.Matrix4();
  private sphere = new THREE.Sphere(new THREE.Vector3(), 3.5);
  private hit = makeGroundHit();
  private view: SimView;
  private time = 0;
  private disposed = false;
  private density: Density;
  private toastCooldown = 0;
  private nBodies = 0;
  private tPos = { x: 0, y: 0, z: 0 };
  private tRot = { x: 0, y: 0, z: 0, w: 1 };
  /** smoothed CPU time of update(), ms */
  private ms = 0;

  /** `opts.rng`: deterministic random source (tests); default Math.random. */
  constructor(ctx: TrafficContext, opts: { rng?: () => number } = {}) {
    this.ctx = ctx;
    const rng = opts.rng ?? Math.random;
    this.density = ctx.density;
    this.renderer = new TrafficRenderer(ctx.scene, CAPACITY, ctx.quality !== 'low');
    const styles = this.renderer.styles.map((s) => ({
      halfLength: s.length / 2,
      halfWidth: s.width / 2,
      wheelbase: s.wheelbase,
      weight: s.weight,
      accel: s.accel,
      speed: s.speed,
    }));
    this.sim = new TrafficSim({
      graph: ctx.graph,
      actors: ctx.actors,
      leftHandTraffic: ctx.leftHandTraffic,
      styles,
      rng,
      rules: ctx.rules,
      onSpawn: (c) => this.renderer.add(c, rng()),
      onRemove: (c) => {
        this.renderer.remove(c);
        this.dropBody(c);
      },
    });
    const sphere = this.sphere;
    const frustum = this.frustum;
    this.view = {
      x: 0,
      z: 0,
      visible: (x, y, z) => {
        sphere.center.set(x, y + 1, z);
        return frustum.intersectsSphere(sphere);
      },
    };
    this.setDensity(ctx.density);
  }

  /** number of AI cars currently alive */
  get count(): number {
    return this.sim.cars.length;
  }

  setDensity(d: Density): void {
    this.density = d;
    const n = TRAFFIC_TARGET[d] ?? 0;
    const target = Math.round(n * (this.ctx.quality === 'low' ? 0.6 : 1));
    this.sim.target = target;
    if (target === 0) this.sim.clear();
  }

  /** headlights / tail lights on */
  setNight(on: boolean): void {
    this.renderer.setNight(on);
  }

  /** Per rendered frame while driving (not called while paused). */
  update(tel: VehicleTelemetry, dt: number, camera: THREE.Camera): void {
    if (this.disposed) return;
    const sim = this.sim;
    if (sim.target <= 0 && sim.cars.length === 0) return;
    if (!(dt > 0)) return;
    const t0 = performance.now();
    if (dt > 0.1) dt = 0.1;
    this.time += dt;
    this.toastCooldown -= dt;
    this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreen);
    this.view.x = tel.position.x;
    this.view.z = tel.position.z;
    sim.step(dt, this.view);

    // player footprint for contact tests
    FWD.set(0, 0, -1).applyQuaternion(tel.quaternion);
    let pfx = FWD.x, pfz = FWD.z;
    const pl = Math.hypot(pfx, pfz) || 1;
    pfx /= pl;
    pfz /= pl;
    const spec = tel.spec;
    const px = tel.position.x, py = tel.position.y, pz = tel.position.z;
    const ground = this.ctx.ground;
    const hit = this.hit;
    const styles = this.renderer.styles;
    for (const c of sim.cars) {
      const st = styles[c.style];
      // ── sit on the road surface: sample under both axles
      if (c.dPlayer < GROUND_FIT) {
        const fx = c.x + c.tx * -st.axleF, fz = c.z + c.tz * -st.axleF;
        const rx = c.x - c.tx * st.axleR, rz = c.z - c.tz * st.axleR;
        const okF = ground.sample(fx, fz, hit, c.y + 0.5);
        const hF = hit.height;
        const okR = ground.sample(rx, rz, hit, c.y + 0.5);
        const hR = hit.height;
        if (okF && okR && Math.abs(hF - c.y) < 2 && Math.abs(hR - c.y) < 2) {
          const span = st.axleR - st.axleF;
          c.ry = hF + ((hR - hF) * -st.axleF) / span;
          c.pitch = Math.atan2(hF - hR, span);
          // roll from the surface normal across the car
          const nr = hit.nx * -c.tz + hit.nz * c.tx;
          c.roll = hit.ny > 0.3 ? Math.atan(-nr / hit.ny) : 0;
        } else {
          c.pitch = c.roll = 0;
        }
      } else {
        c.pitch = c.roll = 0;
      }
      // ── physics body near the player
      if (c.dPlayer < BODY_IN && !c.body) this.makeBody(c, st.width / 2, st.height, st.length / 2);
      else if (c.dPlayer > BODY_OUT && c.body) this.dropBody(c);
      if (c.body) {
        const b = c.body as BodyRec;
        E.set(c.pitch, -c.heading, c.roll);
        Q.setFromEuler(E);
        this.tPos.x = c.x;
        this.tPos.y = c.ry;
        this.tPos.z = c.z;
        this.tRot.x = Q.x;
        this.tRot.y = Q.y;
        this.tRot.z = Q.z;
        this.tRot.w = Q.w;
        b.body.setNextKinematicTranslation(this.tPos);
        b.body.setNextKinematicRotation(this.tRot);
        // ── contact with the player's car
        if (c.dPlayer < 10 && Math.abs(py - (c.ry + st.height / 2)) < 2.5) {
          const touching = obbOverlap(px, pz, pfx, pfz, spec.length / 2 + 0.12, spec.width / 2 + 0.12, c.x, c.z, c.tx, c.tz, c.hl, c.hw);
          if (touching) {
            if (!c.contact) {
              c.contact = true;
              if (this.toastCooldown <= 0) {
                this.ctx.toast('Collision — you hit another car', 3500, 'warn');
                this.toastCooldown = 4;
              }
            }
            c.hit = Math.max(c.hit, 4);
          }
        }
      }
      if (c.contact && c.hit <= 0) c.contact = false;
    }
    this.renderer.update(this.time);
    const ms = performance.now() - t0;
    this.ms += (ms - this.ms) * 0.05;
  }

  private makeBody(c: SimCar, hw: number, height: number, hl: number): void {
    const R = this.ctx.rapier;
    const lift = 0.22;
    const hh = Math.max(0.3, (height - lift) / 2);
    E.set(c.pitch, -c.heading, c.roll);
    Q.setFromEuler(E);
    const body = this.ctx.physics.createRigidBody(
      R.RigidBodyDesc.kinematicPositionBased()
        .setTranslation(c.x, c.ry, c.z)
        .setRotation({ x: Q.x, y: Q.y, z: Q.z, w: Q.w }),
    );
    this.ctx.physics.createCollider(
      R.ColliderDesc.cuboid(hw, hh, hl)
        .setTranslation(0, lift + hh, 0)
        .setFriction(0.7)
        .setRestitution(0.05)
        .setCollisionGroups(GROUPS),
      body,
    );
    const rec: BodyRec = { body, hh, lift };
    c.body = rec;
    this.nBodies++;
  }

  private dropBody(c: SimCar): void {
    const b = c.body as BodyRec | null;
    if (!b) return;
    this.ctx.physics.removeRigidBody(b.body);
    c.body = null;
    this.nBodies--;
  }

  /** Remove every car (e.g. after a teleport). */
  clear(): void {
    this.sim.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.sim.clear();
    this.disposed = true;
    this.renderer.dispose();
  }

  /** Diagnostics for the dev harness / console. */
  stats(): { cars: number; bodies: number; triangles: number; drawCalls: number; ms: number; density: Density } {
    let calls = 0;
    for (const m of this.renderer.meshes) if (m.count > 0) calls++;
    return {
      cars: this.sim.cars.length,
      bodies: this.nBodies,
      triangles: this.renderer.triangles(),
      drawCalls: calls,
      ms: Math.round(this.ms * 1000) / 1000,
      density: this.density,
    };
  }

  /** The underlying simulation (tests / debugging). */
  get simulation(): TrafficSim {
    return this.sim;
  }
}
