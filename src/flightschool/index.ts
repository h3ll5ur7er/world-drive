/**
 * Flight school: one guided lesson (about 5 minutes) that teaches flying the trainer.
 *
 * Part 1, take-off and handling: lined up on the runway, engines off, parking brake set → engines,
 * take-off flaps, brake off, full power, take-off roll and rotation, gear and flaps up, climb to
 * 400 m above the field at a set speed, level off and hold, a 90° turn left and back right,
 * autopilot on and off. Part 2, approach and landing: the game re-places the aircraft clean on a
 * 6 km final → gear down, full flaps, approach speed, glide path, flare and touchdown, stop.
 *
 * Every step is judged on telemetry relative to the lesson runway (height above the field,
 * heading relative to the runway heading, speeds relative to the aircraft's own stall / rotate
 * speeds), never on world positions, so any airport works. Steps only advance; tolerances suit a
 * keyboard or a phone. Faults (stall warning > 2 s, bank > 45°, off the runway, sinking back,
 * gear up low…) count in `hud.faults` and cost points of the item they happen in. A crash never
 * ends the lesson: the current part is flown again after `retry()` and costs points.
 *
 * The game owns the aircraft: it places it when `placement` is set (see `lessonPose`), calls
 * `placed()`, then `update()` every frame with a LessonInput (see `fillLessonInput`).
 */
import type { FlightTelemetry, FlightGuide } from '../flight/types';
import type { ExamHudState, ExamItem, ExamResult } from '../taxi/types';
import { airDensity, type FlightModel } from '../flight/model';
import { stallSpeedOf } from '../flight/specs';
import { emptyGuide } from '../game/flightGuide';
import { LessonWords, PRAISE, type Units } from './text';

export { LessonWords, TASK_MAX, REMARK_MAX, type Units } from './text';

export interface LessonRunway {
  /** threshold, world metres */
  x: number;
  z: number;
  /** compass rad, direction of take-off and landing */
  heading: number;
  length: number;
  /** m; default 30 */
  width?: number;
  /** field elevation m */
  elevation: number;
  /** e.g. '14' */
  name: string;
}

export interface LessonInput {
  tel: FlightTelemetry;
  /** clean stall, m/s (sea level) */
  stallSpeed: number;
  /** stall with full flaps, m/s (sea level) */
  stallSpeedFull: number;
  rotateSpeed: number;
  cruiseSpeed: number;
  /** protected maximum speed, m/s */
  maxSpeed: number;
  /** 0..maxFlapNotch */
  flapNotch: number;
  maxFlapNotch: number;
  autopilot: boolean;
  parkingBrake: boolean;
  /** approach guide for the lesson runway (thresholdDistance, lateralDeviation, glideDeviation valid in part 2) */
  guide: FlightGuide;
  /** 0..100 once landed and stopped after a flight, else -1 */
  landingScore: number;
}

export type LessonPlacement = 'runway' | 'final';

/** Where and how the game puts the aircraft for a part (see `lessonPose`). */
export interface LessonPose {
  x: number;
  /** ground: field elevation (stand on the ground); air: metres above sea level */
  y: number;
  z: number;
  heading: number;
  onGround: boolean;
  /** air only: true airspeed m/s, configuration */
  airspeed: number;
  gearDown: boolean;
  flaps: number;
}

/** part 1 starts this far past the threshold (the tail clears the runway end) */
export const LINEUP_OFFSET = 30;
/** part 2 starts this far before the threshold */
export const FINAL_DISTANCE = 6000;
/** take-off flap notch */
export const TAKEOFF_FLAPS = 1;
/** the climb / level-flight height above the field */
export const LESSON_HEIGHT = 400;
/** passed at or above this total */
export const LESSON_PASS = 50;

const RAD = Math.PI / 180;
const GLIDE = Math.tan(3 * RAD);
/** glide path aim point past the threshold, as in approachGuide */
const AIM_PAST = 200;
const REMARK_S = 4;
/** an autopilot active within this many seconds before touchdown makes it an autopilot landing */
const AUTOLAND_WINDOW = 20;
const CRASH_COST = 10;
const FAULT_COST = 3;

/** density factor: true airspeed = sea-level speed × this at height h */
function tasFactor(h: number): number {
  return Math.sqrt(1.225 / airDensity(h));
}

/**
 * Pose for a part: 'runway' = lined up just past the threshold (place on the ground: engines off,
 * parking brake set, as Aircraft.placeOnGround does); 'final' = in the air FINAL_DISTANCE before the
 * threshold on the 3° glide path (aim 200 m past the threshold), level, clean, at 1.4 × stall.
 */
export function lessonPose(kind: LessonPlacement, rw: LessonRunway, stallSpeed: number): LessonPose {
  const fx = Math.sin(rw.heading);
  const fz = -Math.cos(rw.heading);
  if (kind === 'runway') {
    return { x: rw.x + fx * LINEUP_OFFSET, y: rw.elevation, z: rw.z + fz * LINEUP_OFFSET, heading: rw.heading, onGround: true, airspeed: 0, gearDown: true, flaps: 0 };
  }
  const y = rw.elevation + (FINAL_DISTANCE + AIM_PAST) * GLIDE;
  return {
    x: rw.x - fx * FINAL_DISTANCE,
    y,
    z: rw.z - fz * FINAL_DISTANCE,
    heading: rw.heading,
    onGround: false,
    airspeed: stallSpeed * 1.4 * tasFactor(y),
    gearDown: false,
    flaps: 0,
  };
}

type StepId =
  | 'engines' | 'flaps' | 'brake' | 'throttle' | 'takeoff' | 'clean' | 'climb' | 'level' | 'turnLeft' | 'turnRight'
  | 'apOn' | 'apWatch' | 'apOff'
  | 'gear' | 'flapsFull' | 'slow' | 'glide' | 'flare' | 'stop';

const PART1: StepId[] = ['engines', 'flaps', 'brake', 'throttle', 'takeoff', 'clean', 'climb', 'level', 'turnLeft', 'turnRight', 'apOn', 'apWatch', 'apOff'];
const PART2: StepId[] = ['gear', 'flapsFull', 'slow', 'glide', 'flare', 'stop'];
const STEPS: StepId[] = [...PART1, ...PART2];

type ItemKey = 'takeoff' | 'climb' | 'turns' | 'autopilot' | 'approach' | 'landing';
const ITEMS: { key: ItemKey; label: string; max: number }[] = [
  { key: 'takeoff', label: 'Take-off', max: 20 },
  { key: 'climb', label: 'Climb and level flight', max: 20 },
  { key: 'turns', label: 'Turns', max: 15 },
  { key: 'autopilot', label: 'Autopilot', max: 5 },
  { key: 'approach', label: 'Approach', max: 15 },
  { key: 'landing', label: 'Landing', max: 25 },
];
const ITEM_OF: Record<StepId, ItemKey> = {
  engines: 'takeoff', flaps: 'takeoff', brake: 'takeoff', throttle: 'takeoff', takeoff: 'takeoff', clean: 'takeoff',
  climb: 'climb', level: 'climb', turnLeft: 'turns', turnRight: 'turns', apOn: 'autopilot', apWatch: 'autopilot', apOff: 'autopilot',
  gear: 'approach', flapsFull: 'approach', slow: 'approach', glide: 'approach', flare: 'landing', stop: 'landing',
};

type State = 'wait' | 'fly' | 'crashed' | 'between' | 'done';

const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);

interface TurnTrack {
  started: boolean;
  target: number;
  startH: number;
  maxBank: number;
  overshoot: number;
  maxDh: number;
  done: boolean;
}

export class FlightLesson {
  /** HUD state, updated in place */
  readonly hud: ExamHudState = { active: true, task: '', remark: '', progress: 0, faults: 0 };
  /** set when the game must (re)place the aircraft (see lessonPose); the game does it and calls placed() */
  placement: LessonPlacement | null = 'runway';

  private readonly rw: LessonRunway;
  private readonly w: LessonWords;
  private readonly width: number;
  private partNo: 1 | 2 = 1;
  private state: State = 'wait';
  private idx = 0;
  private res: ExamResult | null = null;

  private time = 0;
  private stepT = 0;
  private holdT = 0;
  private betweenT = 0;
  private remarkT = 0;
  private queue: string[] = [];
  private cool: Record<string, number> = {};
  private praiseN = 0;

  // flight state
  private wasGround = true;
  private airT = 0;
  private everAirborne = false;
  private apLast = -1e9;
  private stallT = 0;
  private stallClear = 0;
  private stallFaulted = false;
  private bankFaulted = false;
  private sankFaulted = false;
  private runwayFaulted = false;
  private gearWarned = false;
  private gearFaulted = false;
  private rotateSaid = false;
  private flareSaid = false;
  private holdSaid = false;

  // scoring (persist over retries)
  private faults: Record<ItemKey, number> = { takeoff: 0, climb: 0, turns: 0, autopilot: 0, approach: 0, landing: 0 };
  private crashes: Record<ItemKey, number> = { takeoff: 0, climb: 0, turns: 0, autopilot: 0, approach: 0, landing: 0 };
  private crashCount = 0;
  // scoring (per attempt of a part)
  private done = new Set<StepId>();
  private maxLat = 0;
  private climbT = 0;
  private climbIn = 0;
  private levelT = 0;
  private levelDev = 0;
  private turnL: TurnTrack = newTurn();
  private turnR: TurnTrack = newTurn();
  private glideT = 0;
  private glideIn = 0;
  private touchRate = 0;
  private touchT = -1;
  private autoLanded = false;
  private stopT = 0;
  private landing = -1;

  constructor(opts: { runway: LessonRunway; touch: boolean; units?: Units; resetLabel?: string }) {
    this.rw = opts.runway;
    this.width = opts.runway.width ?? 30;
    this.w = new LessonWords(opts.touch, opts.units ?? 'kmh', opts.resetLabel);
    this.hud.task = this.w.waitPlacement();
    this.say(this.w.intro());
  }

  get part(): 1 | 2 {
    return this.partNo;
  }
  get finished(): boolean {
    return this.state === 'done';
  }
  get result(): ExamResult | null {
    return this.res;
  }
  /** id of the current step (tests, debugging) */
  get step(): string {
    return this.state === 'fly' ? STEPS[this.idx] : this.state;
  }
  /** crashes so far */
  get crashCountTotal(): number {
    return this.crashCount;
  }

  /** the game has placed the aircraft as asked */
  placed(): void {
    if (this.placement === null) return;
    this.placement = null;
    this.startPart(this.partNo);
  }

  /** reset key: fly the current part again (sets `placement`) */
  retry(): void {
    if (this.state === 'done') return;
    // between the parts part 1 is already flown: the reset key starts part 2
    if (this.state === 'between') this.partNo = 2;
    this.placement = this.partNo === 1 ? 'runway' : 'final';
    this.state = 'wait';
    this.hud.task = this.w.waitPlacement();
  }

  /** dev cheat: jump to the next step */
  skipStep(): void {
    if (this.state !== 'fly') return;
    this.advance(false);
  }
  /** dev cheat: go to part 2 */
  skipToLanding(): void {
    if (this.state === 'done') return;
    this.partNo = 2;
    this.placement = 'final';
    this.state = 'wait';
    this.hud.task = this.w.waitPlacement();
  }

  update(dt: number, i: LessonInput): void {
    if (!(dt > 0)) return;
    this.tickRemark(dt);
    for (const k in this.cool) this.cool[k] -= dt;
    if (this.state === 'done' || this.state === 'wait' || this.placement !== null) return;
    const t = i.tel;
    if (this.state === 'crashed') return;
    if (t.crashed) {
      this.onCrash();
      return;
    }
    if (this.state === 'between') {
      this.betweenT -= dt;
      if (this.betweenT <= 0) {
        this.partNo = 2;
        this.placement = 'final';
        this.state = 'wait';
        this.hud.task = this.w.waitPlacement();
      }
      return;
    }
    this.time += dt;
    this.stepT += dt;
    if (i.autopilot) this.apLast = this.time;

    // ── where we are, relative to the runway ──
    const rw = this.rw;
    const p = t.position;
    const rx = p.x - rw.x;
    const rz = p.z - rw.z;
    const fx = Math.sin(rw.heading);
    const fz = -Math.cos(rw.heading);
    /** metres past the threshold along the runway (negative = before it) */
    const along = rx * fx + rz * fz;
    /** metres right of the centreline */
    const lat = rx * Math.cos(rw.heading) + rz * Math.sin(rw.heading);
    const hAF = t.altitude - rw.elevation;
    const ground = t.onGround;
    if (!ground) this.airT += dt;
    if (!ground && this.airT > 1) this.everAirborne = true;

    this.watch(dt, i, hAF, lat);

    // touchdown in part 2 ends the approach, whatever step it is at
    if (this.partNo === 2 && ground && !this.wasGround && this.everAirborne && this.touchT < 0) this.onTouchdown(i, along, lat);
    if (ground) this.airT = 0;
    this.wasGround = ground;

    // ── steps: advance as far as the state allows ──
    for (let n = 0; n < 6 && this.state === 'fly'; n++) {
      if (!this.check(STEPS[this.idx], dt, i, hAF, along, lat, n === 0)) break;
      this.advance(true);
    }
    this.hud.progress = this.finished ? 1 : this.idx / STEPS.length;
  }

  // ───────────────────────────── steps ─────────────────────────────

  private startPart(p: 1 | 2): void {
    this.partNo = p;
    this.state = 'fly';
    this.idx = p === 1 ? 0 : PART1.length;
    this.stepT = this.holdT = 0;
    this.wasGround = p === 1;
    this.airT = p === 1 ? 0 : 10;
    this.everAirborne = p === 2;
    this.apLast = -1e9;
    this.stallT = this.stallClear = 0;
    this.stallFaulted = this.bankFaulted = this.sankFaulted = this.runwayFaulted = false;
    this.gearWarned = this.gearFaulted = false;
    this.rotateSaid = this.flareSaid = this.holdSaid = false;
    for (const s of p === 1 ? PART1 : PART2) this.done.delete(s);
    if (p === 1) {
      this.maxLat = 0;
      this.climbT = this.climbIn = this.levelT = this.levelDev = 0;
      this.turnL = newTurn();
      this.turnR = newTurn();
    } else {
      this.glideT = this.glideIn = 0;
      this.touchRate = 0;
      this.touchT = -1;
      this.autoLanded = false;
      this.stopT = 0;
      this.landing = -1;
      this.say(this.w.autolandTip());
    }
    this.setTask();
  }

  private advance(earned: boolean): void {
    const id = STEPS[this.idx];
    if (earned) this.done.add(id);
    if (earned && (id === 'takeoff' || id === 'climb' || id === 'level' || id === 'turnLeft' || id === 'turnRight' || id === 'apOff' || id === 'glide')) {
      this.say(PRAISE[this.praiseN++ % PRAISE.length]);
    }
    this.stepT = this.holdT = 0;
    if (id === 'apOff') {
      this.state = 'between';
      this.betweenT = 3;
      this.idx = PART1.length;
      this.hud.task = this.w.partOneDone();
      return;
    }
    if (id === 'stop') {
      this.finish();
      return;
    }
    this.idx++;
    this.setTask();
  }

  private setTask(): void {
    const w = this.w;
    const id = STEPS[this.idx];
    const rw = this.rw;
    let s = '';
    switch (id) {
      case 'engines': s = w.engines(); break;
      case 'flaps': s = w.takeoffFlaps(); break;
      case 'brake': s = w.parkingBrake(); break;
      case 'throttle': s = w.fullThrottle(); break;
      case 'takeoff': s = w.takeoff(this.vr); break;
      case 'clean': s = w.clean(); break;
      case 'climb': s = w.climb(rw.elevation + LESSON_HEIGHT, LESSON_HEIGHT, this.vClimb); break;
      case 'level': s = w.level(rw.elevation + LESSON_HEIGHT); break;
      case 'turnLeft': s = w.turn(true, rw.heading - 90 * RAD); break;
      case 'turnRight': s = w.turn(false, rw.heading); break;
      case 'apOn': s = w.autopilotOn(); break;
      case 'apWatch': s = w.autopilotWatch(); break;
      case 'apOff': s = w.autopilotOff(); break;
      case 'gear': s = w.gear(rw.name); break;
      case 'flapsFull': s = w.fullFlaps(this.maxNotch); break;
      case 'slow': s = w.slow(this.vApp); break;
      case 'glide': s = w.glide(); break;
      case 'flare': s = w.flare(); break;
      case 'stop': s = w.stop(); break;
    }
    this.hud.task = s;
  }

  // reference speeds (true airspeed), from the latest input
  private stall = 30;
  private stallFull = 25;
  private vRot = 33;
  private vCruise = 80;
  private vMax = 100;
  private maxNotch = 3;
  private get vr(): number {
    return this.vRot * tasFactor(this.rw.elevation);
  }
  private get vClimb(): number {
    return clamp(this.stall * 1.65, this.stall * 1.4, this.vCruise * 0.9) * tasFactor(this.rw.elevation + LESSON_HEIGHT / 2);
  }
  private get vApp(): number {
    return this.stallFull * 1.3 * tasFactor(this.rw.elevation + 150);
  }

  /** true when the step is complete; accumulates the step's scoring */
  private check(id: StepId, dt: number, i: LessonInput, hAF: number, along: number, lat: number, first: boolean): boolean {
    const t = i.tel;
    const w = this.w;
    const V = t.airspeed;
    const step = first ? dt : 0;
    switch (id) {
      case 'engines':
        return t.engineRunning;
      case 'flaps':
        if (i.flapNotch > TAKEOFF_FLAPS) this.hint('flap', w.tooMuchFlap());
        return i.flapNotch === TAKEOFF_FLAPS;
      case 'brake':
        return !i.parkingBrake;
      case 'throttle':
        return t.throttle >= 0.95;
      case 'takeoff': {
        if (t.onGround) {
          this.maxLat = Math.max(this.maxLat, Math.abs(lat));
          if (Math.abs(lat) > this.width / 4 && t.groundSpeed > 3) this.hint('centre', w.centreline(), 5);
          if (V >= this.vr && !this.rotateSaid) {
            this.rotateSaid = true;
            this.say(w.rotate(), true);
          }
          if (V < this.vr * 0.75 && t.pitch > 4 * RAD) this.hint('early', w.waitForSpeed(), 6);
          if (t.throttle < 0.9 && V < this.vr && t.groundSpeed > 3) this.hint('power', w.keepFullPower(), 6);
        }
        return !t.onGround && this.airT > 2 && hAF > 8;
      }
      case 'clean':
        return !t.gearDown && i.flapNotch === 0;
      case 'climb':
        if (hAF > 60) {
          this.climbT += step;
          const vc = this.vClimb;
          if (V >= vc * 0.8 && V <= vc * 1.3) this.climbIn += step;
          else if (V < vc * 0.8) this.hint('climbspd', w.speedLowClimb(), 6);
          else this.hint('climbspd', w.speedHighClimb(), 6);
          if (t.throttle < 0.75) this.hint('power', w.keepFullPower(), 8);
        }
        return hAF >= LESSON_HEIGHT - 30;
      case 'level': {
        this.trackLevel(step, hAF);
        const dev = hAF - LESSON_HEIGHT;
        if (Math.abs(dev) < 60 && Math.abs(t.verticalSpeed) < 3) this.holdT += step;
        else if (dev > 70) this.hint('level', w.tooHighLevel(this.rw.elevation + LESSON_HEIGHT), 6);
        else if (dev < -70) this.hint('level', w.tooLowLevel(this.rw.elevation + LESSON_HEIGHT), 6);
        if (this.holdT > 4 && !this.holdSaid) {
          this.holdSaid = true;
          this.say(w.holdIt());
        }
        return this.holdT >= 10;
      }
      case 'turnLeft':
      case 'turnRight': {
        this.trackLevel(step, hAF);
        const left = id === 'turnLeft';
        const tr = left ? this.turnL : this.turnR;
        if (!tr.started) {
          tr.started = true;
          tr.target = left ? this.rw.heading - 90 * RAD : this.rw.heading;
          tr.startH = hAF;
        }
        const d = wrapPi(t.heading - tr.target);
        const dir = left ? -1 : 1;
        tr.maxBank = Math.max(tr.maxBank, Math.abs(t.roll));
        tr.maxDh = Math.max(tr.maxDh, Math.abs(hAF - tr.startH));
        const over = dir * d;
        if (over > 0 && over < 90 * RAD) tr.overshoot = Math.max(tr.overshoot, over);
        if (over > 100 * RAD && this.stepT > 4) this.hint('wrong', w.wrongWay(left), 6);
        if (Math.abs(d) < 25 * RAD && Math.abs(t.roll) > 12 * RAD) this.hint('rollout' + id, w.rollOut(left), 30);
        if (Math.abs(t.roll) > 35 * RAD && Math.abs(t.roll) <= 45 * RAD) this.hint('steep', w.steepBank(), 6);
        if (Math.abs(d) < 10 * RAD && Math.abs(t.roll) < 10 * RAD) this.holdT += step;
        if (this.holdT >= 1) {
          tr.done = true;
          return true;
        }
        return false;
      }
      case 'apOn':
        this.trackLevel(step, hAF);
        return i.autopilot;
      case 'apWatch':
        this.trackLevel(step, hAF);
        if (i.autopilot) this.holdT += step;
        else this.hint('apback', w.autopilotBackOn(), 6);
        return this.holdT >= 6;
      case 'apOff':
        this.trackLevel(step, hAF);
        return !i.autopilot;
      case 'gear':
        return t.gearDown;
      case 'flapsFull':
        return i.flapNotch >= i.maxFlapNotch;
      case 'slow': {
        const va = this.vApp;
        if (Math.abs(V - va) < va * 0.1) this.holdT += step;
        else if (V < va * 0.9) this.hint('appspd', w.tooSlow(), 6);
        return this.holdT >= 2;
      }
      case 'glide': {
        const g = i.guide;
        const dist = Math.max(0, -along);
        const vTol = 10 + 0.012 * dist;
        const lTol = 15 + 0.02 * dist;
        this.glideT += step;
        const okV = Math.abs(g.glideDeviation) <= vTol;
        const okL = Math.abs(g.lateralDeviation) <= lTol;
        if (okV && okL) this.glideIn += step;
        if (!okV) this.hint('gs', g.glideDeviation > 0 ? w.tooHigh() : w.tooLow(), 5);
        else if (!okL) this.hint('loc', g.lateralDeviation > 0 ? w.rightOfCentre() : w.leftOfCentre(), 5);
        else this.speedHints(V);
        return along > -100 || hAF < 25;
      }
      case 'flare':
        if (hAF < 15 && !this.flareSaid) {
          this.flareSaid = true;
          this.say(w.flareNow(), true);
        }
        if (along > this.rw.length && hAF > 20) this.hint('missed', w.missed(), 8);
        return this.touchT >= 0;
      case 'stop':
        if (t.groundSpeed < 1) this.stopT += step;
        else this.stopT = 0;
        if (i.landingScore >= 0) this.landing = i.landingScore;
        return this.stopT > 0 && (this.landing >= 0 || this.stopT > 3);
    }
  }

  private trackLevel(dt: number, hAF: number): void {
    this.levelT += dt;
    this.levelDev += Math.abs(hAF - LESSON_HEIGHT) * dt;
  }

  private speedHints(V: number): void {
    const va = this.vApp;
    if (V < va * 0.88) this.hint('appspd', this.w.tooSlow(), 6);
    else if (V > va * 1.18) this.hint('appspd', this.w.tooFast(), 6);
  }

  // ───────────────────────────── watchdogs ─────────────────────────────

  private watch(dt: number, i: LessonInput, hAF: number, lat: number): void {
    const t = i.tel;
    const w = this.w;
    this.stall = i.stallSpeed;
    this.stallFull = i.stallSpeedFull;
    this.vRot = i.rotateSpeed;
    this.vCruise = i.cruiseSpeed;
    this.vMax = i.maxSpeed;
    this.maxNotch = i.maxFlapNotch;
    // stall warning: a moment is normal (flare), more than 2 s is a fault
    if (t.stall && !t.onGround && hAF > 6) {
      if (this.stallT === 0) this.hint('stall', w.stallWarn(), 4);
      this.stallT += dt;
      this.stallClear = 0;
      if (this.stallT > 2 && !this.stallFaulted) {
        this.stallFaulted = true;
        this.fault(w.stallFault());
      }
    } else {
      this.stallClear += dt;
      if (this.stallClear > 1) {
        this.stallT = 0;
        this.stallFaulted = false;
      }
    }
    // bank
    const bank = Math.abs(t.roll);
    if (!t.onGround && bank > 45 * RAD && !this.bankFaulted) {
      this.bankFaulted = true;
      this.fault(w.bankFault());
    } else if (bank < 30 * RAD) this.bankFaulted = false;
    // overspeed
    if (t.airspeed > this.vMax * 0.95) this.hint('overspeed', w.overspeed(), 6);
    if (this.partNo === 1) {
      // off the runway on the take-off roll
      const onRoll = this.idx <= STEPS.indexOf('takeoff');
      if (onRoll && t.onGround && t.groundSpeed > 3 && Math.abs(lat) > this.width / 2 + 1 && !this.runwayFaulted) {
        this.runwayFaulted = true;
        this.fault(w.leftRunway());
      }
      // sinking back after lift-off
      if (t.onGround && !this.wasGround && this.everAirborne && !this.sankFaulted && this.idx >= STEPS.indexOf('takeoff')) {
        this.sankFaulted = true;
        this.fault(w.sankBack());
      }
      if (!t.onGround && this.airT > 3) this.sankFaulted = false;
    } else if (!t.onGround && !t.gearDown && this.touchT < 0) {
      // gear up low on the approach
      if (hAF < 150 && !this.gearWarned) {
        this.gearWarned = true;
        this.say(w.gearCheck(), true);
      }
      if (hAF < 60 && !this.gearFaulted) {
        this.gearFaulted = true;
        this.fault(w.gearFault());
      }
    }
  }

  private onTouchdown(i: LessonInput, along: number, lat: number): void {
    const t = i.tel;
    this.touchT = this.time;
    this.touchRate = t.touchdownRate;
    this.autoLanded = this.time - this.apLast < AUTOLAND_WINDOW;
    const onRunway = Math.abs(lat) <= this.width / 2 + 2 && along >= -30 && along <= this.rw.length + 30;
    if (!onRunway) this.faultOn('landing', this.w.offRunway());
    else if (this.touchRate > 3) this.say(this.w.firm(), true);
    if (t.throttle > 0.3 && !this.autoLanded) this.say(this.w.idleNextTime());
    if (this.autoLanded) this.say(this.w.autolanded());
    // straight to the roll-out: steps not done by now are missed
    this.idx = STEPS.indexOf('stop');
    this.stepT = this.holdT = 0;
    this.setTask();
  }

  private onCrash(): void {
    const item = ITEM_OF[STEPS[this.idx]];
    this.crashes[item]++;
    this.crashCount++;
    this.state = 'crashed';
    this.hud.task = this.w.crashed();
    this.say(this.w.crashRemark(), true);
  }

  private fault(text: string): void {
    this.faultOn(ITEM_OF[STEPS[this.idx]], text);
  }
  private faultOn(item: ItemKey, text: string): void {
    this.faults[item]++;
    this.hud.faults++;
    this.say(text, true);
  }

  // ───────────────────────────── remarks ─────────────────────────────

  /** a remark at most every `every` seconds per key */
  private hint(key: string, text: string, every = 5): void {
    if ((this.cool[key] ?? 0) > 0) return;
    this.cool[key] = every;
    this.say(text);
  }

  private say(text: string, urgent = false): void {
    if (urgent || this.remarkT <= 0) {
      if (urgent) this.queue.length = 0;
      this.hud.remark = text;
      this.remarkT = REMARK_S;
      return;
    }
    if (this.queue.length < 2 && this.hud.remark !== text && !this.queue.includes(text)) this.queue.push(text);
  }

  private tickRemark(dt: number): void {
    if (this.remarkT <= 0) return;
    this.remarkT -= dt;
    if (this.remarkT > 0) return;
    const next = this.queue.shift();
    if (next !== undefined) {
      this.hud.remark = next;
      this.remarkT = REMARK_S;
    } else this.hud.remark = '';
  }

  // ───────────────────────────── result ─────────────────────────────

  private finish(): void {
    const items: ExamItem[] = [];
    let total = 0;
    for (const it of ITEMS) {
      const [raw, note] = this.itemScore(it.key, it.max);
      const lost = this.faults[it.key] * FAULT_COST + this.crashes[it.key] * CRASH_COST;
      const score = Math.round(clamp(raw - lost, 0, it.max));
      const extra = this.crashes[it.key] > 0 ? `${this.crashes[it.key]} crash${this.crashes[it.key] > 1 ? 'es' : ''}` : this.faults[it.key] > 0 ? `${this.faults[it.key]} fault${this.faults[it.key] > 1 ? 's' : ''}` : '';
      items.push({ label: it.label, score, max: it.max, note: [note, extra].filter((s) => s !== '').join('; ') });
      total += score;
    }
    const passed = total >= LESSON_PASS && this.touchT >= 0;
    let verdict: string;
    if (!passed) verdict = 'Not there yet. Fly the lesson again and take your time.';
    else if (this.crashCount > 0) verdict = 'Passed, but that crash cost you: fly gently near the ground.';
    else if (total >= 85) verdict = this.autoLanded ? 'Excellent flying. Next time, land it by hand.' : 'Excellent flying: you are a natural pilot.';
    else if (total >= 70) verdict = this.autoLanded ? 'A safe, tidy flight. Try the landing by hand next.' : 'A safe, tidy flight. Well done.';
    else verdict = 'You passed. Keep practising, above all the landing.';
    this.res = { score: total, passed, rating: 0, items, verdict };
    this.state = 'done';
    this.hud.active = false;
    this.hud.task = this.w.done();
    this.hud.progress = 1;
    this.queue.length = 0;
    this.hud.remark = verdict.length <= 60 ? verdict : '';
    this.remarkT = REMARK_S * 2;
  }

  private itemScore(key: ItemKey, max: number): [number, string] {
    const d = this.done;
    switch (key) {
      case 'takeoff': {
        const steps: StepId[] = ['engines', 'flaps', 'brake', 'throttle', 'takeoff', 'clean'];
        let s = (max * steps.filter((x) => d.has(x)).length) / steps.length;
        let note = '';
        if (this.maxLat > this.width / 4) {
          s -= 3;
          note = 'wandered off the centreline';
        }
        return [s, note];
      }
      case 'climb': {
        const cf = this.climbT > 0 ? this.climbIn / this.climbT : d.has('climb') ? 1 : 0;
        const climb = d.has('climb') ? 10 * clamp(cf / 0.7, 0, 1) : 0;
        const mean = this.levelT > 0 ? this.levelDev / this.levelT : 999;
        const level = d.has('level') ? 10 * clamp(1 - (mean - 20) / 80, 0, 1) : 0;
        const note = cf < 0.5 && d.has('climb') ? 'watch the climb speed' : mean > 60 && d.has('level') ? 'hold the height better' : '';
        return [climb + level, note];
      }
      case 'turns': {
        let s = 0;
        const notes = new Set<string>();
        for (const tr of [this.turnL, this.turnR]) {
          if (!tr.done) continue;
          let v = max / 2;
          if (tr.maxBank > 35 * RAD) (v -= 2.5), notes.add('too steep');
          if (tr.overshoot > 15 * RAD) (v -= 2.5), notes.add('roll out earlier');
          if (tr.maxDh > 60) (v -= 2.5), notes.add('height wandered');
          s += Math.max(0, v);
        }
        return [s, [...notes].join(', ')];
      }
      case 'autopilot':
        return [d.has('apOn') && d.has('apOff') ? max : 0, ''];
      case 'approach': {
        let s = (d.has('gear') ? 2 : 0) + (d.has('flapsFull') ? 2 : 0) + (d.has('slow') ? 2 : 0);
        const gf = this.glideT > 0 ? this.glideIn / this.glideT : 0;
        s += 9 * clamp(gf / 0.8, 0, 1);
        const missed = !d.has('gear') || !d.has('flapsFull') || !d.has('slow');
        return [s, missed ? 'configuration incomplete' : gf < 0.6 ? 'follow the glide path closer' : ''];
      }
      case 'landing': {
        if (this.touchT < 0) return [0, ''];
        let ls = this.landing;
        if (ls < 0) ls = Math.round(100 * clamp(1 - (this.touchRate - 1) / 4, 0, 1));
        let s = (max * ls) / 100;
        if (this.autoLanded) s *= 0.5;
        return [s, this.autoLanded ? `autopilot landing (${ls}/100, half points)` : `${ls}/100`];
      }
    }
  }
}

function newTurn(): TurnTrack {
  return { started: false, target: 0, startH: 0, maxBank: 0, overshoot: 0, maxDh: 0, done: false };
}

/** A LessonInput reading `tel` (the other fields filled with neutral values). */
export function newLessonInput(tel: FlightTelemetry, guide: FlightGuide = emptyGuide()): LessonInput {
  return {
    tel,
    stallSpeed: 30,
    stallSpeedFull: 25,
    rotateSpeed: 33,
    cruiseSpeed: 80,
    maxSpeed: 100,
    flapNotch: 0,
    maxFlapNotch: 3,
    autopilot: false,
    parkingBrake: true,
    guide,
    landingScore: -1,
  };
}

/** Fill a LessonInput from a live Aircraft (anything with its FlightModel: an Aircraft, or `{ model }` in tests). */
export function fillLessonInput(out: LessonInput, a: { readonly model: FlightModel }, guide: FlightGuide, landingScore: number): LessonInput {
  const m = a.model;
  out.tel = m.telemetry;
  out.stallSpeed = m.stallSpeed;
  out.stallSpeedFull = stallSpeedOf(m.spec, 3);
  out.rotateSpeed = m.spec.rotateSpeed;
  out.cruiseSpeed = m.spec.cruiseSpeed;
  out.maxSpeed = m.spec.maxSpeed;
  out.flapNotch = m.flapNotch;
  out.maxFlapNotch = 3;
  out.autopilot = m.autopilot !== null;
  out.parkingBrake = m.parkingBrake;
  out.guide = guide;
  out.landingScore = landingScore;
  return out;
}
