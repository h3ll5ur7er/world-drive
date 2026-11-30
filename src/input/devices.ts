/**
 * Gamepad / steering-wheel mapping tables and heuristics (isolated here so they
 * are easy to extend). Standard-mapping gamepads use the W3C layout; anything
 * else that looks like a wheel is mapped best-effort with auto-calibrated pedals.
 */

/** W3C standard-gamepad button indices by the labels used in BINDINGS. */
export const STANDARD_BUTTONS: Record<string, number> = {
  A: 0,
  B: 1,
  X: 2,
  Y: 3,
  LB: 4,
  RB: 5,
  LT: 6,
  RT: 7,
  Back: 8,
  Select: 8,
  Start: 9,
  L3: 10,
  R3: 11,
  'D-pad up': 12,
  'D-pad down': 13,
  'D-pad left': 14,
  'D-pad right': 15,
};

export const STANDARD_AXES = { leftX: 0, leftY: 1, rightX: 2, rightY: 3 } as const;

export interface WheelProfile {
  /** matched against Gamepad.id */
  match: RegExp;
  steer: number;
  /** pedal axes; -1 = absent. Values are auto-calibrated (rest position learnt). */
  throttle: number;
  brake: number;
  clutch: number;
  /** buttons for sequential shifting (paddles) */
  shiftUp: number;
  shiftDown: number;
  /** steering axis range covers this many degrees lock-to-lock (only informational) */
  rotation?: number;
}

/**
 * Known devices (as reported by Chromium/Firefox with mapping === ''). Axis
 * numbers differ between browsers/OSes, which is why pedals are additionally
 * auto-calibrated and the generic fallback guesses from the rest positions.
 */
export const WHEEL_PROFILES: WheelProfile[] = [
  { match: /G29|G923|Driving Force|G920|G27|G25/i, steer: 0, throttle: 2, brake: 3, clutch: 1, shiftUp: 4, shiftDown: 5, rotation: 900 },
  { match: /Thrustmaster|T300|T150|TMX|T248|T-GT|T500/i, steer: 0, throttle: 5, brake: 1, clutch: 6, shiftUp: 0, shiftDown: 1, rotation: 900 },
  { match: /Fanatec|CSL|ClubSport|Podium/i, steer: 0, throttle: 1, brake: 2, clutch: 5, shiftUp: 1, shiftDown: 0, rotation: 900 },
  { match: /Moza|Simucube|Simagic|Cammus/i, steer: 0, throttle: 2, brake: 3, clutch: 4, shiftUp: 1, shiftDown: 0, rotation: 900 },
];

/** heuristically decide whether a non-standard pad is a wheel */
export function looksLikeWheel(gp: Gamepad): boolean {
  return /wheel|racing|driving|G29|G920|G923|G27|Thrustmaster|T300|T150|TMX|Fanatec|Moza|Simucube|Simagic|Cammus|pedal/i.test(gp.id);
}

export function findWheelProfile(gp: Gamepad): WheelProfile {
  for (const p of WHEEL_PROFILES) if (p.match.test(gp.id)) return p;
  // generic: axis 0 steers, pedals are guessed later from rest positions
  return { match: /.*/, steer: 0, throttle: -2, brake: -2, clutch: -2, shiftUp: 4, shiftDown: 5 };
}

/**
 * Pedal axis auto-calibration: remembers the rest value of each axis (first
 * value seen, refined while the axis sits at an extreme) and maps travel away
 * from it to 0..1. Works for pedals that rest at +1, -1 or 0.
 */
export class PedalCalibration {
  private rest: number[] = [];
  private min: number[] = [];
  private max: number[] = [];
  reset(): void {
    this.rest.length = this.min.length = this.max.length = 0;
  }
  value(axis: number, raw: number): number {
    if (axis < 0 || !Number.isFinite(raw)) return 0;
    if (this.rest[axis] === undefined) {
      this.rest[axis] = raw;
      this.min[axis] = raw;
      this.max[axis] = raw;
    }
    if (raw < this.min[axis]) this.min[axis] = raw;
    if (raw > this.max[axis]) this.max[axis] = raw;
    const rest = this.rest[axis];
    // expected full travel: to the opposite extreme
    const full = rest > 0.5 ? rest + 1 : rest < -0.5 ? 1 - rest : 1;
    const travel = Math.abs(raw - rest) / Math.max(full, 0.2);
    return travel < 0.03 ? 0 : Math.min(1, (travel - 0.03) / 0.95);
  }
  /** axes (other than `exclude`) whose rest value sits at an extreme → likely pedals, in index order */
  guessPedals(gp: Gamepad, exclude: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < gp.axes.length; i++) {
      if (i === exclude) continue;
      const r = this.rest[i] ?? gp.axes[i];
      if (Math.abs(r) > 0.9) out.push(i);
    }
    return out;
  }
}

/** stick shaping: dead-zone + mild non-linearity (keeps full range) */
export function shapeStick(x: number, dead = 0.1, expo = 1.5): number {
  const a = Math.abs(x);
  if (a <= dead) return 0;
  const t = Math.min(1, (a - dead) / (1 - dead));
  return Math.sign(x) * Math.pow(t, expo);
}
