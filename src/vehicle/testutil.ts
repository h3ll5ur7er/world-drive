/** Helpers for headless vehicle scenario tests (vitest, Node). Not used at runtime. */
import RAPIER from '@dimforge/rapier3d-compat';
import type { CarSpec, DriveInput, GroundHit, GroundSampler, TransmissionMode } from '../core/types';
import { Surface } from '../core/types';
import { DEFAULT_CAR } from '../core/config';
import { Vehicle } from './index';
import type { VehicleTuning } from './tuning';

export type HeightFn = (x: number, z: number) => number;

/** Analytic height-field ground with finite-difference normals. */
export class FnGround implements GroundSampler {
  available: (x: number, z: number) => boolean = () => true;
  constructor(
    public height: HeightFn,
    public surface: (x: number, z: number) => Surface = () => Surface.Asphalt,
  ) {}
  /** optional stacked "ribbon" (onRoad) surface: height or NaN; honours yHint like the world sampler
   *  (highest surface ≤ yHint + 0.6, else the lowest within yHint + 1.5; with one ribbon: ≤ yHint + 1.5) */
  overlay: (x: number, z: number) => number = () => NaN;
  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean {
    const o = this.overlay(x, z);
    if (o === o && (yHint === undefined || o <= yHint + 1.5)) {
      out.height = o; out.nx = 0; out.ny = 1; out.nz = 0; out.surface = Surface.Asphalt; out.onRoad = true;
      return true;
    }
    if (!this.available(x, z)) {
      out.height = 0; out.nx = 0; out.ny = 1; out.nz = 0; out.surface = Surface.Grass; out.onRoad = false;
      return false;
    }
    const e = 0.05;
    const h = this.height(x, z);
    const dx = (this.height(x + e, z) - this.height(x - e, z)) / (2 * e);
    const dz = (this.height(x, z + e) - this.height(x, z - e)) / (2 * e);
    const l = Math.hypot(dx, 1, dz);
    out.height = h; out.nx = -dx / l; out.ny = 1 / l; out.nz = -dz / l;
    out.surface = this.surface(x, z);
    out.onRoad = out.surface === Surface.Asphalt;
    return true;
  }
  heightAt(x: number, z: number): number {
    return this.available(x, z) ? this.height(x, z) : 0;
  }
}

/** Ground rising towards the north (-Z) with the given grade (0.15 = 15 %). */
export const slopeNorth = (grade: number): HeightFn => (_x, z) => -z * grade;

export function neutralInput(): DriveInput & { steerDevice?: 'keyboard' | 'stick' | 'wheel' } {
  return {
    throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, steerAnalog: false,
    shiftUp: false, shiftDown: false, gearSelect: null, toggleEngine: false,
    indicatorLeft: false, indicatorRight: false, hazard: false, toggleLights: false,
    horn: false, cycleCamera: false, reset: false, cycleTransmission: false, enterExit: false,
    lookBack: false, lookX: 0, lookY: 0, pause: false,
  };
}

let inited = false;
export async function initRapier(): Promise<typeof RAPIER> {
  if (!inited) {
    await RAPIER.init();
    inited = true;
  }
  return RAPIER;
}

export const H = 1 / 120;

export class Sim {
  readonly world: RAPIER.World;
  readonly car: Vehicle;
  readonly input = neutralInput();
  t = 0;
  steps = 0;
  constructor(
    readonly R: typeof RAPIER,
    readonly ground: FnGround,
    opts: { mode?: TransmissionMode; spec?: CarSpec; tuning?: Partial<VehicleTuning>; x?: number; z?: number; heading?: number } = {},
  ) {
    this.world = new R.World({ x: 0, y: -9.81, z: 0 });
    this.world.timestep = H;
    this.car = new Vehicle(R, this.world, ground, opts.spec ?? DEFAULT_CAR, opts.tuning);
    if (opts.mode) this.car.setTransmission(opts.mode);
    this.car.teleport(opts.x ?? 0, opts.z ?? 0, opts.heading ?? 0);
  }
  /** one physics step; edge inputs are cleared after being delivered */
  step(): void {
    this.car.setInput(this.input);
    const i = this.input;
    i.shiftUp = i.shiftDown = i.toggleEngine = i.indicatorLeft = i.indicatorRight = i.hazard = i.toggleLights = false;
    i.gearSelect = null;
    this.car.prePhysics(H);
    this.world.step();
    this.car.postPhysics(H);
    this.t += H;
    this.steps++;
    if (this.steps % 2 === 0) this.car.updateTelemetry(0.999);
  }
  /** run for `sec` seconds, calling `fn` (if given) before each step */
  run(sec: number, fn?: (s: Sim) => void | boolean): void {
    const n = Math.round(sec / H);
    for (let k = 0; k < n; k++) {
      if (fn && fn(this) === true) return;
      this.step();
    }
    this.car.updateTelemetry(0.999);
  }
  get tel() {
    return this.car.telemetry;
  }
  pos() {
    const p = this.car.body.translation();
    return { x: p.x, y: p.y, z: p.z };
  }
  speed(): number {
    this.car.updateTelemetry(0.999);
    return this.car.telemetry.speed;
  }
  dispose(): void {
    this.world.free();
  }
}

export function finiteState(car: Vehicle): boolean {
  const t = car.telemetry;
  const vals = [t.position.x, t.position.y, t.position.z, t.quaternion.x, t.quaternion.w, t.velocity.x, t.velocity.y, t.rpm, t.speed, t.accelLong, t.accelLat];
  for (const w of t.wheels) vals.push(w.position.x, w.position.y, w.spin, w.slipRatio, w.slipAngle, w.compression, w.skid);
  return vals.every(Number.isFinite);
}
