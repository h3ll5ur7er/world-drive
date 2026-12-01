/**
 * Headless performance measurements of the garage cars (Rapier in Node). Test-only: imported
 * by perf.test.ts, never by the game.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type { CarSpec } from '../core/types';
import type { VehicleTuning } from '../vehicle/tuning';
import { FnGround, finiteState, Sim } from '../vehicle/testutil';

const flat = () => new FnGround(() => 0);

export interface Perf {
  /** s, 0 → 100 km/h (automatic, full throttle) */
  t100: number;
  /** s, 0 → 200 km/h (-1 if not reached within the run) */
  t200: number;
  /** km/h, top speed */
  vmax: number;
  /** m, 100 → 0 km/h with full brake (ABS) */
  brake100: number;
  /** g, steady-state lateral acceleration on a 40 m skidpad-like constant-steer ramp */
  latG: number;
}

export interface Stability {
  /** max rear side-slip (deg) in a digital-steer lane change at 80 km/h */
  laneSlipDeg: number;
  /** max yaw rate (rad/s) during it */
  laneYaw: number;
  /** m lateral drift and deg heading change during a straight 100 → 0 stop */
  stopDrift: number;
  stopYawDeg: number;
  /** max driven-wheel slip ratio during the full-throttle launch */
  launchSlip: number;
  /** lowest body up-vector y seen (rollover check) */
  minUp: number;
  finite: boolean;
}

function newSim(R: typeof RAPIER, spec: CarSpec, tuning: Partial<VehicleTuning>): Sim {
  return new Sim(R, flat(), { mode: 'automatic', spec, tuning });
}

function headingOf(s: Sim): number {
  const r = s.car.body.rotation();
  return Math.atan2(-2 * (r.x * r.z + r.y * r.w), 1 - 2 * (r.x * r.x + r.y * r.y));
}

function upY(s: Sim): number {
  const r = s.car.body.rotation();
  return 1 - 2 * (r.x * r.x + r.z * r.z);
}

function sideSlip(s: Sim, spec: CarSpec): number {
  const r = s.car.body.rotation(), v = s.car.body.linvel(), w = s.car.body.angvel(), c = s.car.body.worldCom();
  const fx = -2 * (r.x * r.z + r.y * r.w), fz = -(1 - 2 * (r.x * r.x + r.y * r.y));
  const rx = -fz, rz = fx;
  const t = s.car.body.translation(), hb = spec.wheelbase / 2;
  const px = t.x - fx * hb - c.x, pz = t.z - fz * hb - c.z;
  const vpx = v.x + w.y * pz, vpz = v.z - w.y * px;
  const vf = vpx * fx + vpz * fz, vl = vpx * rx + vpz * rz;
  return Math.atan2(vl, Math.max(Math.abs(vf), 1));
}

/** set the car rolling north at `kmh` */
function rolling(s: Sim, spec: CarSpec, kmh: number): void {
  const v0 = kmh / 3.6;
  s.run(0.3);
  s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true);
  for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / spec.wheelRadius;
}

export function measureAccel(R: typeof RAPIER, spec: CarSpec, tuning: Partial<VehicleTuning>, seconds = 70) {
  const s = newSim(R, spec, tuning);
  s.run(0.5);
  s.input.throttle = 1;
  const t0 = s.t;
  let t100 = -1, t200 = -1, launchSlip = 0, minUp = 1, last = 0, flatFor = 0;
  s.run(seconds, (ss) => {
    const v = ss.tel.speed * 3.6;
    if (t100 < 0 && v >= 100) t100 = ss.t - t0;
    if (t200 < 0 && v >= 200) t200 = ss.t - t0;
    if (ss.t - t0 < 6 && ss.tel.wheels.some((w) => w.slipRatio > 0.3)) launchSlip += 1 / 120;
    if (ss.steps % 12 === 0) minUp = Math.min(minUp, upY(ss));
    // stop once the speed has stopped rising (top speed reached)
    if (ss.steps % 240 === 0) {
      flatFor = v - last < 0.15 && t100 > 0 ? flatFor + 1 : 0;
      last = v;
      if (flatFor >= 3) return true;
    }
  });
  const vmax = s.speed() * 3.6;
  const finite = finiteState(s.car);
  s.dispose();
  return { t100, t200, vmax, launchSlip, minUp, finite };
}

export function measureBrake(R: typeof RAPIER, spec: CarSpec, tuning: Partial<VehicleTuning>) {
  const s = newSim(R, spec, tuning);
  rolling(s, spec, 100);
  s.input.brake = 0.0001;
  s.run(0.05);
  const p0 = s.pos(), h0 = headingOf(s);
  s.input.brake = 0.999;
  s.input.steerAnalog = true;
  s.input.steerDevice = 'stick';
  s.run(20, (ss) => ss.car.body.linvel().z > -0.05);
  const p = s.pos();
  const r = { dist: p0.z - p.z, drift: Math.abs(p.x - p0.x), yawDeg: (Math.abs(headingOf(s) - h0) * 180) / Math.PI, finite: finiteState(s.car) };
  s.dispose();
  return r;
}

/** constant analogue (1:1) steer while the speed slowly ramps up: max steady lateral g */
export function measureCornering(R: typeof RAPIER, spec: CarSpec, tuning: Partial<VehicleTuning>) {
  // ESC off: this measures the chassis and tyres, not where the stability control steps in
  const s = newSim(R, spec, { ...tuning, stabilityControl: false });
  s.input.steerAnalog = true;
  s.input.steerDevice = 'wheel';
  // steer for a ~35 m radius at low speed
  const steer = Math.min(1, Math.atan(spec.wheelbase / 35) / spec.maxSteer);
  rolling(s, spec, 30);
  s.input.throttle = 0.01;
  s.run(0.05);
  let best = 0, acc = 0, n = 0;
  const t0 = s.t;
  s.run(40, (ss) => {
    const target = 30 + (ss.t - t0) * 2.2; // km/h
    const v = ss.tel.speed * 3.6;
    ss.input.throttle = Math.max(0, Math.min(1, (target - v) * 0.2 + 0.15));
    ss.input.steer = steer;
    ss.car.updateTelemetry(0);
    acc += Math.abs(ss.tel.accelLat);
    n++;
    if (n === 60) {
      best = Math.max(best, acc / n);
      acc = 0;
      n = 0;
    }
  });
  const finite = finiteState(s.car);
  s.dispose();
  return { latG: best, finite };
}

/** digital-steer (keyboard / touch buttons, assists on) lane change at 80 km/h */
export function measureLaneChange(R: typeof RAPIER, spec: CarSpec, tuning: Partial<VehicleTuning>) {
  const s = newSim(R, spec, tuning);
  rolling(s, spec, 80);
  s.input.throttle = 0.01;
  s.run(0.05);
  let maxSlip = 0, maxYaw = 0, minUp = 1;
  const t0 = s.t;
  s.run(5, (ss) => {
    const t = ss.t - t0;
    ss.input.steerAnalog = false;
    ss.input.throttle = ss.tel.speed * 3.6 < 79 ? 1 : 0;
    ss.input.steer = t < 0.3 ? 0 : t < 1.0 ? 1 : t < 2.0 ? -1 : t < 2.5 ? 1 : 0;
    maxSlip = Math.max(maxSlip, Math.abs(sideSlip(ss, spec)));
    maxYaw = Math.max(maxYaw, Math.abs(ss.car.body.angvel().y));
    minUp = Math.min(minUp, upY(ss));
  });
  const r = { slipDeg: (maxSlip * 180) / Math.PI, yaw: maxYaw, minUp, kmh: s.speed() * 3.6, finite: finiteState(s.car) };
  s.dispose();
  return r;
}

export function measurePerf(R: typeof RAPIER, spec: CarSpec, tuning: Partial<VehicleTuning>, parts: { accel?: boolean; brake?: boolean; corner?: boolean } = {}): Partial<Perf> {
  const out: Partial<Perf> = {};
  if (parts.accel !== false) {
    const a = measureAccel(R, spec, tuning);
    out.t100 = a.t100;
    out.t200 = a.t200;
    out.vmax = a.vmax;
  }
  if (parts.brake !== false) out.brake100 = measureBrake(R, spec, tuning).dist;
  if (parts.corner !== false) out.latG = measureCornering(R, spec, tuning).latG;
  return out;
}
