/**
 * Vehicle physics: one Rapier rigid body for the chassis, everything else
 * (suspension, tyres, drivetrain, brakes) computed here and applied as
 * impulses before each world.step().
 *
 * Per physics step (prePhysics):
 *   1. pedals / steering / gearbox logic
 *   2. per-wheel suspension "ray" against the GroundSampler → normal loads
 *   3. tyres: brush-type combined-slip model with per-wheel contact-patch
 *      deflection states (relaxation length). At standstill the deflection is a
 *      stiff spring anchored to the ground (static friction, no creep); at
 *      speed it relaxes to the steady-state slip force.
 *   4. drivetrain: wheel spin is solved implicitly against the linearised tyre
 *      force; brakes, rolling resistance, clutch and engine friction are
 *      friction couplings solved with a few projected Gauss-Seidel iterations
 *      (so a locked clutch / held brake is a real static coupling).
 *   5. forces → impulses on the chassis; chassis-vs-ground penalty contacts.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type {
  CarSpec,
  DriveInput,
  GroundHit,
  GroundSampler,
  IndicatorState,
  TransmissionMode,
  VehicleTelemetry,
  WheelTelemetry,
} from '../core/types';
import { makeGroundHit, Surface } from '../core/types';
import { approach, clamp, RAD_TO_RPM, RPM_TO_RAD, smoothstep, TorqueCurve } from './engine';
import { makeTuning, surfaceProps, type VehicleTuning } from './tuning';

export { makeTuning, SURFACES, type VehicleTuning, type SurfaceProps } from './tuning';

export type ShiftRefusal = '' | 'clutch' | 'speed' | 'rpm';

/** Extra live state beyond the shared VehicleTelemetry contract (for HUD hints / debugging). */
export interface VehicleExtra {
  /** true for 1.5 s after a gear change was refused */
  shiftRefused: boolean;
  shiftRefusedReason: ShiftRefusal;
  /** increments on every refused shift (edge detection) */
  shiftRefusedCount: number;
  /** true for 1.5 s after an engine start was refused (manual: in gear without clutch) */
  startRefused: boolean;
  stallCount: number;
  /** 0..1 actual clutch coupling (capacity / max capacity) */
  clutchEngagement: number;
  clutchSlipping: boolean;
  /** engine rpm minus gearbox input rpm */
  clutchSlipRpm: number;
  /** 'automatic' selector position */
  selector: 'D' | 'N' | 'R';
  /** an automated shift sequence is in progress */
  shifting: boolean;
  /** holding brake applied after teleport until the driver takes over */
  autoHold: boolean;
  /** ground data missing under the car → physics frozen */
  frozen: boolean;
  /** engine cranking (starter) */
  cranking: boolean;
  /** net engine torque this step (Nm) */
  engineTorque: number;
  /** wheel angular velocities (rad/s), FL FR RL RR */
  wheelOmega: Float64Array;
  /** tyre normal loads (N) */
  wheelLoad: Float64Array;
  /** ABS is currently modulating at least one wheel */
  absActive: boolean;
  /** electronic stability control is braking a wheel / trimming the throttle */
  escActive: boolean;
  /** which steering path the last input used: keyboard (rate-limited, assisted), stick (touch /
   *  gamepad: analogue but range-limited to what the tyres can do at this speed), wheel (1:1) */
  steerPath: SteerDevice;
  /** current assisted steering range (normalised steer, 1 = full lock) */
  steerLimit: number;
}

export type SteerDevice = 'keyboard' | 'stick' | 'wheel';
/** DriveInput plus the (optional) kind of steering device, set by InputManager */
export interface DriveInputExt extends DriveInput {
  steerDevice?: SteerDevice;
}

const G = 9.81;
const EPS = 1e-9;

function makeWheelTelemetry(): WheelTelemetry {
  return {
    position: new THREE.Vector3(),
    spin: 0,
    steer: 0,
    compression: 0,
    onGround: false,
    surface: Surface.Asphalt,
    slipRatio: 0,
    slipAngle: 0,
    skid: 0,
  };
}

interface V3 {
  x: number;
  y: number;
  z: number;
}

export class Vehicle {
  readonly telemetry: VehicleTelemetry;
  readonly extra: VehicleExtra;
  readonly body: RAPIER.RigidBody;
  readonly collider: RAPIER.Collider;
  readonly tuning: VehicleTuning;
  readonly spec: CarSpec;

  /** collision group bits used by the chassis collider (membership 0x0002, collides with everything) */
  static readonly COLLISION_GROUPS = (0x0002 << 16) | 0xffff;

  private readonly rapier: typeof RAPIER;
  private readonly world: RAPIER.World;
  private readonly ground: GroundSampler;
  private readonly curve: TorqueCurve;
  private readonly hit: GroundHit = makeGroundHit();

  // ── geometry ──
  private readonly mountX = new Float64Array(4);
  private readonly mountZ = new Float64Array(4);
  private readonly yTop: number; // local y of the wheel centre at full bump
  private readonly travel: number;
  private readonly driven = [false, false, false, false];
  private readonly nDriven: number;
  private readonly comLocal: V3;

  // ── per-wheel state ──
  private readonly susS = new Float64Array(4); // distance of wheel centre below yTop
  private readonly susSPrev = new Float64Array(4);
  private readonly susSRend = new Float64Array(4); // previous step (for interpolation)
  private readonly omega = new Float64Array(4);
  private readonly spin = new Float64Array(4);
  private readonly spinPrev = new Float64Array(4);
  private readonly defX = new Float64Array(4);
  private readonly defY = new Float64Array(4);
  private readonly wSteer = new Float64Array(4);
  private readonly load = new Float64Array(4);
  private readonly contact = [false, false, false, false];
  private readonly surf = new Uint8Array(4);
  private readonly mu = new Float64Array(4);
  private readonly rollC = new Float64Array(4);
  private readonly surfDrag = new Float64Array(4);
  private readonly comp = new Float64Array(4);
  private readonly compRate = new Float64Array(4);
  // contact geometry
  private readonly cpx = new Float64Array(4);
  private readonly cpy = new Float64Array(4);
  private readonly cpz = new Float64Array(4);
  private readonly nX = new Float64Array(4);
  private readonly nY = new Float64Array(4);
  private readonly nZ = new Float64Array(4);
  private readonly tX = new Float64Array(4);
  private readonly tY = new Float64Array(4);
  private readonly tZ = new Float64Array(4);
  private readonly sX = new Float64Array(4);
  private readonly sY = new Float64Array(4);
  private readonly sZ = new Float64Array(4);
  private readonly vxC = new Float64Array(4);
  private readonly vyC = new Float64Array(4);
  private readonly vMag = new Float64Array(4);
  private readonly wheelYHint = new Float64Array(4);
  // tyre / drivetrain solve
  private readonly kx = new Float64Array(4);
  private readonly ky = new Float64Array(4);
  private readonly cdx = new Float64Array(4);
  private readonly cdy = new Float64Array(4);
  private readonly denX = new Float64Array(4);
  private readonly denY = new Float64Array(4);
  private readonly scale = new Float64Array(4);
  private readonly Iw = new Float64Array(4);
  private readonly Ip = new Float64Array(4);
  private readonly wStar = new Float64Array(4);
  private readonly wNew = new Float64Array(4);
  private readonly lamB = new Float64Array(4);
  private readonly capB = new Float64Array(4);
  private readonly brakeT = new Float64Array(4);
  private readonly absScale = new Float64Array([1, 1, 1, 1]);
  private readonly fx = new Float64Array(4);
  private readonly fy = new Float64Array(4);
  private readonly slipR = new Float64Array(4);
  private readonly slipA = new Float64Array(4);
  private readonly skid = new Float64Array(4);

  // ── chassis basis (world) for the current step ──
  private px = 0; private py = 0; private pz = 0;
  private cx = 0; private cy = 0; private cz = 0; // world COM
  private vX = 0; private vY = 0; private vZ = 0;
  private wX = 0; private wY = 0; private wZ = 0;
  private rx = 0; private ry = 0; private rz = 0; // local +X (right)
  private ux = 0; private uy = 0; private uz = 0; // local +Y (up)
  private bx = 0; private by = 0; private bz = 0; // local +Z (back)
  private jSumX = 0; private jSumY = 0; private jSumZ = 0;
  private vPreX = 0; private vPreY = 0; private vPreZ = 0;
  private gScale = 1;

  // ── drivetrain state ──
  private omegaE = 0;
  private running = true;
  private crankT = 0;
  private idleInteg = 0;
  private revCut = false;
  private gear = 0;
  private mode: TransmissionMode = 'manual-autoclutch';
  private selector: 'D' | 'N' | 'R' = 'D';
  private clutchPedal = 0; // applied pedal (manual) 0 released .. 1 pressed
  private engagement = 1; // 0..1 coupling
  private autoEng = 1;
  private clutchAnalogT = 0;
  private biteHoldT = 0; // >0 while recent clutch input was fractional
  private shiftT = -1; // <0: no automated shift in progress
  private shiftTarget = 0;
  private shiftSwapped = false;
  private lastAutoShift = 0;
  private time = 0;
  private stalledT = 0;
  private refusedT = 0;
  private startRefusedT = 0;
  private autoHold = false;
  private frozen = false;
  private thrApplied = 0;
  private brkApplied = 0;
  private hbApplied = 0;
  private steerN = 0;
  private steerDevice: SteerDevice = 'keyboard';
  private readonly escBrake = new Float64Array(4);
  private escThr = 1;
  private escRearRelease = 1;
  private assist = true;
  private engineT = 0;
  private engineLoadF = 0;
  private lockedClutch = false;
  private tcs = 1;

  // ── lights ──
  private indicators: IndicatorState = 'off';
  private hazardPrev: IndicatorState = 'off';
  private blinkT = 0;
  private indSteerArmed = false;
  private headlights = false;

  // ── input (latched between setInput and prePhysics) ──
  private readonly inp: DriveInput;
  private eShiftUp = 0;
  private eShiftDown = 0;
  private eGear: number | null = null;
  private eEngine = false;
  private eIndL = false;
  private eIndR = false;
  private eHazard = false;
  private eLights = false;

  // ── interpolation / telemetry ──
  private readonly prevPos = new THREE.Vector3();
  private readonly curPos = new THREE.Vector3();
  private readonly prevQuat = new THREE.Quaternion();
  private readonly curQuat = new THREE.Quaternion();
  private readonly accF = new THREE.Vector3();
  private impactAcc = 0;
  private readonly tmpV = new THREE.Vector3();
  private readonly tmpM = new THREE.Matrix4();

  // rapier scratch objects (avoid allocation)
  private readonly rv: V3 = { x: 0, y: 0, z: 0 };
  private readonly rv2: V3 = { x: 0, y: 0, z: 0 };
  private readonly rq = { x: 0, y: 0, z: 0, w: 1 };
  private readonly rT = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
  private readonly rL = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
  private readonly rA = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
  private readonly rC = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
  private readonly rR = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;

  constructor(rapier: typeof RAPIER, world: RAPIER.World, ground: GroundSampler, spec: CarSpec, tuning?: Partial<VehicleTuning>) {
    this.rapier = rapier;
    this.world = world;
    this.ground = ground;
    this.spec = spec;
    const t = (this.tuning = makeTuning(spec, tuning));
    this.curve = new TorqueCurve(t.torqueCurve);

    const wb = spec.wheelbase, tr = spec.track;
    for (let i = 0; i < 4; i++) {
      this.mountX[i] = (i & 1 ? 1 : -1) * tr * 0.5;
      this.mountZ[i] = (i < 2 ? -1 : 1) * wb * 0.5;
      const front = i < 2;
      this.driven[i] = spec.drive === 'awd' || (spec.drive === 'fwd' ? front : !front);
    }
    this.nDriven = this.driven.filter(Boolean).length;
    const yRest = -spec.height / 2 + spec.rideHeight;
    this.yTop = yRest + t.bumpTravel;
    this.travel = t.bumpTravel + t.droopTravel;
    this.comLocal = { x: 0, y: t.comY, z: -wb / 2 + (1 - t.frontWeight) * wb };
    for (let i = 0; i < 4; i++) {
      const axleLoad = spec.mass * G * (i < 2 ? t.frontWeight : 1 - t.frontWeight);
      this.tyreStatic[i] = axleLoad / 2 / t.tyreStiffness;
    }

    const R = rapier;
    const bd = R.RigidBodyDesc.dynamic()
      .setCanSleep(false)
      .setCcdEnabled(true)
      .setAdditionalMassProperties(
        spec.mass,
        this.comLocal,
        { x: t.inertia[0], y: t.inertia[1], z: t.inertia[2] },
        { x: 0, y: 0, z: 0, w: 1 },
      );
    this.body = world.createRigidBody(bd);
    const hy = (spec.height - t.colliderLift) / 2;
    const br = 0.06;
    const cd = R.ColliderDesc.roundCuboid(spec.width / 2 - br, hy - br, spec.length / 2 - br, br)
      .setTranslation(0, t.colliderLift / 2, 0)
      .setDensity(0)
      .setFriction(t.colliderFriction)
      .setRestitution(t.colliderRestitution)
      .setCollisionGroups(Vehicle.COLLISION_GROUPS);
    this.collider = world.createCollider(cd, this.body);

    const wheels: [WheelTelemetry, WheelTelemetry, WheelTelemetry, WheelTelemetry] = [
      makeWheelTelemetry(), makeWheelTelemetry(), makeWheelTelemetry(), makeWheelTelemetry(),
    ];
    this.telemetry = {
      spec,
      position: new THREE.Vector3(),
      quaternion: new THREE.Quaternion(),
      velocity: new THREE.Vector3(),
      angularVelocity: new THREE.Vector3(),
      speed: 0,
      accelLong: 0,
      accelLat: 0,
      rpm: spec.idleRpm,
      gear: 0,
      engineRunning: true,
      stalled: false,
      engineLoad: 0,
      transmission: this.mode,
      throttle: 0,
      brake: 0,
      clutch: 0,
      handbrake: 0,
      steer: 0,
      indicators: 'off',
      indicatorLit: false,
      headlights: false,
      brakeLights: false,
      reverseLights: false,
      horn: false,
      wheels,
      odometer: 0,
      impact: 0,
    };
    this.extra = {
      shiftRefused: false,
      shiftRefusedReason: '',
      shiftRefusedCount: 0,
      startRefused: false,
      stallCount: 0,
      clutchEngagement: 1,
      clutchSlipping: false,
      clutchSlipRpm: 0,
      selector: 'D',
      shifting: false,
      autoHold: false,
      frozen: false,
      cranking: false,
      engineTorque: 0,
      wheelOmega: this.omega,
      wheelLoad: this.load,
      absActive: false,
      escActive: false,
      steerPath: 'keyboard',
      steerLimit: 1,
    };
    this.inp = {
      throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, steerAnalog: false,
      shiftUp: false, shiftDown: false, gearSelect: null, toggleEngine: false,
      indicatorLeft: false, indicatorRight: false, hazard: false, toggleLights: false,
      horn: false, cycleCamera: false, reset: false, cycleTransmission: false, enterExit: false,
      lookBack: false, lookX: 0, lookY: 0, pause: false,
    };
    this.teleport(0, 0, 0);
  }

  // ───────────────────────────── public API ─────────────────────────────

  setInput(input: DriveInput): void {
    const d = this.inp;
    d.throttle = clamp(input.throttle || 0, 0, 1);
    d.brake = clamp(input.brake || 0, 0, 1);
    d.clutch = clamp(input.clutch || 0, 0, 1);
    d.handbrake = clamp(input.handbrake || 0, 0, 1);
    d.steer = clamp(input.steer || 0, -1, 1);
    d.steerAnalog = input.steerAnalog;
    const dev = (input as DriveInputExt).steerDevice;
    this.steerDevice = dev ?? (input.steerAnalog ? 'stick' : 'keyboard');
    d.horn = input.horn;
    if (input.shiftUp) this.eShiftUp++;
    if (input.shiftDown) this.eShiftDown++;
    if (input.gearSelect !== null && input.gearSelect !== undefined) this.eGear = input.gearSelect;
    if (input.toggleEngine) this.eEngine = true;
    if (input.indicatorLeft) this.eIndL = true;
    if (input.indicatorRight) this.eIndR = true;
    if (input.hazard) this.eHazard = true;
    if (input.toggleLights) this.eLights = true;
  }

  setTransmission(mode: TransmissionMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.shiftT = -1;
    this.telemetry.transmission = mode;
    if (mode === 'automatic') {
      if (this.gear >= 1) this.selector = 'D';
      else if (this.gear === -1) this.selector = 'R';
      else this.selector = 'N';
    }
    if (mode === 'manual') {
      // hand the pedal over in a consistent state
      this.clutchPedal = this.inp.clutch;
    }
  }

  /** electronic stability control on/off at runtime (default from tuning.stabilityControl = true) */
  setStabilityControl(on: boolean): void {
    this.tuning.stabilityControl = on;
  }

  setSteeringAssist(on: boolean): void {
    this.assist = on;
  }

  /** current gear (-1, 0, 1..n) — same as telemetry.gear */
  get currentGear(): number {
    return this.gear;
  }

  teleport(x: number, z: number, heading: number, y?: number): void {
    const spec = this.spec, hit = this.hit;
    const fx = Math.sin(heading), fz = -Math.cos(heading);
    const rxh = -fz, rzh = fx; // right = forward × up
    let sumY = 0, okAll = true;
    const ptsY = this.wheelYHint;
    let nx = 0, ny = 1, nz = 0;
    for (let i = 0; i < 4; i++) {
      const wx = x + rxh * this.mountX[i] - fx * this.mountZ[i];
      const wz = z + rzh * this.mountX[i] - fz * this.mountZ[i];
      const ok = this.ground.sample(wx, wz, hit, y);
      let h = hit.height;
      if (!ok) okAll = false;
      if (y !== undefined && (!ok || Math.abs(h - y) > 1.5)) h = y;
      ptsY[i] = h;
      sumY += h;
    }
    if (okAll || y !== undefined) {
      // plane through the 4 contact points (diagonals)
      const ax = this.wx(1, x, rxh, fx) - this.wx(2, x, rxh, fx), ay = ptsY[1] - ptsY[2], az = this.wz(1, z, rzh, fz) - this.wz(2, z, rzh, fz);
      const bx = this.wx(0, x, rxh, fx) - this.wx(3, x, rxh, fx), by = ptsY[0] - ptsY[3], bz = this.wz(0, z, rzh, fz) - this.wz(3, z, rzh, fz);
      nx = by * az - bz * ay; ny = bz * ax - bx * az; nz = bx * ay - by * ax;
      if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      if (ny < 0.5) { nx = 0; ny = 1; nz = 0; }
    }
    const gy = okAll || y !== undefined ? sumY / 4 : (y ?? this.ground.heightAt(x, z));
    // no ground data yet: hold here and seat the car properly once data arrives
    this.placePending = !okAll && y === undefined;
    // basis: up = n, right = normalize(forward × n), back = right × up
    // right = forward (fx,0,fz) × n
    let Rx = -fz * ny, Ry = fz * nx - fx * nz, Rz = fx * ny;
    const rl = Math.hypot(Rx, Ry, Rz) || 1;
    Rx /= rl; Ry /= rl; Rz /= rl;
    const Bx = Ry * nz - Rz * ny, By = Rz * nx - Rx * nz, Bz = Rx * ny - Ry * nx;
    this.tmpM.set(Rx, nx, Bx, 0, Ry, ny, By, 0, Rz, nz, Bz, 0, 0, 0, 0, 1);
    this.curQuat.setFromRotationMatrix(this.tmpM);
    const yRest = -spec.height / 2 + spec.rideHeight;
    const lift = spec.wheelRadius - yRest;
    this.curPos.set(x + nx * lift, gy + ny * lift, z + nz * lift);
    this.prevPos.copy(this.curPos);
    this.prevQuat.copy(this.curQuat);
    const R = this.rT;
    R.x = this.curPos.x; R.y = this.curPos.y; R.z = this.curPos.z;
    this.body.setTranslation(R, true);
    const q = this.rR;
    q.x = this.curQuat.x; q.y = this.curQuat.y; q.z = this.curQuat.z; q.w = this.curQuat.w;
    this.body.setRotation(q, true);
    R.x = 0; R.y = 0; R.z = 0;
    this.body.setLinvel(R, true);
    this.body.setAngvel(R, true);
    this.body.resetForces(true);
    this.body.resetTorques(true);
    for (let i = 0; i < 4; i++) {
      this.susS[i] = this.susSPrev[i] = this.susSRend[i] = this.tuning.bumpTravel;
      this.comp[i] = this.tuning.droopTravel;
      this.compRate[i] = 0;
      this.xGeoValid[i] = 0;
      this.yReqValid[i] = 0;
      this.gValid[i] = 0;
      this.omega[i] = 0;
      this.defX[i] = this.defY[i] = 0;
      this.absScale[i] = 1;
      this.wheelYHint[i] = this.curPos.y + yRest;
      this.spinPrev[i] = this.spin[i];
    }
    this.running = true;
    this.crankT = 0;
    this.omegaE = spec.idleRpm * RPM_TO_RAD;
    this.idleInteg = 0;
    this.shiftT = -1;
    this.stalledT = 0;
    this.steerN = 0;
    this.autoHold = true;
    this.thrApplied = this.brkApplied = 0;
    if (this.mode === 'manual') {
      this.gear = 0;
      this.clutchPedal = 0;
    } else {
      this.gear = 1;
      this.selector = 'D';
      this.autoEng = 0;
    }
    this.engagement = this.mode === 'manual' ? 1 : 0;
    this.frozen = false;
    this.gScale = 1;
    this.body.setGravityScale(1, true);
    this.accF.set(0, 0, 0);
    this.impactAcc = 0;
    this.writeTelemetryPose(1);
  }

  private wx(i: number, x: number, rxh: number, fx: number): number {
    return x + rxh * this.mountX[i] - fx * this.mountZ[i];
  }
  private wz(i: number, z: number, rzh: number, fz: number): number {
    return z + rzh * this.mountX[i] - fz * this.mountZ[i];
  }

  dispose(): void {
    this.world.removeRigidBody(this.body);
  }

  // ───────────────────────────── physics step ─────────────────────────────

  prePhysics(h: number): void {
    this.time += h;
    this.invH = 1 / h;
    this.body.resetForces(false);
    this.body.resetTorques(false);
    this.readBody();
    this.handleEvents(h);
    this.updatePedals(h);
    this.updateSteering(h);
    this.jSumX = this.jSumY = this.jSumZ = 0;
    this.vPreX = this.vX; this.vPreY = this.vY; this.vPreZ = this.vZ;

    if (!this.suspension(h)) {
      this.freeze();
      return;
    }
    if (this.frozen) {
      this.frozen = false;
      this.gScale = 1;
      this.body.setGravityScale(1, true);
    }
    this.tyresAndDrivetrain(h);
    this.applyAero(h);
    this.chassisGround(h);
    this.timers(h);
  }

  postPhysics(h: number): void {
    const b = this.body;
    this.prevPos.copy(this.curPos);
    this.prevQuat.copy(this.curQuat);
    const t = b.translation(this.rv as RAPIER.Vector);
    this.curPos.set(t.x, t.y, t.z);
    const q = b.rotation(this.rq as RAPIER.Rotation);
    this.curQuat.set(q.x, q.y, q.z, q.w);
    const v = b.linvel(this.rv2 as RAPIER.Vector);
    if (!this.frozen) {
      const m = this.spec.mass;
      const ex = this.vPreX + this.jSumX / m, ey = this.vPreY + this.jSumY / m - G * h * this.gScale, ez = this.vPreZ + this.jSumZ / m;
      const dv = Math.hypot(v.x - ex, v.y - ey, v.z - ez);
      if (dv > 0.25 && dv > this.impactAcc) this.impactAcc = dv;
      // filtered acceleration
      const k = 1 - Math.exp(-h / 0.08);
      const ax = (v.x - this.vPreX) / h, ay = (v.y - this.vPreY) / h, az = (v.z - this.vPreZ) / h;
      const af = this.accF;
      af.x += (ax - af.x) * k; af.y += (ay - af.y) * k; af.z += (az - af.z) * k;
    }
    // odometer
    this.telemetry.odometer += Math.hypot(v.x, v.y, v.z) * h;
    for (let i = 0; i < 4; i++) {
      this.susSRend[i] = this.susSPrev[i];
      this.susSPrev[i] = this.susS[i];
    }
  }

  updateTelemetry(alpha: number): void {
    this.writeTelemetryPose(alpha);
    const T = this.telemetry, x = this.extra, sp = this.spec;
    const b = this.body;
    const v = b.linvel(this.rv as RAPIER.Vector);
    T.velocity.set(v.x, v.y, v.z);
    const w = b.angvel(this.rv as RAPIER.Vector);
    T.angularVelocity.set(w.x, w.y, w.z);
    // forward = -Z column of the rotation
    const fwd = this.tmpV.set(0, 0, -1).applyQuaternion(T.quaternion);
    T.speed = T.velocity.dot(fwd);
    T.accelLong = this.accF.dot(fwd) / G;
    const right = this.tmpV.set(1, 0, 0).applyQuaternion(T.quaternion);
    T.accelLat = this.accF.dot(right) / G;
    T.rpm = Math.max(0, this.omegaE * RAD_TO_RPM);
    T.gear = this.gear;
    T.engineRunning = this.running;
    T.stalled = this.stalledT > 0;
    T.engineLoad = this.engineLoadF;
    T.transmission = this.mode;
    T.throttle = this.thrApplied;
    T.brake = Math.max(this.brkApplied, 0);
    T.clutch = this.mode === 'manual' ? this.clutchPedal : this.engagementToPedal(this.engagement);
    T.handbrake = this.hbApplied;
    T.steer = this.steerN;
    T.indicators = this.indicators;
    T.indicatorLit = this.indicators !== 'off' && this.blinkT % (1 / 1.5) < 0.5 / 1.5;
    T.headlights = this.headlights;
    T.brakeLights = this.brkApplied > 0.03 || (this.autoHold && Math.abs(T.speed) < 0.5);
    T.reverseLights = this.gear === -1;
    T.horn = this.inp.horn;
    for (let i = 0; i < 4; i++) {
      const wt = T.wheels[i];
      // rotation about local +Y (right-hand rule): a right turn is negative
      wt.steer = -this.wSteer[i];
      wt.compression = clamp(1 - this.susS[i] / this.travel, 0, 1);
      wt.onGround = this.contact[i];
      wt.surface = this.surf[i] as Surface;
      wt.slipRatio = this.slipR[i];
      wt.slipAngle = this.slipA[i];
      wt.skid = this.skid[i];
    }
    T.impact = this.impactAcc;
    this.impactAcc = 0;
    x.shiftRefused = this.refusedT > 0;
    x.startRefused = this.startRefusedT > 0;
    x.clutchEngagement = this.engagement;
    x.selector = this.selector;
    x.shifting = this.shiftT >= 0;
    x.autoHold = this.autoHold;
    x.frozen = this.frozen;
    x.cranking = this.crankT > 0;
    x.engineTorque = this.engineT;
    void sp;
  }

  // ───────────────────────────── internals ─────────────────────────────

  private writeTelemetryPose(alpha: number): void {
    const T = this.telemetry;
    T.position.lerpVectors(this.prevPos, this.curPos, alpha);
    T.quaternion.slerpQuaternions(this.prevQuat, this.curQuat, alpha);
    for (let i = 0; i < 4; i++) {
      const s = this.susSRend[i] + (this.susSPrev[i] - this.susSRend[i]) * alpha;
      const wt = T.wheels[i];
      wt.position.set(this.mountX[i], this.yTop - s, this.mountZ[i]).applyQuaternion(T.quaternion).add(T.position);
      wt.spin = this.spinPrev[i] + (this.spin[i] - this.spinPrev[i]) * alpha;
    }
  }

  private engagementToPedal(e: number): number {
    const t = this.tuning;
    const x = Math.pow(clamp(e, 0, 1), 1 / 1.6);
    return t.clutchDisengaged - x * (t.clutchDisengaged - t.clutchEngaged);
  }

  private pedalToEngagement(p: number): number {
    const t = this.tuning;
    const x = clamp((t.clutchDisengaged - p) / (t.clutchDisengaged - t.clutchEngaged), 0, 1);
    return Math.pow(x, 1.6);
  }

  private readBody(): void {
    const b = this.body;
    const t = b.translation(this.rv as RAPIER.Vector);
    this.px = t.x; this.py = t.y; this.pz = t.z;
    const q = b.rotation(this.rq as RAPIER.Rotation);
    const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
    this.rx = 1 - 2 * (qy * qy + qz * qz); this.ry = 2 * (qx * qy + qz * qw); this.rz = 2 * (qx * qz - qy * qw);
    this.ux = 2 * (qx * qy - qz * qw); this.uy = 1 - 2 * (qx * qx + qz * qz); this.uz = 2 * (qy * qz + qx * qw);
    this.bx = 2 * (qx * qz + qy * qw); this.by = 2 * (qy * qz - qx * qw); this.bz = 1 - 2 * (qx * qx + qy * qy);
    const v = b.linvel(this.rv as RAPIER.Vector);
    this.vX = v.x; this.vY = v.y; this.vZ = v.z;
    const w = b.angvel(this.rv as RAPIER.Vector);
    this.wX = w.x; this.wY = w.y; this.wZ = w.z;
    const c = this.comLocal;
    this.cx = this.px + this.rx * c.x + this.ux * c.y + this.bx * c.z;
    this.cy = this.py + this.ry * c.x + this.uy * c.y + this.by * c.z;
    this.cz = this.pz + this.rz * c.x + this.uz * c.y + this.bz * c.z;
  }

  private freeze(): void {
    this.frozen = true;
    const R = this.rT;
    R.x = R.y = R.z = 0;
    this.body.setLinvel(R, true);
    this.body.setAngvel(R, true);
    if (this.gScale !== 0) {
      this.gScale = 0;
      this.body.setGravityScale(0, true);
    }
    for (let i = 0; i < 4; i++) {
      this.omega[i] = 0;
      this.contact[i] = false;
    }
    this.vPreX = this.vPreY = this.vPreZ = 0;
  }

  /**
   * Apply a world impulse (over this step) at a world point, tracking the linear sum for
   * impact detection. Applied as a constant force for the step (not an instantaneous
   * impulse) so Rapier integrates it across its solver substeps exactly like gravity —
   * otherwise a static balance against gravity leaves a small steady drift.
   */
  private impulse(jx: number, jy: number, jz: number, x: number, y: number, z: number): void {
    const F = this.rL, P = this.rA, ih = this.invH;
    F.x = jx * ih; F.y = jy * ih; F.z = jz * ih;
    P.x = x; P.y = y; P.z = z;
    this.body.addForceAtPoint(F, P, true);
    this.jSumX += jx; this.jSumY += jy; this.jSumZ += jz;
  }
  private invH = 120;

  // ── events: gears, ignition, lights ──

  private refuse(reason: ShiftRefusal): void {
    this.refusedT = 1.5;
    this.extra.shiftRefusedReason = reason;
    this.extra.shiftRefusedCount++;
  }

  private forwardSpeed(): number {
    return -(this.vX * this.bx + this.vY * this.by + this.vZ * this.bz);
  }

  private handleEvents(h: number): void {
    const nG = this.spec.gearRatios.length;
    let ups = this.eShiftUp, downs = this.eShiftDown;
    const sel = this.eGear;
    this.eShiftUp = this.eShiftDown = 0;
    this.eGear = null;

    if (this.mode === 'automatic') {
      const v = this.forwardSpeed();
      while (ups-- > 0) {
        if (this.selector === 'R') this.select('N');
        else if (this.selector === 'N') this.select('D');
      }
      while (downs-- > 0) {
        if (this.selector === 'D') {
          if (Math.abs(v) < 3) this.select('N');
          else this.refuse('speed');
        } else if (this.selector === 'N') {
          if (v < 1.5) this.select('R');
          else this.refuse('speed');
        }
      }
      if (sel !== null) {
        if (sel >= 1) this.select('D');
        else if (sel === 0) this.select('N');
        else if (v < 1.5) this.select('R');
        else this.refuse('speed');
      }
    } else {
      while (ups-- > 0) {
        const g = this.baseGear();
        if (g < nG) this.requestGear(g === -1 ? 0 : g + 1);
      }
      while (downs-- > 0) {
        const g = this.baseGear();
        if (g > -1) this.requestGear(g === 0 ? -1 : g - 1);
      }
      if (sel !== null && sel >= -1 && sel <= nG && sel !== this.baseGear()) this.requestGear(sel);
    }

    if (this.eEngine) {
      this.eEngine = false;
      if (this.running && this.crankT <= 0) {
        this.running = false;
      } else if (!this.running) {
        const inGearEngaged = this.mode === 'manual' && this.gear !== 0 && this.inp.clutch < this.tuning.shiftClutchThreshold && this.clutchPedal < this.tuning.shiftClutchThreshold;
        if (inGearEngaged) {
          this.startRefusedT = 1.5;
        } else {
          this.running = true;
          this.crankT = 1.0;
          this.idleInteg = 0;
        }
      }
    }
    if (this.eLights) {
      this.eLights = false;
      this.headlights = !this.headlights;
    }
    if (this.eHazard) {
      this.eHazard = false;
      if (this.indicators === 'hazard') this.indicators = this.hazardPrev === 'hazard' ? 'off' : this.hazardPrev;
      else {
        this.hazardPrev = this.indicators;
        this.indicators = 'hazard';
      }
      this.blinkT = 0;
    }
    if (this.eIndL || this.eIndR) {
      const want: IndicatorState = this.eIndL ? 'left' : 'right';
      this.eIndL = this.eIndR = false;
      if (this.indicators === 'hazard') this.hazardPrev = this.hazardPrev === want ? 'off' : want;
      else {
        this.indicators = this.indicators === want ? 'off' : want;
        this.blinkT = 0;
        this.indSteerArmed = false;
      }
    }
    void h;
  }

  /** gear that sequential shifts count from (the pending target during an automated shift) */
  private baseGear(): number {
    return this.shiftT >= 0 && this.mode !== 'manual' ? this.shiftTarget : this.gear;
  }

  private rpmIn(g: number, wm: number): number {
    return Math.abs(this.ratio(g) * wm) * RAD_TO_RPM;
  }

  private select(s: 'D' | 'N' | 'R'): void {
    if (this.selector === s) return;
    this.selector = s;
    let g = s === 'D' ? 1 : s === 'R' ? -1 : 0;
    if (s === 'D') {
      // rolling: engage the gear that suits the road speed
      const wm = this.drivenOmegaMean();
      while (g < this.spec.gearRatios.length && this.rpmIn(g, wm) > 2600) g++;
    }
    this.startAutoShift(g);
  }

  private requestGear(g: number): void {
    const v = this.forwardSpeed();
    if (g === -1 && v > 1.5) return this.refuse('speed');
    if (g >= 1 && v < -1.5) return this.refuse('speed');
    if (this.mode === 'manual') {
      if (g !== 0 && this.clutchPedal < this.tuning.shiftClutchThreshold) return this.refuse('clutch');
      this.gear = g;
      return;
    }
    // automated clutch: refuse a downshift that would over-rev the engine
    if (g !== 0) {
      const rpmAfter = Math.abs(this.ratio(g) * this.drivenOmegaMean()) * RAD_TO_RPM;
      if (rpmAfter > this.tuning.revLimitRpm + 200) return this.refuse('rpm');
    }
    this.startAutoShift(g);
  }

  private startAutoShift(g: number): void {
    if (this.shiftT >= 0 && !this.shiftSwapped) {
      this.shiftTarget = g;
      return;
    }
    if (this.shiftT >= 0 && this.shiftSwapped) {
      // already declutched/swapped: change target directly and hold a bit longer
      this.shiftTarget = g;
      this.gear = g;
      this.shiftT = this.tuning.autoShiftOpen;
      return;
    }
    this.shiftTarget = g;
    this.shiftSwapped = false;
    this.shiftT = 0;
    this.lastAutoShift = this.time;
    // from neutral / standstill the clutch is already (almost) open: skip the opening phase
    if (this.autoEng < 0.05 || this.gear === 0) this.shiftT = this.tuning.autoShiftOpen;
  }

  private ratio(g: number): number {
    const s = this.spec;
    if (g === 0) return 0;
    if (g < 0) return -s.reverseRatio * s.finalDrive;
    return s.gearRatios[Math.min(g, s.gearRatios.length) - 1] * s.finalDrive;
  }

  private drivenOmegaMean(): number {
    let s = 0;
    for (let i = 0; i < 4; i++) if (this.driven[i]) s += this.omega[i];
    return s / this.nDriven;
  }

  // ── pedals, clutch automation, auto gearbox ──

  private updatePedals(h: number): void {
    const t = this.tuning, inp = this.inp;
    const digitalT = inp.throttle === 0 || inp.throttle === 1;
    const digitalB = inp.brake === 0 || inp.brake === 1;
    let thr = digitalT ? approach(this.thrApplied, inp.throttle, (inp.throttle > this.thrApplied ? 5 : 10) * h) : inp.throttle;
    this.brkApplied = digitalB ? approach(this.brkApplied, inp.brake, (inp.brake > this.brkApplied ? 14 : 12) * h) : inp.brake;
    this.hbApplied = inp.handbrake === 0 || inp.handbrake === 1 ? approach(this.hbApplied, inp.handbrake, 10 * h) : inp.handbrake;

    // auto-hold after teleport until the driver takes over
    if (this.autoHold) {
      if (Math.abs(this.forwardSpeed()) > 2) this.autoHold = false;
      const manualBite = this.mode === 'manual' && this.gear !== 0 && this.pedalToEngagement(this.clutchPedal) > 0.01;
      if (inp.throttle > 0.05 || inp.brake > 0.1 || inp.handbrake > 0.1 || manualBite) this.autoHold = false;
    }

    // clutch pedal (manual)
    if (inp.clutch !== 0 && inp.clutch !== 1) this.clutchAnalogT = 0.5;
    else if (this.clutchAnalogT > 0) this.clutchAnalogT -= h;
    if (this.clutchAnalogT > 0) {
      this.clutchPedal = approach(this.clutchPedal, inp.clutch, 12 * h);
    } else if (inp.clutch > this.clutchPedal) {
      this.clutchPedal = approach(this.clutchPedal, inp.clutch, t.clutchPressRate * h);
    } else {
      // Keyboard clutch: a virtual foot releases quickly to the bite point, then
      // through the bite zone at a rate that rises with throttle and pauses while
      // the engine is bogging down (rpm sagging towards stall). It never pauses for
      // longer than `biteHold` in total, so releasing without throttle against a
      // big load (uphill, brakes on) still stalls.
      const p = this.clutchPedal;
      const inBite = p <= t.clutchDisengaged + 0.02 && p > t.clutchEngaged;
      let rate = t.clutchReleaseFast;
      const rpm = this.omegaE * RAD_TO_RPM;
      const health = clamp((rpm - 620) / (this.spec.idleRpm * 0.96 - 620), 0, 1);
      if (inBite && this.running && this.gear !== 0 && (Math.abs(this.extra.clutchSlipRpm) > 120 || health < 0.9)) {
        if (health < 0.35) this.biteHoldT += h;
        // already rolling (gear change, not a launch): the foot comes up much quicker
        const gin = Math.abs(this.ratio(this.gear) * this.drivenOmegaMean());
        const rolling = gin > this.spec.idleRpm * RPM_TO_RAD * 1.3 ? 3.5 : 1;
        rate = this.biteHoldT > 1.6 ? t.clutchReleaseBite : t.clutchReleaseBite * (0.45 + 1.2 * thr) * health * rolling;
      }
      if (inp.clutch > 0.5) this.biteHoldT = 0;
      this.clutchPedal = approach(p, inp.clutch, rate * h);
    }

    // automated shift sequence
    const auto = this.mode !== 'manual';
    let eShift = 1;
    let revMatch = -1;
    if (auto && this.shiftT >= 0) {
      const sp = this.mode === 'automatic' ? 0.7 : 1;
      const tOpen = t.autoShiftOpen * sp, tHold = t.autoShiftHold * sp, tClose = t.autoShiftClose * sp;
      const s = this.shiftT;
      if (s < tOpen) {
        eShift = 1 - s / tOpen;
        thr = 0;
      } else if (s < tOpen + tHold) {
        if (!this.shiftSwapped) {
          this.gear = this.shiftTarget;
          this.shiftSwapped = true;
        }
        eShift = 0;
        revMatch = Math.abs(this.ratio(this.gear) * this.drivenOmegaMean());
      } else if (s < tOpen + tHold + tClose) {
        if (!this.shiftSwapped) {
          this.gear = this.shiftTarget;
          this.shiftSwapped = true;
        }
        eShift = (s - tOpen - tHold) / tClose;
      } else {
        this.shiftT = -1;
        this.shiftSwapped = false;
      }
      if (this.shiftT >= 0) this.shiftT += h;
    }
    this.revMatch = revMatch;

    if (auto && this.mode === 'automatic' && this.shiftT < 0 && this.selector === 'D') this.autoShiftLogic(thr);

    // clutch engagement
    if (!auto) {
      this.engagement = this.pedalToEngagement(this.clutchPedal);
    } else {
      // Automated clutch (robotised manual / DCT style launch control): the clutch
      // capacity tracks the engine's net torque, scaled up when the engine is above
      // the launch target rpm and down when it is below. So the engine settles at
      // the target (idle-ish when creeping, ~1.2–3.5k rpm with throttle) while the
      // clutch slips, it never gets pulled into a stall, and once the gearbox side
      // has caught up the clutch locks.
      let target: number;
      const wE = this.omegaE;
      const idle = this.spec.idleRpm * RPM_TO_RAD;
      const wLow = idle * 0.9;
      if (this.gear === 0) target = 0;
      else if (!this.running) target = this.crankT > 0 ? 0 : 1; // parked in gear holds the car
      else {
        const gin = Math.abs(this.ratio(this.gear) * this.drivenOmegaMean());
        let rT = thr < 0.02 ? idle * 0.97 : idle + (150 + t.launchRpm * Math.pow(thr, 0.9)) * RPM_TO_RAD;
        // once the car is fast enough for this gear, aim at the gearbox speed → the clutch closes
        const blend = smoothstep(wLow * 1.1, wLow * 1.6, gin);
        rT += (Math.max(gin, idle * 0.97) - rT) * blend;
        const tn = Math.max(this.engineT, 3);
        let e = (tn * clamp(1 + (wE - rT) / (350 * RPM_TO_RAD), 0, 1.6)) / t.clutchMaxTorque;
        // traction: while slipping, the clutch never passes more than the tyres can take
        let gmin = 1e9, spin = 0;
        for (let i = 0; i < 4; i++) {
          if (!this.driven[i]) continue;
          gmin = Math.min(gmin, this.longGrip(i));
          if (!this.contact[i]) continue;
          const vx = Math.abs(this.vxC[i]);
          spin = Math.max(spin, (Math.abs(this.omega[i]) * this.spec.wheelRadius - vx) / Math.max(vx, 3));
        }
        const grip = gmin * this.nDriven;
        if (t.tractionControl && grip > 0 && gin < idle * 1.5) e = Math.min(e, (1.07 * t.tcsGripMargin * grip * this.spec.wheelRadius) / Math.abs(this.ratio(this.gear)) / t.clutchMaxTorque);
        if (gin > wLow * 1.1 && Math.abs(wE - gin) < 40 * RPM_TO_RAD && spin < 0.1) e = 1;
        if (wE < wLow) e = 0;
        const v = Math.abs(this.forwardSpeed());
        if (thr < 0.02 && this.brkApplied > 0.1 && v < 1.5) e = 0; // no creep against the brake
        if (this.autoHold) e = 0;
        target = clamp(e, 0, 1);
      }
      this.autoEng = approach(this.autoEng, target, (target > this.autoEng ? 3 : 14) * h);
      this.engagement = Math.min(this.autoEng, eShift);
    }
    this.thrApplied = thr;
  }
  private revMatch = -1;

  private autoShiftLogic(thr: number): void {
    const nG = this.spec.gearRatios.length;
    const wm = this.drivenOmegaMean();
    const v = this.forwardSpeed();
    if (this.gear < 1) return;
    if (this.time - this.lastAutoShift < 0.9) return;
    const red = this.spec.redlineRpm;
    const up = 1750 + (red - 350 - 1750) * Math.pow(clamp(thr * 1.1, 0, 1), 1.3);
    const down = 1100 + 1500 * clamp(thr, 0, 1);
    if (v < 1 && this.gear !== 1 && thr < 0.5) {
      this.startAutoShift(1);
      return;
    }
    if (this.gear < nG && this.rpmIn(this.gear, wm) > up && v > 2) {
      this.startAutoShift(this.gear + 1);
      return;
    }
    // kick-down: lowest gear that stays under ~redline-700
    if (thr > 0.92) {
      let g = this.gear;
      while (g > 1 && this.rpmIn(g - 1, wm) < red - 700) g--;
      if (g < this.gear) {
        this.startAutoShift(g);
        return;
      }
    }
    if (this.gear > 1 && this.rpmIn(this.gear, wm) < down && this.rpmIn(this.gear - 1, wm) < up - 700) this.startAutoShift(this.gear - 1);
  }

  // ── steering ──

  private updateSteering(h: number): void {
    const inp = this.inp, t = this.tuning, sp = this.spec;
    const v = Math.abs(this.forwardSpeed());
    // speed/grip-sensitive steering range: kinematic angle for steerAssistGrip·μ·g plus a
    // front slip angle just below the tyre's peak (full lock at parking speed)
    const muF = 0.5 * (this.mu[0] + this.mu[1]) || 1;
    const aLat = t.steerAssistGrip * muF * G;
    const lim = clamp(((aLat * sp.wheelbase) / (v * v + EPS) + t.steerAssistSlip) / sp.maxSteer, 0.08, 1);
    this.extra.steerLimit = this.assist ? lim : 1;
    const dev: SteerDevice = inp.steerAnalog ? (this.steerDevice === 'keyboard' ? 'stick' : this.steerDevice) : 'keyboard';
    this.extra.steerPath = dev;
    if (dev === 'wheel' || (dev === 'stick' && !this.assist)) {
      this.steerN += (inp.steer - this.steerN) * Math.min(1, h / 0.03);
    } else if (dev === 'stick') {
      // thumb stick / touch joystick: deflection maps onto [0 … sensible angle at this speed
      // and surface], small centre dead-zone, smoothing that grows with speed
      const a = Math.abs(inp.steer);
      const x = a < t.stickDeadZone ? 0 : (a - t.stickDeadZone) / (1 - t.stickDeadZone);
      const target = Math.sign(inp.steer) * x * lim;
      const tau = t.stickSmoothing * (0.4 + 0.6 * clamp(v / 20, 0, 1));
      this.steerN += (target - this.steerN) * Math.min(1, h / tau);
    } else {
      let target = inp.steer;
      let rate = t.steerRateLow;
      if (this.assist) {
        target *= lim;
        rate = t.steerRateLow + (t.steerRateHigh - t.steerRateLow) * clamp(v / 20, 0, 1);
      }
      const returning = target === 0 || target * this.steerN < 0 || Math.abs(target) < Math.abs(this.steerN);
      if (returning) rate = Math.max(rate, t.steerReturnRate * (this.assist ? 1 - 0.4 * clamp(v / 30, 0, 1) : 1));
      this.steerN = approach(this.steerN, target, rate * h);
    }
    this.steerN = clamp(this.steerN, -1, 1);
    // Ackermann: maxSteer is the bicycle (axle centre) angle
    const d = this.steerN * sp.maxSteer;
    if (Math.abs(d) < 1e-5) {
      this.wSteer[0] = this.wSteer[1] = 0;
    } else {
      const R = sp.wheelbase / Math.tan(Math.abs(d));
      const inner = Math.atan(sp.wheelbase / (R - sp.track / 2));
      const outer = Math.atan(sp.wheelbase / (R + sp.track / 2));
      const sgn = d > 0 ? 1 : -1;
      // right turn (d > 0): FR (1) is the inner wheel
      // full Ackermann at parking speed (exact turning circle), towards parallel steer at
      // speed so the unloaded inner tyre is not dragged beyond its peak slip angle
      const p = 1 - (1 - t.ackermannAtSpeed) * smoothstep(3, 12, v);
      const ad = Math.abs(d);
      const ia = ad + p * (inner - ad), oa = ad + p * (outer - ad);
      this.wSteer[0] = sgn * (d > 0 ? oa : ia);
      this.wSteer[1] = sgn * (d > 0 ? ia : oa);
    }
    this.wSteer[2] = this.wSteer[3] = 0;
  }

  // ── suspension ──

  /**
   * Suspension: spring ∥ (digressive) damper in series with a tyre spring, with a
   * massless node between them. The node (suspension compression x) is solved
   * implicitly each step, so the stiff tyre and the damper never go unstable and
   * sharp bumps are filtered the way a real tyre does. Returns false if the
   * ground is not available under a wheel.
   */
  private suspension(h: number): boolean {
    const t = this.tuning, sp = this.spec, hit = this.hit;
    const r = sp.wheelRadius;
    const dX = -this.ux, dY = -this.uy, dZ = -this.uz; // suspension axis (down)
    const T = this.travel;
    const kt = t.tyreStiffness;
    const xPrev = this.xPrevTmp;
    // pass 1: ground geometry under each wheel
    let minExcess = 1e9;
    for (let i = 0; i < 4; i++) {
      xPrev[i] = this.comp[i];
      const lx = this.mountX[i], lz = this.mountZ[i], ly = this.yTop;
      const mx = this.px + this.rx * lx + this.ux * ly + this.bx * lz;
      const my = this.py + this.ry * lx + this.uy * ly + this.by * lz;
      const mz = this.pz + this.rz * lx + this.uz * ly + this.bz * lz;
      this.mX[i] = mx; this.mY[i] = my; this.mZ[i] = mz;
      const s0 = this.susS[i];
      const qx = mx + dX * s0, qz = mz + dZ * s0;
      // Only surfaces up to `stepReach` above the ground this wheel was on (or above the
      // tyre's bottom after teleport / when unknown) are admitted: a wheel cannot climb a
      // pavement deck, a parallel elevated ribbon or a tunnel-mouth step, it keeps
      // following its own surface instead of being launched onto it.
      const gKnown = this.gValid[i] === 1;
      const base = gKnown ? this.gY[i] : this.wheelYHint[i] - r;
      // ground contract: sample() returns the highest surface at most 0.6 m above yHint
      // (else the lowest within yHint + 1.5) → this hint admits surfaces up to
      // base + ribbonReach; anything returned higher than base + stepReach is a wall
      const yHint = base + t.ribbonReach - 0.6;
      if (!this.ground.sample(qx, qz, hit, yHint)) return false;
      let rejected = false;
      if (gKnown && hit.height > base + t.stepReach) {
        // a terrain wall / step taller than the reach: keep rolling on the old level;
        // the chassis (corner contacts / colliders) takes the hit, not the suspension
        rejected = true;
        hit.height = base;
        hit.nx = this.nX[i]; hit.ny = this.nY[i]; hit.nz = this.nZ[i];
      }
      this.rejectCount += rejected ? 1 : 0;
      this.gY[i] = hit.height;
      this.gValid[i] = 1;
      const envTop = hit.height + t.stepReach;
      let nx = hit.nx, ny = hit.ny, nz = hit.nz;
      // vertical speed a smooth slope imposes on the wheel (allowed on top of the rise cap)
      // (only for real slopes: a sampled normal steeper than ~37° is a step face)
      const planeRate = ny > 0.8 ? Math.max(0, -(nx * this.vX + nz * this.vZ) / ny) : 0;
      const cnx = nx, cny = ny, cnz = nz;
      const dn = dX * nx + dY * ny + dZ * nz;
      const dist = (mx - qx) * nx + (my - hit.height) * ny + (mz - qz) * nz;
      // effective radius includes the static tyre deflection so the spec ride height holds
      const rr = r + this.tyreStatic[i];
      let sGeom = dn < -0.25 ? (dist - rr) / -dn : 1e9;
      this.surf[i] = hit.surface;
      // Tyre envelope: a real wheel rolls *over* a step instead of seeing it as an
      // instant jump. Sample ahead/behind along the wheel heading and keep the
      // highest position a disc of radius rr resting on those points would take.
      // On planar ground the centre-plane solution above is exact and always wins.
      if (-dY > 0.5) {
        const a = this.wSteer[i], ca = Math.cos(a), sa = Math.sin(a);
        let fx = sa * this.rx - ca * this.bx, fz = sa * this.rz - ca * this.bz;
        const fl = Math.hypot(fx, fz);
        if (fl > 0.3) {
          fx /= fl; fz /= fl;
          const offs = Vehicle.ENVELOPE;
          for (let k = 0; k < offs.length; k++) {
            const d = offs[k] * rr;
            if (!this.ground.sample(qx + fx * d, qz + fz * d, hit, yHint) || hit.height > envTop) continue;
            const lift = Math.sqrt(rr * rr - d * d);
            const sk = (my - hit.height - lift) / -dY;
            if (sk < sGeom - 1e-4) {
              sGeom = sk;
              nx = (-d * fx) / rr; ny = lift / rr; nz = (-d * fz) / rr;
              this.surf[i] = hit.surface;
            }
          }
        }
      }
      const excess = -sGeom; // how far the rigid wheel would be pushed beyond the bump stop
      if (excess < minExcess) minExcess = excess;
      // Tyre compliance / enveloping: the height the ground forces the wheel centre to
      // may rise at most `envelopeSlope` × horizontal speed (a kerb face becomes a short
      // ramp the tyre squashes over instead of an instant jump). Falling is not limited.
      if (sGeom < 1e8 && -dY > 0.5) {
        let yReq = my + dY * sGeom;
        if (this.yReqValid[i]) {
          const vh = Math.hypot(this.vX, this.vZ);
          const lim = this.yReqPrev[i] + (planeRate + Math.min(t.envelopeSlope * vh + 0.4, t.maxWheelRise)) * h;
          if (yReq > lim) {
            // the tyre is swallowing a step: push mostly upwards (the plane under the
            // wheel), not back along the step face — that bounced cars off kerbs
            yReq = lim;
            sGeom = (my - yReq) / -dY;
            nx = cnx; ny = cny; nz = cnz;
          }
        }
        this.yReqPrev[i] = yReq;
        this.yReqValid[i] = 1;
      } else this.yReqValid[i] = 0;
      this.nX[i] = nx; this.nY[i] = ny; this.nZ[i] = nz;
      this.sGeo[i] = sGeom;
    }
    // Pending placement (teleported before ground data existed) or the ground
    // moved up under the car (terrain refinement): re-seat instead of exploding.
    if (this.placePending) {
      this.placePending = false;
      const hd = Math.atan2(-this.bx, this.bz);
      this.teleport(this.px, this.pz, hd);
      this.readBody();
      return this.suspension(h);
    }
    // Terrain refinement / late streaming while (nearly) stopped: the ground under all
    // four wheels jumped up out of reach → lift the car onto it. Never at speed: there a
    // step is a real obstacle, handled by the suspension or the chassis.
    const slow = this.vX * this.vX + this.vY * this.vY + this.vZ * this.vZ < 2.25;
    if (slow && this.rejectCount === 4) {
      for (let i = 0; i < 4; i++) this.gValid[i] = 0;
      this.rejectCount = 0;
      this.readBody();
      return this.suspension(h);
    }
    this.rejectCount = 0;
    if (slow && minExcess > 0.3 && this.uy > 0.5) {
      const R = this.rT;
      R.x = this.px; R.y = this.py + minExcess + 0.01; R.z = this.pz;
      this.body.setTranslation(R, true);
      for (let i = 0; i < 4; i++) this.yReqValid[i] = 0;
      const v = this.body.linvel(this.rv as RAPIER.Vector);
      if (v.y < 0) {
        R.x = v.x; R.y = 0; R.z = v.z;
        this.body.setLinvel(R, true);
      }
      this.readBody();
      return this.suspension(h);
    }
    // pass 2: implicit suspension node + tyre spring, forces on the chassis
    for (let i = 0; i < 4; i++) {
      const front = i < 2;
      const sGeom = this.sGeo[i];
      const xGeom = T - sGeom; // suspension compression if the tyre were rigid
      const ks = front ? t.springFront : t.springRear;
      const f0 = front ? t.springPreloadFront : t.springPreloadRear;
      const ka = front ? t.arbFront : t.arbRear;
      const xo = xPrev[i ^ 1];
      const x = xPrev[i];
      // progressive bump stop, linearised about the previous compression; it is
      // dissipative (much weaker while extending) so it never throws the car back up
      let fbs = 0, kbs = 0;
      const z0 = T - t.bumpStopZone;
      if (x > z0) {
        const p = x - z0;
        const hyst = this.compRate[i] < 0 ? t.bumpStopRebound : 1;
        fbs = t.bumpStopRate * p * p * hyst;
        kbs = 2 * t.bumpStopRate * p * hyst;
      }
      // digressive damper: full rate below the knee, ~35 % slope above
      const vr = Math.abs(this.compRate[i]);
      const dg = vr > t.damperKnee ? (t.damperKnee + t.damperDigressive * (vr - t.damperKnee)) / vr : 1;
      const dgr = vr > t.damperKnee ? (t.damperKnee + t.damperDigressiveRebound * (vr - t.damperKnee)) / vr : 1;
      const cb = (front ? t.damperBumpFront : t.damperBumpRear) * dg;
      const cr = (front ? t.damperReboundFront : t.damperReboundRear) * dgr;
      // tyre = spring kt ∥ damper ct, in series with the suspension (massless node)
      const ct = t.tyreDamping / h;
      const dxg = this.xGeoValid[i] ? xGeom - this.xGeoPrev[i] : 0;
      let xNew = 0, N = 0;
      for (let pass = 0; pass < 2; pass++) {
        const c = pass === 0 ? cb : cr;
        const ch = c / h;
        const num = ch * x + ka * xo - fbs + kbs * x - f0;
        const den = ch + ks + ka + kbs;
        xNew = (num + kt * xGeom + ct * (dxg + x)) / (den + kt + ct);
        N = kt * (xGeom - xNew) + ct * (dxg - (xNew - x));
        if (N <= 0 || xNew >= xGeom + 0.02) {
          N = 0;
          xNew = num / den;
        }
        if (pass === 0 ? xNew >= x : xNew < x) break;
      }
      if (xNew < 0) xNew = 0;
      if (xNew > T + 0.04) xNew = T + 0.04;
      this.xGeoPrev[i] = xGeom;
      this.xGeoValid[i] = sGeom < 1e8 ? 1 : 0;
      this.compRate[i] = (xNew - x) / h;
      this.comp[i] = xNew;
      this.susS[i] = T - xNew;
      // the strut carries N along its axis; the ground pushes along the contact normal
      const dnI = -(dX * this.nX[i] + dY * this.nY[i] + dZ * this.nZ[i]);
      N = N / Math.max(dnI, 0.4);
      if (N > t.maxWheelLoad) N = t.maxWheelLoad;
      this.load[i] = N;
      this.contact[i] = N > 0;
      const mx = this.mX[i], my = this.mY[i], mz = this.mZ[i];
      if (this.contact[i]) {
        const sprops = surfaceProps(this.surf[i] as Surface);
        this.mu[i] = sprops.mu;
        this.rollC[i] = sprops.rolling;
        this.surfDrag[i] = sprops.drag;
        // contact point on the ground plane under the (rigid-tyre) wheel centre
        const rr = r + this.tyreStatic[i];
        this.cpx[i] = mx + dX * sGeom - this.nX[i] * rr;
        this.cpy[i] = my + dY * sGeom - this.nY[i] * rr;
        this.cpz[i] = mz + dZ * sGeom - this.nZ[i] * rr;
        const j = N * h;
        this.impulse(this.nX[i] * j, this.nY[i] * j, this.nZ[i] * j, this.cpx[i], this.cpy[i], this.cpz[i]);
      }
      // wheel centre height for the next sample's yHint
      this.wheelYHint[i] = my + dY * this.susS[i];
    }
    return true;
  }
  private readonly mX = new Float64Array(4);
  private readonly mY = new Float64Array(4);
  private readonly mZ = new Float64Array(4);
  private readonly sGeo = new Float64Array(4);
  private readonly xGeoPrev = new Float64Array(4);
  private readonly xGeoValid = new Uint8Array(4);
  private readonly yReqPrev = new Float64Array(4);
  private readonly yReqValid = new Uint8Array(4);
  /** ground height the wheel was on last step (for the step-reach filter) */
  private readonly gY = new Float64Array(4);
  private readonly gValid = new Uint8Array(4);
  private rejectCount = 0;
  private readonly cornerWall = new Uint8Array(12);
  private anyWall = false;
  /** envelope sample offsets along the wheel heading, in units of the rolling radius */
  static readonly ENVELOPE = [-0.82, -0.45, 0.45, 0.82];
  private placePending = false;
  private readonly xPrevTmp = new Float64Array(4);
  private readonly tyreStatic = new Float64Array(4);

  // ── tyres + drivetrain ──

  /** saturation scale for the linear demand (Fxl, Fyl) */
  private satScale(i: number, fxl: number, fyl: number, uMag: number, vRef: number): number {
    const L = Math.hypot(fxl, fyl);
    if (L < 1e-6) return 1;
    const t = this.tuning;
    const muN = this.muEff(i) * this.load[i];
    if (muN < 1e-6) return 0;
    const th = L / (3 * muN);
    const gg = th < 1 ? 3 * th - 3 * th * th + th * th * th : 1;
    const sr = uMag / Math.max(vRef, 2);
    const sf = 1 - (1 - t.slideRatio) * smoothstep(0.15, 0.7, sr);
    return (muN * gg * sf) / L;
  }

  /** longitudinal force the tyre can still take on top of its current lateral force */
  private longGrip(i: number): number {
    if (!this.contact[i]) return 0;
    const m = this.muEff(i) * this.load[i];
    const fy = this.fy[i];
    return Math.sqrt(Math.max(m * m * 0.04, m * m - fy * fy));
  }

  private muEff(i: number): number {
    const fz0 = (this.spec.mass * G) / 4;
    return this.mu[i] * clamp(1 - this.tuning.loadSensitivity * (this.load[i] / fz0 - 1), 0.6, 1.15);
  }

  private tyresAndDrivetrain(h: number): void {
    const t = this.tuning, sp = this.spec, r = sp.wheelRadius;
    const mCorner = sp.mass / 4;
    const Gr = this.ratio(this.gear);
    let absActive = false;

    // contact frames and velocities
    for (let i = 0; i < 4; i++) {
      this.Iw[i] = t.wheelInertia + (this.driven[i] && Gr !== 0 ? (t.gearboxInertia * Gr * Gr) / this.nDriven : 0);
      if (!this.contact[i]) {
        this.defX[i] *= 0.5;
        this.defY[i] *= 0.5;
        this.kx[i] = this.ky[i] = 0;
        this.scale[i] = 0;
        continue;
      }
      const a = this.wSteer[i];
      const ca = Math.cos(a), sa = Math.sin(a);
      // wheel heading = sin(a)*right + cos(a)*forward, forward = -back
      let fX = sa * this.rx - ca * this.bx, fY = sa * this.ry - ca * this.by, fZ = sa * this.rz - ca * this.bz;
      const nx = this.nX[i], ny = this.nY[i], nz = this.nZ[i];
      const fn = fX * nx + fY * ny + fZ * nz;
      fX -= fn * nx; fY -= fn * ny; fZ -= fn * nz;
      const fl = Math.hypot(fX, fY, fZ) || 1;
      fX /= fl; fY /= fl; fZ /= fl;
      this.tX[i] = fX; this.tY[i] = fY; this.tZ[i] = fZ;
      // lateral = t × n (points right)
      this.sX[i] = fY * nz - fZ * ny; this.sY[i] = fZ * nx - fX * nz; this.sZ[i] = fX * ny - fY * nx;
      const rxp = this.cpx[i] - this.cx, ryp = this.cpy[i] - this.cy, rzp = this.cpz[i] - this.cz;
      const vpx = this.vX + this.wY * rzp - this.wZ * ryp;
      const vpy = this.vY + this.wZ * rxp - this.wX * rzp;
      const vpz = this.vZ + this.wX * ryp - this.wY * rxp;
      const vx = vpx * fX + vpy * fY + vpz * fZ;
      const vy = vpx * this.sX[i] + vpy * this.sY[i] + vpz * this.sZ[i];
      this.vxC[i] = vx; this.vyC[i] = vy;
      const vm = Math.hypot(vx, vy);
      this.vMag[i] = vm;
      const N = this.load[i];
      const kx = (t.longStiffness * N) / t.relaxLong;
      const ky = (t.latStiffness * N) / t.relaxLat;
      this.kx[i] = kx; this.ky[i] = ky;
      const fade = Math.max(0, 1 - vm / t.lowSpeedFade);
      this.cdx[i] = 2 * t.lowSpeedDamping * Math.sqrt(kx * mCorner) * fade;
      this.cdy[i] = 2 * t.lowSpeedDamping * Math.sqrt(ky * mCorner) * fade;
      const relV = Math.abs(vx);
      this.denX[i] = 1 + (h * relV) / t.relaxLong;
      this.denY[i] = 1 + (h * relV) / t.relaxLat;
    }

    this.stabilityControl(h);
    // brakes (+ ABS), rolling resistance: friction capacities (Nm)
    const brk = this.autoHold ? Math.max(this.brkApplied, 0.35) : this.brkApplied;
    for (let i = 0; i < 4; i++) {
      const front = i < 2;
      let tb = brk * (front ? t.brakeTorqueFront : t.brakeTorqueRear) * (front ? 1 : this.escRearRelease) + this.escBrake[i];
      if (t.absEnabled && tb > 0 && this.contact[i] && Math.abs(this.vxC[i]) > 1.5) {
        const vx = this.vxC[i];
        const kap = (this.omega[i] * r - vx) / Math.abs(vx);
        if (kap * Math.sign(vx) < -0.12) this.absScale[i] = Math.max(0.25, this.absScale[i] - 7 * h);
        else this.absScale[i] = Math.min(1, this.absScale[i] + 2.5 * h);
        // combined slip: only brake as hard as the tyre can while keeping its cornering force
        const lim = 1.02 * this.longGrip(i) * r * this.absScale[i];
        if (tb > lim) {
          tb = lim;
          absActive = true;
        }
      } else this.absScale[i] = 1;
      if (!front) tb += this.hbApplied * t.handbrakeTorque;
      this.brakeT[i] = tb;
      const roll = this.contact[i] ? this.rollC[i] * this.load[i] * r : 0;
      this.capB[i] = (tb + roll + 2) * h; // +2 Nm bearing drag
    }
    this.extra.absActive = absActive;

    // engine torque
    const idle = sp.idleRpm * RPM_TO_RAD;
    const rpm = this.omegaE * RAD_TO_RPM;
    const drag = t.engineDragA + t.engineDragB * Math.max(rpm, 0);
    let comb = 0;
    let thEff = 0;
    if (this.running) {
      const err = sp.idleRpm - rpm;
      const ff = (t.engineDragA + t.engineDragB * sp.idleRpm) / (this.curve.at(sp.idleRpm) + t.engineDragA + t.engineDragB * sp.idleRpm);
      this.idleInteg = clamp(this.idleInteg + t.idleKi * err * h, -0.1, t.idleMaxThrottle);
      const thIdle = clamp(ff + t.idleKp * err + this.idleInteg, 0, t.idleMaxThrottle);
      // progressive drive-by-wire pedal map (15 % pedal ≈ 28 % torque)
      const pd = this.thrApplied;
      let thr = (1 - (1 - pd) * (1 - pd)) * this.escThr;
      // traction control: trim driver throttle while a driven wheel spins up
      if (t.tractionControl) {
        let kap = 0;
        for (let i = 0; i < 4; i++) {
          if (!this.driven[i] || !this.contact[i]) continue;
          const k = (Math.sign(Gr || 1) * (this.omega[i] * r) - Math.abs(this.vxC[i])) / Math.max(Math.abs(this.vxC[i]), 3);
          if (k > kap) kap = k;
        }
        this.tcs = kap > 0.12 ? Math.max(0.4, this.tcs - 3 * h) : Math.min(1, this.tcs + 2 * h);
        thr *= this.tcs;
      }
      if (this.revMatch >= 0) {
        const target = clamp(this.revMatch, idle, t.revLimitRpm * RPM_TO_RAD * 0.97);
        thr = clamp((target - this.omegaE) * 0.03, 0, 1);
      }
      thEff = Math.max(thr, thIdle);
      if (rpm > t.revLimitRpm) this.revCut = true;
      else if (rpm < t.revLimitRpm - 200) this.revCut = false;
      if (this.revCut) thEff = 0;
      const tm = this.curve.at(rpm);
      comb = thEff * (tm + drag);
      // drivetrain losses while driving through an engaged clutch
      if (Gr !== 0) comb *= 1 - (1 - t.driveEfficiency) * this.engagement;
      // traction control, feed-forward part: never ask the driven tyres for (much) more
      // than they can transmit (engine torque limited like a real ESP/TCS intervention)
      if (t.tractionControl && Gr !== 0 && this.engagement > 0.05 && thr > thIdle) {
        // open differential: every driven wheel gets the same torque → the weakest one limits
        let gmin = 1e9;
        for (let i = 0; i < 4; i++) if (this.driven[i]) gmin = Math.min(gmin, this.longGrip(i));
        const grip = gmin * this.nDriven;
        const maxNet = (t.tcsGripMargin * grip * r) / Math.abs(Gr);
        const idleComb = thIdle * (tm + drag);
        const cap = Math.max(maxNet + drag, idleComb);
        if (comb > cap) comb = cap;
      }
    }
    if (this.crankT > 0) {
      this.crankT -= h;
      if (rpm < 700) comb += t.starterTorque;
      if (rpm > sp.idleRpm * 0.85) this.crankT = 0;
      else if (this.crankT <= 0 && rpm < t.stallRpm) this.stall();
    }
    this.engineT = comb - drag;
    this.engineLoadF += ((this.running ? thEff : 0) - this.engineLoadF) * Math.min(1, h / 0.05);
    const Ie = t.engineInertia;
    const wEStar = this.omegaE + (h * comb) / Ie;
    const capE = (this.running || Math.abs(this.omegaE) > 5 ? drag + (this.running ? 0 : 25) : t.engineBreakaway) * h;
    const capC = Gr !== 0 ? this.engagement * t.clutchMaxTorque * h : 0;

    // two passes: linearise tyre saturation at the current, then at the solved wheel speed
    for (let i = 0; i < 4; i++) this.wNew[i] = this.omega[i];
    let lamC = 0, lamE = 0, wE = wEStar;
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < 4; i++) {
        if (!this.contact[i] || this.load[i] <= 0) {
          this.Ip[i] = this.Iw[i];
          this.wStar[i] = this.omega[i];
          continue;
        }
        const kx = this.kx[i], ky = this.ky[i], dnx = this.denX[i], dny = this.denY[i];
        const vx = this.vxC[i], vy = this.vyC[i];
        // linearised longitudinal force Fx(ω) = A + B ω
        const A0 = (-kx * (this.defX[i] + vx * h)) / dnx - this.cdx[i] * vx;
        const B0 = ((kx * h) / dnx + this.cdx[i]) * r;
        const fxl = A0 + B0 * this.wNew[i];
        const uy = vy;
        const dyn = (this.defY[i] + uy * h) / dny;
        const fyl = -ky * dyn - this.cdy[i] * uy;
        const ux = vx - this.wNew[i] * r;
        const sc = this.satScale(i, fxl, fyl, Math.hypot(ux, uy), this.vMag[i]);
        this.scale[i] = sc;
        const a = sc * A0, b = sc * B0;
        const Ip = this.Iw[i] + h * r * b;
        this.Ip[i] = Ip;
        this.wStar[i] = (this.Iw[i] * this.omega[i] - h * r * a) / Ip;
      }
      // projected Gauss-Seidel on friction couplings
      if (pass === 0) {
        for (let i = 0; i < 4; i++) this.lamB[i] = 0;
        lamC = 0;
        lamE = 0;
      }
      const n = this.nDriven;
      let invC = 1 / Ie;
      for (let i = 0; i < 4; i++) if (this.driven[i]) invC += (Gr * Gr) / (n * n * this.Ip[i]);
      for (let it = 0; it < 10; it++) {
        // wheel speeds from current impulses
        for (let i = 0; i < 4; i++) {
          const drive = this.driven[i] ? (-Gr * lamC) / n : 0;
          this.wNew[i] = this.wStar[i] + (this.lamB[i] + drive) / this.Ip[i];
        }
        wE = wEStar + (lamC + lamE) / Ie;
        // brakes / rolling resistance
        for (let i = 0; i < 4; i++) {
          const old = this.lamB[i];
          const nl = clamp(old - this.wNew[i] * this.Ip[i], -this.capB[i], this.capB[i]);
          this.lamB[i] = nl;
          this.wNew[i] += (nl - old) / this.Ip[i];
        }
        // clutch
        if (capC > 0) {
          let wm = 0;
          for (let i = 0; i < 4; i++) if (this.driven[i]) wm += this.wNew[i];
          wm /= n;
          const vrel = wE - Gr * wm;
          const old = lamC;
          lamC = clamp(old - vrel / invC, -capC, capC);
          const dl = lamC - old;
          wE += dl / Ie;
          for (let i = 0; i < 4; i++) if (this.driven[i]) this.wNew[i] += (-Gr * dl) / n / this.Ip[i];
        }
        // engine friction (and engine can't run backwards against its compression)
        {
          const old = lamE;
          lamE = clamp(old - wE * Ie, -capE, capE);
          wE += (lamE - old) / Ie;
        }
      }
    }
    for (let i = 0; i < 4; i++) {
      const drive = this.driven[i] ? (-Gr * lamC) / this.nDriven : 0;
      this.wNew[i] = this.wStar[i] + (this.lamB[i] + drive) / this.Ip[i];
    }
    wE = wEStar + (lamC + lamE) / Ie;
    this.omegaE = wE;
    if (this.omegaE < 0 && !this.running) this.omegaE = Math.max(this.omegaE, -20);
    // clutch status
    let wm = 0;
    for (let i = 0; i < 4; i++) if (this.driven[i]) wm += this.wNew[i];
    wm /= this.nDriven;
    const slip = (wE - Gr * wm) * RAD_TO_RPM;
    this.extra.clutchSlipRpm = Gr !== 0 ? slip : 0;
    this.lockedClutch = capC > 0 && Math.abs(lamC) < capC * 0.999;
    this.extra.clutchSlipping = capC > 0 && !this.lockedClutch;

    // stall
    if (this.running && this.crankT <= 0 && this.omegaE * RAD_TO_RPM < t.stallRpm) this.stall();

    // final tyre forces at the solved wheel speeds → chassis impulses
    for (let i = 0; i < 4; i++) {
      this.spinPrev[i] = this.spin[i];
      const w = this.wNew[i];
      this.omega[i] = w;
      this.spin[i] += w * h;
      if (!this.contact[i] || this.load[i] <= 0) {
        this.fx[i] = this.fy[i] = 0;
        this.slipR[i] = this.slipA[i] = this.skid[i] = 0;
        continue;
      }
      const kx = this.kx[i], ky = this.ky[i];
      const vx = this.vxC[i], vy = this.vyC[i];
      const ux = vx - w * r, uy = vy;
      let dxn = (this.defX[i] + ux * h) / this.denX[i];
      let dyn = (this.defY[i] + uy * h) / this.denY[i];
      const fxl = -kx * dxn - this.cdx[i] * ux;
      const fyl = -ky * dyn - this.cdy[i] * uy;
      const uMag = Math.hypot(ux, uy);
      const sc = this.satScale(i, fxl, fyl, uMag, this.vMag[i]);
      let Fx = fxl * sc, Fy = fyl * sc;
      // anti-windup: keep the bristle deflection at the sliding limit
      const muN = this.muEff(i) * this.load[i];
      const Lk = Math.hypot(kx * dxn, ky * dyn);
      if (Lk > 3 * muN && Lk > 0) {
        const f = (3 * muN) / Lk;
        dxn *= f;
        dyn *= f;
      }
      this.defX[i] = dxn;
      this.defY[i] = dyn;
      // surface drag (sand / water / grass) as an extra resistance along the velocity
      const sd = this.surfDrag[i];
      if (sd > 0) {
        const fd = sd * (this.load[i] / 1000) * 1000 * clamp(this.vMag[i] / 5, 0, 1) * 0.02;
        if (this.vMag[i] > 0.05) {
          Fx -= (fd * vx) / this.vMag[i];
          Fy -= (fd * vy) / this.vMag[i];
        }
      }
      this.fx[i] = Fx;
      this.fy[i] = Fy;
      const hx = this.nX[i] * t.forceHeight, hy = this.nY[i] * t.forceHeight, hz = this.nZ[i] * t.forceHeight;
      const jx = (Fx * this.tX[i] + Fy * this.sX[i]) * h;
      const jy = (Fx * this.tY[i] + Fy * this.sY[i]) * h;
      const jz = (Fx * this.tZ[i] + Fy * this.sZ[i]) * h;
      this.impulse(jx, jy, jz, this.cpx[i] + hx, this.cpy[i] + hy, this.cpz[i] + hz);
      // telemetry
      const av = Math.max(Math.abs(vx), 1);
      this.slipR[i] = clamp((w * r - vx) / av, -1, 1);
      this.slipA[i] = Math.abs(vx) > 0.3 || Math.abs(vy) > 0.3 ? Math.atan2(vy, Math.abs(vx)) : 0;
      // skid (sound / marks / smoke): how far beyond the tyre's peak slip, gated by slip speed
      const srel = uMag / Math.max(this.vMag[i], 2) / (3 / t.latStiffness);
      this.skid[i] = smoothstep(1.1, 2.6, srel) * smoothstep(0.3, 1.5, uMag) * clamp(this.load[i] / 1500, 0, 1);
    }

    // indicator self-cancel
    if (this.indicators === 'left' || this.indicators === 'right') {
      const s = this.indicators === 'left' ? -this.steerN : this.steerN;
      if (s > 0.35) this.indSteerArmed = true;
      else if (this.indSteerArmed && s < 0.08) {
        this.indicators = 'off';
        this.indSteerArmed = false;
      }
    }
  }

  /**
   * Electronic stability control: compares the yaw rate with the one the driver asks for
   * (bicycle model from steer angle and speed, capped by the surface grip) and the body
   * side-slip; brakes the outer front wheel against oversteer, the inner rear wheel against
   * understeer and trims the throttle. Fades in between 15 and 25 km/h, stays out of the
   * way with the handbrake pulled (handbrake turns) and in reverse.
   */
  private stabilityControl(h: number): void {
    const t = this.tuning, sp = this.spec;
    for (let i = 0; i < 4; i++) this.escBrake[i] = 0;
    this.escThr = Math.min(1, this.escThr + 2 * h);
    this.escRearRelease = 1;
    this.extra.escActive = false;
    if (!t.stabilityControl || this.hbApplied > 0.1) return;
    const vF = this.forwardSpeed();
    const fade = smoothstep(4.2, 7, vF);
    if (fade <= 0) return;
    // yaw rate, + = turning right (clockwise seen from above)
    const r = -(this.wX * this.ux + this.wY * this.uy + this.wZ * this.uz);
    const vLat = this.vX * this.rx + this.vY * this.ry + this.vZ * this.rz;
    const beta = Math.atan2(vLat, Math.max(vF, 1));
    const delta = this.steerN * sp.maxSteer;
    const muF = 0.5 * (this.mu[0] + this.mu[1]) || 1;
    let rDes = (vF * delta) / (sp.wheelbase + t.escUndersteerGradient * vF * vF);
    const rMax = (0.9 * muF * G) / vF;
    rDes = clamp(rDes, -rMax, rMax);
    const sgn = Math.abs(rDes) > 0.02 ? Math.sign(rDes) : Math.sign(r) || 1;
    // oversteer: rotating more than asked (or the tail is out); understeer: less than asked
    const over = (r - rDes) * sgn - t.escYawDeadband - 0.1 * Math.abs(rDes) + 2 * Math.max(0, Math.abs(beta) - t.escSlipDeadband) * (beta * sgn < 0 ? 1 : 0);
    const under = (rDes - r) * sgn - t.escYawDeadband - 0.25 * Math.abs(rDes);
    // wheel indices: right turn (sgn > 0) → outer side is left (0 / 2), inner is right (1 / 3)
    const outerFront = sgn > 0 ? 0 : 1, innerRear = sgn > 0 ? 3 : 2;
    if (over > 0) {
      this.escBrake[outerFront] = Math.min(t.escMaxBrake, t.escGain * over) * fade;
      // give the rear tyres their cornering force back: release rear brake pressure
      this.escRearRelease = 1 - Math.min(0.8, 4 * over) * fade;
      this.escThr = Math.max(0.2, this.escThr - 6 * h);
      this.extra.escActive = true;
    } else if (under > 0 && Math.abs(rDes) > 0.05) {
      this.escBrake[innerRear] = Math.min(0.5 * t.escMaxBrake, 0.5 * t.escGain * under) * fade;
      if (this.thrApplied > 0.2) this.escThr = Math.max(0.5, this.escThr - 3 * h);
      this.extra.escActive = true;
    }
  }

  private stall(): void {
    if (!this.running) return;
    this.running = false;
    this.crankT = 0;
    this.stalledT = 1.5;
    this.extra.stallCount++;
  }

  private applyAero(h: number): void {
    const t = this.tuning;
    const v = Math.hypot(this.vX, this.vY, this.vZ);
    if (v < 0.01) return;
    const k = -0.5 * t.airDensity * t.dragArea * v * h;
    this.impulse(this.vX * k, this.vY * k, this.vZ * k, this.cx, this.cy, this.cz);
  }

  /** penalty contacts between the chassis box corners and the ground (bottoming out, rollover) */
  private chassisGround(h: number): void {
    const sp = this.spec, t = this.tuning, hit = this.hit;
    const hw = sp.width / 2, hh = sp.height / 2, hl = sp.length / 2;
    const upright = this.uy > 0.75;
    let gMax = -1e9;
    for (let i = 0; i < 4; i++) if (this.contact[i] && this.cpy[i] > gMax) gMax = this.cpy[i];
    const mEff = sp.mass / 6;
    let wallNow = false;
    for (let c = 0; c < 12; c++) {
      // 8 box corners + bottom side midpoints / top centre-ish
      let lx: number, ly: number, lz: number;
      if (c < 8) {
        lx = c & 1 ? hw : -hw;
        ly = c & 2 ? hh : -hh + 0.03;
        lz = c & 4 ? hl : -hl;
        lx *= 0.95; lz *= 0.95;
      } else if (c < 10) {
        lx = c === 8 ? -hw : hw; ly = -hh + 0.03; lz = 0;
      } else {
        lx = c === 10 ? -hw : hw; ly = hh; lz = 0;
      }
      if (upright && ly > 0) continue;
      const wx = this.px + this.rx * lx + this.ux * ly + this.bx * lz;
      const wy = this.py + this.ry * lx + this.uy * ly + this.by * lz;
      const wz = this.pz + this.rz * lx + this.uz * ly + this.bz * lz;
      if (upright && gMax > -1e8 && wy > gMax + 0.35) continue;
      // admit only surfaces below the corner: with hint = corner − 1.5 the sampler returns the
      // highest surface ≤ corner − 0.9, else the lowest one up to the corner itself; decks
      // above are ignored (terrain is always returned and still detected as a wall)
      if (!this.ground.sample(wx, wz, hit, wy - 1.5)) continue;
      const depth = hit.height - wy;
      if (depth <= 0) {
        this.cornerWall[c] = 0;
        continue;
      }
      const rxp = wx - this.cx, ryp = wy - this.cy, rzp = wz - this.cz;
      const vpx = this.vX + this.wY * rzp - this.wZ * ryp;
      const vpy = this.vY + this.wZ * rxp - this.wX * rzp;
      const vpz = this.vZ + this.wX * ryp - this.wY * rxp;
      let wall = (this.cornerWall[c] === 1 || (this.anyWall && depth > 0.2)) && upright;
      if (!wall && depth > t.wallDepth && upright) {
        // wall or ramp? look at how fast the ground rises towards the corner from inside the car
        const hc = hit.height;
        let dx = this.px - wx, dz = this.pz - wz;
        const dl = Math.hypot(dx, dz) || 1;
        dx /= dl; dz /= dl;
        if (this.ground.sample(wx + dx * 0.35, wz + dz * 0.35, hit, wy - 1.5)) wall = hc - hit.height > 0.2;
        hit.height = hc;
        if (!wall) this.ground.sample(wx, wz, hit, wy - 1.5);
      }
      this.cornerWall[c] = wall ? 1 : 0;
      if (wall) wallNow = true;
      if (wall) {
        // Running into a step / terrain wall much taller than the corner's clearance: it is
        // a wall, not a floor. Stop the corner's horizontal motion (plastic impact); never
        // push the car upwards (that is what used to launch it).
        const vh = Math.hypot(vpx, vpz);
        if (vh > 1e-3) {
          const j = mEff * vh;
          // applied at the height of the centre of mass: no pitch-over kick
          this.impulse((-vpx / vh) * j, 0, (-vpz / vh) * j, wx, this.cy, wz);
        }
        continue;
      }
      const nx = hit.nx, ny = hit.ny, nz = hit.nz;
      const vn = vpx * nx + vpy * ny + vpz * nz;
      const d = Math.min(depth * ny, 0.5);
      let fn = t.groundPenaltyK * d - t.groundPenaltyC * Math.min(vn, 0) - 0.3 * t.groundPenaltyC * Math.max(vn, 0);
      if (fn <= 0) continue;
      const jn = fn * h;
      let jx = nx * jn, jy = ny * jn, jz = nz * jn;
      const tvx = vpx - vn * nx, tvy = vpy - vn * ny, tvz = vpz - vn * nz;
      const tv = Math.hypot(tvx, tvy, tvz);
      if (tv > 1e-4) {
        const jt = Math.min(t.groundFriction * jn, mEff * tv);
        jx -= (tvx / tv) * jt; jy -= (tvy / tv) * jt; jz -= (tvz / tv) * jt;
      }
      this.impulse(jx, jy, jz, wx, wy, wz);
    }
    this.anyWall = wallNow;
  }

  private timers(h: number): void {
    if (this.stalledT > 0) this.stalledT -= h;
    if (this.refusedT > 0) this.refusedT -= h;
    if (this.startRefusedT > 0) this.startRefusedT -= h;
    if (this.indicators !== 'off') this.blinkT += h;
  }
}
