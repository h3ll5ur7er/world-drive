/**
 * Flight model: 6-DOF rigid body at a fixed 120 Hz step. Pure simulation (three.js maths only, no
 * scene / DOM), driven by AircraftSpec data, so it runs in tests and the harness unchanged.
 *
 * Aerodynamics: lift from angle of attack with a rounded stall and a flat-plate post-stall regime,
 * parabolic induced drag with ground effect, gear / flap / windmilling / compressibility drag,
 * sideslip force; pitch / roll / yaw moments from static stability, damping and control surfaces,
 * all scaling with dynamic pressure; ISA density for lift, drag and thrust.
 * Ground: tricycle gear as three spring-damper wheels against GroundSampler (rolling resistance
 * by surface, brakes, nose-wheel steering), plus structure points (nose, tail, fin, wingtips,
 * belly, nacelles) that end the flight when they touch.
 *
 * Assists (each can be switched off): attitude hold (stick commands flight-path rate and roll rate;
 * centred stick holds the flight-path angle / bank, levels the wings below 8°, holds altitude when
 * released near level), auto-coordinated rudder, stall protection (angle-of-attack limit, nose-down
 * push), overspeed protection. The inner loops invert the model's own moment equations
 * (dynamic inversion), so the surfaces saturate naturally at low dynamic pressure.
 * Autopilot: heading / altitude / speed hold through the same loops.
 *
 * Body axes: x = right wing, y = up, z = tail (nose −z). Angular velocity ω is kept in body axes:
 * pitch rate q = ωx (nose up), roll rate p = −ωz (right wing down), yaw rate r = −ωy (nose right).
 */
import * as THREE from 'three';
import type { GroundHit, GroundSampler } from '../core/types';
import { Surface, makeGroundHit } from '../core/types';
import type { FlightTelemetry } from './types';
import { stallSpeedOf, type AircraftSpec } from './specs';

export const PHYS_HZ = 120;
const H = 1 / PHYS_HZ;
const G = 9.81;
const RHO0 = 1.225;
const TAU = Math.PI * 2;

export interface Assists {
  /** auto-coordinated rudder in the air */
  coordination: boolean;
  /** stick commands rates, centred stick holds flight path / bank, bank limit 60°, wings-level below 8° */
  attitudeHold: boolean;
  /** angle-of-attack limit and nose-down push near the stall */
  stallProtection: boolean;
  /** gentle pull-up near maxSpeed */
  overspeedProtection: boolean;
}

export interface AutopilotTarget {
  /** compass heading, radians */
  heading?: number;
  /** metres above sea level */
  altitude?: number;
  /** true airspeed, m/s (drives the throttle) */
  speed?: number;
  /** hold `speed` with pitch instead (throttle stays with the pilot; `altitude` is ignored): climb / descend at a set power */
  pitchForSpeed?: boolean;
}

/** Pilot controls, already smoothed: −1..1 except throttle / brake 0..1. */
export interface PilotControls {
  /** + = pull (nose up) */
  pitch: number;
  /** + = roll right */
  roll: number;
  /** + = yaw / steer right */
  yaw: number;
  /** throttle lever 0..1 */
  throttle: number;
  /** wheel brakes (held) 0..1 */
  brake: number;
}

export type CrashCause = '' | 'hard-landing' | 'nose-gear' | 'terrain' | 'water' | 'belly';

/** per-surface rolling resistance, braking and lateral friction coefficients */
const FRICTION: Record<number, [number, number, number]> = {
  [Surface.Asphalt]: [0.015, 0.42, 0.8],
  [Surface.Gravel]: [0.04, 0.4, 0.6],
  [Surface.Dirt]: [0.05, 0.4, 0.55],
  [Surface.Grass]: [0.06, 0.35, 0.5],
  [Surface.Rock]: [0.02, 0.5, 0.7],
  [Surface.Sand]: [0.15, 0.3, 0.4],
  [Surface.Water]: [0.3, 0, 0.3],
  [Surface.Snow]: [0.04, 0.15, 0.25],
};

export function airDensity(h: number): number {
  if (!(h < 11000)) {
    return 0.36392 * Math.exp(-(Math.min(h, 40000) - 11000) / 6341.6);
  }
  const T = 288.15 - 0.0065 * Math.max(h, -1000);
  return RHO0 * Math.pow(T / 288.15, 4.2559);
}
export function speedOfSound(h: number): number {
  const T = Math.max(216.65, 288.15 - 0.0065 * Math.max(h, -1000));
  return Math.sqrt(1.4 * 287.05 * T);
}

const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
function smooth01(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
function wrapPi(a: number): number {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

const KNEE = 0.05;
/** angle of attack where CL peaks (at CLmax) */
export function alphaPeak(cl0: number, slope: number, clMax: number): number {
  return (clMax - cl0) / slope + KNEE;
}
const _lc = { cl: 0, stall: 0 };
/** lift coefficient with a rounded peak, stall break and flat-plate post-stall; `stall` = 0..1 post-stall blend */
export function liftCoef(alpha: number, cl0: number, slope: number, clMax: number): typeof _lc {
  const clMin = cl0 - 1.25;
  const aLin = (clMax - cl0) / slope; // linear line reaches clMax here
  const aLinN = (clMin - cl0) / slope;
  const lin = cl0 + slope * alpha;
  let cl: number;
  let w = 0;
  if (alpha >= aLin - KNEE) {
    const aP = aLin + KNEE;
    const x = alpha - (aLin - KNEE);
    const pre = alpha <= aP ? clMax - slope * KNEE + slope * x - (slope * x * x) / (4 * KNEE) : clMax - 2.2 * (alpha - aP);
    w = smooth01(aP, aP + 0.16, alpha);
    cl = (1 - w) * pre + w * 1.05 * Math.sin(2 * alpha);
  } else if (alpha <= aLinN + KNEE) {
    const aP = aLinN - KNEE;
    const x = aLinN + KNEE - alpha;
    const pre = alpha >= aP ? clMin + slope * KNEE - slope * x + (slope * x * x) / (4 * KNEE) : clMin + 2.2 * (aP - alpha);
    w = 1 - smooth01(aP - 0.16, aP, alpha);
    cl = (1 - w) * pre + w * 1.05 * Math.sin(2 * alpha);
  } else cl = lin;
  _lc.cl = cl;
  _lc.stall = w;
  return _lc;
}

// scratch
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _vh = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();
const _d = new THREE.Vector3();
const _l = new THREE.Vector3();
const _F = new THREE.Vector3();
const _T = new THREE.Vector3();
const _wW = new THREE.Vector3();
const _qInv = new THREE.Quaternion();
const _dq = new THREE.Quaternion();
const _hit: GroundHit = makeGroundHit();
const _cgHit: GroundHit = makeGroundHit();

interface Wheel {
  local: THREE.Vector3;
  k: number;
  c: number;
  main: boolean;
  /** current compression (m), for visuals */
  comp: number;
  contact: boolean;
  /** wheel spin angle, rad (visuals) */
  spin: number;
  radius: number;
}

export class FlightModel {
  readonly spec: AircraftSpec;
  // rigid body state
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  /** body-axis angular velocity */
  readonly omega = new THREE.Vector3();
  readonly prevPos = new THREE.Vector3();
  readonly prevQuat = new THREE.Quaternion();

  readonly controls: PilotControls = { pitch: 0, roll: 0, yaw: 0, throttle: 0, brake: 0 };
  readonly assists: Assists = { coordination: true, attitudeHold: true, stallProtection: true, overspeedProtection: true };
  autopilot: AutopilotTarget | null = null;

  parkingBrake = true;
  flapNotch = 0;
  /** 0..1 actual flap position */
  flapPos = 0;
  gearLever = true;
  /** 0 (up) .. 1 (down and locked) */
  gearPos = 1;
  engineOn = false;
  /** seconds since start (engines run once ≥ spec.startTime) */
  private startT = 0;
  /** engine power 0..1 following the lever */
  spool = 0;
  /** 0..1 rpm for visuals / sound (0 = stopped, ~0.55 idle) */
  rpm = 0;

  // derived per spec
  readonly stallSpeed: number;
  readonly gearHeight: number;
  private readonly inertia: THREE.Vector3;
  private readonly ar: number;
  private readonly wheels: Wheel[];
  private readonly structure: THREE.Vector3[];
  private readonly reach: number;

  // controller state
  private pitchActive = true;
  private rollActive = true;
  private gammaHold = 0;
  private gammaInt = 0;
  private altHoldOn = false;
  private altHold = 0;
  private bankHold = 0;
  private apThrI = 0;
  private lastV = 0;
  private protLowered = false;
  private gammaWanted = 0;
  private accelF = 0;
  /** raw-mode elevator trim */
  trimElevator = 0;

  // surface deflections actually used (−1..1), for visuals
  elevator = 0;
  aileron = 0;
  rudder = 0;
  noseSteer = 0;

  // air data (last step)
  alpha = 0;
  beta = 0;
  airspeed = 0;
  loadFactor = 1;
  stallWarn = false;
  mach = 0;

  // ground state
  wow = false;
  mainContact = false;
  private noseContact = false;
  private airborneT = 0;
  touchdownRate = 0;
  /** increments on each main-wheel touchdown (sound / scoring hooks) */
  touchdowns = 0;
  lastTouchdownSpeed = 0;
  /** lateral tyre slip of the main wheels, m/s (screech) */
  tyreSlip = 0;
  crashed = false;
  crashCause: CrashCause = '';
  private groundKnown = false;
  private groundY = 0;
  private sleeping = false;
  private restT = 0;
  private settling = false;
  private acc = 0;
  /** interpolation factor between prev and current state for rendering */
  alphaRender = 1;
  readonly telemetry: FlightTelemetry;

  constructor(spec: AircraftSpec, private readonly ground: GroundSampler) {
    this.spec = spec;
    this.stallSpeed = stallSpeedOf(spec, 0);
    this.inertia = new THREE.Vector3(spec.inertia[0], spec.inertia[1], spec.inertia[2]);
    this.ar = (spec.span * spec.span) / spec.wingArea;
    const g = spec.gear;
    this.gearHeight = g.height;
    const wheel = (x: number, z: number, main: boolean): Wheel => ({
      local: new THREE.Vector3(x, -g.height, z),
      k: main ? g.kMain : g.kNose,
      c: main ? g.cMain : g.cNose,
      main,
      comp: 0,
      contact: false,
      spin: 0,
      radius: main ? g.mainWheelR : g.noseWheelR,
    });
    this.wheels = [wheel(0, g.noseZ, false), wheel(-g.mainX, g.mainZ, true), wheel(g.mainX, g.mainZ, true)];
    const f = spec.fuselage;
    const w = spec.wing;
    const t = spec.tail;
    const e = spec.engines;
    const half = spec.span / 2;
    const tipY = w.y + Math.tan(w.dihedral) * half;
    const tipZ = w.z + Math.tan(w.sweep) * half + w.tipChord * 0.5;
    this.structure = [
      new THREE.Vector3(0, f.y - f.height * 0.15, f.z0 + 0.1),
      new THREE.Vector3(0, f.y + f.tailUp, f.z1),
      new THREE.Vector3(0, f.y + f.height * 0.5 + t.finHeight, t.finZ + Math.tan(t.finSweep) * t.finHeight + t.finTipChord * 0.5),
      new THREE.Vector3(-half, tipY, tipZ),
      new THREE.Vector3(half, tipY, tipZ),
      new THREE.Vector3(0, f.y - f.height * 0.5, f.noseEnd * 0.5),
      new THREE.Vector3(0, f.y - f.height * 0.45, f.tailStart),
      new THREE.Vector3(0, f.y + f.height * 0.5, 0),
    ];
    if (e.mount === 'wing') {
      this.structure.push(new THREE.Vector3(-e.x, e.y - e.radius, e.z + e.length * 0.4), new THREE.Vector3(e.x, e.y - e.radius, e.z + e.length * 0.4));
    }
    let r = 0;
    for (const p of this.structure) r = Math.max(r, p.length());
    this.reach = r + 2;
    this.telemetry = {
      position: this.pos.clone(),
      quaternion: new THREE.Quaternion(),
      velocity: new THREE.Vector3(),
      airspeed: 0,
      groundSpeed: 0,
      altitude: 0,
      agl: 0,
      verticalSpeed: 0,
      heading: 0,
      pitch: 0,
      roll: 0,
      aoa: 0,
      g: 1,
      throttle: 0,
      flaps: 0,
      gearDown: true,
      wheelBrakes: 1,
      onGround: true,
      stall: false,
      engineRunning: false,
      crashed: false,
      touchdownRate: 0,
    };
  }

  get engineRunning(): boolean {
    return this.engineOn && this.startT >= this.spec.startTime;
  }
  get asleep(): boolean {
    return this.sleeping;
  }
  wake(): void {
    this.sleeping = false;
    this.restT = 0;
  }
  /** wheel visual state: compression (m) and spin angle per wheel [nose, left main, right main] */
  wheelState(i: number): { comp: number; spin: number; contact: boolean } {
    return this.wheels[i];
  }

  setEngines(on: boolean): void {
    if (on === this.engineOn) return;
    if (on && this.crashed) return;
    this.engineOn = on;
    this.startT = 0;
    if (!on) this.spool = 0;
    this.wake();
  }
  setFlaps(notch: number): void {
    this.flapNotch = clamp(Math.round(notch), 0, 3);
  }
  setGear(down: boolean): void {
    if (!down && this.wow) return; // weight-on-wheels interlock
    this.gearLever = down;
  }
  /** the hold loops re-capture the current flight path / bank on the next step */
  captureHolds(): void {
    this.pitchActive = true;
    this.rollActive = true;
  }
  setAutopilot(t: AutopilotTarget | null): void {
    this.autopilot = t ? { ...t } : null;
    if (t && t.heading !== undefined) this.autopilot!.heading = ((t.heading % TAU) + TAU) % TAU;
    this.apThrI = this.controls.throttle;
    this.gammaInt = 0;
    // when the autopilot lets go, hold what it was doing
    this.pitchActive = true;
    this.rollActive = true;
  }

  // ───────────────────────────── placement ─────────────────────────────

  private orient(heading: number, pitch: number): void {
    this.quat.setFromAxisAngle(_y.set(0, 1, 0), -heading);
    this.quat.multiply(_dq.setFromAxisAngle(_x.set(1, 0, 0), pitch));
  }

  private resetState(): void {
    this.omega.set(0, 0, 0);
    this.crashed = false;
    this.crashCause = '';
    this.touchdownRate = 0;
    this.sleeping = false;
    this.restT = 0;
    this.acc = 0;
    this.gammaInt = 0;
    this.autopilot = null;
    for (const w of this.wheels) {
      w.comp = 0;
      w.contact = false;
    }
  }

  placeOnGround(x: number, z: number, heading: number, y?: number): void {
    this.resetState();
    let gy = y ?? 0;
    const ok = this.ground.sample(x, z, _hit, y === undefined ? undefined : y + 0.5);
    if (ok) gy = _hit.height;
    this.orient(heading, 0);
    this.pos.set(x, gy + this.gearHeight - 0.08, z);
    this.vel.set(0, 0, 0);
    this.engineOn = false;
    this.startT = 0;
    this.spool = 0;
    this.rpm = 0;
    this.controls.throttle = 0;
    this.controls.pitch = this.controls.roll = this.controls.yaw = this.controls.brake = 0;
    this.parkingBrake = true;
    this.gearLever = true;
    this.gearPos = 1;
    this.flapNotch = 0;
    this.flapPos = 0;
    this.airborneT = 0;
    this.wow = true;
    this.mainContact = true;
    this.noseContact = true;
    this.pitchActive = this.rollActive = true;
    if (ok) {
      // let the struts settle
      this.settling = true;
      for (let i = 0; i < PHYS_HZ * 1.5; i++) this.step();
      this.settling = false;
      this.vel.set(0, 0, 0);
      this.omega.set(0, 0, 0);
    }
    this.crashed = false;
    this.crashCause = '';
    this.touchdownRate = 0;
    this.airborneT = 0;
    this.prevPos.copy(this.pos);
    this.prevQuat.copy(this.quat);
    this.sleeping = ok;
    this.fillTelemetry();
  }

  /** trimmed level flight; gear / flaps default from the speed (slow = approach configuration) */
  placeInAir(x: number, y: number, z: number, heading: number, airspeed: number, opts?: { gearDown?: boolean; flaps?: number }): void {
    this.resetState();
    const s = this.spec;
    const slow = airspeed < this.stallSpeed * 1.7;
    this.gearLever = opts?.gearDown ?? slow;
    this.gearPos = this.gearLever ? 1 : 0;
    this.flapNotch = clamp(Math.round(opts?.flaps ?? (slow ? 2 : 0)), 0, 3);
    this.flapPos = this.flapNotch / 3;
    const V = Math.max(airspeed, this.stallSpeed * 1.15);
    const rho = airDensity(y);
    const qd = 0.5 * rho * V * V;
    const dCl = this.flapCl();
    const cl = (s.mass * G) / (qd * s.wingArea);
    const alpha = clamp((cl - s.cl0 - dCl) / s.liftSlope, -0.1, alphaPeak(s.cl0 + dCl, s.liftSlope, s.clMax + dCl) - 0.06);
    this.orient(heading, alpha);
    this.pos.set(x, y, z);
    this.vel.set(Math.sin(heading) * V, 0, -Math.cos(heading) * V);
    this.engineOn = true;
    this.startT = s.startTime;
    // throttle for thrust = drag
    const cd = this.dragCoef(cl, rho, V, 1e9);
    const D = qd * s.wingArea * cd;
    const tav = this.thrustAvailable(rho, V);
    const idle = this.idleThrust(rho, V);
    const thr = clamp((D - idle) / Math.max(1, tav - idle), 0, 1);
    this.controls.throttle = thr;
    this.spool = thr;
    this.rpm = 0.55 + 0.45 * thr;
    this.parkingBrake = false;
    this.controls.pitch = this.controls.roll = this.controls.yaw = this.controls.brake = 0;
    this.trimElevator = clamp(-(s.cm0 + s.cmAlpha * alpha + this.flapCm()) / s.cmElevator, -1, 1);
    this.pitchActive = false;
    this.rollActive = false;
    this.gammaHold = 0;
    this.altHoldOn = true;
    this.altHold = y;
    this.bankHold = 0;
    this.airborneT = 10;
    this.wow = this.mainContact = this.noseContact = false;
    this.groundKnown = false;
    this.prevPos.copy(this.pos);
    this.prevQuat.copy(this.quat);
    this.alpha = alpha;
    this.airspeed = V;
    this.fillTelemetry();
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private flapInterp(tab: readonly number[]): number {
    const f = this.flapPos * 3;
    const i = Math.min(2, Math.floor(f));
    return tab[i] + (tab[i + 1] - tab[i]) * (f - i);
  }
  private flapCl(): number {
    return this.flapInterp(this.spec.flapCl);
  }
  private flapCm(): number {
    return this.flapInterp(this.spec.flapCm);
  }
  /** total drag coefficient (without the post-stall part) */
  private dragCoef(cl: number, rho: number, V: number, wingH: number): number {
    const s = this.spec;
    let cd = s.cd0 + this.flapInterp(s.flapCd) + s.gearCd * this.gearPos + (this.engineRunning ? 0 : s.deadEngineCd);
    const hb = (16 * Math.max(wingH, 0.1)) / s.span;
    const ge = wingH < s.span * 2 ? (hb * hb) / (1 + hb * hb) : 1;
    cd += ((cl * cl) / (Math.PI * s.oswald * this.ar)) * ge;
    const m = V / speedOfSound(this.pos.y);
    this.mach = m;
    if (m > s.dragRiseMach) {
      const dm = m - s.dragRiseMach;
      cd += 8 * dm * dm + 40 * dm * dm * dm;
    }
    void rho;
    return cd;
  }
  /** thrust at full power, all engines */
  thrustAvailable(rho: number, V: number): number {
    const s = this.spec;
    const dens = Math.pow(rho / RHO0, s.thrustDensityExp);
    if (s.propPower > 0) return Math.min(s.staticThrust, s.propPower / Math.max(V, 1)) * dens;
    return s.staticThrust * dens * Math.max(0.2, 1 - s.thrustSpeedLapse * V);
  }
  private idleThrust(rho: number, V: number): number {
    const s = this.spec;
    const dens = Math.pow(rho / RHO0, s.thrustDensityExp);
    if (s.propPower > 0) return s.staticThrust * dens * clamp(0.04 * (1 - V / 35), -0.05, 0.04);
    return s.staticThrust * dens * 0.05;
  }

  private crash(cause: CrashCause): void {
    if (this.crashed || this.settling) return;
    this.crashed = true;
    this.crashCause = cause;
    this.engineOn = false;
    this.startT = 0;
    this.spool = 0;
    this.controls.throttle = 0;
    this.autopilot = null;
    // inelastic impact: lose most of the energy at once
    this.vel.multiplyScalar(0.5);
    if (this.vel.y < 0) this.vel.y *= 0.2;
    this.omega.multiplyScalar(0.3);
  }

  // ───────────────────────────── per frame ─────────────────────────────

  /** advance by dt (fixed sub-steps); returns the number of physics steps taken */
  update(dt: number): number {
    if (!(dt > 0)) return 0;
    this.acc += Math.min(dt, 0.1);
    let n = 0;
    while (this.acc >= H && n < 14) {
      this.acc -= H;
      this.step();
      n++;
    }
    if (n === 14) this.acc = 0;
    this.alphaRender = this.acc / H;
    if (n > 0) this.fillTelemetry();
    return n;
  }

  /** one fixed physics step */
  step(): void {
    this.prevPos.copy(this.pos);
    this.prevQuat.copy(this.quat);
    if (this.sleeping) return;
    const s = this.spec;
    const h = H;
    const c = this.controls;

    // ── systems ──
    if (c.throttle > 0.5 && this.parkingBrake && this.engineRunning && !this.settling) this.parkingBrake = false;
    const fT = this.flapNotch / 3;
    this.flapPos += clamp(fT - this.flapPos, -h / 6, h / 6);
    if (!this.gearLever && this.wow) this.gearLever = true;
    this.gearPos += clamp((this.gearLever ? 1 : 0) - this.gearPos, -h / 5, h / 5);
    if (this.engineOn) {
      this.startT += h;
      if (this.engineRunning) {
        this.spool += clamp(c.throttle - this.spool, -s.spoolRate * h * 1.3, s.spoolRate * h);
        this.rpm += (0.55 + 0.45 * this.spool - this.rpm) * Math.min(1, h * 3);
      } else this.rpm = 0.55 * (this.startT / s.startTime) ** 1.5;
    } else {
      this.spool = 0;
      this.rpm += (0 - this.rpm) * h * 0.4;
      if (this.rpm < 0.002) this.rpm = 0;
    }

    // ── air data ──
    const R = this.quat;
    _x.set(1, 0, 0).applyQuaternion(R);
    _y.set(0, 1, 0).applyQuaternion(R);
    _z.set(0, 0, 1).applyQuaternion(R);
    const V = this.vel.length();
    this.airspeed = V;
    const rho = airDensity(this.pos.y);
    const qd = 0.5 * rho * V * V;
    _qInv.copy(R).invert();
    _a.copy(this.vel).applyQuaternion(_qInv); // body velocity
    const alpha = V > 1 ? Math.atan2(-_a.y, -_a.z) : 0;
    const beta = V > 1 ? Math.asin(clamp(_a.x / V, -1, 1)) : 0;
    this.alpha = alpha;
    this.beta = beta;
    const p = -this.omega.z;
    const q = this.omega.x;
    const r = -this.omega.y;
    const Veff = Math.max(V, 8);
    const dCl = this.flapCl();
    const cl0 = s.cl0 + dCl;
    const clMax = s.clMax + dCl;
    const aPeak = alphaPeak(cl0, s.liftSlope, clMax);
    const lc = liftCoef(alpha, cl0, s.liftSlope, clMax);
    const CL = lc.cl;
    const stallW = lc.stall;

    // ground below the CG (what lies under us, not a bridge above)
    const gOk = this.ground.sample(this.pos.x, this.pos.z, _cgHit, this.pos.y + 1);
    if (gOk) {
      this.groundKnown = true;
      this.groundY = _cgHit.height;
    }
    const clearance = this.groundKnown ? this.pos.y - this.groundY : 1e9;
    const wingH = clearance - this.gearHeight + 1;
    let CD = this.dragCoef(Math.min(Math.abs(CL), clMax), rho, V, wingH);
    CD += stallW * 1.2 * Math.sin(alpha) ** 2;

    // ── forces (world) ──
    _F.set(0, -s.mass * G, 0);
    _T.set(0, 0, 0); // body torque
    if (V > 0.5) {
      _vh.copy(this.vel).divideScalar(V);
      _b.crossVectors(_x, _vh);
      const bl = _b.length();
      if (bl > 1e-4) _b.divideScalar(bl);
      else _b.copy(_y);
      const qS = qd * s.wingArea;
      _F.addScaledVector(_b, qS * CL);
      _F.addScaledVector(_vh, -qS * CD);
      _F.addScaledVector(_x, -qS * s.cyBeta * beta);
    }
    // thrust
    const tav = this.thrustAvailable(rho, V);
    const thrust = this.engineRunning ? tav * this.spool + this.idleThrust(rho, V) * (1 - this.spool) : 0;
    _F.addScaledVector(_z, -thrust);

    // ── moments: aerodynamic base (no controls) ──
    const qSc = qd * s.wingArea * s.chord;
    const qSb = qd * s.wingArea * s.span;
    const Mb = qSc * (s.cm0 + s.cmAlpha * alpha + (s.cmq * q * s.chord) / (2 * Veff) + this.flapCm() - 0.3 * stallW);
    const Lb = qSb * (s.clBeta * beta + (s.clp * p * s.span) / (2 * Veff));
    const Nb = qSb * (s.cnBeta * beta + (s.cnr * r * s.span) / (2 * Veff));

    // ── control laws ──
    this.controlLaws(V, qd, Mb, Lb, Nb, alpha, aPeak, cl0, p, q, r, beta, h);
    const M = Mb + qSc * s.cmElevator * this.elevator;
    const L = Lb + qSb * s.clAileron * this.aileron;
    const N = Nb + qSb * s.cnRudder * this.rudder;
    _T.x += M;
    _T.z -= L;
    _T.y -= N;

    // ── ground contacts ──
    const near = this.groundKnown && clearance < this.reach + 12 + Math.max(0, -this.vel.y) * 0.25;
    let anyContact = false;
    let mainNow = false;
    let noseNow = false;
    this.tyreSlip = 0;
    if (near) {
      _wW.copy(this.omega).applyQuaternion(R);
      if (this.gearPos > 0.98) {
        for (let i = 0; i < 3; i++) {
          const w = this.wheels[i];
          w.contact = false;
          w.comp = 0;
          if (this.wheelContact(w, i === 0, V, R)) {
            anyContact = true;
            if (w.main) mainNow = true;
            else noseNow = true;
          }
        }
      } else for (const w of this.wheels) (w.contact = false), (w.comp = 0);
      for (const sp of this.structure) {
        if (this.structureContact(sp, R)) anyContact = true;
      }
    } else for (const w of this.wheels) (w.contact = false), (w.comp = 0);

    // touchdown / take-off bookkeeping
    if (!this.settling && !this.crashed) {
      const vs = -this.vel.y;
      if (this.airborneT > 1 && this.touchdownRate !== 0) this.touchdownRate = 0; // airborne again: new flight
      if (mainNow && !this.mainContact && this.airborneT > 0.3) {
        this.touchdownRate = Math.max(0, vs);
        this.lastTouchdownSpeed = this.touchdownRate;
        this.touchdowns++;
        if (vs > 6) this.crash('hard-landing');
      }
      if (noseNow && !this.noseContact && !mainNow && this.airborneT > 0.3 && vs > 4) this.crash('nose-gear');
    }
    this.mainContact = mainNow;
    this.noseContact = noseNow;
    this.wow = mainNow || noseNow;
    this.airborneT = anyContact ? 0 : this.airborneT + h;

    // ── integrate ──
    this.loadFactor = (_F.x * _y.x + (_F.y + s.mass * G) * _y.y + _F.z * _y.z) / (s.mass * G);
    this.vel.addScaledVector(_F, h / s.mass);
    if (this.crashed && anyContact) {
      this.vel.multiplyScalar(Math.exp(-0.8 * h));
      this.omega.multiplyScalar(Math.exp(-2.5 * h));
    }
    this.pos.addScaledVector(this.vel, h);
    const I = this.inertia;
    const w = this.omega;
    // gyroscopic term ω × Iω
    const gx = w.y * (I.z * w.z) - w.z * (I.y * w.y);
    const gy = w.z * (I.x * w.x) - w.x * (I.z * w.z);
    const gz = w.x * (I.y * w.y) - w.y * (I.x * w.x);
    w.x += ((_T.x - gx) / I.x) * h;
    w.y += ((_T.y - gy) / I.y) * h;
    w.z += ((_T.z - gz) / I.z) * h;
    const wl = w.length();
    if (wl > 8) w.multiplyScalar(8 / wl);
    _dq.set(w.x * h * 0.5, w.y * h * 0.5, w.z * h * 0.5, 1);
    this.quat.multiply(_dq).normalize();

    // never below the ground under the CG
    if (gOk && this.pos.y < _cgHit.height + 0.35) {
      if (!this.crashed) this.crash('terrain');
      this.pos.y = _cgHit.height + 0.35;
      if (this.vel.y < 0) this.vel.y = 0;
    }
    if (!Number.isFinite(this.pos.x + this.pos.y + this.pos.z + this.vel.x + this.vel.y + this.vel.z + this.quat.w + w.x + w.y + w.z)) {
      // should never happen; recover rather than poison the scene
      this.pos.copy(this.prevPos);
      this.quat.copy(this.prevQuat);
      this.vel.set(0, 0, 0);
      this.omega.set(0, 0, 0);
    }

    // rest detection: parked or crashed and stopped → sleep (no cost while parked)
    const still = this.vel.lengthSq() < 0.04 && w.lengthSq() < 0.01 && anyContact;
    if (still && !this.settling && (this.crashed || (!this.engineOn && this.rpm === 0))) {
      this.restT += h;
      if (this.restT > 1.5) {
        this.sleeping = true;
        this.vel.set(0, 0, 0);
        this.omega.set(0, 0, 0);
      }
    } else this.restT = 0;

    this.stallWarn = !this.wow && V > 3 && !this.crashed && (alpha > aPeak - 0.065 || stallW > 0);
  }

  private wheelContact(w: Wheel, nose: boolean, V: number, R: THREE.Quaternion): boolean {
    const s = this.spec;
    _a.copy(w.local).applyQuaternion(R); // lever arm (world)
    _b.copy(_a).add(this.pos); // contact point
    if (!this.ground.sample(_b.x, _b.z, _hit, _b.y + 0.3)) return false;
    _n.set(_hit.nx, _hit.ny, _hit.nz);
    const pen = (_hit.height - _b.y) * _hit.ny;
    if (!(pen > 0)) return false;
    w.contact = true;
    w.comp = Math.min(pen, s.gear.travel);
    // point velocity
    _c.crossVectors(_wW, _a).add(this.vel);
    const vn = _c.dot(_n);
    let Fn = w.k * pen - (vn < 0 ? w.c : w.c * 0.5) * vn;
    if (pen > s.gear.travel) Fn += 8 * w.k * (pen - s.gear.travel);
    if (Fn < 0) Fn = 0;
    if (_hit.surface === Surface.Water && V > 1) this.crash('water');
    const fr = FRICTION[_hit.surface] ?? FRICTION[Surface.Grass];
    // rolling direction: nose (steered) projected onto the ground plane
    _d.set(0, 0, -1).applyQuaternion(R);
    if (nose) {
      const steer = this.crashed ? 0 : (this.controls.yaw * s.gear.steerLock) / (1 + (V / 9) ** 2);
      this.noseSteer = steer;
      _d.multiplyScalar(Math.cos(steer)).addScaledVector(_x, Math.sin(steer));
    }
    _d.addScaledVector(_n, -_d.dot(_n));
    const dl = _d.length();
    if (dl < 1e-4) return true;
    _d.divideScalar(dl);
    _l.crossVectors(_n, _d);
    const vl = _c.dot(_d);
    const vlat = _c.dot(_l);
    const brake = w.main && !this.crashed ? Math.max(this.controls.brake, this.parkingBrake ? 1 : 0) : 0;
    const muL = fr[0] + brake * fr[1] + (this.crashed ? 0.4 : 0);
    const Fl = -clamp((vl * Fn) / 0.3, -muL * Fn, muL * Fn);
    const Flat = -clamp((vlat * Fn) / 0.3, -fr[2] * Fn, fr[2] * Fn);
    if (w.main) this.tyreSlip = Math.max(this.tyreSlip, Math.abs(vlat));
    w.spin += (vl / w.radius) * H;
    _F.addScaledVector(_n, Fn).addScaledVector(_d, Fl).addScaledVector(_l, Flat);
    _c.copy(_n).multiplyScalar(Fn).addScaledVector(_d, Fl).addScaledVector(_l, Flat);
    this.addTorque(_a, _c);
    return true;
  }

  private structureContact(local: THREE.Vector3, R: THREE.Quaternion): boolean {
    _a.copy(local).applyQuaternion(R);
    _b.copy(_a).add(this.pos);
    if (!this.ground.sample(_b.x, _b.z, _hit, _b.y + 1.0)) return false;
    const pen = (_hit.height - _b.y) * _hit.ny;
    if (!(pen > 0)) return false;
    _n.set(_hit.nx, _hit.ny, _hit.nz);
    if (!this.crashed && !this.settling) {
      this.crash(_hit.surface === Surface.Water ? 'water' : this.gearPos < 0.98 && this.vel.length() < 60 ? 'belly' : 'terrain');
      // stop moving into the surface
      const vn0 = this.vel.dot(_n);
      if (vn0 < 0) this.vel.addScaledVector(_n, -vn0);
    }
    if (pen > 0.6) this.pos.addScaledVector(_n, pen - 0.6); // never tunnel
    _c.crossVectors(_wW, _a).add(this.vel);
    const vn = _c.dot(_n);
    const Fn = Math.max(0, 200_000 * pen - 20_000 * vn);
    _c.addScaledVector(_n, -vn); // tangential
    const vt = _c.length();
    const mu = 0.6 * Fn * Math.min(1, vt / 0.5);
    _c.multiplyScalar(vt > 1e-4 ? -mu / vt : 0).addScaledVector(_n, Fn);
    _F.add(_c);
    this.addTorque(_a, _c);
    return true;
  }

  /** world force `f` at world lever arm `r` → body torque */
  private addTorque(r: THREE.Vector3, f: THREE.Vector3): void {
    _l.crossVectors(r, f).applyQuaternion(_qInv);
    _T.add(_l);
  }

  // ───────────────────────────── control laws ─────────────────────────────

  private controlLaws(
    V: number,
    qd: number,
    Mb: number,
    Lb: number,
    Nb: number,
    alpha: number,
    aPeak: number,
    cl0: number,
    p: number,
    q: number,
    r: number,
    beta: number,
    h: number,
  ): void {
    const s = this.spec;
    const c = this.controls;
    const ap = this.autopilot;
    const A = this.assists;
    const I = this.inertia;
    const qdS = Math.max(qd, 30) * s.wingArea;
    // attitude
    _c.set(0, 0, -1).applyQuaternion(this.quat);
    const theta = Math.asin(clamp(_c.y, -1, 1));
    const phi = Math.atan2(-_x.y, _y.y);
    const heading = Math.atan2(_c.x, -_c.z);
    const gamma = V > 5 ? Math.asin(clamp(this.vel.y / V, -1, 1)) : 0;
    const Veff = Math.max(V, 15);

    // autopilot speed → throttle
    const accel = (V - this.lastV) / h;
    this.lastV = V;
    this.accelF += (accel - this.accelF) * Math.min(1, h * 4);
    const pfs = ap !== null && ap.speed !== undefined && ap.pitchForSpeed === true;
    if (ap && ap.speed !== undefined && !pfs && !this.crashed) {
      const e = ap.speed - V;
      this.apThrI = clamp(this.apThrI + 0.02 * e * h, 0, 1);
      c.throttle = clamp(this.apThrI + 0.06 * e, 0, 1);
    }

    if (this.wow || this.crashed || V < 3) {
      // on the ground: direct surfaces; the hold loops re-capture after lift-off
      this.elevator = clamp(c.pitch, -1, 1);
      this.aileron = clamp(c.roll, -1, 1);
      this.rudder = clamp(c.yaw, -1, 1);
      this.pitchActive = this.rollActive = true;
      this.gammaInt = 0;
      return;
    }
    const apPitch = ap !== null && (ap.altitude !== undefined || pfs);
    const apRoll = ap !== null && ap.heading !== undefined;

    // ── pitch ──
    if (A.attitudeHold || apPitch) {
      let gdot: number;
      if (pfs) {
        gdot = clamp(0.03 * (V - ap!.speed!) + 0.2 * this.accelF, -0.08, 0.08);
      } else if (apPitch) {
        const lim = Math.min(12, 0.15 * V);
        const vs = clamp(0.12 * (ap!.altitude! - this.pos.y), -lim, lim);
        const gC = Math.asin(clamp(vs / Veff, -0.5, 0.5));
        this.gammaInt = clamp(this.gammaInt + (gC - gamma) * h, -0.05, 0.05);
        gdot = clamp(1.0 * (gC - gamma) + 0.4 * this.gammaInt, -0.08, 0.08);
      } else if (Math.abs(c.pitch) > 0.04) {
        gdot = c.pitch * 0.28;
        this.pitchActive = true;
      } else {
        if (this.pitchActive) {
          this.pitchActive = false;
          this.gammaHold = gamma;
          this.gammaInt = 0;
          this.protLowered = false;
          // just after lift-off a released stick keeps a gentle climb instead of skimming the runway
          if (this.airborneT < 8 && this.groundKnown && this.pos.y - this.groundY < 80) this.gammaHold = Math.max(gamma, 0.07);
          // released while the stall protection is working: hold (at most) level and let it sort out the speed
          if (A.stallProtection && alpha > aPeak - 0.09) {
            this.gammaHold = clamp(gamma, -0.05, 0);
            this.gammaWanted = 0;
            this.protLowered = true;
          }
          // in the landing configuration a shallow descent is meant (a 3° glide path is 0.052 rad): hold it,
          // do not round it to level flight
          this.altHoldOn = Math.abs(this.gammaHold) < (this.gearPos > 0.5 && this.flapNotch >= 2 ? 0.012 : 0.035);
          if (this.altHoldOn) {
            this.gammaHold = 0;
            this.altHold = this.pos.y + this.vel.y * 1.5;
          }
        }
        // stall protection: a flight path the aircraft cannot sustain is lowered until it can
        if (A.stallProtection && alpha > aPeak - 0.09 && !this.wow) {
          if (!this.protLowered) this.gammaWanted = Math.min(this.altHoldOn ? 0 : this.gammaHold, 0);
          this.protLowered = true;
          this.altHoldOn = false;
          this.gammaHold = Math.min(this.gammaHold, gamma) - 0.04 * h;
        } else if (this.protLowered && alpha < aPeak - 0.15) {
          // speed is back: return to the flight path that was wanted (at most level)
          this.gammaHold = Math.min(this.gammaWanted, this.gammaHold + 0.03 * h);
          if (this.gammaHold >= this.gammaWanted) this.protLowered = false;
        }
        let gC = this.gammaHold;
        if (this.altHoldOn) gC = Math.asin(clamp(clamp(0.1 * (this.altHold - this.pos.y), -4, 4) / Veff, -0.3, 0.3));
        this.gammaInt = clamp(this.gammaInt + (gC - gamma) * h, -0.05, 0.05);
        gdot = clamp(1.2 * (gC - gamma) + 0.4 * this.gammaInt, -0.12, 0.12);
      }
      if (A.overspeedProtection && V > 0.94 * s.maxSpeed) gdot += 0.03 * (V - 0.94 * s.maxSpeed);
      // flight-path envelope: no loops / vertical dives from a held stick
      if (A.attitudeHold || apPitch) {
        if (gamma > 0.35 && gdot > 0) gdot *= Math.max(0, (0.5 - gamma) / 0.15);
        if (gamma > 0.5) gdot = Math.min(gdot, -0.5 * (gamma - 0.5));
        if (gamma < -0.45 && gdot < 0) gdot *= Math.max(0, (0.6 + gamma) / 0.15);
        if (gamma < -0.6) gdot = Math.max(gdot, -0.5 * (gamma + 0.6));
      }
      const cphi = Math.cos(phi);
      let n = (Math.cos(gamma) + (V * gdot) / G) / Math.max(cphi, 0.35);
      n = clamp(n, -1, s.kind === 'jet' ? 3 : 3.5);
      const clCmd = (n * s.mass * G) / qdS;
      const aMax = A.stallProtection ? aPeak - 0.055 : aPeak + 0.3;
      const aMin = (cl0 - 1.25 - cl0) / s.liftSlope + 0.05;
      const aCmd = clamp((clCmd - cl0) / s.liftSlope, aMin, aMax);
      const nAct = ((cl0 + s.liftSlope * aCmd) * qdS) / (s.mass * G);
      const qss = ((nAct - Math.cos(gamma) * cphi) * G) / Veff;
      const qCmd = qss + 3 * (aCmd - alpha);
      const qdot = 8 * (qCmd - q);
      this.elevator = clamp((I.x * qdot - Mb) / (qdS * s.chord * s.cmElevator), -1, 1);
    } else {
      let e = c.pitch + this.trimElevator;
      if (A.stallProtection && alpha > aPeak - 0.06) e -= 5 * (alpha - (aPeak - 0.06));
      if (A.overspeedProtection && V > 0.95 * s.maxSpeed) e += 0.02 * (V - 0.95 * s.maxSpeed);
      this.elevator = clamp(e, -1, 1);
    }

    // ── roll ──
    if (A.attitudeHold || apRoll) {
      let pC: number;
      if (apRoll) {
        const d = wrapPi(ap!.heading! - heading);
        const phiC = clamp(1.4 * d, -0.44, 0.44);
        pC = clamp(1.5 * (phiC - phi), -0.25, 0.25);
      } else if (Math.abs(c.roll) > 0.03) {
        this.rollActive = true;
        pC = c.roll * 1.2;
        const lim = 1.05;
        if (pC > 0 && phi > lim - 0.4) pC *= clamp((lim - phi) / 0.4, 0, 1);
        if (pC < 0 && phi < -lim + 0.4) pC *= clamp((lim + phi) / 0.4, 0, 1);
        if (phi > lim) pC -= 2 * (phi - lim);
        if (phi < -lim) pC -= 2 * (phi + lim);
      } else {
        if (this.rollActive) {
          this.rollActive = false;
          this.bankHold = Math.abs(phi) < 0.14 ? 0 : clamp(phi, -1.05, 1.05);
        }
        pC = this.bankHold === 0 ? clamp(0.8 * -phi, -0.3, 0.3) : clamp(1.5 * (this.bankHold - phi), -0.6, 0.6);
      }
      const pdot = 6 * (pC - p);
      this.aileron = clamp((I.z * pdot - Lb) / (qdS * s.span * s.clAileron), -1, 1);
    } else this.aileron = clamp(c.roll, -1, 1);

    // ── yaw ──
    if (A.coordination) {
      const rC = (G * Math.sin(phi) * Math.cos(theta)) / Veff + 2 * beta;
      const rdot = 4 * (rC - r);
      this.rudder = clamp((I.y * rdot - Nb) / (qdS * s.span * s.cnRudder) + c.yaw, -1, 1);
    } else this.rudder = clamp(c.yaw, -1, 1);
  }

  // ───────────────────────────── telemetry ─────────────────────────────

  fillTelemetry(): void {
    const t = this.telemetry;
    t.position.copy(this.pos);
    t.quaternion.copy(this.quat);
    t.velocity.copy(this.vel);
    t.airspeed = this.vel.length();
    t.groundSpeed = Math.hypot(this.vel.x, this.vel.z);
    t.altitude = this.pos.y;
    const gy = this.groundKnown ? this.groundY : 0;
    t.agl = Math.max(0, this.pos.y - gy - this.gearHeight);
    t.verticalSpeed = this.vel.y;
    _c.set(0, 0, -1).applyQuaternion(this.quat);
    let hd = Math.atan2(_c.x, -_c.z);
    if (hd < 0) hd += TAU;
    t.heading = hd;
    t.pitch = Math.asin(clamp(_c.y, -1, 1));
    _x.set(1, 0, 0).applyQuaternion(this.quat);
    _y.set(0, 1, 0).applyQuaternion(this.quat);
    t.roll = Math.atan2(-_x.y, _y.y);
    t.aoa = this.alpha;
    t.g = this.loadFactor;
    t.throttle = this.controls.throttle;
    t.flaps = this.flapPos;
    t.gearDown = this.gearLever;
    t.wheelBrakes = Math.max(this.controls.brake, this.parkingBrake ? 1 : 0);
    t.onGround = this.wow;
    t.stall = this.stallWarn;
    t.engineRunning = this.engineRunning;
    t.crashed = this.crashed;
    t.touchdownRate = this.touchdownRate;
  }
}
