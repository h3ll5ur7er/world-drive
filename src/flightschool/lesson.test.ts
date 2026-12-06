/**
 * The flight lesson flown end to end by scripted pilots with the real FlightModel on synthetic ground.
 * The harness plays the integrator: it places the aircraft when the lesson asks, computes the approach
 * guide (approachGuide) and the landing score (landingScore) as the game does.
 * Runway of syntheticWorld: x ∈ ±22 m, z ∈ ±1500 m.
 */
import { describe, expect, test } from 'vitest';
import { FlightModel, airDensity } from '../flight/model';
import { PISTON_TWIN, TURBOPROP, stallSpeedOf, type AircraftSpec } from '../flight/specs';
import { syntheticWorld } from '../flight/testkit';
import { approachGuide, emptyGuide, landingScore, type RunwayApproach } from '../game/flightGuide';
import {
  FlightLesson,
  LESSON_HEIGHT,
  LessonWords,
  REMARK_MAX,
  TASK_MAX,
  fillLessonInput,
  lessonPose,
  newLessonInput,
  type LessonRunway,
} from './index';

const RAD = Math.PI / 180;
const GLIDE = Math.tan(3 * RAD);
const DT = 1 / 30;
const DEBUG = Boolean(import.meta.env.LESSON_DEBUG);
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const tas = (h: number) => Math.sqrt(1.225 / airDensity(h));

interface FlyOpts {
  spec?: AircraftSpec;
  touch?: boolean;
  /** runway heading 0 (threshold at z = +1500) or π (threshold at z = −1500) */
  reverse?: boolean;
  elevation?: number;
  /** crash once in this part (first attempt) */
  crashIn?: 1 | 2;
  /** let the autopilot fly the approach and landing */
  autoland?: boolean;
  /** roll past 45° of bank once while holding the height */
  steepBank?: boolean;
  /** dev cheat at the start */
  skipToLanding?: boolean;
  units?: 'kmh' | 'mph';
  /** stick and rudder as a keyboard gives them: full deflection or nothing, ramped as in controls.ts */
  keyboard?: boolean;
}

function flyLesson(o: FlyOpts = {}) {
  const spec = o.spec ?? PISTON_TWIN;
  const elev = o.elevation ?? 0;
  const world = syntheticWorld({ elevation: elev });
  const m = new FlightModel(spec, world);
  const heading = o.reverse ? Math.PI : 0;
  const thZ = o.reverse ? -1500 : 1500;
  const rw: LessonRunway = { x: 0, z: thZ, heading, length: 3000, width: 44, elevation: elev, name: o.reverse ? '18' : '36' };
  const rwa: RunwayApproach = { ident: rw.name, x: 0, z: thZ, endX: 0, endZ: -thZ, heading, length: 3000, width: 44 };
  const lesson = new FlightLesson({ runway: rw, touch: o.touch ?? false, units: o.units });
  if (o.skipToLanding) lesson.skipToLanding();
  const guide = emptyGuide();
  const input = newLessonInput(m.telemetry, guide);
  const c = m.controls;
  const fx = Math.sin(heading);
  const fz = -Math.cos(heading);
  const vr = spec.rotateSpeed * tas(elev);
  const stall = stallSpeedOf(spec, 0);
  const vClimb = clamp(stall * 1.65, stall * 1.4, spec.cruiseSpeed * 0.9) * tas(elev + LESSON_HEIGHT / 2);
  const vApp = stallSpeedOf(spec, 3) * 1.3 * tas(elev + 150);
  const vLevel = spec.cruiseSpeed * 0.7;

  const texts = new Set<string>();
  const steps: string[] = [];
  let lastStep = '';
  let stepT = 0;
  let time = 0;
  let crashed = false;
  let crashedT = 0;
  let didCrash = false;
  let didBank = 0;
  let thrI = 0.5;
  // landing score, as the game computes it
  let airT = 0;
  let airborne = false;
  let touch: { lat: number; rate: number } | null = null;
  let ls = -1;
  let maxFaultsBeforeLanding = 0;
  const keys = { pitch: 0, roll: 0, yaw: 0 };
  const ramp = (cur: number, target: number, up: number, down: number) => {
    const rate = Math.abs(target) > Math.abs(cur) && Math.sign(target) !== -Math.sign(cur) ? up : down;
    const d = target - cur;
    return Math.abs(d) <= rate * DT ? target : cur + Math.sign(d) * rate * DT;
  };
  // a player taps a key for small corrections: sigma-delta, key down for at least 0.25 s per tap
  const tap = { pitch: 0, roll: 0, yaw: 0 };
  const held = { pitch: 0, roll: 0, yaw: 0 };
  const heldT = { pitch: 0, roll: 0, yaw: 0 };
  const digital = (k: 'pitch' | 'roll' | 'yaw', v: number) => {
    if (heldT[k] > 0) {
      heldT[k] -= DT;
      return held[k];
    }
    tap[k] = clamp(tap[k] + v * DT, -1, 1);
    held[k] = Math.abs(tap[k]) >= 0.25 ? Math.sign(tap[k]) : 0;
    if (held[k] !== 0) {
      tap[k] -= held[k] * 0.25;
      heldT[k] = 0.25 - DT;
    }
    return held[k];
  };

  const along = () => (m.pos.x - rw.x) * fx + (m.pos.z - rw.z) * fz;
  const lat = () => (m.pos.x - rw.x) * Math.cos(heading) + (m.pos.z - rw.z) * Math.sin(heading);
  const latRate = () => m.vel.x * Math.cos(heading) + m.vel.z * Math.sin(heading);
  const hdg = (h: number) => ((h % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);

  for (let frame = 0; frame < 30 * 1200 && !lesson.finished; frame++) {
    // ── the integrator's part: placement, guide, landing score ──
    if (lesson.placement) {
      const p = lessonPose(lesson.placement, rw, m.stallSpeed);
      if (p.onGround) m.placeOnGround(p.x, p.z, p.heading);
      else m.placeInAir(p.x, p.y, p.z, p.heading, p.airspeed, { gearDown: p.gearDown, flaps: p.flaps });
      airT = 0;
      airborne = !p.onGround;
      touch = null;
      ls = -1;
      thrI = m.controls.throttle;
      lesson.placed();
    }
    const t = m.telemetry;
    approachGuide(guide, rwa, m.pos.x, m.pos.y, m.pos.z, elev);

    // ── the pilot ──
    const step = lesson.step;
    if (step !== lastStep) {
      steps.push(step);
      lastStep = step;
      stepT = 0;
    }
    stepT += DT;
    const V = m.airspeed;
    const gamma = V > 5 ? Math.asin(clamp(m.vel.y / V, -1, 1)) : 0;
    const hAF = m.pos.y - elev;
    const stick = (gammaCmd: number) => {
      c.pitch = clamp(3 * (gammaCmd - gamma), -1, 1);
    };
    const steer = () => {
      const hdgDes = heading - clamp(Math.atan((lat() + 8 * latRate()) / 400), -0.35, 0.35);
      const bankCmd = clamp(1.5 * wrapPi(hdgDes - t.heading), -0.35, 0.35);
      c.roll = clamp(2.5 * (bankCmd - t.roll), -1, 1);
    };
    const speed = (target: number) => {
      thrI = clamp(thrI + 0.02 * (target - V) * DT, 0, 1);
      c.throttle = clamp(thrI + 0.08 * (target - V), 0, 1);
    };
    switch (step) {
      case 'engines':
        if (stepT > 1) m.setEngines(true);
        break;
      case 'flaps':
        if (stepT > 0.5) m.setFlaps(1);
        break;
      case 'brake':
        if (stepT > 0.5) m.parkingBrake = false;
        break;
      case 'throttle':
        c.throttle = Math.min(1, c.throttle + 0.5 * DT);
        break;
      case 'takeoff':
        c.throttle = 1;
        if (m.wow) {
          c.pitch = V >= vr ? 0.6 : 0;
          c.yaw = clamp(-0.1 * lat() - 0.3 * latRate(), -1, 1);
        } else c.pitch = c.yaw = 0;
        break;
      case 'clean':
        c.pitch = 0;
        if (stepT > 1) m.setGear(false);
        if (stepT > 2) m.setFlaps(0);
        break;
      case 'climb':
        c.throttle = 1;
        if (o.crashIn === 1 && !didCrash) m.setAutopilot({ altitude: elev - 200, heading });
        else if (!m.autopilot) m.setAutopilot({ speed: vClimb, pitchForSpeed: true, heading });
        break;
      case 'level':
        if (o.steepBank && didBank < 3 && stepT > 2) {
          // a clumsy moment: hard roll for 2.5 s, then the autopilot sorts it out
          if (didBank === 0) {
            m.setAutopilot(null);
            didBank = 1;
          }
          if (didBank === 1) {
            c.roll = 1;
            if (stepT > 4.5) {
              c.roll = 0;
              didBank = 2;
            }
          } else if (didBank === 2) {
            didBank = 3;
            m.setAutopilot({ altitude: elev + LESSON_HEIGHT, heading, speed: vLevel });
          }
        } else if (!m.autopilot || m.autopilot.pitchForSpeed) m.setAutopilot({ altitude: elev + LESSON_HEIGHT, heading, speed: vLevel });
        break;
      case 'turnLeft':
        if (stepT < DT * 1.5) m.setAutopilot({ altitude: elev + LESSON_HEIGHT, heading: hdg(heading - 90 * RAD), speed: vLevel });
        break;
      case 'turnRight':
        if (stepT < DT * 1.5) m.setAutopilot({ altitude: elev + LESSON_HEIGHT, heading, speed: vLevel });
        // the pilot takes over for the last few degrees (the wings level by themselves)
        if (stepT > 5 && m.autopilot && Math.abs(wrapPi(t.heading - heading)) < 14 * RAD) m.setAutopilot(null);
        if (!m.autopilot) c.roll = clamp(2.5 * (clamp(1.4 * wrapPi(heading - t.heading), -0.3, 0.3) - t.roll), -1, 1);
        break;
      case 'apOn':
        // the pilot had the autopilot fly the turns: off first, a moment by hand, then on as Z does
        c.roll = 0;
        if (stepT < DT * 1.5) m.setAutopilot(null);
        if (stepT > 1.5 && !m.autopilot) m.setAutopilot({ heading: t.heading, altitude: t.altitude + t.verticalSpeed * 3, speed: Math.max(V, stall * 1.35) });
        break;
      case 'apOff':
        if (stepT > 1) m.setAutopilot(null);
        break;
      case 'between':
        break;
      case 'gear':
        if (stepT > 1) m.setGear(true);
        break;
      case 'flapsFull':
        if (stepT > 0.5) m.setFlaps(Math.min(3, m.flapNotch + (stepT % 1 < DT ? 1 : 0)));
        break;
      case 'slow':
      case 'glide':
      case 'flare': {
        if (o.crashIn === 2 && !didCrash && step === 'glide') {
          m.setGear(false);
          m.setAutopilot({ altitude: elev - 100, heading });
          break;
        }
        if (o.autoland && step !== 'slow') {
          // autopilot approach as the game's autoland flies it
          const target = elev + Math.max(0, -along() + 200) * GLIDE;
          let sink = Math.max(0.3, Math.min(7, t.groundSpeed * GLIDE + 0.2 * (t.altitude - target)));
          let spd = vApp;
          if (!(t.agl > 9 || -along() > 600)) {
            sink = 1.2;
            spd = stall * 1.2;
            c.throttle = 0;
          }
          const corr = clamp(Math.atan(guide.lateralDeviation / 900), -0.5, 0.5);
          m.setAutopilot({ heading: hdg(heading - corr), altitude: t.altitude - sink / 0.12, speed: spd });
          break;
        }
        steer();
        if (step === 'slow') {
          c.pitch = 0;
          speed(vApp);
        } else if (t.agl > 8) {
          stick(clamp(-3 * RAD - 0.012 * guide.glideDeviation, -0.14, 0.03));
          speed(vApp);
        } else {
          c.throttle = 0;
          stick(-(0.4 + 0.22 * t.agl) / Math.max(V, 10));
        }
        break;
      }
      case 'stop':
        if (m.autopilot) m.setAutopilot(null);
        c.throttle = 0;
        c.pitch = c.roll = 0;
        c.brake = 1;
        c.yaw = clamp(-0.1 * lat() - 0.3 * latRate(), -1, 1);
        break;
      case 'crashed':
        if (!crashed) {
          crashed = true;
          didCrash = true;
          crashedT = 0;
        }
        crashedT += DT;
        if (crashedT > 2) {
          crashed = false;
          m.setAutopilot(null);
          c.pitch = c.roll = c.yaw = c.brake = 0;
          lesson.retry();
        }
        break;
    }

    if (o.keyboard && !m.autopilot) {
      keys.pitch = ramp(keys.pitch, digital('pitch', c.pitch), 2.5, 6);
      keys.roll = ramp(keys.roll, digital('roll', c.roll), 3.5, 7);
      keys.yaw = ramp(keys.yaw, digital('yaw', c.yaw), 4, 6);
      c.pitch = keys.pitch;
      c.roll = keys.roll;
      c.yaw = keys.yaw;
    }
    m.update(DT);
    time += DT;

    // landing score as the game does it
    if (!t.crashed) {
      if (!t.onGround) {
        airT += DT;
        if (airT > 3) airborne = true;
      } else {
        if (airborne) {
          if (!touch) touch = { lat: lat(), rate: t.touchdownRate };
          else touch.rate = Math.max(touch.rate, t.touchdownRate);
          if (t.groundSpeed < 2 && ls < 0) {
            ls = landingScore({ touchdownRate: touch.rate, lateral: touch.lat, along: along(), runwayLength: 3000, runwayWidth: 44, crashed: false });
            airborne = false;
          }
        }
        airT = 0;
      }
    }
    fillLessonInput(input, { model: m }, guide, ls);
    lesson.update(DT, input);
    if (lesson.step !== 'stop' && !lesson.finished) maxFaultsBeforeLanding = lesson.hud.faults;
    if (lesson.hud.task) texts.add(lesson.hud.task);
    if (lesson.hud.remark) texts.add(lesson.hud.remark);
  }
  return { lesson, time, texts, steps, landing: ls, maxFaultsBeforeLanding };
}

function expectTexts(texts: Set<string>) {
  for (const s of texts) {
    expect(s.length, s).toBeLessThanOrEqual(TASK_MAX);
  }
}

describe('flight lesson', () => {
  const clean = flyLesson();

  test('a scripted pilot flies the whole lesson in the piston twin and passes', () => {
    const { lesson, time, steps } = clean;
    expect(lesson.finished).toBe(true);
    const r = lesson.result!;
    expect(r.passed).toBe(true);
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.rating).toBe(0);
    expect(r.items.map((i) => i.label)).toEqual(['Take-off', 'Climb and level flight', 'Turns', 'Autopilot', 'Approach', 'Landing']);
    expect(r.items.reduce((s, i) => s + i.max, 0)).toBe(100);
    expect(r.items.reduce((s, i) => s + i.score, 0)).toBe(r.score);
    expect(lesson.hud.faults).toBe(0);
    expect(lesson.hud.progress).toBe(1);
    // every step was flown in order
    for (const s of ['engines', 'flaps', 'brake', 'throttle', 'takeoff', 'clean', 'climb', 'level', 'turnLeft', 'turnRight', 'apOn', 'apWatch', 'apOff', 'gear', 'flapsFull', 'slow', 'glide', 'flare', 'stop'])
      expect(steps).toContain(s);
    // about five minutes
    expect(time).toBeGreaterThan(180);
    expect(time).toBeLessThan(480);
    if (DEBUG) console.log(`lesson: ${time.toFixed(0)} s, score ${r.score}`, r.items.map((i) => `${i.label} ${i.score}/${i.max} ${i.note}`).join(' | '));
  });

  test('with keyboard-like digital stick inputs the lesson still passes', () => {
    const run = flyLesson({ keyboard: true });
    expect(run.lesson.finished).toBe(true);
    expect(run.lesson.result!.passed).toBe(true);
    expect(run.lesson.result!.score).toBeGreaterThanOrEqual(70);
    if (DEBUG) console.log('keyboard', JSON.stringify(run.lesson.result));
  });

  test('the same in the turboprop, on the reciprocal runway at a 600 m field', () => {
    const { lesson } = flyLesson({ spec: TURBOPROP, reverse: true, elevation: 600 });
    expect(lesson.finished).toBe(true);
    expect(lesson.result!.passed).toBe(true);
  });

  test('a crash restarts the part; the lesson can still be passed, with fewer points', () => {
    for (const part of [1, 2] as const) {
      const run = flyLesson({ crashIn: part, reverse: part === 2 });
      if (DEBUG) console.log(`crash in part ${part}: ${run.time.toFixed(0)} s`, JSON.stringify(run.lesson.result));
      expect(run.lesson.crashCountTotal).toBe(1);
      expect(run.lesson.finished).toBe(true);
      const r = run.lesson.result!;
      expect(r.passed).toBe(true);
      expect(r.score).toBeLessThan(clean.lesson.result!.score);
      // the part was flown again from its first step
      const first = part === 1 ? 'engines' : 'gear';
      expect(run.steps.filter((s) => s === first).length).toBe(2);
    }
  });

  test('an autopilot landing passes but earns half of the landing points', () => {
    const run = flyLesson({ autoland: true });
    if (DEBUG) console.log('autoland', JSON.stringify(run.lesson.result));
    expect(run.lesson.finished).toBe(true);
    const r = run.lesson.result!;
    expect(r.passed).toBe(true);
    const land = r.items.find((i) => i.label === 'Landing')!;
    expect(run.landing).toBeGreaterThan(40);
    expect(land.score).toBe(Math.round((25 * run.landing) / 100 / 2));
    expect(land.note).toContain('autopilot');
  });

  test('skipToLanding starts with part 2 on final', () => {
    const run = flyLesson({ skipToLanding: true });
    expect(run.steps[0]).toBe('gear');
    expect(run.steps).not.toContain('engines');
    expect(run.lesson.finished).toBe(true);
    const r = run.lesson.result!;
    expect(r.items.find((i) => i.label === 'Take-off')!.score).toBe(0);
    expect(r.items.find((i) => i.label === 'Landing')!.score).toBeGreaterThan(10);
    expect(r.passed).toBe(false);
  });

  test('skipStep advances one step', () => {
    const m = new FlightModel(PISTON_TWIN, syntheticWorld());
    const rw: LessonRunway = { x: 0, z: 1500, heading: 0, length: 3000, elevation: 0, name: '36' };
    const l = new FlightLesson({ runway: rw, touch: false });
    expect(l.placement).toBe('runway');
    const p = lessonPose('runway', rw, m.stallSpeed);
    m.placeOnGround(p.x, p.z, p.heading);
    l.placed();
    const input = fillLessonInput(newLessonInput(m.telemetry), { model: m }, emptyGuide(), -1);
    l.update(DT, input);
    expect(l.step).toBe('engines');
    l.skipStep();
    expect(l.step).toBe('flaps');
    expect(l.hud.task).toContain(']');
  });

  test('faults are counted and cost points', () => {
    const run = flyLesson({ steepBank: true });
    if (DEBUG) console.log('faults', run.lesson.hud.faults, JSON.stringify(run.lesson.result));
    expect(run.lesson.hud.faults).toBeGreaterThanOrEqual(1);
    expect(run.lesson.finished).toBe(true);
    const climb = run.lesson.result!.items.find((i) => i.label === 'Climb and level flight')!;
    const cleanClimb = clean.lesson.result!.items.find((i) => i.label === 'Climb and level flight')!;
    expect(climb.score).toBeLessThan(cleanClimb.score);
    expect(climb.note).toContain('fault');
  });

  test('text lines stay short for keyboard and touch, metric and imperial', () => {
    expectTexts(clean.texts);
    for (const s of clean.texts) expect(s).not.toMatch(/undefined|NaN/);
    const touchRun = flyLesson({ touch: true, units: 'mph' });
    expect(touchRun.lesson.finished).toBe(true);
    expectTexts(touchRun.texts);
    const all = [...touchRun.texts].join('\n');
    expect(all).toContain('FLAP +');
    expect(all).toContain('kt');
    expect(all).not.toMatch(/press [A-Z\]]/);
    // every phrase, worst-case numbers
    for (const touch of [false, true]) {
      for (const units of ['kmh', 'mph'] as const) {
        const w = new LessonWords(touch, units);
        const tasks = [
          w.intro(), w.engines(), w.takeoffFlaps(), w.parkingBrake(), w.fullThrottle(), w.takeoff(160), w.clean(),
          w.climb(4800, 400, 120), w.level(4800), w.turn(true, 3.3), w.turn(false, 0.1), w.autopilotOn(), w.autopilotWatch(),
          w.autopilotOff(), w.partOneDone(), w.gear('09R'), w.fullFlaps(3), w.slow(90), w.glide(), w.flare(), w.stop(),
          w.crashed(), w.waitPlacement(), w.done(),
        ];
        const remarks = [
          w.tooMuchFlap(), w.rotate(), w.waitForSpeed(), w.keepFullPower(), w.centreline(), w.speedLowClimb(), w.speedHighClimb(),
          w.tooHighLevel(4800), w.tooLowLevel(4800), w.holdIt(), w.rollOut(true), w.rollOut(false), w.wrongWay(true), w.steepBank(),
          w.autopilotBackOn(), w.autolandTip(), w.tooSlow(), w.tooFast(), w.tooHigh(), w.tooLow(), w.leftOfCentre(), w.rightOfCentre(),
          w.flareNow(), w.idleNextTime(), w.firm(), w.missed(), w.autolanded(), w.stallWarn(), w.stallFault(), w.bankFault(),
          w.overspeed(), w.leftRunway(), w.sankBack(), w.gearCheck(), w.gearFault(), w.offRunway(), w.crashRemark(),
        ];
        for (const s of tasks) expect(s.length, s).toBeLessThanOrEqual(TASK_MAX);
        for (const s of remarks) expect(s.length, s).toBeLessThanOrEqual(REMARK_MAX);
      }
    }
  });
});
