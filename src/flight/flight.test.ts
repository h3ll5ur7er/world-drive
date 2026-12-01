/**
 * Flight model checks on synthetic ground, for every aircraft type with per-type expectations.
 * Runway: x ∈ ±22 m, z ∈ ±1500 m (heading 0 = north = −z). Test pilots below use the autopilot
 * or simple feedback on the stick, as a player would.
 */
import { describe, expect, test } from 'vitest';
import * as THREE from 'three';
import { FlightModel, alphaPeak, airDensity } from './model';
import { AIRCRAFT, BUSINESS_JET, PISTON_TWIN, TURBOPROP, stallSpeedOf, type AircraftSpec } from './specs';
import { syntheticWorld, type SyntheticWorldOpts } from './testkit';
import { Aircraft } from './index';

const HZ = 120;

/** per-type expectations */
const EXPECT: Record<string, {
  stallClean: [number, number];
  stallFull: [number, number];
  toRollSL: [number, number];
  climbSL: [number, number];
  vy: number;
  landRoll: number;
  highField: number;
  highRoll: number;
}> = {
  [PISTON_TWIN.id]: { stallClean: [27, 33], stallFull: [23, 28], toRollSL: [150, 420], climbSL: [6, 12], vy: 50, landRoll: 550, highField: 2000, highRoll: 700 },
  [TURBOPROP.id]: { stallClean: [29.5, 35], stallFull: [25, 29.5], toRollSL: [200, 700], climbSL: [10, 16.5], vy: 65, landRoll: 700, highField: 4000, highRoll: 1300 },
  [BUSINESS_JET.id]: { stallClean: [44, 54], stallFull: [36, 44], toRollSL: [500, 1150], climbSL: [15, 32], vy: 110, landRoll: 1100, highField: 4000, highRoll: 2200 },
};

function world(o: SyntheticWorldOpts = {}) {
  return syntheticWorld(o);
}
function run(m: FlightModel, seconds: number, each?: (t: number) => boolean | void): number {
  const n = Math.round(seconds * HZ);
  for (let i = 0; i < n; i++) {
    if (each && each(i / HZ) === true) return i / HZ;
    m.step();
  }
  m.fillTelemetry();
  return seconds;
}
const finite = (m: FlightModel) =>
  [m.pos.x, m.pos.y, m.pos.z, m.vel.x, m.vel.y, m.vel.z, m.quat.x, m.quat.y, m.quat.z, m.quat.w, m.omega.x, m.omega.y, m.omega.z].every(Number.isFinite);

/** engines started, full power, rotate at Vr, return roll distance and lift-off speed (m stays climbing out) */
function takeoff(m: FlightModel, flaps = 1): { roll: number; vLof: number; maxX: number; hdgDev: number } {
  m.wake();
  m.setEngines(true);
  m.setFlaps(flaps);
  run(m, m.spec.startTime + 0.2);
  const z0 = m.pos.z;
  const x0 = m.pos.x;
  m.controls.throttle = 1;
  let roll = -1;
  let vLof = 0;
  let maxX = 0;
  let hdgDev = 0;
  let air = 0;
  run(m, 120, () => {
    maxX = Math.max(maxX, Math.abs(m.pos.x - x0));
    m.fillTelemetry();
    const h = m.telemetry.heading;
    hdgDev = Math.max(hdgDev, Math.min(h, Math.PI * 2 - h));
    if (m.airspeed >= m.spec.rotateSpeed) m.controls.pitch = 0.6;
    if (!m.wow) air += 1 / HZ;
    else air = 0;
    if (air > 0.3) {
      roll = z0 - m.pos.z;
      vLof = m.airspeed;
      m.controls.pitch = 0;
      return true;
    }
  });
  return { roll, vLof, maxX, hdgDev };
}

describe.each(AIRCRAFT.map((s) => [s.id, s] as [string, AircraftSpec]))('%s', (_id, spec) => {
  const ex = EXPECT[spec.id];

  test('trimmed level flight holds altitude ±5 m and speed hands-off for 60 s', () => {
    for (const [alt, v] of [[800, spec.cruiseSpeed * 0.85], [spec.cruiseAltitude, spec.cruiseSpeed]] as const) {
      const m = new FlightModel(spec, world());
      m.placeInAir(0, alt, 0, 1.0, v);
      let dy = 0;
      let dv = 0;
      run(m, 60, () => {
        dy = Math.max(dy, Math.abs(m.pos.y - alt));
        dv = Math.max(dv, Math.abs(m.airspeed - v));
      });
      expect(dy).toBeLessThan(5);
      expect(dv).toBeLessThan(2);
      expect(Math.abs(m.telemetry.roll)).toBeLessThan(0.02);
      expect(Math.abs(m.telemetry.heading - 1.0)).toBeLessThan(0.02);
    }
  });

  test('stall speed clean and with full flaps', () => {
    const measure = (flaps: number) => {
      const m = new FlightModel(spec, world());
      m.assists.stallProtection = false;
      m.placeInAir(0, 600, 0, 0, stallSpeedOf(spec, flaps) * 1.5, { gearDown: true, flaps });
      m.controls.throttle = 0;
      m.setAutopilot({ altitude: 600 });
      let vMin = 1e9;
      run(m, 90, () => {
        if (m.pos.y > 590) vMin = Math.min(vMin, m.airspeed);
      });
      return vMin * Math.sqrt(airDensity(600) / 1.225); // equivalent airspeed at sea level
    };
    const vc = measure(0);
    const vf = measure(3);
    expect(vc).toBeGreaterThan(ex.stallClean[0]);
    expect(vc).toBeLessThan(ex.stallClean[1]);
    expect(vf).toBeGreaterThan(ex.stallFull[0]);
    expect(vf).toBeLessThan(ex.stallFull[1]);
  });

  test('take-off roll at sea level, straight on the centreline hands-off', () => {
    const m = new FlightModel(spec, world());
    m.placeOnGround(0, 1450, 0);
    const r = takeoff(m);
    expect(r.roll).toBeGreaterThan(ex.toRollSL[0]);
    expect(r.roll).toBeLessThan(ex.toRollSL[1]);
    expect(r.vLof).toBeGreaterThan(stallSpeedOf(spec, 1) * 1.0);
    expect(r.maxX).toBeLessThan(0.5);
    expect(r.hdgDev).toBeLessThan(0.005);
    expect(m.crashed).toBe(false);
  });

  test(`take-off from a high field (${ex.highField} m) takes a longer roll but works`, () => {
    const m = new FlightModel(spec, world({ elevation: ex.highField }));
    m.placeOnGround(0, 1450, 0);
    const sl = new FlightModel(spec, world());
    sl.placeOnGround(0, 1450, 0);
    const rSL = takeoff(sl);
    const r = takeoff(m);
    expect(r.roll).toBeGreaterThan(rSL.roll * 1.2);
    expect(r.roll).toBeLessThan(ex.highRoll);
    // and it climbs away
    m.setGear(false);
    m.setAutopilot({ speed: r.vLof * 1.2, pitchForSpeed: true });
    const y0 = m.pos.y;
    run(m, 40);
    expect(m.pos.y - y0).toBeGreaterThan(40);
    expect(m.crashed).toBe(false);
  });

  test('climb rate at sea level at full power', () => {
    const m = new FlightModel(spec, world());
    m.placeInAir(0, 300, 0, 0, ex.vy, { gearDown: false, flaps: 0 });
    m.controls.throttle = 1;
    m.setAutopilot({ speed: ex.vy, pitchForSpeed: true });
    run(m, 20);
    const y0 = m.pos.y;
    run(m, 20);
    const roc = (m.pos.y - y0) / 20;
    expect(roc).toBeGreaterThan(ex.climbSL[0]);
    expect(roc).toBeLessThan(ex.climbSL[1]);
    expect(Math.abs(m.airspeed - ex.vy)).toBeLessThan(3);
  });

  test('reaches cruise speed at the cruise altitude, and still climbs near the service ceiling', () => {
    const m = new FlightModel(spec, world());
    m.placeInAir(0, spec.cruiseAltitude, 0, 0, spec.cruiseSpeed * 0.9);
    m.controls.throttle = 1;
    m.setAutopilot({ altitude: spec.cruiseAltitude, heading: 0 });
    run(m, 240);
    expect(m.airspeed).toBeGreaterThan(spec.cruiseSpeed * 0.98);
    expect(m.airspeed).toBeLessThan(spec.maxSpeed);
    expect(Math.abs(m.pos.y - spec.cruiseAltitude)).toBeLessThan(15);
    // near the ceiling: positive but small climb rate at best climb speed
    const c = new FlightModel(spec, world());
    const h = spec.serviceCeiling - 300;
    const vy = ex.vy * Math.sqrt(1.225 / airDensity(h));
    c.placeInAir(0, h, 0, 0, vy, { gearDown: false, flaps: 0 });
    c.controls.throttle = 1;
    c.setAutopilot({ speed: vy, pitchForSpeed: true });
    run(c, 20);
    const y0 = c.pos.y;
    run(c, 30);
    const roc = (c.pos.y - y0) / 30;
    expect(roc).toBeGreaterThan(0.3);
    expect(roc).toBeLessThan(ex.climbSL[0]);
  });

  test('scripted circuit: take off, climb, turn, descend, flare, land, stop on the runway', () => {
    const r = circuit(spec);
    expect(r.crashed).toBe('');
    expect(r.touchdownRate).toBeLessThan(3);
    expect(r.touchdownRate).toBeGreaterThan(0);
    expect(Math.abs(r.touchdownX)).toBeLessThan(15);
    expect(r.touchdownZ).toBeLessThan(1500);
    expect(r.touchdownZ).toBeGreaterThan(-1500);
    expect(r.roll).toBeLessThan(ex.landRoll);
    expect(r.stopZ).toBeGreaterThan(-1500);
    expect(Math.abs(r.stopX)).toBeLessThan(22);
    expect(r.stopped).toBe(true);
  });

  test('hard landing (> 6 m/s) crashes; a firm one does not', () => {
    for (const [vs, crash] of [[9, true], [2.5, false]] as const) {
      const m = new FlightModel(spec, world());
      m.placeInAir(0, spec.gear.height + 0.25, 0, 0, stallSpeedOf(spec, 3) * 1.25, { gearDown: true, flaps: 3 });
      m.controls.throttle = 0;
      m.vel.y = -vs;
      run(m, 4);
      expect(m.crashed).toBe(crash);
      if (crash) expect(m.crashCause).toBe('hard-landing');
      else expect(m.touchdownRate).toBeGreaterThan(1.5);
      // never through the ground
      expect(m.pos.y).toBeGreaterThan(0.3);
      expect(finite(m)).toBe(true);
    }
  });

  test('ditching in water crashes and comes to rest on the surface', () => {
    const m = new FlightModel(spec, world({ lakeX: [500, 5000] }));
    m.placeInAir(1500, 6, 0, Math.PI / 2, stallSpeedOf(spec, 2) * 1.3, { gearDown: false, flaps: 2 });
    m.setAutopilot({ altitude: -5 });
    run(m, 30);
    expect(m.crashed).toBe(true);
    expect(m.crashCause).toBe('water');
    expect(m.vel.length()).toBeLessThan(1);
    expect(m.pos.y).toBeGreaterThan(0);
    expect(finite(m)).toBe(true);
  });

  test('flying into a hill crashes and never passes through the terrain', () => {
    const w = world({ hill: [0, -2500, 1500, 400] });
    const m = new FlightModel(spec, w);
    m.placeInAir(0, 250, 0, 0, spec.cruiseSpeed * 0.8);
    let minClear = 1e9;
    run(m, 60, () => {
      minClear = Math.min(minClear, m.pos.y - w.height(m.pos.x, m.pos.z));
    });
    expect(m.crashed).toBe(true);
    expect(m.crashCause).toBe('terrain');
    expect(minClear).toBeGreaterThan(0);
    expect(m.vel.length()).toBeLessThan(1);
  });

  test('stall protection: full back stick at idle does not stall; the nose drops and it recovers', () => {
    const m = new FlightModel(spec, world());
    m.placeInAir(0, 1500, 0, 0, spec.cruiseSpeed * 0.6);
    m.controls.throttle = 0;
    m.controls.pitch = 1;
    const aP = alphaPeak(spec.cl0, spec.liftSlope, spec.clMax);
    let maxA = 0;
    let warned = false;
    run(m, 40, () => {
      maxA = Math.max(maxA, m.alpha);
      if (m.stallWarn) warned = true;
    });
    expect(warned).toBe(true);
    expect(maxA).toBeLessThan(aP);
    expect(m.airspeed).toBeGreaterThan(stallSpeedOf(spec) * 0.9);
    m.controls.pitch = 0;
    m.controls.throttle = 0.8;
    run(m, 30);
    expect(m.airspeed).toBeGreaterThan(stallSpeedOf(spec) * 1.1);
    expect(m.stallWarn).toBe(false);
    expect(m.crashed).toBe(false);
  });

  test('without protection a held pull really stalls (and the warning comes first)', () => {
    const m = new FlightModel(spec, world());
    m.assists.stallProtection = false;
    m.assists.attitudeHold = false;
    m.placeInAir(0, 1500, 0, 0, spec.cruiseSpeed * 0.6);
    m.controls.throttle = 0;
    m.controls.pitch = 1;
    const aP = alphaPeak(spec.cl0, spec.liftSlope, spec.clMax);
    let warnT = -1;
    let stallT = -1;
    run(m, 30, (t) => {
      if (warnT < 0 && m.stallWarn) warnT = t;
      if (stallT < 0 && m.alpha > aP) stallT = t;
    });
    expect(stallT).toBeGreaterThan(0);
    expect(warnT).toBeGreaterThan(0);
    expect(warnT).toBeLessThan(stallT);
  });

  test('autopilot holds heading, altitude and speed', () => {
    const m = new FlightModel(spec, world());
    m.placeInAir(0, 2000, 0, 0, spec.cruiseSpeed * 0.8);
    const tgt = { heading: Math.PI / 2, altitude: 2300, speed: spec.cruiseSpeed * 0.7 };
    m.setAutopilot(tgt);
    let maxBank = 0;
    run(m, 150, () => {
      maxBank = Math.max(maxBank, Math.abs(m.telemetry.roll));
      m.fillTelemetry();
    });
    expect(Math.abs(m.telemetry.heading - tgt.heading)).toBeLessThan(0.035);
    expect(Math.abs(m.pos.y - tgt.altitude)).toBeLessThan(10);
    expect(Math.abs(m.airspeed - tgt.speed)).toBeLessThan(2);
    expect(maxBank).toBeLessThan(0.5);
  });

  test('assisted turn: bank held after releasing the stick, rolls level below 8°, bank limited to 60°', () => {
    const m = new FlightModel(spec, world());
    m.placeInAir(0, 1500, 0, 0, spec.cruiseSpeed * 0.8);
    m.controls.roll = 1;
    let maxBank = 0;
    run(m, 6, () => {
      m.fillTelemetry();
      maxBank = Math.max(maxBank, m.telemetry.roll);
    });
    expect(maxBank).toBeLessThan(1.1);
    expect(maxBank).toBeGreaterThan(0.95);
    m.controls.roll = -0.5;
    run(m, 1.2);
    m.controls.roll = 0;
    m.fillTelemetry();
    const held = m.telemetry.roll;
    const y0 = m.pos.y;
    run(m, 20);
    expect(Math.abs(m.telemetry.roll - held)).toBeLessThan(0.03);
    expect(Math.abs(m.pos.y - y0)).toBeLessThan(25); // the pull is automatic
    // small bank → wings level
    m.controls.roll = -1;
    run(m, 4, () => {
      m.fillTelemetry();
      return m.telemetry.roll < 0.1;
    });
    m.controls.roll = 0;
    run(m, 10);
    expect(Math.abs(m.telemetry.roll)).toBeLessThan(0.01);
    // coordinated: little sideslip in the turn
    m.controls.roll = 0.6;
    let maxBeta = 0;
    run(m, 8, () => {
      maxBeta = Math.max(maxBeta, Math.abs(m.beta));
    });
    expect(maxBeta).toBeLessThan(0.03);
  });

  test('glide ratio with the engines off is 9.5–16', () => {
    const m = new FlightModel(spec, world());
    const vmd = Math.sqrt(((2 * spec.mass * 9.81) / (1.225 * spec.wingArea)) / Math.sqrt((spec.cd0 + spec.deadEngineCd) * Math.PI * spec.oswald * (spec.span ** 2 / spec.wingArea)));
    m.placeInAir(0, 3000, 0, 0, vmd, { gearDown: false, flaps: 0 });
    m.setEngines(false);
    m.setAutopilot({ speed: vmd, pitchForSpeed: true });
    run(m, 30);
    const p0 = m.pos.clone();
    run(m, 60);
    const ld = Math.hypot(m.pos.x - p0.x, m.pos.z - p0.z) / (p0.y - m.pos.y);
    expect(ld).toBeGreaterThan(9.5);
    expect(ld).toBeLessThan(16);
  });

  test('taxi: nose-wheel steering turns tightly at taxi speed; brakes stop it', () => {
    const m = new FlightModel(spec, world());
    m.placeOnGround(0, 1000, 0);
    m.wake();
    m.setEngines(true);
    run(m, spec.startTime + 0.2);
    m.controls.throttle = 0.6;
    run(m, 30, () => m.airspeed > 7);
    m.controls.throttle = 0.25;
    m.controls.yaw = 1;
    run(m, 3);
    m.fillTelemetry();
    const h0 = m.telemetry.heading;
    run(m, 2);
    m.fillTelemetry();
    let dh = m.telemetry.heading - h0;
    if (dh < -Math.PI) dh += Math.PI * 2;
    const radius = m.telemetry.groundSpeed / (dh / 2);
    expect(dh).toBeGreaterThan(0); // right turn
    expect(radius).toBeLessThan(spec.span * 2.2 + 8);
    expect(radius).toBeGreaterThan(3);
    m.controls.yaw = 0;
    m.controls.throttle = 0;
    m.controls.brake = 1;
    run(m, 8);
    expect(m.telemetry.groundSpeed).toBeLessThan(0.3);
    expect(m.crashed).toBe(false);
  });

  test('grass take-off rolls longer than on asphalt', () => {
    const a = new FlightModel(spec, world());
    a.placeOnGround(0, 1450, 0);
    const g = new FlightModel(spec, world({ runwayHalfWidth: 0, rough: 0.03 }));
    g.placeOnGround(0, 1450, 0);
    const ra = takeoff(a);
    const rg = takeoff(g);
    expect(rg.roll).toBeGreaterThan(ra.roll * 1.05);
    expect(g.crashed).toBe(false);
  });

  test('parked: settles on the gear level, sleeps, gear-up lever is locked out on the ground', () => {
    const m = new FlightModel(spec, world());
    m.placeOnGround(10, 900, 2.0);
    expect(m.asleep).toBe(true);
    expect(m.telemetry.onGround).toBe(true);
    expect(m.telemetry.agl).toBeLessThan(0.15);
    expect(Math.abs(m.telemetry.pitch)).toBeLessThan(0.03);
    expect(Math.abs(m.telemetry.roll)).toBeLessThan(0.01);
    expect(Math.abs(m.telemetry.heading - 2.0)).toBeLessThan(0.01);
    expect(m.telemetry.wheelBrakes).toBe(1);
    expect(m.telemetry.engineRunning).toBe(false);
    m.setGear(false);
    expect(m.gearLever).toBe(true);
  });
});

/** circuit flown by a test pilot (autopilot for the pattern, glide path following, exponential flare) */
function circuit(spec: AircraftSpec) {
  const m = new FlightModel(spec, world());
  m.placeOnGround(0, 1450, 0);
  takeoff(m);
  const vs3 = stallSpeedOf(spec, 3);
  const vPat = Math.max(stallSpeedOf(spec, 0) * 1.6, vs3 * 1.9);
  const vApp = vs3 * 1.3;
  const pat = 300;
  const aim = 1150;
  const glideTan = Math.tan((3 * Math.PI) / 180);
  let phase = 'climb';
  let tdZ = 0;
  let tdX = 0;
  let stopped = false;
  const gh = spec.gear.height;
  const R = Math.max(1800, vPat * 40);
  let lastPhase = '';
  const log: string[] = [];
  run(m, 900, (t) => {
    const p = m.pos;
    if (phase !== lastPhase || Math.abs((t % 20)) < 1e-6) {
      log.push(`${t.toFixed(0)} ${phase} x${p.x.toFixed(0)} y${p.y.toFixed(0)} z${p.z.toFixed(0)} V${m.airspeed.toFixed(0)} vs${m.vel.y.toFixed(1)}`);
      lastPhase = phase;
    }
    switch (phase) {
      case 'climb':
        if (p.y > 60) {
          m.setGear(false);
          m.setFlaps(0);
          m.setAutopilot({ heading: 0, altitude: pat, speed: vPat });
          phase = 'upwind';
        }
        break;
      case 'upwind':
        if (p.z < -R) {
          m.setAutopilot({ heading: (3 * Math.PI) / 2, altitude: pat, speed: vPat });
          phase = 'crosswind';
        }
        break;
      case 'crosswind':
        if (p.x < -R) {
          m.setAutopilot({ heading: Math.PI, altitude: pat, speed: vPat });
          phase = 'downwind';
        }
        break;
      case 'downwind':
        if (p.z > aim + (pat - gh) / glideTan + vApp * 6 - R * 0.2) {
          m.setGear(true);
          m.setFlaps(2);
          m.setAutopilot({ heading: Math.PI / 2, altitude: pat, speed: vApp * 1.15 });
          phase = 'base';
        }
        break;
      case 'base':
        if (p.x > -R * 0.35) {
          m.setFlaps(3);
          phase = 'final';
        }
        break;
      case 'final': {
        const zAhead = p.z - m.airspeed * 6;
        const tgt = gh + glideTan * Math.max(0, zAhead - aim);
        const hdg = Math.max(-0.5, Math.min(0.5, -0.006 * p.x - 0.06 * m.vel.x));
        m.setAutopilot({ heading: (hdg + Math.PI * 2) % (Math.PI * 2), altitude: tgt, speed: vApp });
        m.fillTelemetry();
        if (m.telemetry.agl < 9 && p.z < aim + 600) {
          m.controls.throttle = 0;
          phase = 'flare';
        }
        break;
      }
      case 'flare': {
        const hdg = Math.max(-0.2, Math.min(0.2, -0.004 * p.x - 0.05 * m.vel.x));
        m.setAutopilot({ heading: (hdg + Math.PI * 2) % (Math.PI * 2), altitude: gh - 2.5 });
        m.controls.throttle = 0;
        if (m.mainContact) {
          tdZ = p.z;
          tdX = p.x;
          m.setAutopilot(null);
          m.controls.brake = 1;
          m.controls.pitch = 0;
          m.setFlaps(0);
          phase = 'rollout';
        }
        break;
      }
      case 'rollout':
        m.controls.throttle = 0;
        m.controls.yaw = Math.max(-1, Math.min(1, -0.1 * p.x - 0.3 * m.vel.x));
        if (m.vel.length() < 0.2) {
          stopped = true;
          return true;
        }
        break;
    }
    if (m.crashed) return true;
  });
  return {
    crashed: m.crashCause,
    touchdownRate: m.touchdownRate,
    touchdownX: tdX,
    touchdownZ: tdZ,
    roll: tdZ - m.pos.z,
    stopZ: m.pos.z,
    stopX: m.pos.x,
    stopped,
    phase,
    log,
  };
}

test.skip('REPORT numbers', () => {
  for (const spec of AIRCRAFT) {
    const ex = EXPECT[spec.id];
    const m = new FlightModel(spec, world()); m.placeOnGround(0, 1450, 0); const r = takeoff(m);
    const h = new FlightModel(spec, world({ elevation: ex.highField })); h.placeOnGround(0, 1450, 0); const rh = takeoff(h);
    const c = new FlightModel(spec, world()); c.placeInAir(0, 300, 0, 0, ex.vy, { gearDown: false, flaps: 0 }); c.controls.throttle = 1; c.setAutopilot({ speed: ex.vy, pitchForSpeed: true }); run(c, 20); const y0 = c.pos.y; run(c, 20);
    const k = new FlightModel(spec, world()); k.placeInAir(0, spec.cruiseAltitude, 0, 0, spec.cruiseSpeed); k.controls.throttle = 1; k.setAutopilot({ altitude: spec.cruiseAltitude, heading: 0 }); run(k, 400);
    const ci = circuit(spec);
    console.log(spec.id, `TO roll ${r.roll.toFixed(0)} m (Vlof ${r.vLof.toFixed(1)}), at ${ex.highField} m: ${rh.roll.toFixed(0)} m; climb ${((c.pos.y - y0) / 20).toFixed(1)} m/s @${ex.vy}; vmax@cruiseAlt ${k.airspeed.toFixed(0)}; landing td ${ci.touchdownRate.toFixed(2)} m/s roll ${ci.roll.toFixed(0)} m; Vs ${stallSpeedOf(spec).toFixed(1)}/${stallSpeedOf(spec, 3).toFixed(1)}`);
  }
});

describe('general', () => {
  test('determinism: identical runs give identical states', () => {
    const go = () => {
      const m = new FlightModel(TURBOPROP, world({ rough: 0.05 }));
      m.placeOnGround(0, 1450, 0);
      takeoff(m);
      m.controls.roll = 0.4;
      run(m, 20);
      return [m.pos.x, m.pos.y, m.pos.z, m.quat.x, m.quat.y, m.vel.z];
    };
    expect(go()).toEqual(go());
  });

  test('no NaNs and sane telemetry where the ground is not loaded', () => {
    const m = new FlightModel(BUSINESS_JET, world({ loadedRadius: 100 }));
    m.placeInAir(50_000, 9000, -30_000, 2.0, 200);
    m.fillTelemetry();
    expect(Number.isFinite(m.telemetry.agl)).toBe(true);
    m.controls.roll = 0.5;
    m.controls.pitch = -0.3;
    run(m, 30);
    m.controls.roll = 0;
    m.controls.pitch = 0;
    run(m, 30);
    expect(finite(m)).toBe(true);
    for (const v of Object.values(m.telemetry)) if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
    expect(m.crashed).toBe(false);
    expect(m.telemetry.agl).toBeGreaterThan(1000);
  });

  test('cost: a flying step is cheap', () => {
    const m = new FlightModel(TURBOPROP, world());
    m.placeInAir(0, 80, 0, 0, 60, { gearDown: true, flaps: 2 }); // near the ground: contacts sampled
    const t0 = performance.now();
    for (let i = 0; i < 1200; i++) m.update(1 / 60); // 20 s
    const per = (performance.now() - t0) / 1200;
    expect(per).toBeLessThan(0.3);
  });

  test('Aircraft runs headless: placement, piloting with an injected input source, camera, door', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const ground = world();
    const a = new Aircraft({ scene, ground, camera, overlay: null as unknown as HTMLElement }, PISTON_TWIN);
    expect(a.spec).toBe(PISTON_TWIN);
    expect(new Aircraft({ scene, ground, camera, overlay: null as unknown as HTMLElement }).spec).toBe(AIRCRAFT[0]);
    expect(a.stallSpeed).toBeCloseTo(stallSpeedOf(PISTON_TWIN), 5);
    expect(a.maxSpeed).toBe(PISTON_TWIN.maxSpeed);
    a.placeOnGround(0, 1400, 0);
    const door = a.doorPosition(new THREE.Vector3());
    expect(door.x).toBeLessThan(-1.5);
    expect(Math.abs(door.y)).toBeLessThan(0.05);
    let full = false;
    a.setInputSource({
      read(o) {
        o.throttleSet = full ? 1 : NaN;
        o.gearToggle = false;
      },
    });
    a.setPiloted(true);
    expect(a.piloted).toBe(true);
    for (let i = 0; i < 60 * 3; i++) a.update(1 / 60);
    expect(a.telemetry.engineRunning).toBe(true);
    full = true;
    for (let i = 0; i < 60 * 8; i++) a.update(1 / 60);
    expect(a.telemetry.throttle).toBe(1);
    expect(a.telemetry.groundSpeed).toBeGreaterThan(10);
    // camera follows: behind the aircraft and above the ground
    expect(camera.position.distanceTo(a.group.position)).toBeLessThan(40);
    expect(camera.position.y).toBeGreaterThan(0.5);
    expect(a.inputState.throttleSet).toBe(1);
    a.cycleCamera();
    expect(a.cameraMode).toBe('cockpit');
    a.update(1 / 60);
    expect(camera.position.distanceTo(a.group.position)).toBeLessThan(6);
    a.setPiloted(false);
    a.dispose();
    expect(scene.children.includes(a.group)).toBe(false);
  });
});
