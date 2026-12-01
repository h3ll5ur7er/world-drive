/**
 * Pedestrians walking along pavements and footpaths and crossing roads.
 *
 * - sim.ts     — walking / routing / crossing / dodging / spawning (pure logic)
 * - figure.ts  — instanced low-poly people, CPU-posed walk cycle (6 draw calls)
 * - safety.ts  — gap acceptance, stopping envelopes, overlap resolution
 * - routing.ts — kerb lanes, walkable / crossable edges, junction sectors
 * - gait.ts    — walk-cycle maths
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { Density, GroundSampler, Quality, VehicleTelemetry } from '../core/types';
import type { Actor, ActorRegistry } from '../sim/actors';
import type { WorldGraph } from '../world/graph';
import { FigureRenderer, type PoseInput } from './figure';
import { PedSim, type FareRec } from './sim';
import type { FareApi, FareHandle } from '../taxi/types';

const FARE_STATES = ['waiting', 'approaching', 'gone'] as const;

/** FareHandle over a simulated fare (position synced every update). */
class Fare implements FareHandle {
  readonly position = new THREE.Vector3();
  constructor(
    readonly rec: FareRec,
    private sim: PedSim,
  ) {
    this.sync();
  }
  get id(): number {
    return this.rec.id;
  }
  get seed(): number {
    return this.rec.seed;
  }
  get state(): 'waiting' | 'approaching' | 'gone' {
    return FARE_STATES[this.rec.state];
  }
  get arrived(): boolean {
    return this.sim.fareArrived(this.rec);
  }
  approach(x: number, z: number): void {
    this.sim.approachFare(this.rec, x, z);
  }
  board(): void {
    this.sync();
    this.sim.boardFare(this.rec);
  }
  release(): void {
    this.sync();
    this.sim.releaseFare(this.rec);
  }
  sync(): void {
    const p = this.rec.ped;
    if (p) this.position.set(p.x, p.y, p.z);
  }
}

export interface PedestrianContext {
  scene: THREE.Scene;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  graph: WorldGraph;
  ground: GroundSampler;
  /** shared registry: add your pedestrians, read the player and AI cars from it */
  actors: ActorRegistry;
  quality: Quality;
  density: Density;
  leftHandTraffic: boolean;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
  /** signals, signs, speed limits and marked crossings (absent = none posted) */
  rules?: import('../sim/rules').RoadRules;
}

/** Target number of pedestrians within ~200 m of the player. */
export const DENSITY_CAP: Record<Density, number> = { off: 0, light: 15, normal: 40, busy: 80 };
const QUALITY_MUL: Record<Quality, number> = { low: 0.6, medium: 0.85, high: 1 };
/** fewer people out at night */
const NIGHT_MUL = 0.55;
/** a pedestrian may (dis)appear only beyond this distance from the camera when in view */
const POP_DIST = 65;
const TOAST_GAP = 6;

const SPHERE = new THREE.Sphere();
const PV = new THREE.Matrix4();

export class Pedestrians implements FareApi {
  private ctx: PedestrianContext;
  readonly sim: PedSim;
  private fig: FigureRenderer;
  private density: Density;
  private night = false;
  private frustum = new THREE.Frustum();
  private camX = 0;
  private camY = 0;
  private camZ = 0;
  private haveCam = false;
  private time = 0;
  private lastToast = -1e9;
  private frame = 0;
  private seeds: Int32Array;
  private shown: Uint8Array;
  private pin: PoseInput = { x: 0, y: 0, z: 0, yaw: 0, h: 1, w: 1, phase: 0, walk: 0, speed: 0, look: 0, t: 0, seed: 0, wave: 0 };
  private fareHandles = new Map<number, Fare>();
  private fareRecs: FareRec[] = [];
  /** CPU ms of the last update (diagnostics) */
  lastMs = 0;
  /** people drawn in the last frame */
  drawn = 0;

  constructor(ctx: PedestrianContext) {
    this.ctx = ctx;
    this.density = ctx.density;
    const pool = Math.ceil(DENSITY_CAP.busy * QUALITY_MUL[ctx.quality]) + 4;
    this.sim = new PedSim(ctx.graph, ctx.ground, ctx.actors, pool, Math.random, {
      hidden: (x, y, z) => this.hidden(x, y, z),
      contact: (a) => this.contact(a),
    });
    this.fig = new FigureRenderer(pool, ctx.quality !== 'low');
    this.sim.rules = ctx.rules ?? null;
    this.sim.leftHandTraffic = ctx.leftHandTraffic;
    this.seeds = new Int32Array(pool).fill(-1);
    this.shown = new Uint8Array(pool);
    ctx.scene.add(this.fig.group);
    this.applyTarget();
  }

  /** number of pedestrians currently alive */
  get count(): number {
    return this.sim.count;
  }

  /** draw calls added by pedestrians (×2 with shadows) */
  get drawCalls(): number {
    return this.drawn > 0 ? 6 : 0;
  }

  /** triangles of one person with every optional piece */
  get trianglesPerPerson(): number {
    return this.fig.trianglesPerPerson;
  }

  setDensity(d: Density): void {
    this.density = d;
    this.applyTarget();
    if (d === 'off') this.clear(true); // taxi fares stay
  }

  setNight(on: boolean): void {
    this.night = on;
    this.fig.setNight(on);
    this.applyTarget();
  }

  private applyTarget(): void {
    const n = DENSITY_CAP[this.density] * QUALITY_MUL[this.ctx.quality] * (this.night ? NIGHT_MUL : 1);
    this.sim.params.target = Math.min(this.sim.capacity, Math.round(n));
    this.fig.group.visible = this.density !== 'off' || this.sim.count > 0;
  }

  // ───────────────────────────── taxi fares (FareApi) ─────────────────────────────

  requestFares(x: number, z: number, minDist: number, maxDist: number, count: number): FareHandle[] {
    const recs = this.sim.requestFares(x, z, minDist, maxDist, count, this.fareRecs);
    const out: FareHandle[] = [];
    for (const r of recs) {
      let h = this.fareHandles.get(r.id);
      if (!h) {
        h = new Fare(r, this.sim);
        this.fareHandles.set(r.id, h);
      }
      h.sync();
      out.push(h);
    }
    this.fig.group.visible = this.density !== 'off' || this.sim.count > 0;
    return out;
  }

  alight(x: number, z: number, heading: number, seed: number): void {
    this.sim.alight(x, z, heading, seed);
    this.fig.group.visible = this.density !== 'off' || this.sim.count > 0;
  }

  private syncFares(): void {
    for (const [id, h] of this.fareHandles) {
      if (h.rec.state === 2) this.fareHandles.delete(id);
      else h.sync();
    }
  }

  /** Per rendered frame while driving (not called while paused). */
  update(tel: VehicleTelemetry, dt: number, camera: THREE.Camera): void {
    // with pedestrians 'off' only taxi fares / alighting passengers are simulated
    if (this.density === 'off' && this.sim.count === 0) {
      if (this.fig.group.visible) this.fig.group.visible = false;
      this.syncFares();
      return;
    }
    const t0 = performance.now();
    this.time += dt;
    this.frame++;
    // camera frustum (matrices from the last render; good enough for spawn culling)
    PV.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(PV);
    const ce = camera.matrixWorld.elements;
    this.camX = ce[12];
    this.camY = ce[13];
    this.camZ = ce[14];
    this.haveCam = true;

    this.sim.update(tel.position.x, tel.position.z, dt);
    this.syncFares();
    this.render();
    this.lastMs = performance.now() - t0;
  }

  private render(): void {
    const peds = this.sim.peds;
    let used = 0;
    for (let i = peds.length - 1; i >= 0; i--)
      if (peds[i].active) {
        used = i + 1;
        break;
      }
    const fig = this.fig;
    fig.begin(Math.max(used, this.highestShown()));
    const q = this.pin;
    let drawn = 0;
    for (let i = 0; i < peds.length; i++) {
      const p = peds[i];
      if (!p.active) {
        if (this.shown[i]) {
          fig.hide(i);
          this.shown[i] = 0;
        }
        continue;
      }
      if (this.seeds[i] !== p.seed) {
        this.seeds[i] = p.seed;
        fig.setLook(i, p.seed, 0.4);
      }
      const dx = p.x - this.camX;
      const dz = p.z - this.camZ;
      const d2 = dx * dx + dz * dz;
      SPHERE.center.set(p.x, p.y + 0.9, p.z);
      SPHERE.radius = 1.2;
      const vis = d2 < 320 * 320 && this.frustum.intersectsSphere(SPHERE);
      if (!vis) {
        if (this.shown[i]) {
          fig.hide(i);
          this.shown[i] = 0;
        }
        continue;
      }
      drawn++;
      // far people are re-posed less often (they barely move on screen)
      const every = d2 < 90 * 90 ? 1 : d2 < 160 * 160 ? 2 : 4;
      if (this.shown[i] && every > 1 && (this.frame + i) % every !== 0) continue;
      this.shown[i] = 1;
      q.x = p.x;
      q.y = p.y;
      q.z = p.z;
      q.yaw = p.yaw;
      q.h = p.h;
      q.w = p.w;
      q.phase = p.phase;
      q.walk = p.walk;
      q.speed = p.speed;
      q.look = p.look;
      q.t = this.time;
      q.seed = p.seed;
      q.wave = p.wave;
      if (p.scale < 1) q.h = p.h * Math.max(0.02, p.scale);
      fig.pose(i, q);
    }
    this.drawn = drawn;
    fig.end();
  }

  private highestShown(): number {
    for (let i = this.shown.length - 1; i >= 0; i--) if (this.shown[i]) return i + 1;
    return 0;
  }

  /** May a pedestrian appear / disappear here unseen? */
  private hidden(x: number, y: number, z: number): boolean {
    if (!this.haveCam) return true;
    const dx = x - this.camX;
    const dy = y - this.camY;
    const dz = z - this.camZ;
    if (dx * dx + dy * dy + dz * dz > POP_DIST * POP_DIST) return true;
    SPHERE.center.set(x, y + 0.9, z);
    SPHERE.radius = 1.2;
    return !this.frustum.intersectsSphere(SPHERE);
  }

  private contact(a: Actor): void {
    if (a.kind !== 'player') return;
    if (this.time - this.lastToast < TOAST_GAP) return;
    this.lastToast = this.time;
    this.ctx.toast('Careful — you nearly hit a pedestrian!', 3000, 'warn');
  }

  /** Remove everyone (after a teleport). */
  clear(keepFares = false): void {
    this.sim.clear(keepFares);
    this.syncFares();
    if (keepFares) return; // hidden slots are tidied up by the next render
    for (let i = 0; i < this.shown.length; i++) {
      if (this.shown[i]) this.fig.hide(i);
      this.shown[i] = 0;
    }
    this.fig.begin(0);
    this.fig.end();
    this.drawn = 0;
  }

  dispose(): void {
    this.sim.clear();
    this.fig.dispose();
  }
}
