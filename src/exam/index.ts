/**
 * The driving exam: a guided test drive around the starting area whose result
 * becomes the driver's initial taxi rating.
 *
 * Flow: a loop of 3–5 sat-nav legs planned on the loaded road graph (see
 * route.ts) that ends back at the start; an emergency stop on a clear stretch
 * during a middle leg; a parking manoeuvre after one of the middle legs; a
 * final stop with the handbrake on. Throughout, the examiner watches traffic
 * rules, speed, collisions, indicating, smoothness, route following and car
 * control (see scoring.ts for the table).
 */
import type { Settings, VehicleTelemetry } from '../core/types';
import type { ParkingPractice } from '../game/parking';
import type { NavGuidance, NavPlace } from '../nav';
import type { PlayerRuleState } from '../signs';
import type { ExamHudState, ExamResult } from '../taxi/types';
import type { WorldGraph } from '../world/graph';
import type { RoadSpawn } from '../world/roads';
import { planExamRoute, type ExamLeg, type ExamPlan } from './route';
import { ExamScore, type ItemKey } from './scoring';

export { planExamRoute, type ExamLeg, type ExamPlan } from './route';
export { ExamScore, ITEMS, PASS_SCORE, ratingFor } from './scoring';

export interface ExamContext {
  graph: WorldGraph;
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  /** world → lat/lon (for sat-nav destinations) */
  toLatLon(x: number, z: number): { lat: number; lon: number };
  /** sat-nav: route to a destination (null cancels); guidance() is the live instruction or null */
  navigate(place: NavPlace | null): void;
  guidance(): Readonly<NavGuidance> | null;
  /** the player's rule infringements as counted by the signs module */
  rules: PlayerRuleState;
  /** parking exercises (parallel / bay) */
  parking: ParkingPractice;
  settings(): Settings;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
  /** optional: random source in [0,1) (tests); default: seeded from the start position */
  rng?: () => number;
  /** optional: true while the driver is out of the car (the exam is cancelled after a while on foot) */
  onFoot?: () => boolean;
}

type Phase = 'idle' | 'leg' | 'parking' | 'final';
type EStop = 'off' | 'armed' | 'warned' | 'called' | 'braking' | 'done';

const KMH = 1 / 3.6;
/** seconds a remark stays on the HUD */
const REMARK_S = 4;
/** own arrival radius around a leg destination, m */
const ARRIVE_R = 30;
/** indicator check window before a turn, m */
const SIGNAL_WINDOW = 42;
/** the car is cancelled out of the test beyond this distance from the start, m */
const MAX_RANGE = 3500;
const PARKING_TIME = 150;
const FINAL_TIME = 60;
/** hard limit of the whole test, s */
const MAX_TIME = 45 * 60;

const PRAISE = ['Thank you.', 'Good, thank you.', 'Nicely done.', 'Thank you — carry on.'];

export class DrivingExam {
  /** HUD state, updated in place */
  readonly hud: ExamHudState = { active: false, task: '', remark: '', progress: 0, faults: 0 };

  private readonly ctx: ExamContext;
  private rng: () => number = Math.random;
  private phase: Phase = 'idle';
  private plan: ExamPlan | null = null;
  private legIdx = 0;
  private legName = '';
  private sc = new ExamScore();
  /** the score sheet of the running (or last) exam — read-only use (debugging / UI extras) */
  get score(): ExamScore {
    return this.sc;
  }

  private time = 0;
  private legTime = 0;
  private driveTime = 0;

  // sat-nav bookkeeping
  private navSeen = false;
  private navWait = 0;
  private navLost = 0;
  private navTries = 0;
  private navCool = 0;
  private legFails = 0;
  private legStartRem = 0;
  private wasRerouting = false;

  // remarks
  private remarkT = 0;
  private queue: string[] = [];

  // continuous assessment
  private infrSeen = 0;
  private speedT = 0;
  private speedLost = 0;
  private speedSerious = false;
  private slowT = 0;
  private collCool = 0;
  private harshCool = 0;
  private fLong = 0;
  private fLat = 0;
  private wasStalled = false;
  private hbT = 0;
  private hbCool = 0;
  private stillT = 0;
  private footT = 0;
  private lastX = 0;
  private lastZ = 0;

  // indicating
  private turnDir: '' | 'left' | 'right' = '';
  private turnText = '';
  private turnStreet = '';
  private turnOn = 0;
  private turnWrong = 0;
  private turnMin = 1e9;
  private turnTrack = false;
  private lastText = '';
  private lastDist = 0;
  private ringWatch = 0;
  private ringDir: 'left' | 'right' = 'right';
  private ringOk = false;
  private leftOnT = 0;
  private leftOnFaulted = false;

  // emergency stop
  private es: EStop = 'off';
  private esT = 0;
  private esClear = 0;
  private esDelay = 0;
  private esV0 = 0;
  private esReact = -1;
  private esX = 0;
  private esZ = 0;
  private esBx = 0;
  private esBz = 0;
  private esHx = 0;
  private esHz = 0;
  private esMaxLat = 0;
  private esCool = 0;

  // parking
  private parkAt = -1;
  private parkTries = 0;
  private parkPending = false;
  private parkOurs = false;
  private parkT = 0;
  private parkDoneT = -1;
  private prevPar: unknown = null;
  private prevBay: unknown = null;

  // final stop
  private finStopT = 0;
  private finT = 0;
  private finMinLong = 0;

  constructor(ctx: ExamContext) {
    this.ctx = ctx;
  }

  get active(): boolean {
    return this.phase !== 'idle';
  }

  /** current phase (debugging / tests) */
  get phaseName(): Phase {
    return this.phase;
  }

  /** current emergency-stop state (debugging / tests) */
  get emergencyStop(): EStop {
    return this.es;
  }

  /** the planned route of the running exam (null when idle) */
  get route(): Readonly<ExamPlan> | null {
    return this.plan;
  }

  /** seconds since the current leg began */
  get legElapsed(): number {
    return this.legTime;
  }

  /** index of the current leg */
  get leg(): number {
    return this.legIdx;
  }

  /** Begin the test at the car's current position. Returns false if no suitable route exists here. */
  start(tel: VehicleTelemetry): boolean {
    if (this.phase !== 'idle') this.cancel();
    const p = tel.position;
    const q = tel.quaternion;
    // forward = -Z column of the rotation
    const fx = -2 * (q.x * q.z + q.w * q.y);
    const fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    this.rng = this.ctx.rng ?? mulberry32(((Math.round(p.x) * 73856093) ^ (Math.round(p.z) * 19349663)) >>> 0);
    const plan = planExamRoute(this.ctx.graph, p.x, p.z, fx, fz, this.rng);
    if (!plan) return false;
    this.plan = plan;
    this.reset(tel);
    const n = plan.legs.length;
    // parking after one of the middle legs (one retry at the next leg), the emergency stop from the second leg
    this.parkAt = Math.max(0, n - 3);
    this.phase = 'leg';
    this.hud.active = true;
    this.say("Hello! Let's begin your test. Follow the sat-nav and drive as you normally would — I'll tell you when I need anything else.");
    this.startLeg(0);
    return true;
  }

  /** Per rendered frame while not paused. Returns the result on the frame the exam ends, else null. */
  update(tel: VehicleTelemetry, dt: number): ExamResult | null {
    if (this.phase === 'idle' || !(dt > 0)) return null;
    if (dt > 0.25) dt = 0.25;
    this.time += dt;
    this.legTime += dt;
    this.tickRemark(dt);

    const p = tel.position;
    const plan = this.plan!;
    // ── robustness: teleports, leaving the area, leaving the car, giving up
    const jump = Math.hypot(p.x - this.lastX, p.z - this.lastZ);
    this.lastX = p.x;
    this.lastZ = p.z;
    if (jump > 60) return this.abort('The car was moved — the test has been cancelled.');
    if (Math.hypot(p.x - plan.startX, p.z - plan.startZ) > MAX_RANGE)
      return this.abort("We've left the test area — the test has been cancelled.");
    const onFoot = this.ctx.onFoot?.() ?? false;
    this.footT = onFoot ? this.footT + dt : 0;
    if (this.footT > 45) return this.abort('You left the car — the test has been cancelled.');
    if (this.time > MAX_TIME) return this.abort('We have run out of time — the test has been cancelled.');
    const speed = Math.abs(tel.speed);
    if (this.phase !== 'parking' && this.phase !== 'final' && speed < 0.3 && !onFoot) {
      this.stillT += dt;
      if (this.stillT > 150) return this.abort("We've been standing still for a long time — let's end the test here.");
    } else this.stillT = 0;
    if (speed > 0.5) this.driveTime += dt;

    // ── continuous assessment
    const k = Math.min(1, dt / 0.25);
    this.fLong += (tel.accelLong - this.fLong) * k;
    this.fLat += (tel.accelLat - this.fLat) * k;
    const g = this.ctx.guidance();
    const dangerous = this.assess(tel, g, dt, speed);
    if (dangerous) return this.finish();

    switch (this.phase) {
      case 'leg':
        this.updateLeg(tel, g, dt, speed);
        break;
      case 'parking':
        this.updateParking(tel, dt);
        break;
      case 'final':
        if (this.updateFinal(tel, dt, speed)) return this.finish();
        break;
    }
    if ((this.phase as Phase) === 'idle') return null; // aborted inside a phase handler
    this.hud.faults = this.sc.faults;
    return null;
  }

  /** Abort without a result. */
  cancel(): void {
    if (this.phase === 'idle') return;
    this.cleanup();
  }

  dispose(): void {
    this.cancel();
  }

  // ───────────────────────── phases ─────────────────────────

  private startLeg(i: number): void {
    const plan = this.plan!;
    const leg = plan.legs[i];
    const n = plan.legs.length;
    this.legIdx = i;
    this.legTime = 0;
    this.navSeen = false;
    this.navWait = 0;
    this.navLost = 0;
    this.navTries = 0;
    this.navCool = 0;
    this.legStartRem = 0;
    this.wasRerouting = false;
    this.turnDir = '';
    this.turnTrack = false;
    this.lastText = '';
    this.legName = leg.final ? 'the test centre' : leg.name || `Waypoint ${i + 1}`;
    this.phase = 'leg';
    this.go(leg);
    this.hud.task = leg.final
      ? `Last leg — follow the sat-nav back to ${this.legName}`
      : `Leg ${i + 1} of ${n} — follow the sat-nav to ${this.legName}`;
    if (i > 0) this.say(this.legRemark(leg));
    if (this.es === 'off' && i >= 1) this.es = 'armed';
  }

  private legRemark(leg: ExamLeg): string {
    if (leg.final) return "Thank you. Now please take us back to the test centre.";
    const praise = PRAISE[Math.floor(this.rng() * PRAISE.length) % PRAISE.length];
    if (leg.feature === 'roundabout') return `${praise} Next we're heading for ${this.legName} — there's a roundabout on the way.`;
    if (leg.main) return `${praise} Next, follow the sat-nav onto ${this.legName}.`;
    return `${praise} Next, please follow the sat-nav to ${this.legName}.`;
  }

  private go(leg: ExamLeg): void {
    const ll = this.ctx.toLatLon(leg.x, leg.z);
    this.ctx.navigate({ lat: ll.lat, lon: ll.lon, name: this.legName });
    this.navTries++;
    this.navCool = 10;
  }

  private updateLeg(tel: VehicleTelemetry, g: Readonly<NavGuidance> | null, dt: number, speed: number): void {
    const plan = this.plan!;
    const leg = plan.legs[this.legIdx];
    const p = tel.position;
    const mine = g !== null && g.destination === this.legName;
    this.navCool -= dt;

    // ── sat-nav: wait for the route, re-request if it was lost (player cancelled it, set another destination)
    if (mine && !g.arrived) {
      if (!this.navSeen) {
        this.navSeen = true;
        this.legStartRem = Math.max(1, g.remainingDistance);
      }
      this.navLost = 0;
    } else if (!mine) {
      if (!this.navSeen) {
        this.navWait += dt;
        if (this.navWait > 20) {
          if (this.navTries < 2) {
            this.navWait = 0;
            this.go(leg);
          } else if (this.skipLeg()) return;
        }
      } else {
        this.navLost += dt;
        if (this.navLost > 4 && this.navCool <= 0) {
          if (this.navTries < 5) this.go(leg);
          else if (this.skipLeg()) return;
        }
      }
    }

    // ── arrival
    const toDest = Math.hypot(leg.x - p.x, leg.z - p.z);
    if (toDest < ARRIVE_R || (mine && g.arrived === true && this.navSeen)) {
      this.legFails = 0;
      this.arrived(tel);
      return;
    }

    // ── progress
    let frac = 0;
    if (mine && this.legStartRem > 0) frac = Math.max(0, Math.min(1, 1 - g.remainingDistance / this.legStartRem));
    this.hud.progress = Math.min(0.97, (this.legIdx + frac) / plan.legs.length);

    // ── route following: a reroute = a wrong turn
    const rer = mine && g.rerouting;
    if (rer && !this.wasRerouting && this.legTime > 6 && this.es !== 'called' && this.es !== 'braking') {
      this.sc.fault('route', 2, 'Wrong turn');
      this.say("Not to worry — the sat-nav will find a new way. Just follow it.");
    }
    this.wasRerouting = rer;

    // ── emergency stop
    if (this.es !== 'off' && this.es !== 'done') {
      const nearEnd = leg.final && mine && g.remainingDistance < 350;
      this.updateEStop(tel, mine ? g : null, dt, speed, nearEnd);
    }
  }

  /** The sat-nav could not route this leg: go on with the next one. Returns true if the exam was cancelled. */
  private skipLeg(): boolean {
    this.legFails++;
    if (this.legFails >= 2) {
      this.abort("The sat-nav can't plan a route here right now — the test has been cancelled.");
      return true;
    }
    const plan = this.plan!;
    if (this.legIdx + 1 >= plan.legs.length) {
      // the return leg failed: finish where we are
      this.enterFinal();
      return false;
    }
    this.say("The sat-nav can't find that one — let's go somewhere else.");
    this.startLeg(this.legIdx + 1);
    return false;
  }

  private arrived(tel: VehicleTelemetry): void {
    const plan = this.plan!;
    const leg = plan.legs[this.legIdx];
    if (this.es === 'called' || this.es === 'braking' || this.es === 'warned') this.es = 'armed';
    if (leg.final) {
      this.enterFinal();
      return;
    }
    const next = this.legIdx + 1;
    const lastMiddle = next >= plan.legs.length - 1;
    if (!this.sc.tested('parking') && (this.legIdx === this.parkAt || this.parkPending) && this.parkTries < 2) {
      if (this.startParking(tel)) {
        this.legIdx = next; // continue with the next leg afterwards
        return;
      }
      this.parkPending = !lastMiddle;
    }
    this.startLeg(next);
  }

  private startParking(tel: VehicleTelemetry): boolean {
    const pk = this.ctx.parking;
    this.parkTries++;
    this.prevPar = pk.lastResult;
    this.prevBay = pk.lastBayResult;
    let ok = false;
    try {
      ok = pk.start(tel, 'parallel') || pk.start(tel, 'bay');
    } catch {
      ok = false;
    }
    if (!ok) {
      this.say("There's no good space to park here — we'll try that later.");
      return false;
    }
    this.parkOurs = true;
    this.parkT = 0;
    this.parkDoneT = -1;
    this.phase = 'parking';
    this.parkPending = false;
    this.hud.task = pk.kind === 'bay' ? 'Park in the marked bay, then stop' : 'Parallel park in the marked gap, then stop';
    this.say("Thank you. Now I'd like you to park in the marked space — take your time.", true);
    this.hud.progress = Math.min(0.97, (this.legIdx + 1) / this.plan!.legs.length);
    return true;
  }

  private updateParking(tel: VehicleTelemetry, dt: number): void {
    const pk = this.ctx.parking;
    this.parkT += dt;
    if (this.parkDoneT >= 0) {
      this.parkDoneT += dt;
      if (this.parkDoneT > 2.5) this.endParking();
      return;
    }
    const res = (pk.lastResult !== this.prevPar ? pk.lastResult : null) ?? (pk.lastBayResult !== this.prevBay ? pk.lastBayResult : null);
    if (res) {
      const s = Math.max(0, Math.min(100, res.score));
      const note = s >= 85 ? 'Neatly parked' : s >= 60 ? 'Parked, could be tidier' : s >= 30 ? 'Parked, but untidy' : 'Parking needs practice';
      this.sc.award('parking', (s / 100) * 10, `${note} (${Math.round(s)}/100)`);
      this.say(s >= 60 ? 'Thank you, that will do nicely.' : "Thank you. That's something to practise.");
      this.parkDoneT = 0;
      return;
    }
    if (!pk.active) {
      this.sc.award('parking', 0, 'Parking abandoned');
      this.say("We'll leave the parking there.");
      this.endParking();
      return;
    }
    if (this.parkT > PARKING_TIME) {
      this.sc.award('parking', 2, 'Ran out of time');
      this.say("Let's leave it there — we're running short of time.");
      this.endParking();
    }
  }

  private endParking(): void {
    if (this.parkOurs && this.ctx.parking.active) this.ctx.parking.stop();
    this.parkOurs = false;
    this.say('When you are ready, move off safely and follow the sat-nav again.');
    this.startLeg(this.legIdx);
  }

  private enterFinal(): void {
    this.phase = 'final';
    this.finT = 0;
    this.finStopT = 0;
    this.finMinLong = 0;
    this.hud.progress = 0.98;
    this.hud.task = 'Pull up safely at the side of the road and stop — handbrake on';
    this.say("Thank you. Please pull up on the side of the road when it's safe, and stop. Handbrake on, please.", true);
  }

  /** Returns true when the exam is complete. */
  private updateFinal(tel: VehicleTelemetry, dt: number, speed: number): boolean {
    this.finT += dt;
    if (speed > 0.3) {
      this.finStopT = 0;
      if (speed < 8 && this.fLong < this.finMinLong) this.finMinLong = this.fLong;
    } else this.finStopT += dt;
    const stopped = this.finStopT > 0.5;
    const hb = tel.handbrake > 0.5;
    if ((stopped && hb) || (stopped && this.finStopT > 12) || this.finT > FINAL_TIME) {
      let pts = 0;
      const notes: string[] = [];
      if (!stopped) notes.push('Did not pull up');
      else {
        const d = -this.finMinLong;
        if (d < 0.35) pts += 2;
        else if (d < 0.5) {
          pts += 1;
          notes.push('A bit abrupt');
        } else notes.push('Harsh stop');
        if (hb) pts += 2;
        else notes.push('Handbrake not applied');
      }
      this.sc.award('finish', pts, notes.length ? notes.join(', ') : 'Smooth stop, handbrake on');
      return true;
    }
    return false;
  }

  // ───────────────────────── emergency stop ─────────────────────────

  private updateEStop(tel: VehicleTelemetry, g: Readonly<NavGuidance> | null, dt: number, speed: number, nearEnd: boolean): void {
    this.esCool -= dt;
    const clear =
      g !== null && !g.rerouting && g.distance > 150 && !nearEnd && speed > 27 * KMH && speed < 55 * KMH && Math.abs(this.fLat) < 0.12;
    switch (this.es) {
      case 'armed': {
        this.esClear = clear ? this.esClear + dt : 0;
        if (this.esClear > 2 && this.legTime > 12 && this.esCool <= 0) {
          this.es = 'warned';
          this.esT = 0;
          this.esDelay = 3 + this.rng() * 4;
          this.hud.task = 'Emergency stop — when I say "Stop!", stop as quickly and safely as you can';
          this.say("Shortly I'll ask you to stop as if a child ran out. When I say \"Stop!\", stop as quickly and safely as you can.", true);
        }
        break;
      }
      case 'warned': {
        this.esT += dt;
        if (this.esT < this.esDelay) break;
        const ok = g !== null && speed > 7.5 && speed < 15 && !nearEnd && Math.abs(this.fLat) < 0.15;
        if (!ok) {
          if (this.esT > this.esDelay + 15) {
            // conditions never came back: try again later
            this.es = 'armed';
            this.esCool = 15;
            this.esClear = 0;
            this.restoreTask();
          }
          break;
        }
        const q = tel.quaternion;
        this.es = 'called';
        this.esT = 0;
        this.esV0 = speed;
        this.esReact = -1;
        this.esX = tel.position.x;
        this.esZ = tel.position.z;
        this.esHx = -2 * (q.x * q.z + q.w * q.y);
        this.esHz = -(1 - 2 * (q.x * q.x + q.y * q.y));
        this.esMaxLat = 0;
        this.hud.task = 'STOP!';
        this.say('Stop!', true);
        break;
      }
      case 'called':
      case 'braking': {
        this.esT += dt;
        if (Math.abs(this.fLat) > this.esMaxLat) this.esMaxLat = Math.abs(this.fLat);
        if (this.es === 'called' && (tel.brake > 0.5 || this.fLong < -0.25)) {
          this.es = 'braking';
          this.esReact = this.esT;
          this.esBx = tel.position.x;
          this.esBz = tel.position.z;
        }
        if (speed < 0.5 && this.es === 'braking') this.scoreEStop(tel);
        else if (this.esT > 12) {
          this.sc.award('estop', 0, 'Did not stop');
          this.es = 'done';
          this.say("You didn't stop — in a real emergency that could have been serious.", true);
          this.restoreTask();
        }
        break;
      }
    }
  }

  private scoreEStop(tel: VehicleTelemetry): void {
    const v0 = this.esV0;
    const react = this.esReact;
    const brakeDist = Math.hypot(tel.position.x - this.esBx, tel.position.z - this.esBz);
    // ideal: ~0.7 g of braking (+ a little for the brakes to bite)
    const ideal = (v0 * v0) / (2 * 0.7 * 9.81) + v0 * 0.15;
    const q = tel.quaternion;
    const hx = -2 * (q.x * q.z + q.w * q.y);
    const hz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const l0 = Math.hypot(this.esHx, this.esHz) || 1;
    const l1 = Math.hypot(hx, hz) || 1;
    const cos = (this.esHx * hx + this.esHz * hz) / (l0 * l1);
    const yawDeg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
    let pts = 0;
    const notes: string[] = [];
    if (react <= 0.9) pts += 3;
    else if (react <= 1.4) {
      pts += 2;
      notes.push('reaction a little slow');
    } else if (react <= 2) {
      pts += 1;
      notes.push('slow reaction');
    } else notes.push('very slow reaction');
    const ratio = brakeDist / Math.max(1, ideal);
    if (ratio <= 1.25) pts += 3;
    else if (ratio <= 1.6) {
      pts += 2;
      notes.push('brake harder');
    } else if (ratio <= 2.2) {
      pts += 1;
      notes.push('long stopping distance');
    } else notes.push('far too long to stop');
    if (yawDeg < 8 && this.esMaxLat < 0.35) pts += 2;
    else if (yawDeg < 20) {
      pts += 1;
      notes.push('car moved off line');
    } else notes.push('lost control');
    const summary = `Reaction ${react.toFixed(1)} s, stopped in ${Math.round(brakeDist)} m from ${Math.round(v0 * 3.6)} km/h`;
    this.sc.award('estop', pts, notes.length ? `${summary} — ${notes.join(', ')}` : `${summary} — well controlled`);
    this.es = 'done';
    this.say(pts >= 6 ? 'Good stop, thank you. Move off again when it is safe.' : 'Thank you. Move off again when it is safe.', true);
    this.restoreTask();
  }

  private restoreTask(): void {
    const plan = this.plan!;
    const leg = plan.legs[this.legIdx];
    this.hud.task = leg.final
      ? `Last leg — follow the sat-nav back to ${this.legName}`
      : `Leg ${this.legIdx + 1} of ${plan.legs.length} — follow the sat-nav to ${this.legName}`;
  }

  // ───────────────────────── continuous assessment ─────────────────────────

  /** Returns true on a dangerous collision (the test ends at once). */
  private assess(tel: VehicleTelemetry, g: Readonly<NavGuidance> | null, dt: number, speed: number): boolean {
    const sc = this.sc;
    const rules = this.ctx.rules;
    const parking = this.phase === 'parking';
    const estop = this.es === 'called' || this.es === 'braking';

    // ── collisions
    this.collCool -= dt;
    if (tel.impact > 0.8 && this.collCool <= 0) {
      this.collCool = 2;
      this.harshCool = 1;
      if (tel.impact >= 5) {
        sc.fault('safety', 15, 'Dangerous collision', true);
        sc.serious++;
        sc.dangerous = true;
        this.say("That was a dangerous collision — I'm stopping the test here.", true);
        return true;
      }
      if (tel.impact >= 2.5) {
        sc.fault('safety', 10, 'Collision', true);
        this.say('You hit something hard — that is a serious fault.', true);
      } else if (!parking) {
        sc.fault('safety', 4, 'Minor bump');
        this.say('Careful — you touched something there.');
      }
    }

    // ── traffic rules (the signs module counts infringements)
    const n = rules.infringements;
    if (n > this.infrSeen) {
      const t = rules.infringement.toLowerCase();
      for (let i = this.infrSeen; i < n; i++) this.infringement(t, rules.infringement);
      this.infrSeen = n;
    } else if (n < this.infrSeen) this.infrSeen = n; // counter was reset

    // ── speed: time over the limit, dawdling
    if (rules.speeding) {
      this.speedT += dt;
      if (this.speedLost < 6) {
        const d = Math.min(6 - this.speedLost, 0.2 * dt);
        this.speedLost += d;
        sc.deduct('speed', d);
      }
      if (this.speedT > 45 && !this.speedSerious) {
        this.speedSerious = true;
        sc.fault('speed', 3, 'Repeated speeding', true);
        this.say('You have been over the speed limit far too often — that is a serious fault.', true);
      }
    }
    const lim = rules.speedLimit;
    if (!parking && !estop && this.phase === 'leg' && g && !g.rerouting && g.distance > 120 && lim >= 30 * KMH && speed > 1.5 && speed < lim * 0.45) {
      this.slowT += dt;
      if (this.slowT > 20) {
        this.slowT = 0;
        sc.fault('speed', 2, 'Too slow for the road');
        this.say('You can drive a little faster here when the road is clear.');
      }
    } else this.slowT = Math.max(0, this.slowT - dt * 2);

    // ── smoothness (filtered g-forces)
    this.harshCool -= dt;
    if (!estop && speed > 2 && this.harshCool <= 0) {
      if (this.fLong < -0.45) {
        this.harshCool = 4;
        sc.fault('smooth', 1, 'Harsh braking');
        this.say('Try to brake earlier and more gently.');
      } else if (Math.abs(this.fLat) > 0.55) {
        this.harshCool = 4;
        sc.fault('smooth', 1, 'Fast cornering');
        this.say('A little gentler through the bends, please.');
      } else if (this.fLong > 0.45) {
        this.harshCool = 4;
        sc.fault('smooth', 1, 'Harsh acceleration');
        this.say('Smoothly on the accelerator, please.');
      }
    }

    // ── car control: stalls, driving with the handbrake on
    if (tel.stalled && !this.wasStalled) {
      sc.fault('control', 1.5, 'Stalled');
      this.say('You stalled — no problem, just restart calmly.');
    }
    this.wasStalled = tel.stalled;
    this.hbCool -= dt;
    if (tel.handbrake > 0.5 && speed > 3) {
      this.hbT += dt;
      if (this.hbT > 1 && this.hbCool <= 0) {
        this.hbCool = 20;
        sc.fault('control', 1.5, 'Driving with the handbrake on');
        this.say('Your handbrake is still on!', true);
      }
    } else this.hbT = 0;

    // ── indicating
    if (!parking) this.signals(tel, g, dt, speed);
    return false;
  }

  private infringement(t: string, raw: string): void {
    const sc = this.sc;
    if (t.includes('red')) {
      sc.fault('rules', 8, 'Red light', true);
      this.say('That light was red — a serious fault.', true);
    } else if (t.includes('stop')) {
      sc.fault('rules', 8, 'Stop sign', true);
      this.say('You must come to a complete stop at a stop sign — a serious fault.', true);
    } else if (t.includes('pedestrian') || t.includes('crossing') || t.includes('zebra')) {
      sc.fault('rules', 8, 'Pedestrian crossing', true);
      this.say('Someone was waiting at that crossing — you must let them cross. Serious fault.', true);
    } else if (t.includes('wrong')) {
      sc.fault('rules', 8, 'Wrong way', true);
      this.say('That is the wrong way down a one-way street — a serious fault.', true);
    } else if (t.includes('speed')) {
      sc.fault('speed', 3, 'Speeding');
      this.say('Watch your speed, please.');
    } else {
      sc.fault('rules', 4, raw || 'Rule infringement');
      this.say(raw ? `${raw} — please take more care.` : 'Please take more care with the rules.');
    }
  }

  private signals(tel: VehicleTelemetry, g: Readonly<NavGuidance> | null, dt: number, speed: number): void {
    const ind = tel.indicators;
    const valid = g !== null && !g.arrived && !g.rerouting;
    // roundabout exit watch
    if (this.ringWatch > 0) {
      this.ringWatch -= dt;
      if (ind === this.ringDir) this.ringOk = true;
      if (this.ringWatch <= 0 && !this.ringOk) {
        this.sc.fault('signals', 1, 'No signal leaving the roundabout');
        this.say('Remember to signal as you leave the roundabout.');
      }
      if (this.ringOk) this.ringWatch = 0;
    }
    if (!valid) {
      if (g?.rerouting) this.turnTrack = false;
      this.lastText = '';
      return;
    }
    // manoeuvre passed? (the instruction changed, or the distance jumped up)
    const changed = g.text !== this.lastText || g.distance > this.lastDist + 30;
    if (changed && this.turnTrack) this.evalTurn();
    if (changed) {
      if (this.lastText && isRing(this.lastManeuver) && this.lastWasClose && this.ringWatch <= 0) {
        this.ringWatch = 25;
        this.ringOk = ind === this.ringDir;
      }
      this.turnTrack = false;
      this.lastText = g.text;
      this.lastManeuver = g.maneuver;
      this.turnDir = requiredSignal(g.maneuver, g.modifier);
      this.turnStreet = g.street;
      this.ringDir = g.drivingSide === 'left' ? 'left' : 'right';
      this.lastWasClose = false;
    }
    this.lastDist = g.distance;
    if (g.distance < 30) this.lastWasClose = true;
    if (this.turnDir && g.distance <= SIGNAL_WINDOW) {
      if (!this.turnTrack) {
        this.turnTrack = true;
        this.turnOn = 0;
        this.turnWrong = 0;
        this.turnMin = 1e9;
        this.turnText = g.text;
      }
      if (ind === this.turnDir) this.turnOn += dt;
      else if (ind === (this.turnDir === 'left' ? 'right' : 'left')) this.turnWrong += dt;
      if (g.distance < this.turnMin) this.turnMin = g.distance;
    }
    // indicator left on long after a turn
    if ((ind === 'left' || ind === 'right') && !this.turnTrack && this.ringWatch <= 0 && speed > 3) {
      this.leftOnT += dt;
      if (this.leftOnT > 12 && !this.leftOnFaulted) {
        this.leftOnFaulted = true;
        this.sc.fault('signals', 1, 'Indicator left on');
        this.say('Your indicator is still on.');
      }
    } else if (ind === 'off') {
      this.leftOnT = 0;
      this.leftOnFaulted = false;
    }
  }

  private lastManeuver = '';
  private lastWasClose = false;

  private evalTurn(): void {
    this.turnTrack = false;
    if (this.turnMin > 15) return; // never got to the junction (rerouted, skipped)
    const where = this.turnStreet ? ` into ${this.turnStreet}` : '';
    if (this.turnWrong > 1 && this.turnOn < 0.6) {
      this.sc.fault('signals', 3, 'Wrong signal');
      this.say(`You signalled the wrong way turning ${this.turnDir}${where}.`);
    } else if (this.turnOn < 0.6) {
      this.sc.fault('signals', 2.5, 'No signal before turning');
      this.say(`Please signal before turning ${this.turnDir}${where}.`);
    }
    void this.turnText;
  }

  // ───────────────────────── remarks / end ─────────────────────────

  private say(text: string, urgent = false): void {
    if (urgent || this.remarkT <= 0) {
      if (urgent) this.queue.length = 0;
      this.hud.remark = text;
      this.remarkT = REMARK_S;
      return;
    }
    if (this.queue.length < 3 && this.hud.remark !== text && !this.queue.includes(text)) this.queue.push(text);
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

  private finish(): ExamResult {
    // only extreme slowness counts: well over twice the expected time
    const plan = this.plan!;
    const expected = plan.total / 7 + 120;
    if (!this.sc.dangerous && this.driveTime > Math.max(600, expected * 2.5)) this.sc.fault('route', 2, 'Very slow overall');
    const result = this.sc.result();
    this.cleanup();
    this.hud.progress = 1;
    this.hud.remark = result.verdict;
    return result;
  }

  private abort(reason: string): null {
    this.cleanup();
    this.hud.remark = reason;
    this.ctx.toast(reason, 5000, 'warn');
    return null;
  }

  private cleanup(): void {
    const g = this.ctx.guidance();
    if (g && g.destination === this.legName && !g.arrived) this.ctx.navigate(null);
    if (this.parkOurs && this.ctx.parking.active) this.ctx.parking.stop();
    this.parkOurs = false;
    this.phase = 'idle';
    this.hud.active = false;
    this.hud.task = '';
    this.queue.length = 0;
    this.remarkT = 0;
  }

  private reset(tel: VehicleTelemetry): void {
    this.sc = new ExamScore();
    this.time = this.legTime = this.driveTime = 0;
    this.legFails = 0;
    this.queue.length = 0;
    this.remarkT = 0;
    this.infrSeen = this.ctx.rules.infringements;
    this.speedT = this.speedLost = this.slowT = 0;
    this.speedSerious = false;
    this.collCool = this.harshCool = 0;
    this.fLong = this.fLat = 0;
    this.wasStalled = tel.stalled;
    this.hbT = this.hbCool = this.stillT = this.footT = 0;
    this.lastX = tel.position.x;
    this.lastZ = tel.position.z;
    this.turnTrack = false;
    this.lastText = '';
    this.ringWatch = 0;
    this.leftOnT = 0;
    this.leftOnFaulted = false;
    this.es = 'off';
    this.esCool = 0;
    this.esClear = 0;
    this.parkTries = 0;
    this.parkPending = false;
    this.parkOurs = false;
    this.hud.faults = 0;
    this.hud.progress = 0;
    this.hud.remark = '';
  }
}

/** Which way the driver should signal for this manoeuvre ('' = no check). */
function requiredSignal(maneuver: string, modifier: string): '' | 'left' | 'right' {
  if (maneuver !== 'turn' && maneuver !== 'end of road' && maneuver !== 'roundabout turn') return '';
  if (modifier === 'left' || modifier === 'sharp left') return 'left';
  if (modifier === 'right' || modifier === 'sharp right') return 'right';
  return '';
}

function isRing(maneuver: string): boolean {
  return maneuver === 'roundabout' || maneuver === 'rotary';
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type { ItemKey };
