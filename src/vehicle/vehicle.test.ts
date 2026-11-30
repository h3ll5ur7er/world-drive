/**
 * Headless vehicle scenario tests (Node + Rapier compat). Measured values are
 * printed with `[measure]` so they can be read from `npx vitest run src/vehicle --silent=false`.
 */
import { beforeAll, describe, expect, test } from 'vitest';
import type RAPIER from '@dimforge/rapier3d-compat';
import { Surface } from '../core/types';
import { DEFAULT_CAR } from '../core/config';
import { FnGround, finiteState, H, initRapier, Sim, slopeNorth } from './testutil';
import type { VehicleTuning } from './tuning';

let R: typeof RAPIER;
beforeAll(async () => {
  R = await initRapier();
});

const flat = () => new FnGround(() => 0);
const log = (...a: unknown[]) => console.log('[measure]', ...a);
const dist3 = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** run with a check that the state stays finite */
function runChecked(s: Sim, sec: number, fn?: (s: Sim) => void | boolean): void {
  let bad = false;
  s.run(sec, (ss) => {
    if (ss.steps % 30 === 0 && !finiteState(ss.car)) bad = true;
    return fn?.(ss);
  });
  expect(bad, 'non-finite state').toBe(false);
  expect(finiteState(s.car)).toBe(true);
}

/** press clutch, select gear, (optionally) release */
function selectGearManual(s: Sim, g: number): void {
  s.input.clutch = 1;
  s.run(0.3);
  s.input.gearSelect = g;
  s.run(0.05);
}

describe('standstill', () => {
  test('settles at ride height on flat ground and stays still', () => {
    const s = new Sim(R, flat(), { mode: 'manual' });
    runChecked(s, 2);
    const p0 = s.pos();
    runChecked(s, 10);
    const p = s.pos();
    const d = dist3(p, p0);
    const sp = DEFAULT_CAR;
    // box bottom clearance at rest should be ≈ wheelRadius - rideHeight
    const clearance = p.y - sp.height / 2;
    log('flat: drift over 10 s (m)', d.toExponential(2), 'ground clearance (m)', clearance.toFixed(3), 'expected', (sp.wheelRadius - sp.rideHeight).toFixed(3));
    expect(d).toBeLessThan(0.01);
    expect(Math.abs(clearance - (sp.wheelRadius - sp.rideHeight))).toBeLessThan(0.03);
    expect(Math.abs(s.tel.speed)).toBeLessThan(0.01);
  });

  for (const how of ['handbrake', 'brake', 'first-gear-engine-off', 'reverse-gear-engine-off-downhill'] as const) {
    test(`15 % slope, held by ${how}: drift < 1 cm over 10 s`, () => {
      const downhill = how.endsWith('downhill');
      const s = new Sim(R, new FnGround(slopeNorth(0.15)), { mode: 'manual', heading: downhill ? Math.PI : 0 });
      if (how === 'handbrake') s.input.handbrake = 1;
      else if (how === 'brake') s.input.brake = 0.5;
      else {
        s.input.brake = 1;
        selectGearManual(s, downhill ? -1 : 1);
        s.input.toggleEngine = true; // engine off
        s.run(0.5);
        s.input.clutch = 0;
        s.run(1.0);
        s.input.brake = 0;
        expect(s.tel.engineRunning).toBe(false);
      }
      runChecked(s, 1.5);
      const p0 = s.pos();
      runChecked(s, 10);
      const d = dist3(s.pos(), p0);
      log(`slope 15% ${how}: drift (m)`, d.toExponential(2));
      expect(d).toBeLessThan(0.01);
    });
  }

  test('no jitter at v≈0: velocities stay tiny on flat ground', () => {
    const s = new Sim(R, flat(), { mode: 'manual' });
    s.run(2);
    let maxV = 0, maxW = 0;
    runChecked(s, 5, (ss) => {
      const v = ss.car.body.linvel();
      const w = ss.car.body.angvel();
      maxV = Math.max(maxV, Math.hypot(v.x, v.y, v.z));
      maxW = Math.max(maxW, Math.hypot(w.x, w.y, w.z));
    });
    log('flat rest: max |v|', maxV.toExponential(2), 'max |w|', maxW.toExponential(2));
    expect(maxV).toBeLessThan(0.002);
    expect(maxW).toBeLessThan(0.002);
  });
});

/** full-throttle run with test-side upshifts at `shiftRpm` (autoclutch) or the automatic's own logic */
function accelRun(mode: 'manual-autoclutch' | 'automatic', seconds: number, shiftRpm = 6100) {
  const s = new Sim(R, flat(), { mode });
  s.run(0.5);
  s.input.throttle = 1;
  let t100 = -1, lastShift = -10;
  const t0 = s.t;
  runChecked(s, seconds, (ss) => {
    const t = ss.tel;
    if (mode === 'manual-autoclutch' && t.rpm > shiftRpm && t.gear >= 1 && t.gear < 6 && ss.t - lastShift > 0.6) {
      ss.input.shiftUp = true;
      lastShift = ss.t;
    }
    if (t100 < 0 && t.speed * 3.6 >= 100) t100 = ss.t - t0;
  });
  return { s, t100, vmax: s.speed() * 3.6 };
}

describe('performance', () => {
  test('0-100 km/h with auto-clutch is 8–11 s', () => {
    const { t100 } = accelRun('manual-autoclutch', 14);
    log('0-100 km/h manual-autoclutch (s)', t100.toFixed(2));
    expect(t100).toBeGreaterThan(8);
    expect(t100).toBeLessThan(11);
  });

  test('0-100 km/h with automatic is 8–11.5 s and it upshifts by itself', () => {
    const { s, t100 } = accelRun('automatic', 14);
    log('0-100 km/h automatic (s)', t100.toFixed(2), 'gear at 14 s', s.tel.gear);
    expect(t100).toBeGreaterThan(8);
    expect(t100).toBeLessThan(11.5);
    expect(s.tel.gear).toBeGreaterThanOrEqual(3);
  });

  test('top speed is plausible (~200 km/h)', () => {
    const { s, vmax } = accelRun('automatic', 90);
    log('speed after 90 s full throttle (km/h)', vmax.toFixed(1), 'gear', s.tel.gear, 'rpm', s.tel.rpm.toFixed(0));
    expect(vmax).toBeGreaterThan(185);
    expect(vmax).toBeLessThan(225);
  });

  test('coast-down from 100 km/h in neutral loses a plausible amount of speed', () => {
    const s = new Sim(R, flat(), { mode: 'manual' });
    const v0 = 100 / 3.6;
    s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true);
    for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / DEFAULT_CAR.wheelRadius;
    runChecked(s, 10);
    const v = s.speed() * 3.6;
    log('coast-down 100 km/h → after 10 s (km/h)', v.toFixed(1));
    expect(v).toBeGreaterThan(70);
    expect(v).toBeLessThan(90);
  });
});

function brakeTest(surface: Surface): number {
  const s = new Sim(R, new FnGround(() => 0, () => surface), { mode: 'manual' });
  const v0 = 100 / 3.6;
  s.run(0.3);
  s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true);
  for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / DEFAULT_CAR.wheelRadius;
  s.input.brake = 0.0001; // analog: full pressure immediately below
  s.run(0.05);
  const z0 = s.pos().z;
  s.input.brake = 0.999;
  runChecked(s, 20, (ss) => ss.car.body.linvel().z > -0.05);
  return z0 - s.pos().z;
}

describe('brakes', () => {
  test('100–0 km/h on asphalt in 36–45 m, longer on gravel / grass', () => {
    const asphalt = brakeTest(Surface.Asphalt);
    const gravel = brakeTest(Surface.Gravel);
    const grass = brakeTest(Surface.Grass);
    log('braking 100-0 (m): asphalt', asphalt.toFixed(1), 'gravel', gravel.toFixed(1), 'grass', grass.toFixed(1));
    expect(asphalt).toBeGreaterThan(36);
    expect(asphalt).toBeLessThan(45);
    expect(gravel).toBeGreaterThan(asphalt * 1.25);
    expect(grass).toBeGreaterThan(asphalt * 1.4);
  });

  test('handbrake locks the rear wheels', () => {
    const s = new Sim(R, flat(), { mode: 'manual' });
    const v0 = 50 / 3.6;
    s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true);
    for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / DEFAULT_CAR.wheelRadius;
    s.input.handbrake = 1;
    runChecked(s, 0.5);
    const w = s.car.extra.wheelOmega;
    log('handbrake at 50 km/h: wheel omegas', Array.from(w).map((x) => x.toFixed(1)).join(', '), 'rear skid', s.tel.wheels[2].skid.toFixed(2));
    expect(Math.abs(w[2])).toBeLessThan(0.5);
    expect(Math.abs(w[0])).toBeGreaterThan(20);
    expect(s.tel.wheels[2].skid).toBeGreaterThan(0.5);
  });
});

describe('manual gearbox & clutch', () => {
  test('idle creep in 1st and reverse with the clutch released (keyboard) is 6–8 km/h', () => {
    for (const g of [1, -1]) {
      const s = new Sim(R, flat(), { mode: 'manual' });
      selectGearManual(s, g);
      s.input.clutch = 0;
      runChecked(s, 10);
      const v = s.speed() * 3.6;
      log(`idle creep gear ${g} (km/h)`, v.toFixed(2), 'rpm', s.tel.rpm.toFixed(0), 'stalls', s.car.extra.stallCount);
      expect(s.tel.engineRunning).toBe(true);
      expect(Math.abs(v)).toBeGreaterThan(6);
      expect(Math.abs(v)).toBeLessThan(8.5);
      expect(Math.sign(v)).toBe(g);
    }
  });

  test('quick clutch release in 1st without throttle on a 10 % uphill stalls', () => {
    const s = new Sim(R, new FnGround(slopeNorth(0.1)), { mode: 'manual' });
    s.input.handbrake = 1;
    selectGearManual(s, 1);
    // analog pedal released within ~0.15 s
    let stalledSeen = false;
    runChecked(s, 3, (ss) => {
      ss.input.clutch = Math.max(0, 1 - (ss.t - 0.4) / 0.15) || 0;
      if (ss.input.clutch < 0.6) ss.input.handbrake = 0;
      if (ss.tel.stalled) stalledSeen = true;
    });
    log('quick release uphill: stalled', !s.tel.engineRunning, 'stallCount', s.car.extra.stallCount);
    expect(s.tel.engineRunning).toBe(false);
    expect(stalledSeen).toBe(true);
  });

  test('keyboard clutch release without throttle on a 10 % uphill (handbrake on) still stalls', () => {
    const s = new Sim(R, new FnGround(slopeNorth(0.1)), { mode: 'manual' });
    s.input.handbrake = 1;
    selectGearManual(s, 1);
    s.input.clutch = 0;
    runChecked(s, 5);
    expect(s.tel.engineRunning).toBe(false);
  });

  test('hill start on 10 %: throttle + progressive clutch + handbrake release, rollback < 30 cm', () => {
    const s = new Sim(R, new FnGround(slopeNorth(0.1)), { mode: 'manual' });
    s.input.handbrake = 1;
    selectGearManual(s, 1);
    const z0 = s.pos().z;
    let maxBack = 0;
    const tStart = s.t;
    runChecked(s, 8, (ss) => {
      const t = ss.t - tStart;
      ss.input.throttle = t > 0.2 ? 0.35 : 0;
      // pedal: quickly to 0.68 (bite), then progressively to 0.4 over 1.5 s, then out
      ss.input.clutch = t < 0.3 ? 1 : t < 0.6 ? 0.68 : t < 2.1 ? 0.68 - ((t - 0.6) / 1.5) * 0.28 : t < 2.6 ? 0.4 - (t - 2.1) * 0.8 : 0;
      if (ss.input.clutch < 0.6 && ss.car.extra.clutchEngagement > 0.08) ss.input.handbrake = 0;
      maxBack = Math.max(maxBack, ss.pos().z - z0); // +Z = downhill (south)
    });
    const climbed = z0 - s.pos().z;
    log('hill start 10 %: rollback (m)', maxBack.toFixed(3), 'climbed in 8 s (m)', climbed.toFixed(1), 'running', s.tel.engineRunning, 'v', (s.speed() * 3.6).toFixed(1));
    expect(s.tel.engineRunning).toBe(true);
    expect(maxBack).toBeLessThan(0.3);
    expect(climbed).toBeGreaterThan(5);
  });

  test('hill start fumble: releasing the handbrake with the clutch still pressed rolls back', () => {
    const s = new Sim(R, new FnGround(slopeNorth(0.1)), { mode: 'manual' });
    s.input.handbrake = 1;
    selectGearManual(s, 1);
    s.run(0.5);
    const z0 = s.pos().z;
    s.input.handbrake = 0;
    runChecked(s, 2);
    log('fumble: rolled back (m)', (s.pos().z - z0).toFixed(2));
    expect(s.pos().z - z0).toBeGreaterThan(1);
  });

  test('shifting without the clutch is refused in manual; with the clutch it works', () => {
    const s = new Sim(R, flat(), { mode: 'manual' });
    s.run(0.2);
    s.input.shiftUp = true;
    s.run(0.1);
    expect(s.tel.gear).toBe(0);
    expect(s.car.extra.shiftRefused).toBe(true);
    expect(s.car.extra.shiftRefusedReason).toBe('clutch');
    s.input.clutch = 1;
    s.run(0.3);
    s.input.shiftUp = true;
    s.run(0.1);
    expect(s.tel.gear).toBe(1);
    // pulling into neutral never needs the clutch
    s.input.clutch = 0;
    s.run(0.5);
    s.input.gearSelect = 0;
    s.run(0.1);
    expect(s.tel.gear).toBe(0);
  });

  test('stall → restart needs clutch pressed (or neutral) in manual', () => {
    const s = new Sim(R, flat(), { mode: 'manual' });
    s.input.brake = 1;
    selectGearManual(s, 1);
    s.input.clutch = 0;
    runChecked(s, 4);
    expect(s.tel.engineRunning).toBe(false);
    expect(s.car.extra.stallCount).toBe(1);
    s.input.toggleEngine = true;
    s.run(0.5);
    expect(s.tel.engineRunning).toBe(false);
    expect(s.car.extra.startRefused).toBe(true);
    s.input.clutch = 1;
    s.run(0.3);
    s.input.toggleEngine = true;
    runChecked(s, 1.5);
    expect(s.tel.engineRunning).toBe(true);
    expect(s.tel.rpm).toBeGreaterThan(650);
    log('restart: rpm after 1.5 s', s.tel.rpm.toFixed(0));
  });

  test('engine braking and rev limiter', () => {
    const s = new Sim(R, flat(), { mode: 'manual' });
    s.input.throttle = 1;
    runChecked(s, 2);
    log('neutral full throttle rpm', s.tel.rpm.toFixed(0));
    expect(s.tel.rpm).toBeLessThan(DEFAULT_CAR.redlineRpm + 400);
    expect(s.tel.rpm).toBeGreaterThan(DEFAULT_CAR.redlineRpm - 400);
  });
});

describe('automated modes', () => {
  test('auto-clutch: pulls away smoothly from rest without stalling and does not creep after teleport', () => {
    const s = new Sim(R, flat());
    runChecked(s, 3);
    expect(Math.abs(s.speed())).toBeLessThan(0.01);
    s.input.throttle = 0.3;
    let maxJerk = 0, prevA = 0;
    runChecked(s, 4, (ss) => {
      if (ss.steps % 2 === 0) {
        const a = ss.tel.accelLong;
        maxJerk = Math.max(maxJerk, Math.abs(a - prevA) / (2 * H));
        prevA = a;
      }
    });
    log('auto-clutch 30 % throttle launch: v after 4 s (km/h)', (s.speed() * 3.6).toFixed(1), 'max jerk (g/s)', maxJerk.toFixed(2));
    expect(s.tel.engineRunning).toBe(true);
    expect(s.speed() * 3.6).toBeGreaterThan(15);
    expect(maxJerk).toBeLessThan(5);
  });

  test('auto-clutch: braking to a stop in 3rd does not stall', () => {
    const s = new Sim(R, flat());
    s.input.throttle = 1;
    s.run(1);
    s.input.shiftUp = true;
    s.run(1.5);
    s.input.shiftUp = true;
    s.run(2);
    expect(s.tel.gear).toBe(3);
    s.input.throttle = 0;
    s.input.brake = 1;
    runChecked(s, 5);
    log('auto-clutch stop in 3rd: running', s.tel.engineRunning, 'rpm', s.tel.rpm.toFixed(0));
    expect(s.tel.engineRunning).toBe(true);
    expect(Math.abs(s.speed())).toBeLessThan(0.05);
  });

  test('automatic: D creeps, brake holds, R reverses, N rolls', () => {
    const s = new Sim(R, flat(), { mode: 'automatic' });
    s.input.brake = 1;
    s.run(1);
    s.input.brake = 0;
    runChecked(s, 6);
    const vCreep = s.speed() * 3.6;
    s.input.brake = 1;
    runChecked(s, 2);
    expect(Math.abs(s.speed())).toBeLessThan(0.05);
    s.input.shiftDown = true; // D → N
    s.run(0.1);
    expect(s.car.extra.selector).toBe('N');
    s.input.shiftDown = true; // N → R
    s.run(0.1);
    expect(s.car.extra.selector).toBe('R');
    s.input.brake = 0;
    s.input.throttle = 0.2;
    runChecked(s, 3);
    const vRev = s.speed() * 3.6;
    log('automatic creep in D (km/h)', vCreep.toFixed(1), 'reverse with 20 % throttle (km/h)', vRev.toFixed(1));
    expect(vCreep).toBeGreaterThan(4);
    expect(vCreep).toBeLessThan(9);
    expect(vRev).toBeLessThan(-3);
  });

  test('automatic: kick-down', () => {
    const s = new Sim(R, flat(), { mode: 'automatic' });
    s.input.throttle = 0.3;
    runChecked(s, 15);
    const gCruise = s.tel.gear;
    s.input.throttle = 1;
    runChecked(s, 1.2);
    log('kick-down: gear', gCruise, '→', s.tel.gear, 'at', (s.speed() * 3.6).toFixed(0), 'km/h');
    expect(s.tel.gear).toBeLessThan(gCruise);
  });
});

/** fit circle radius: mean distance of points from their centroid */
function circleRadius(pts: { x: number; z: number }[]): number {
  let cx = 0, cz = 0;
  for (const p of pts) { cx += p.x; cz += p.z; }
  cx /= pts.length; cz /= pts.length;
  let r = 0;
  for (const p of pts) r += Math.hypot(p.x - cx, p.z - cz);
  return r / pts.length;
}

describe('steering', () => {
  test('full-lock low-speed circle matches Ackermann geometry within 5 %', () => {
    const s = new Sim(R, flat(), { mode: 'automatic' });
    const sp = DEFAULT_CAR;
    s.input.brake = 1; // touching the brake releases the post-teleport hold
    s.run(0.3);
    s.input.brake = 0;
    s.input.steer = 1;
    s.input.steerAnalog = true;
    runChecked(s, 8); // creep into steady state
    const pts: { x: number; z: number }[] = [];
    const q = { x: 0, y: 0, z: 0 };
    runChecked(s, 14, (ss) => {
      if (ss.steps % 6) return;
      const t = ss.car.body.translation(), r = ss.car.body.rotation();
      // rear axle midpoint = origin + R * (0,0,+wb/2)
      const z = sp.wheelbase / 2;
      q.x = 2 * (r.x * r.z + r.y * r.w) * z; q.z = (1 - 2 * (r.x * r.x + r.y * r.y)) * z;
      pts.push({ x: t.x + q.x, z: t.z + q.z });
    });
    const rMeas = circleRadius(pts);
    const rAck = sp.wheelbase / Math.tan(sp.maxSteer);
    // kerb-to-kerb: outer front wheel path + half tyre width
    const rOuterFront = Math.hypot(rAck + sp.track / 2, sp.wheelbase) + sp.wheelWidth / 2;
    log('full-lock circle: rear-axle radius measured', rMeas.toFixed(2), 'Ackermann', rAck.toFixed(2), 'kerb-to-kerb turning circle (m)', (2 * rOuterFront).toFixed(2), 'speed', (s.speed() * 3.6).toFixed(1));
    expect(Math.abs(rMeas - rAck) / rAck).toBeLessThan(0.05);
  });

  test('keyboard steering with assist: smooth, full lock at parking speed, limited at speed', () => {
    const s = new Sim(R, flat(), { mode: 'automatic' });
    s.input.steer = 1;
    s.run(0.1);
    const partial = s.tel.steer;
    s.run(1);
    expect(partial).toBeGreaterThan(0.1);
    expect(partial).toBeLessThan(0.5);
    expect(s.tel.steer).toBeCloseTo(1, 2);
    s.input.steer = 0;
    s.run(1);
    expect(Math.abs(s.tel.steer)).toBeLessThan(1e-6);
  });
});

function cornerRun(kmh: number, steer: number) {
  const s = new Sim(R, flat(), { mode: 'automatic' });
  s.input.steerAnalog = true;
  s.input.steerDevice = 'wheel'; // 1:1 steering: this measures the chassis, not the assists
  let yawSum = 0, n = 0, vSum = 0;
  runChecked(s, 35, (ss) => {
    const v = ss.tel.speed * 3.6;
    ss.input.throttle = Math.max(0, Math.min(1, (kmh - v) * 0.15 + 0.2));
    if (v > kmh * 0.9) ss.input.steer = steer;
    if (ss.t > 25) {
      yawSum += ss.car.body.angvel().y;
      vSum += ss.tel.speed;
      n++;
    }
  });
  return { radius: vSum / n / Math.abs(yawSum / n), latG: s.tel.accelLat };
}

describe('handling', () => {
  test('heading convention: teleport heading π/2 drives east (+X)', () => {
    const s = new Sim(R, flat(), { mode: 'automatic', heading: Math.PI / 2 });
    s.input.throttle = 0.5;
    runChecked(s, 3);
    const p = s.pos();
    expect(p.x).toBeGreaterThan(5);
    expect(Math.abs(p.z)).toBeLessThan(0.5);
  });

  test('FWD default understeers: constant steer → radius grows with speed; lateral grip ~0.8–1 g', () => {
    const slow = cornerRun(15, 0.15);
    const fast = cornerRun(80, 0.15);
    log('constant steer 0.15: radius at 15 km/h', slow.radius.toFixed(1), 'm, at 80 km/h', fast.radius.toFixed(1), 'm, lat', fast.latG.toFixed(2), 'g');
    expect(fast.radius).toBeGreaterThan(slow.radius * 1.4);
    expect(Math.abs(fast.latG)).toBeGreaterThan(0.75);
    expect(Math.abs(fast.latG)).toBeLessThan(1.05);
  });

  test('lift-off mid-corner rotates the car mildly, no spin (ESC off: raw chassis)', () => {
    const s = new Sim(R, flat(), { mode: 'manual-autoclutch', tuning: { stabilityControl: false } });
    s.input.steerAnalog = true;
    s.input.steerDevice = 'wheel';
    let yawBefore = 0, yawMax = 0;
    runChecked(s, 16, (ss) => {
      const v = ss.tel.speed * 3.6;
      if (ss.tel.rpm > 5500 && ss.tel.gear < 3 && !ss.car.extra.shifting) ss.input.shiftUp = true;
      ss.input.throttle = ss.t < 12 ? Math.max(0, Math.min(1, (80 - v) * 0.15 + 0.3)) : 0;
      if (ss.t > 6) ss.input.steer = 0.12;
      const yaw = Math.abs(ss.car.body.angvel().y);
      if (ss.t > 11.9 && ss.t < 12) yawBefore = yaw;
      if (ss.t > 12) yawMax = Math.max(yawMax, yaw);
    });
    log('lift-off at ~0.85 g: yaw rate before', yawBefore.toFixed(3), 'max after', yawMax.toFixed(3), 'rad/s');
    expect(yawMax).toBeGreaterThan(yawBefore * 1.05);
    expect(yawMax).toBeLessThan(yawBefore * 1.6);
  });

  test('handbrake turn: rears lock and the car rotates', () => {
    const s = new Sim(R, flat(), { mode: 'automatic' });
    s.input.throttle = 1;
    s.input.steerAnalog = true;
    s.run(8, (ss) => ss.tel.speed > 40 / 3.6);
    const r0 = s.car.body.rotation();
    const h0 = Math.atan2(2 * (r0.w * r0.y + r0.x * r0.z), 1 - 2 * (r0.y * r0.y + r0.z * r0.z));
    s.input.throttle = 0;
    s.input.steer = -1;
    s.input.handbrake = 1;
    let maxSkid = 0;
    runChecked(s, 1.5, (ss) => {
      maxSkid = Math.max(maxSkid, ss.tel.wheels[2].skid);
    });
    const r1 = s.car.body.rotation();
    const h1 = Math.atan2(2 * (r1.w * r1.y + r1.x * r1.z), 1 - 2 * (r1.y * r1.y + r1.z * r1.z));
    const dh = Math.abs(((h1 - h0 + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
    log('handbrake turn from 40 km/h: heading change in 1.5 s (deg)', ((dh * 180) / Math.PI).toFixed(0), 'max rear skid', maxSkid.toFixed(2));
    expect(dh).toBeGreaterThan((70 * Math.PI) / 180);
    expect(maxSkid).toBeGreaterThan(0.8);
  });
});

describe('lights & modes', () => {
  test('indicators blink at ~1.5 Hz and self-cancel after a turn; brake / reverse lights', () => {
    const s = new Sim(R, flat(), { mode: 'automatic' });
    s.input.indicatorLeft = true;
    let toggles = 0, prev = false;
    s.run(2, (ss) => {
      ss.car.updateTelemetry(0);
      if (ss.tel.indicatorLit !== prev) toggles++;
      prev = ss.tel.indicatorLit;
    });
    expect(s.tel.indicators).toBe('left');
    log('indicator: lit-state changes in 2 s', toggles);
    expect(toggles).toBeGreaterThanOrEqual(5);
    expect(toggles).toBeLessThanOrEqual(7);
    s.input.throttle = 0.2;
    s.input.steer = -1;
    s.run(2);
    expect(s.tel.indicators).toBe('left');
    s.input.steer = 0;
    s.run(1.5);
    expect(s.tel.indicators).toBe('off');
    s.input.throttle = 0;
    s.input.brake = 1;
    s.run(0.5);
    expect(s.tel.brakeLights).toBe(true);
    s.input.hazard = true;
    s.run(0.1);
    expect(s.tel.indicators).toBe('hazard');
    s.input.gearSelect = -1;
    s.run(0.5);
    expect(s.tel.reverseLights).toBe(true);
    s.input.toggleLights = true;
    s.run(0.1);
    expect(s.tel.headlights).toBe(true);
  });

  test('switching transmission mode while driving keeps the car driving', () => {
    const s = new Sim(R, flat());
    s.input.throttle = 0.6;
    runChecked(s, 3);
    s.car.setTransmission('manual');
    runChecked(s, 2);
    expect(s.tel.engineRunning).toBe(true);
    expect(s.tel.gear).toBe(1);
    s.car.setTransmission('automatic');
    runChecked(s, 4);
    expect(s.car.extra.selector).toBe('D');
    expect(s.tel.gear).toBeGreaterThan(1);
    s.car.setTransmission('manual-autoclutch');
    s.input.throttle = 0;
    s.input.brake = 1;
    runChecked(s, 5);
    expect(s.tel.engineRunning).toBe(true);
    expect(Math.abs(s.speed())).toBeLessThan(0.05);
  });
});

describe('robustness', () => {
  function bumpyRun(bumps: (x: number, z: number) => number, holdHeading: boolean) {
    const s = new Sim(R, new FnGround(bumps), { mode: 'automatic' });
    s.input.throttle = 1;
    s.input.steerAnalog = true;
    s.run(6, (ss) => ss.tel.speed > 50 / 3.6);
    let maxRoll = 0, maxW = 0, minLoad = 1e9, maxLat = 0;
    const x0 = s.pos().x;
    runChecked(s, 20, (ss) => {
      const v = ss.tel.speed * 3.6;
      ss.input.throttle = Math.max(0, Math.min(1, (50 - v) * 0.2 + 0.25));
      const r = ss.car.body.rotation();
      if (holdHeading) {
        // simple driver: keep heading north and stay on the line x = x0
        const fwdX = -2 * (r.x * r.z + r.y * r.w);
        ss.input.steer = Math.max(-0.3, Math.min(0.3, -4 * fwdX - 0.08 * (ss.pos().x - x0)));
      }
      const upY = 1 - 2 * (r.x * r.x + r.z * r.z);
      maxRoll = Math.max(maxRoll, Math.acos(Math.min(1, upY)));
      const w = ss.car.body.angvel();
      maxW = Math.max(maxW, Math.hypot(w.x, w.y, w.z));
      for (const l of ss.car.extra.wheelLoad) minLoad = Math.min(minLoad, l);
      maxLat = Math.max(maxLat, Math.abs(ss.pos().x - x0));
    });
    return { maxRoll, maxW, minLoad, maxLat };
  }

  test('50 km/h straight over a bumpy road stays stable', () => {
    // symmetric washboard (same under both wheels): must track dead straight hands-off
    const sym = bumpyRun((_x, z) => 0.04 * Math.sin(z * 1.7) + 0.02 * Math.sin(z * 3.1 + 1), false);
    // rough road with cross-slope variation: a simple heading-hold driver keeps it in lane
    const rough = bumpyRun((x, z) => 0.04 * Math.sin(z * 1.7) + 0.03 * Math.sin(z * 0.43 + x * 0.9) + 0.02 * Math.sin(z * 3.1 + 1), true);
    log('bumpy 50 km/h symmetric, hands-off: lateral drift over ~280 m (m)', sym.maxLat.toFixed(3), 'max |w|', sym.maxW.toFixed(2));
    log('bumpy 50 km/h rough + heading hold: max tilt (deg)', ((rough.maxRoll * 180) / Math.PI).toFixed(2), 'max |w|', rough.maxW.toFixed(2), 'max lateral deviation (m)', rough.maxLat.toFixed(2), 'min wheel load (N)', rough.minLoad.toFixed(0));
    expect(sym.maxLat).toBeLessThan(0.1);
    expect(rough.maxRoll).toBeLessThan((6 * Math.PI) / 180);
    expect(rough.maxW).toBeLessThan(1);
    expect(rough.maxLat).toBeLessThan(1);
  });

  test('1 m drop and a steep ramp do not explode', () => {
    // flat until z=-20, then a 1 m drop, then a 35 % ramp up 2 m with a sharp crest
    const g = (_x: number, z: number) => {
      if (z > -20) return 0;
      if (z > -40) return -1;
      if (z > -45.7) return -1 + (-40 - z) * 0.35;
      return 1;
    };
    const s = new Sim(R, new FnGround(g), { mode: 'automatic' });
    s.input.throttle = 1;
    let maxV = 0, maxW = 0;
    runChecked(s, 8, (ss) => {
      const v = ss.car.body.linvel(), w = ss.car.body.angvel();
      maxV = Math.max(maxV, Math.hypot(v.x, v.y, v.z));
      maxW = Math.max(maxW, Math.hypot(w.x, w.y, w.z));
    });
    const r = s.car.body.rotation();
    const upY = 1 - 2 * (r.x * r.x + r.z * r.z);
    log('drop + ramp: max |v|', maxV.toFixed(1), 'max |w|', maxW.toFixed(2), 'final up.y', upY.toFixed(3), 'z', s.pos().z.toFixed(1));
    expect(maxV).toBeLessThan(40);
    expect(maxW).toBeLessThan(6);
    expect(upY).toBeGreaterThan(0.9);
    expect(s.pos().z).toBeLessThan(-50);
  });

  test('hitting a static box at 30 km/h stops the car and reports the impact', () => {
    const s = new Sim(R, flat(), { mode: 'automatic' });
    s.world.createCollider(R.ColliderDesc.cuboid(3, 1.5, 0.5).setTranslation(0, 1.5, -40));
    s.input.throttle = 1;
    s.run(8, (ss) => ss.tel.speed > 30 / 3.6);
    const v0 = s.speed();
    s.input.throttle = 0;
    let maxImpact = 0;
    runChecked(s, 4, (ss) => {
      if (ss.steps % 2 === 0) maxImpact = Math.max(maxImpact, ss.tel.impact);
    });
    log('box impact at', (v0 * 3.6).toFixed(1), 'km/h: max telemetry.impact (m/s)', maxImpact.toFixed(2), 'final speed', s.speed().toFixed(2), 'front z', (s.pos().z - DEFAULT_CAR.length / 2).toFixed(2));
    expect(maxImpact).toBeGreaterThan(4);
    expect(Math.abs(s.speed())).toBeLessThan(1);
    expect(s.pos().z - DEFAULT_CAR.length / 2).toBeGreaterThan(-39.6);
  });

  test('ground sampler returning false freezes the car (no NaNs) and it resumes when data arrives', () => {
    const ground = flat();
    let loaded = false;
    ground.available = () => loaded;
    const s = new Sim(R, ground, { mode: 'automatic' });
    const p0 = s.pos();
    s.input.throttle = 1;
    runChecked(s, 3);
    expect(s.car.extra.frozen).toBe(true);
    expect(dist3(s.pos(), p0)).toBeLessThan(0.05);
    loaded = true;
    s.car.teleport(0, 0, 0);
    runChecked(s, 3);
    expect(s.car.extra.frozen).toBe(false);
    expect(s.speed()).toBeGreaterThan(5);
    // driving into an unloaded area stops (holds) the car
    ground.available = (_x, z) => z > -60;
    runChecked(s, 8);
    expect(s.car.extra.frozen).toBe(true);
    expect(finiteState(s.car)).toBe(true);
    log('freeze: held at z', s.pos().z.toFixed(1));
  });

  test('teleported before ground data exists → seated on the terrain (at 560 m) once it loads; ground jumping up 1 m under the car is handled', () => {
    let loaded = false, offset = 560;
    const ground = new FnGround((x, z) => offset + 0.02 * x + 0.01 * z);
    ground.available = () => loaded;
    const s = new Sim(R, ground, { mode: 'manual' });
    runChecked(s, 1);
    expect(s.car.extra.frozen).toBe(true);
    loaded = true;
    let maxV = 0;
    runChecked(s, 3, (ss) => {
      const v = ss.car.body.linvel();
      maxV = Math.max(maxV, Math.hypot(v.x, v.y, v.z));
    });
    const y1 = s.pos().y;
    log('late ground: seated at y', y1.toFixed(2), 'max |v| while settling', maxV.toFixed(3));
    expect(Math.abs(y1 - (offset + 0.726))).toBeLessThan(0.05);
    expect(maxV).toBeLessThan(0.5);
    offset += 1; // terrain refinement moves the ground up by 1 m
    maxV = 0;
    runChecked(s, 3, (ss) => {
      const v = ss.car.body.linvel();
      maxV = Math.max(maxV, Math.hypot(v.x, v.y, v.z));
    });
    log('ground +1 m: y', s.pos().y.toFixed(2), 'max |v|', maxV.toFixed(2));
    expect(Math.abs(s.pos().y - (offset + 0.726))).toBeLessThan(0.05);
    expect(maxV).toBeLessThan(3);
  });

  test('rollover is recoverable with teleport', () => {
    const s = new Sim(R, flat(), { mode: 'automatic' });
    // flip it onto its roof
    s.car.body.setRotation({ x: 0, y: 0, z: 1, w: 0 }, true);
    s.car.body.setTranslation({ x: 0, y: 2, z: 0 }, true);
    runChecked(s, 4);
    const y = s.pos().y;
    log('upside down resting height (m)', y.toFixed(2));
    expect(y).toBeGreaterThan(0.3); // roof on the ground, not sunk
    s.car.teleport(5, 5, 1);
    runChecked(s, 2);
    const r = s.car.body.rotation();
    expect(1 - 2 * (r.x * r.x + r.z * r.z)).toBeGreaterThan(0.99);
  });
});

function scriptedDrive(): number[] {
  const ground = new FnGround((x, z) => 2 * Math.sin(x * 0.02) + 1.5 * Math.cos(z * 0.015) + 0.03 * Math.sin(x * 1.3 + z * 0.7));
  const s = new Sim(R, ground, { mode: 'manual-autoclutch' });
  s.run(60, (ss) => {
    const t = ss.t;
    ss.input.throttle = 0.5 + 0.5 * Math.sin(t * 0.3);
    ss.input.brake = t % 15 > 12 ? 0.6 : 0;
    ss.input.steer = 0.6 * Math.sin(t * 0.4);
    ss.input.steerAnalog = true;
    if (ss.steps % 60 === 0) {
      if (ss.tel.rpm > 4500 && ss.tel.gear < 5) ss.input.shiftUp = true;
      else if (ss.tel.rpm < 1400 && ss.tel.gear > 1) ss.input.shiftDown = true;
    }
  });
  const p = s.car.body.translation(), q = s.car.body.rotation();
  const out = [p.x, p.y, p.z, q.x, q.y, q.z, q.w, s.tel.rpm, s.tel.odometer];
  s.dispose();
  return out;
}

describe('determinism & cost', () => {
  test('a 60 s scripted drive is deterministic', () => {
    const a = scriptedDrive();
    const b = scriptedDrive();
    log('60 s drive end state', a.map((v) => v.toFixed(3)).join(', '));
    expect(a.every(Number.isFinite)).toBe(true);
    expect(b).toEqual(a);
    expect(a[8]).toBeGreaterThan(300); // actually drove somewhere
  });

  test('CPU cost per physics step', () => {
    const s = new Sim(R, new FnGround((x, z) => 0.05 * Math.sin(x) * Math.cos(z * 0.7)), { mode: 'automatic' });
    s.input.throttle = 0.6;
    s.input.steer = 0.3;
    s.input.steerAnalog = true;
    s.car.setInput(s.input);
    s.run(1);
    const N = 6000;
    let tVeh = 0, tAll = 0;
    for (let k = 0; k < N; k++) {
      const a = performance.now();
      s.car.prePhysics(H);
      const b = performance.now();
      s.world.step();
      const c = performance.now();
      s.car.postPhysics(H);
      const d = performance.now();
      tVeh += b - a + (d - c);
      tAll += d - a;
    }
    log('per step: vehicle code (ms)', (tVeh / N).toFixed(4), 'incl. world.step (ms)', (tAll / N).toFixed(4));
    expect(tVeh / N).toBeLessThan(0.1);
  });
});

// ───────────────────────── ride & grip (play-test feedback) ─────────────────────────

/** 16 cm road edge: road |x| < 3.5 m at 0, terrain beyond 0.16 m lower, 10 cm transition */
const edgeGround = (h = 0.16) => (x: number) => {
  const a = Math.abs(x);
  return a < 3.5 ? 0 : a > 3.6 ? -h : (-h * (a - 3.5)) / 0.1;
};

function dropTest(lift: number) {
  const s = new Sim(R, flat(), { mode: 'automatic' });
  s.input.brake = 1;
  s.run(1);
  const t0 = s.car.body.translation();
  const rest = t0.y;
  s.car.body.setTranslation({ x: t0.x, y: rest + lift, z: t0.z }, true);
  s.car.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  const ys: number[] = [];
  const air = [0, 0, 0, 0];
  let landed = false, maxAirAfterLanding = 0;
  runChecked(s, 4, (ss) => {
    ys.push(ss.pos().y - rest);
    const l = ss.car.extra.wheelLoad;
    if (!landed && l[0] + l[1] + l[2] + l[3] > 0) landed = true;
    for (let i = 0; i < 4; i++) {
      air[i] = l[i] <= 0 ? air[i] + H : 0;
      if (landed) maxAirAfterLanding = Math.max(maxAirAfterLanding, air[i]);
    }
  });
  let cross = 0, sign = 0, wasBelow = false, up = 0, down = 0;
  for (const y of ys) {
    if (y < 0) wasBelow = true;
    if (wasBelow) up = Math.max(up, y);
    down = Math.min(down, y);
    const sg = y > 0.002 ? 1 : y < -0.002 ? -1 : 0;
    if (sg && sg !== sign) {
      if (sign) cross++;
      sign = sg;
    }
  }
  let k = ys.length;
  while (k > 0 && Math.abs(ys[k - 1]) < 0.005) k--;
  return { cross, up, down, settle: k * H, maxAirAfterLanding };
}

/** coast (neutral) across the 16 cm edge; returns ride metrics */
function edgeCrossing(angDeg: number, kmh: number, up: boolean) {
  const a = (angDeg * Math.PI) / 180;
  const heading = up ? -a : a;
  const x0 = up ? 3.6 + 4 * Math.sin(a) + 2 : 0;
  const s = new Sim(R, new FnGround(edgeGround()), { mode: 'automatic', x: x0, heading });
  s.input.brake = 1;
  s.run(0.3);
  s.input.brake = 0;
  s.input.gearSelect = 0;
  s.run(0.1);
  const v = kmh / 3.6;
  s.car.body.setLinvel({ x: Math.sin(heading) * v, y: 0, z: -Math.cos(heading) * v }, true);
  for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v / DEFAULT_CAR.wheelRadius;
  const car = s.car as unknown as { sGeo: Float64Array; travel: number };
  const air = [0, 0, 0, 0];
  let maxAir = 0, sumA2 = 0, n = 0, prevVy = 0, maxYawDev = 0;
  runChecked(s, 0.4 + 10 / v, (ss) => {
    const vy = ss.car.body.linvel().y;
    if (ss.steps > 50) {
      const acc = (vy - prevVy) / H;
      sumA2 += acc * acc;
      n++;
    }
    prevVy = vy;
    for (let i = 0; i < 4; i++) {
      // airborne although the ground is within reach of the suspension (not just hanging over the drop)
      air[i] = ss.car.extra.wheelLoad[i] <= 0 && car.sGeo[i] < car.travel - 0.01 ? air[i] + H : 0;
      maxAir = Math.max(maxAir, air[i]);
    }
    const r = ss.car.body.rotation();
    const hd = Math.atan2(-2 * (r.x * r.z + r.y * r.w), 1 - 2 * (r.x * r.x + r.y * r.y)) * -1;
    void hd;
    const fx = -2 * (r.x * r.z + r.y * r.w), fz = -(1 - 2 * (r.x * r.x + r.y * r.y));
    const dev = Math.abs(Math.atan2(fx * -Math.cos(heading) - fz * Math.sin(heading), fx * Math.sin(heading) + fz * -Math.cos(heading)));
    maxYawDev = Math.max(maxYawDev, dev);
  });
  return { maxAir, rmsG: Math.sqrt(sumA2 / Math.max(n, 1)) / 9.81, yawDevDeg: (maxYawDev * 180) / Math.PI, kmhEnd: s.speed() * 3.6 };
}

function cornerDigital(surface: Surface, kmh: number) {
  const s = new Sim(R, new FnGround(() => 0, () => surface));
  const v0 = kmh / 3.6;
  s.run(0.3);
  s.input.gearSelect = kmh > 35 ? 3 : 2;
  s.run(0.05);
  s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true);
  for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / DEFAULT_CAR.wheelRadius;
  let la = 0, yaw = 0, sp = 0, n = 0, slipF = 0, skid = 0;
  runChecked(s, 5, (ss) => {
    const k = ss.tel.speed * 3.6;
    ss.input.throttle = k < kmh - 1 ? 1 : 0; // digital throttle
    ss.input.steer = ss.t > 0.5 ? 1 : 0; // digital steer, keyboard assist on
    ss.input.steerAnalog = false;
    if (ss.t > 3) {
      ss.car.updateTelemetry(0);
      la += ss.tel.accelLat;
      yaw += ss.car.body.angvel().y;
      sp += ss.tel.speed;
      slipF += Math.abs(ss.tel.wheels[0].slipAngle) + Math.abs(ss.tel.wheels[1].slipAngle);
      skid += ss.tel.wheels[0].skid + ss.tel.wheels[1].skid;
      n++;
    }
  });
  return { latG: la / n, radius: Math.abs(sp / yaw), kmh: (sp / n) * 3.6, slipF: slipF / n / 2, skid: skid / n / 2 };
}

describe('ride: drops, kerbs and road edges', () => {
  test('0.3 m drop: ≤ 1.5 oscillations, small rebound, settles quickly, wheels back on the ground fast', () => {
    const d = dropTest(0.3);
    log('0.3 m drop: zero crossings', d.cross, 'max compression (m)', d.down.toFixed(3), 'rebound above rest (m)', d.up.toFixed(3), 'settle (s)', d.settle.toFixed(2), 'max wheel airtime after landing (s)', d.maxAirAfterLanding.toFixed(3));
    expect(d.cross).toBeLessThanOrEqual(3);
    expect(d.up).toBeLessThan(0.1);
    expect(d.settle).toBeLessThan(1.6);
    expect(d.maxAirAfterLanding).toBeLessThan(0.2);
  });

  test('small bounce and pitch are well damped (ζ ≈ 0.5–0.7)', () => {
    const d = dropTest(0.04);
    log('4 cm drop: compression', d.down.toFixed(3), 'overshoot', d.up.toFixed(4), 'crossings', d.cross);
    expect(d.up).toBeLessThan(0.25 * -d.down);
    expect(d.cross).toBeLessThanOrEqual(2);
    const s = new Sim(R, flat(), { mode: 'automatic' });
    s.input.brake = 1;
    s.run(1);
    s.car.body.setAngvel({ x: 0.5, y: 0, z: 0 }, true); // pitch kick
    const ps: number[] = [];
    runChecked(s, 2, (ss) => {
      ps.push(ss.car.body.rotation().x);
    });
    const peak = Math.max(...ps), trough = Math.min(...ps.slice(ps.indexOf(peak)));
    log('pitch kick: peak', peak.toFixed(4), 'opposite overshoot', trough.toFixed(4));
    expect(-trough).toBeLessThan(0.2 * peak);
  });

  test('16 cm road edge at 20/45/90° and 30/50 km/h, up and down: no long airtime, no loss of control', () => {
    const rows: string[] = [];
    for (const up of [false, true]) for (const ang of [20, 45, 90]) for (const kmh of [30, 50]) {
      const c = edgeCrossing(ang, kmh, up);
      rows.push(`${up ? 'up' : 'down'}${ang}@${kmh}: air ${c.maxAir.toFixed(3)} s, rms ${c.rmsG.toFixed(2)} g, yaw dev ${c.yawDevDeg.toFixed(1)}°, v ${c.kmhEnd.toFixed(0)}`);
      expect(c.maxAir).toBeLessThan(ang < 30 ? 0.25 : 0.17);
      expect(c.rmsG).toBeLessThan(1);
      expect(c.yawDevDeg).toBeLessThan(10);
      expect(c.kmhEnd).toBeGreaterThan(kmh * 0.7);
    }
    log('16 cm edge crossings:\n  ' + rows.join('\n  '));
  });

  test('mounting a 12 cm kerb at parking speed (idle creep) is smooth', () => {
    const s = new Sim(R, new FnGround((_x, z) => (z < -6 ? 0.12 : 0)));
    s.input.brake = 1;
    s.run(0.3);
    s.input.brake = 0;
    let maxA = 0, prev = 0, maxAir = 0;
    const air = [0, 0, 0, 0];
    runChecked(s, 8, (ss) => {
      ss.input.throttle = ss.t < 1 ? 0.25 : 0; // release the hold, then creep
      const vy = ss.car.body.linvel().y;
      maxA = Math.max(maxA, Math.abs(vy - prev) / H);
      prev = vy;
      for (let i = 0; i < 4; i++) {
        air[i] = ss.car.extra.wheelLoad[i] <= 0 ? air[i] + H : 0;
        maxAir = Math.max(maxAir, air[i]);
      }
    });
    log('12 cm kerb at creep: final z', s.pos().z.toFixed(1), 'max vertical accel (g)', (maxA / 9.81).toFixed(2), 'max wheel airtime (s)', maxAir.toFixed(3));
    expect(s.pos().z).toBeLessThan(-10); // all four wheels up
    expect(s.tel.engineRunning).toBe(true);
    expect(maxA / 9.81).toBeLessThan(1.5);
    expect(maxAir).toBeLessThan(0.05);
  });
});

describe('grip with keyboard inputs', () => {
  test('digital steering at 30/50 km/h follows the steer on asphalt (no plowing) and is clearly lower but usable on grass', () => {
    const rows: string[] = [];
    for (const kmh of [30, 50]) {
      const a = cornerDigital(Surface.Asphalt, kmh);
      const g = cornerDigital(Surface.Grass, kmh);
      rows.push(`${kmh} km/h asphalt: ${a.latG.toFixed(2)} g, R ${a.radius.toFixed(1)} m, front slip ${a.slipF.toFixed(3)} rad, skid ${a.skid.toFixed(2)} | grass: ${g.latG.toFixed(2)} g, R ${g.radius.toFixed(1)} m, slip ${g.slipF.toFixed(3)}, skid ${g.skid.toFixed(2)}`);
      expect(Math.abs(a.latG)).toBeGreaterThan(0.8);
      expect(a.slipF).toBeLessThan(0.14);
      expect(a.skid).toBeLessThan(0.3);
      expect(a.kmh).toBeGreaterThan(kmh - 3);
      expect(Math.abs(g.latG)).toBeGreaterThan(0.45);
      expect(Math.abs(g.latG)).toBeLessThan(0.68);
      expect(g.slipF).toBeLessThan(0.14);
    }
    log('digital-steer cornering:\n  ' + rows.join('\n  '));
  });

  test('90° junction turn at 28 km/h with keyboard steering stays planted', () => {
    const s = new Sim(R, flat());
    const v0 = 28 / 3.6;
    s.run(0.3);
    s.input.gearSelect = 2;
    s.run(0.05);
    s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true);
    for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / DEFAULT_CAR.wheelRadius;
    let turned = 0, maxSkid = 0, t90 = -1;
    runChecked(s, 6, (ss) => {
      const r = ss.car.body.rotation();
      const fx = -2 * (r.x * r.z + r.y * r.w), fz = -(1 - 2 * (r.x * r.x + r.y * r.y));
      turned = Math.atan2(fx, -fz); // heading, + = towards east (right turn)
      ss.input.throttle = ss.tel.speed * 3.6 < 27 ? 1 : 0;
      ss.input.steer = turned < Math.PI / 2 - 0.15 ? 1 : 0;
      ss.input.steerAnalog = false;
      for (const w of ss.tel.wheels) maxSkid = Math.max(maxSkid, w.skid);
      if (t90 < 0 && turned > Math.PI / 2 - 0.05) t90 = ss.t;
    });
    const p = s.pos();
    log('90° junction at 28 km/h: time to turn (s)', t90.toFixed(2), 'final heading (deg)', ((turned * 180) / Math.PI).toFixed(0), 'max skid', maxSkid.toFixed(2), 'lateral offset at the end (m)', p.x.toFixed(1));
    expect(t90).toBeGreaterThan(0);
    expect(t90).toBeLessThan(3.5);
    expect(Math.abs((turned * 180) / Math.PI - 90)).toBeLessThan(15);
    expect(maxSkid).toBeLessThan(0.4);
  });

  test('digital full-throttle launch hooks up (0–50 ≤ 4.5 s, no smoke) and digital braking 50–0 ≤ 11 m', () => {
    const s = new Sim(R, flat());
    s.input.brake = 1;
    s.run(0.3);
    s.input.brake = 0;
    s.input.throttle = 1;
    let t50 = -1, skid = 0, n = 0, last = -9;
    const t0 = s.t;
    runChecked(s, 8, (ss) => {
      if (ss.tel.rpm > 6000 && ss.tel.gear < 6 && ss.t - last > 0.8) {
        ss.input.shiftUp = true;
        last = ss.t;
      }
      for (const w of ss.tel.wheels) {
        skid += w.skid;
        n++;
      }
      if (t50 < 0 && ss.tel.speed * 3.6 >= 50) t50 = ss.t - t0;
      return t50 > 0;
    });
    const b = new Sim(R, flat(), { mode: 'manual' });
    const v0 = 50 / 3.6;
    b.run(0.3);
    b.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true);
    for (let i = 0; i < 4; i++) b.car.extra.wheelOmega[i] = v0 / DEFAULT_CAR.wheelRadius;
    const z0 = b.pos().z;
    b.input.brake = 1; // digital
    runChecked(b, 5, (ss) => ss.car.body.linvel().z > -0.03);
    const dist = z0 - b.pos().z;
    log('digital launch 0-50 (s)', t50.toFixed(2), 'mean wheel skid', (skid / n).toFixed(3), '| digital brake 50-0 (m)', dist.toFixed(2));
    expect(t50).toBeGreaterThan(0);
    expect(t50).toBeLessThan(4.5);
    expect(skid / n).toBeLessThan(0.05);
    expect(dist).toBeLessThan(11);
  });

  test('grass: climb a 15 % slope from standstill and turn around in a bumpy field', () => {
    const s = new Sim(R, new FnGround((_x, z) => (z < -5 ? (-5 - z) * 0.15 : 0), () => Surface.Grass));
    s.input.brake = 1;
    s.run(0.5);
    s.input.brake = 0;
    s.input.throttle = 1;
    let last = -9;
    runChecked(s, 10, (ss) => {
      if (ss.tel.rpm > 5000 && ss.tel.gear < 3 && ss.t - last > 1) {
        ss.input.shiftUp = true;
        last = ss.t;
      }
    });
    log('15 % grass climb: distance in 10 s (m)', (-s.pos().z).toFixed(0), 'speed', (s.speed() * 3.6).toFixed(0));
    expect(-s.pos().z).toBeGreaterThan(40);
    const f = new Sim(R, new FnGround((x, z) => 0.05 * Math.sin(x * 0.8) * Math.cos(z * 0.6) + 0.03 * Math.sin(z * 2.1 + x), () => Surface.Grass));
    f.input.brake = 1;
    f.run(0.3);
    f.input.brake = 0;
    let maxW = 0;
    last = -9;
    runChecked(f, 16, (ss) => {
      ss.input.throttle = ss.tel.speed * 3.6 < 40 ? 1 : 0;
      if (ss.tel.rpm > 4500 && ss.tel.gear < 3 && ss.t - last > 1) {
        ss.input.shiftUp = true;
        last = ss.t;
      }
      ss.input.steer = ss.t > 6 && ss.t < 12.5 ? 1 : 0;
      const w = ss.car.body.angvel();
      maxW = Math.max(maxW, Math.hypot(w.x, w.z));
    });
    const r = f.car.body.rotation();
    const fz = -(1 - 2 * (r.x * r.x + r.y * r.y));
    log('grass field at 40 km/h: heading after the turn, forward.z =', fz.toFixed(2), 'max roll/pitch rate', maxW.toFixed(2));
    expect(fz).toBeGreaterThan(0.5); // turned around (now heading south-ish)
    expect(maxW).toBeLessThan(1.5); // busy on rough grass, but no pogo / rollover tendency
  });
});

// ───────────────────── imperfect ground, touch / stick steering, ESC (play-test 2) ─────────────────────

/** side-slip angle at the rear axle (0 for a car following its wheels, whatever the radius) */
function sideSlip(s: Sim): number {
  const r = s.car.body.rotation(), v = s.car.body.linvel(), w = s.car.body.angvel(), c = s.car.body.worldCom();
  const fx = -2 * (r.x * r.z + r.y * r.w), fz = -(1 - 2 * (r.x * r.x + r.y * r.y));
  const rx = -fz, rz = fx;
  const t = s.car.body.translation(), hb = DEFAULT_CAR.wheelbase / 2;
  const px = t.x - fx * hb - c.x, pz = t.z - fz * hb - c.z; // rear axle midpoint relative to the CoM
  const vpx = v.x + w.y * pz, vpz = v.z - w.y * px;
  const vf = vpx * fx + vpz * fz, vl = vpx * rx + vpz * rz;
  return Math.atan2(vl, Math.max(Math.abs(vf), 1));
}

/** coast north at `kmh` onto ground that changes at z < -15 */
function strike(ground: FnGround, kmh: number) {
  const s = new Sim(R, ground, { mode: 'automatic' });
  s.input.brake = 1;
  s.run(0.3);
  s.input.brake = 0;
  s.input.gearSelect = 0;
  s.run(0.05);
  const v = kmh / 3.6;
  s.car.body.setLinvel({ x: 0, y: 0, z: -v }, true);
  for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v / DEFAULT_CAR.wheelRadius;
  const car = s.car as unknown as { sGeo: Float64Array; travel: number };
  let maxVy = 0, maxPitch = 0, maxAir = 0, minUp = 1;
  const air = [0, 0, 0, 0];
  runChecked(s, 40 / Math.max(v, 5), (ss) => {
    maxVy = Math.max(maxVy, Math.abs(ss.car.body.linvel().y));
    const q = ss.car.body.rotation();
    maxPitch = Math.max(maxPitch, Math.abs(Math.asin(clampN(2 * (q.w * q.x - q.y * q.z)))));
    minUp = Math.min(minUp, 1 - 2 * (q.x * q.x + q.z * q.z));
    for (let i = 0; i < 4; i++) {
      air[i] = ss.car.extra.wheelLoad[i] <= 0 && car.sGeo[i] < car.travel - 0.01 ? air[i] + H : 0;
      maxAir = Math.max(maxAir, air[i]);
    }
  });
  return { maxVy, pitchDeg: (maxPitch * 180) / Math.PI, maxAir, minUp, kmhEnd: s.speed() * 3.6, z: s.pos().z };
}
const clampN = (x: number) => Math.max(-1, Math.min(1, x));

describe('imperfect ground never launches the car', () => {
  test('10 cm vertical step at 50/80/120 km/h: small vertical speed, no airtime, no rotation kick', () => {
    for (const kmh of [50, 80, 120]) {
      const r = strike(new FnGround((_x, z) => (z < -15 ? 0.1 : 0)), kmh);
      log(`10 cm step @${kmh}: body vy max ${r.maxVy.toFixed(2)} m/s, pitch ${r.pitchDeg.toFixed(1)}°, airtime ${r.maxAir.toFixed(3)} s, v end ${r.kmhEnd.toFixed(0)}`);
      expect(r.maxVy).toBeLessThan(1);
      expect(r.maxAir).toBeLessThan(0.1);
      expect(r.pitchDeg).toBeLessThan(5);
    }
  });

  test('30 cm step at 50 km/h: thump and speed loss, stays on its wheels; 1 m wall: stops, never flies', () => {
    const a = strike(new FnGround((_x, z) => (z < -15 ? 0.3 : 0)), 50);
    log(`30 cm step @50: vy ${a.maxVy.toFixed(2)}, pitch ${a.pitchDeg.toFixed(1)}°, min up.y ${a.minUp.toFixed(3)}, v end ${a.kmhEnd.toFixed(0)}`);
    expect(a.maxVy).toBeLessThan(2.5);
    expect(a.minUp).toBeGreaterThan(0.9);
    expect(a.kmhEnd).toBeLessThan(45);
    for (const kmh of [50, 80]) {
      const w = strike(new FnGround((_x, z) => (z < -15 ? 1 : 0)), kmh);
      log(`1 m wall @${kmh}: vy ${w.maxVy.toFixed(2)}, pitch ${w.pitchDeg.toFixed(1)}°, v end ${w.kmhEnd.toFixed(1)}, front at z ${(w.z - DEFAULT_CAR.length / 2).toFixed(2)}`);
      expect(Math.abs(w.kmhEnd)).toBeLessThan(3);
      expect(w.maxVy).toBeLessThan(0.5);
      expect(w.pitchDeg).toBeLessThan(5);
      expect(w.minUp).toBeGreaterThan(0.95);
    }
  });

  test('a stacked ribbon 5 cm / 30 cm / 1 m above the road (pavement, deck) does not capture the wheels', () => {
    for (const h of [0.05, 0.3, 1]) for (const kmh of [50, 80]) {
      const g = new FnGround(() => 0);
      g.overlay = (_x, z) => (z < -15 && z > -18 ? h : NaN);
      const r = strike(g, kmh);
      log(`ribbon +${h} m @${kmh}: vy ${r.maxVy.toFixed(2)}, pitch ${r.pitchDeg.toFixed(1)}°, v end ${r.kmhEnd.toFixed(0)}`);
      expect(r.maxVy).toBeLessThan(h < 0.1 ? 0.6 : 0.2);
      expect(r.kmhEnd).toBeGreaterThan(kmh * 0.9);
    }
  });
});

/** touch-style driving: digital pedals, analogue thumb stick (device 'stick'), automatic */
function touchSim(kmh: number, tuning?: Partial<VehicleTuning>, device: 'stick' | 'wheel' = 'stick') {
  const s = new Sim(R, flat(), { mode: 'automatic', tuning });
  const v0 = kmh / 3.6;
  s.run(0.3);
  s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true);
  for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / DEFAULT_CAR.wheelRadius;
  s.input.throttle = 0.01; // release the post-teleport hold
  s.run(0.05);
  s.input.steerAnalog = true;
  s.input.steerDevice = device;
  return s;
}

describe('touch / gamepad stick steering and stability control', () => {
  test('full stick at 50 km/h is range-limited to what the tyres can do (stick path); a real wheel stays 1:1', () => {
    const s = touchSim(50);
    let maxSlipF = 0, maxBeta = 0, la = 0, n = 0;
    runChecked(s, 4, (ss) => {
      ss.input.steer = 1;
      ss.input.throttle = ss.tel.speed * 3.6 < 49 ? 1 : 0;
      maxSlipF = Math.max(maxSlipF, Math.abs(ss.tel.wheels[0].slipAngle), Math.abs(ss.tel.wheels[1].slipAngle));
      maxBeta = Math.max(maxBeta, Math.abs(sideSlip(ss)));
      if (ss.t > 2.5) {
        la += ss.tel.accelLat;
        n++;
      }
    });
    log(`full stick @50: path ${s.car.extra.steerPath}, steer ${s.tel.steer.toFixed(2)} (limit ${s.car.extra.steerLimit.toFixed(2)}), lat ${(la / n).toFixed(2)} g, max front slip ${maxSlipF.toFixed(3)} rad, max side-slip ${(maxBeta * 57.3).toFixed(1)}°`);
    expect(s.car.extra.steerPath).toBe('stick');
    expect(s.tel.steer).toBeLessThan(0.4);
    expect(maxSlipF).toBeLessThan(0.16);
    expect(maxBeta).toBeLessThan(0.1);
    expect(Math.abs(la / n)).toBeGreaterThan(0.7);
    const w = touchSim(50, undefined, 'wheel');
    w.input.steer = 0.5;
    w.run(0.5);
    expect(w.car.extra.steerPath).toBe('wheel');
    expect(w.tel.steer).toBeCloseTo(0.5, 1);
  });

  test('ESC: a lift-off flick + brake at 100 km/h (1:1 wheel input) spins without ESC, stays controlled with it', () => {
    const run = (esc: boolean) => {
      const s = touchSim(100, { stabilityControl: esc }, 'wheel');
      let maxBeta = 0, escSeen = false;
      runChecked(s, 4, (ss) => {
        ss.input.throttle = 0;
        ss.input.steer = ss.t < 0.4 ? 0 : ss.t < 1.0 ? 0.25 : ss.t < 1.8 ? -0.25 : 0;
        ss.input.brake = ss.t > 1.0 && ss.t < 2 ? 0.5 : 0;
        maxBeta = Math.max(maxBeta, Math.abs(sideSlip(ss)));
        if (ss.car.extra.escActive) escSeen = true;
      });
      return { maxBeta, escSeen, v: s.speed() * 3.6 };
    };
    const off = run(false), on = run(true);
    log(`flick @100: max rear side-slip ESC off ${(off.maxBeta * 57.3).toFixed(1)}° (end ${off.v.toFixed(0)} km/h), ESC on ${(on.maxBeta * 57.3).toFixed(1)}° (end ${on.v.toFixed(0)} km/h, intervened ${on.escSeen})`);
    expect(off.maxBeta).toBeGreaterThan(0.4); // spins
    expect(on.escSeen).toBe(true);
    expect(on.maxBeta).toBeLessThan(0.15);
  });

  test('deliberate full stick at 80 km/h: tight but controlled line, no spin; braking in the corner stays stable', () => {
    const s = touchSim(80);
    let maxBeta = 0, maxYaw = 0;
    runChecked(s, 5, (ss) => {
      ss.input.steer = 1;
      ss.input.throttle = 0;
      ss.input.brake = ss.t > 2 && ss.t < 3.5 ? 1 : 0; // digital brake mid-corner
      maxBeta = Math.max(maxBeta, Math.abs(sideSlip(ss)));
      maxYaw = Math.max(maxYaw, Math.abs(ss.car.body.angvel().y));
    });
    log(`full stick @80 + brake in the corner: max side-slip ${(maxBeta * 57.3).toFixed(1)}°, max yaw rate ${maxYaw.toFixed(2)} rad/s`);
    expect(maxBeta).toBeLessThan(0.2); // at the limit under ABS braking, no spin
    expect(maxYaw).toBeLessThan(1.2);
  });

  test('touch-style manoeuvres: lane change @50, junction @30, roundabout @33, emergency stop @80 while steering', () => {
    // lane change: fast full deflections, release to centre
    const lc = touchSim(50);
    let b1 = 0, sk1 = 0;
    runChecked(lc, 4, (ss) => {
      ss.input.throttle = ss.tel.speed * 3.6 < 49 ? 1 : 0;
      ss.input.steer = ss.t < 0.5 ? 0 : ss.t < 0.9 ? 1 : ss.t < 1.5 ? -1 : 0;
      b1 = Math.max(b1, Math.abs(sideSlip(ss)));
      for (const w of ss.tel.wheels) sk1 = Math.max(sk1, w.skid);
    });
    const lat = lc.pos().x;
    // junction: full stick until 90° turned
    const j = touchSim(30);
    let b2 = 0, sk2 = 0, turned = 0;
    runChecked(j, 5, (ss) => {
      const r = ss.car.body.rotation();
      turned = Math.atan2(-2 * (r.x * r.z + r.y * r.w), 1 - 2 * (r.x * r.x + r.y * r.y));
      ss.input.steer = turned < Math.PI / 2 - 0.15 ? 1 : 0;
      ss.input.throttle = ss.tel.speed * 3.6 < 29 ? 1 : 0;
      b2 = Math.max(b2, Math.abs(sideSlip(ss)));
      for (const w of ss.tel.wheels) sk2 = Math.max(sk2, w.skid);
    });
    // roundabout: 0.7 stick at 33 km/h for a full circle
    const rb = touchSim(33);
    let b3 = 0, sk3 = 0;
    runChecked(rb, 10, (ss) => {
      ss.input.steer = 0.7;
      ss.input.throttle = ss.tel.speed * 3.6 < 32 ? 1 : 0;
      b3 = Math.max(b3, Math.abs(sideSlip(ss)));
      for (const w of ss.tel.wheels) sk3 = Math.max(sk3, w.skid);
    });
    // emergency stop from 80 while steering half
    const es = touchSim(80);
    const p0 = es.pos();
    let b4 = 0;
    runChecked(es, 6, (ss) => {
      ss.input.throttle = 0;
      ss.input.brake = 1;
      ss.input.steer = 0.5;
      b4 = Math.max(b4, Math.abs(sideSlip(ss)));
      return ss.tel.speed < 0.05;
    });
    const stopDist = Math.hypot(es.pos().x - p0.x, es.pos().z - p0.z);
    log(`lane change @50: max side-slip ${(b1 * 57.3).toFixed(1)}°, max skid ${sk1.toFixed(2)}, lateral move ${lat.toFixed(1)} m | junction @30: side-slip ${(b2 * 57.3).toFixed(1)}°, skid ${sk2.toFixed(2)} | roundabout @33: side-slip ${(b3 * 57.3).toFixed(1)}°, skid ${sk3.toFixed(2)} | emergency stop @80 steering: ${stopDist.toFixed(1)} m, side-slip ${(b4 * 57.3).toFixed(1)}°`);
    for (const b of [b1, b2, b3, b4]) expect(b).toBeLessThan(0.1);
    for (const sk of [sk1, sk2, sk3]) expect(sk).toBeLessThan(0.5);
    expect(Math.abs(lat)).toBeGreaterThan(1);
    expect(stopDist).toBeLessThan(36);
  });
});
