/**
 * The aircraft: flight model, visuals, pilot input and camera.
 *
 *   const plane = new Aircraft(ctx, TURBOPROP);   // spec optional, default = the starter (AIRCRAFT[0])
 *   plane.placeOnGround(x, z, heading);           // parked, engines off, parking brake set
 *   plane.setPiloted(true);                       // reads its own devices, owns ctx.camera, shows touch controls
 *   each frame: plane.update(dt);                 // physics (fixed 120 Hz), visuals, input, camera, sound
 *
 * See model.ts (physics / assists / autopilot), controls.ts (devices), camera.ts, visual.ts, sound.ts.
 */
import * as THREE from 'three';
import type { GroundHit, GroundSampler } from '../core/types';
import { makeGroundHit } from '../core/types';
import type { FlightTelemetry } from './types';
import { AIRCRAFT, type AircraftSpec } from './specs';
import { FlightModel, type Assists, type AutopilotTarget } from './model';
import { PilotInput, type PilotInputSource, type PilotInputState } from './controls';
import { FlightCamera, type FlightCameraMode } from './camera';
import { AircraftVisual } from './visual';
import { FlightSound } from './sound';

export * from './types';
export * from './airports';
export { AIRCRAFT, PISTON_TWIN, TURBOPROP, BUSINESS_JET, aircraftById, stallSpeedOf } from './specs';
export type { AircraftSpec, EngineKind } from './specs';
export { buildAircraftVisual } from './visual';
export { FlightModel, airDensity } from './model';
export type { Assists, AutopilotTarget, PilotControls, CrashCause } from './model';
export type { PilotInputSource, PilotInputState } from './controls';
export type { FlightCameraMode } from './camera';

export interface AircraftContext {
  scene: THREE.Scene;
  ground: GroundSampler;
  /** the game camera: the aircraft steers it while piloted */
  camera: THREE.PerspectiveCamera;
  /** element the pilot's touch controls may be added to */
  overlay: HTMLElement;
}

const _v = new THREE.Vector3();
const _hit: GroundHit = makeGroundHit();

export class Aircraft {
  readonly spec: AircraftSpec;
  /** the simulation (state, assists, autopilot, crash info) */
  readonly model: FlightModel;
  readonly telemetry: FlightTelemetry;
  /** the visible aircraft (already added to the scene by the constructor) */
  readonly group: THREE.Group;
  readonly visual: AircraftVisual;
  /** pilot input as last read (smoothed); see setInputSource for injecting input */
  readonly inputState: PilotInputState;
  /** the game should not also act on C / gamepad Y while flying, or set this false and call cycleCamera() itself */
  handleCameraKey = true;
  /** called when the pilot presses the touch EXIT button (the button is shown only when this is set) */
  set onExit(fn: (() => void) | null) {
    this.exitFn = fn;
    this.input.setExitButton(fn !== null);
  }
  get onExit(): (() => void) | null {
    return this.exitFn;
  }

  private readonly ctx: AircraftContext;
  private readonly input: PilotInput;
  private readonly cam: FlightCamera;
  private readonly sound: FlightSound;
  private isPiloted = false;
  private exitFn: (() => void) | null = null;
  private visState = { gear: 1, flaps: 0, elevator: 0, aileron: 0, rudder: 0, steer: 0, rpm: 0, comp: [0, 0, 0], spin: [0, 0, 0], lights: false };
  private lastGear = 1;
  private lastFlaps = 0;
  private disposed = false;

  constructor(ctx: AircraftContext, spec: AircraftSpec = AIRCRAFT[0]) {
    this.ctx = ctx;
    this.spec = spec;
    this.model = new FlightModel(spec, ctx.ground);
    this.telemetry = this.model.telemetry;
    this.visual = new AircraftVisual(spec);
    this.group = this.visual.group;
    ctx.scene.add(this.group);
    this.input = new PilotInput(ctx.overlay ?? null);
    this.inputState = this.input.state;
    this.cam = new FlightCamera(ctx.camera, ctx.ground, spec.span, this.visual.eye);
    this.sound = new FlightSound(spec);
    this.model.fillTelemetry();
    this.syncVisual(0);
  }

  /** instrument reference speeds, m/s (1-g stall clean at sea level, rotate, protected maximum) */
  get stallSpeed(): number {
    return this.model.stallSpeed;
  }
  get rotateSpeed(): number {
    return this.spec.rotateSpeed;
  }
  get maxSpeed(): number {
    return this.spec.maxSpeed;
  }
  get cruiseSpeed(): number {
    return this.spec.cruiseSpeed;
  }
  /** each can be switched off; all on by default */
  get assists(): Assists {
    return this.model.assists;
  }
  get autopilot(): AutopilotTarget | null {
    return this.model.autopilot;
  }
  get cameraMode(): FlightCameraMode {
    return this.cam.mode;
  }

  /** Park on the ground at (x,z), nose towards `heading` (compass radians); `y` = level to stand on. Engines off, brakes set. */
  placeOnGround(x: number, z: number, heading: number, y?: number): void {
    this.model.placeOnGround(x, z, heading, y);
    this.cam.snap();
    this.syncVisual(0);
  }
  /** Put the aircraft in the air, trimmed for level flight at `airspeed` (after a world re-centre, or on an approach).
   *  Below ~1.7 × stall speed it comes in approach configuration (gear down, flaps 2) unless `opts` says otherwise. */
  placeInAir(x: number, y: number, z: number, heading: number, airspeed: number, opts?: { gearDown?: boolean; flaps?: number }): void {
    this.model.placeInAir(x, y, z, heading, airspeed, opts);
    this.cam.snap();
    this.syncVisual(0);
  }
  /** Shift the aircraft by (dx, dy, dz) without touching its motion (world re-centring). */
  translate(dx: number, dy: number, dz: number): void {
    _v.set(dx, dy, dz);
    this.model.pos.add(_v);
    this.model.prevPos.add(_v);
    this.model.fillTelemetry();
    this.syncVisual(0);
    this.ctx.camera.position.add(_v);
    this.cam.snap();
  }

  /** The pilot takes / leaves the controls: when piloted the aircraft reads its own input devices and owns the camera. */
  setPiloted(on: boolean): void {
    if (on === this.isPiloted) return;
    this.isPiloted = on;
    this.input.setEnabled(on);
    this.visual.cockpit.visible = on && this.cam.mode === 'cockpit';
    if (on) {
      this.model.wake();
      this.cam.snap();
      this.sound.ensure();
      // a friendly start: engines come on when the pilot boards
      if (!this.model.engineOn && !this.model.crashed) this.model.setEngines(true);
    } else {
      this.model.controls.pitch = this.model.controls.roll = this.model.controls.yaw = this.model.controls.brake = 0;
    }
  }
  get piloted(): boolean {
    return this.isPiloted;
  }

  setAutopilot(t: AutopilotTarget | null): void {
    this.model.setAutopilot(t);
  }
  /** autopilot "hold": keep the current heading, altitude (or level off) and speed */
  holdCurrent(): void {
    const t = this.telemetry;
    this.model.setAutopilot({ heading: t.heading, altitude: t.altitude + t.verticalSpeed * 3, speed: Math.max(t.airspeed, this.stallSpeed * 1.35) });
  }
  setEngines(on: boolean): void {
    this.model.setEngines(on);
  }
  setFlaps(notch: number): void {
    this.model.setFlaps(notch);
  }
  setGear(down: boolean): void {
    this.model.setGear(down);
  }
  setParkingBrake(on: boolean): void {
    this.model.parkingBrake = on;
    this.model.wake();
  }
  setThrottle(v: number): void {
    this.model.controls.throttle = Math.max(0, Math.min(1, v));
  }

  cycleCamera(): FlightCameraMode {
    const m = this.cam.cycle();
    this.visual.cockpit.visible = this.isPiloted && m === 'cockpit';
    return m;
  }
  setCameraMode(m: FlightCameraMode): void {
    this.cam.setMode(m);
    this.visual.cockpit.visible = this.isPiloted && m === 'cockpit';
  }
  /** inject input (tests, scripted demos); null = real devices */
  setInputSource(src: PilotInputSource | null): void {
    this.input.source = src;
  }
  /** touch layout: forced on / off, or 'auto' (touch devices) */
  setTouchControls(mode: boolean | 'auto'): void {
    this.input.setTouch(mode);
  }

  // sound
  setVolume(v: number): void {
    this.sound.setVolume(v);
  }
  setPaused(p: boolean): void {
    this.sound.setPaused(p);
  }
  /** share the game's AudioContext instead of creating one */
  setAudioContext(ctx: AudioContext, destination?: AudioNode): void {
    this.sound.setContext(ctx, destination);
  }

  private onCameraKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    // not while typing (dev console, search boxes)
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.code === 'KeyC' && !e.repeat && this.isPiloted && this.handleCameraKey && !e.ctrlKey && !e.metaKey) this.cycleCamera();
  };
  private listening = false;

  /** Per rendered frame while not paused: physics, visuals, and (when piloted) input + camera. */
  update(dt: number): void {
    if (this.disposed) return;
    dt = Number.isFinite(dt) ? Math.min(Math.max(dt, 0), 0.1) : 0;
    const m = this.model;
    if (this.isPiloted) {
      if (!this.listening && typeof window !== 'undefined') {
        window.addEventListener('keydown', this.onCameraKey);
        this.listening = true;
      }
      this.applyInput(dt);
      m.wake();
    } else if (this.listening) {
      window.removeEventListener('keydown', this.onCameraKey);
      this.listening = false;
    }
    m.update(dt);
    this.syncVisual(dt);
    if (this.isPiloted) {
      this.cam.update(dt, this.group, m.vel, m.wow);
      this.sound.ensure();
    }
    // sound: full while piloted, fading with the camera's distance otherwise
    const dist = this.ctx.camera.position.distanceTo(this.group.position);
    const audible = this.isPiloted || ((m.rpm > 0.01 || m.airspeed > 5) && dist < 400);
    if (audible) {
      this.sound.update({
        rpm: m.rpm,
        power: m.spool,
        airspeed: m.airspeed,
        onGround: m.wow,
        groundSpeed: this.telemetry.groundSpeed,
        stall: m.stallWarn,
        gearMoving: Math.abs(m.gearPos - this.lastGear) > 1e-5,
        flapsMoving: Math.abs(m.flapPos - this.lastFlaps) > 1e-5,
        tyreSlip: m.tyreSlip,
        touchdowns: m.touchdowns,
        touchdownRate: m.lastTouchdownSpeed,
        crashed: m.crashed,
        gain: this.isPiloted ? 1 : Math.min(1, 25 / Math.max(dist, 1)),
        interior: this.isPiloted && this.cam.mode === 'cockpit',
      });
    } else this.sound.silence();
    this.lastGear = m.gearPos;
    this.lastFlaps = m.flapPos;
  }

  private applyInput(dt: number): void {
    const m = this.model;
    const s = this.input.read(dt, {
      throttle: m.controls.throttle,
      flaps: m.flapNotch,
      gearDown: m.gearLever,
      autopilot: m.autopilot !== null,
      parkingBrake: m.parkingBrake,
      engines: m.engineOn,
    });
    const c = m.controls;
    // the autopilot lets go when the pilot makes a clear stick input
    if (m.autopilot && (Math.abs(s.pitch) > 0.5 || Math.abs(s.roll) > 0.5)) m.setAutopilot(null);
    c.pitch = s.pitch;
    c.roll = s.roll;
    // on the ground the roll input also steers the nose wheel (touch has no rudder; handy with A / D as well)
    c.yaw = this.telemetry.onGround && Math.abs(s.yaw) < 0.05 ? s.roll : s.yaw;
    c.brake = s.brake;
    if (!(m.autopilot && m.autopilot.speed !== undefined)) {
      if (!Number.isNaN(s.throttleSet)) c.throttle = s.throttleSet;
      c.throttle = Math.max(0, Math.min(1, c.throttle + s.throttleRate * dt));
    } else if (!Number.isNaN(s.throttleSet) || s.throttleRate !== 0) {
      // touching the throttle hands speed back to the pilot
      const ap = { ...m.autopilot };
      delete ap.speed;
      m.setAutopilot(ap);
      if (!Number.isNaN(s.throttleSet)) c.throttle = s.throttleSet;
    }
    if (s.flapsUp) m.setFlaps(m.flapNotch - 1);
    if (s.flapsDown) m.setFlaps(m.flapNotch + 1);
    if (s.flapsSet >= 0) m.setFlaps(s.flapsSet);
    if (s.gearToggle) m.setGear(!m.gearLever);
    if (s.parkingBrakeToggle) m.parkingBrake = !m.parkingBrake;
    if (s.engineToggle) m.setEngines(!m.engineOn);
    if (s.autopilotToggle) {
      if (m.autopilot) m.setAutopilot(null);
      else this.holdCurrent();
    }
    if (s.cameraCycle) this.cycleCamera();
    if (s.exit && this.exitFn) this.exitFn();
  }

  private syncVisual(dt: number): void {
    const m = this.model;
    const a = m.alphaRender;
    this.group.position.lerpVectors(m.prevPos, m.pos, a);
    this.group.quaternion.slerpQuaternions(m.prevQuat, m.quat, a);
    const v = this.visState;
    v.gear = m.gearPos;
    v.flaps = m.flapPos;
    const k = 1 - Math.exp(-dt * 12);
    v.elevator += (m.elevator - v.elevator) * k;
    v.aileron += (m.aileron - v.aileron) * k;
    v.rudder += (m.rudder - v.rudder) * k;
    v.steer = m.noseSteer;
    v.rpm = m.rpm;
    for (let i = 0; i < 3; i++) {
      const w = m.wheelState(i);
      v.comp[i] = w.comp;
      v.spin[i] = w.spin;
    }
    v.lights = m.engineOn && !m.crashed;
    this.visual.update(dt, v);
  }

  /** World position where the pilot stands to board (beside the door, on the ground). */
  doorPosition(out: THREE.Vector3): THREE.Vector3 {
    const f = this.spec.fuselage;
    out.set(-(f.width / 2 + 1.5), 0, f.doorZ).applyQuaternion(this.model.quat).add(this.model.pos);
    const yHint = this.model.pos.y - this.model.gearHeight;
    if (this.ctx.ground.sample(out.x, out.z, _hit, yHint)) out.y = _hit.height;
    else out.y = yHint;
    return out;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.input.dispose();
    this.sound.dispose();
    if (this.listening) window.removeEventListener('keydown', this.onCameraKey);
    this.visual.dispose();
  }
}
