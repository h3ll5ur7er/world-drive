/**
 * Wording of the flight lesson: every task line and examiner remark, for the keyboard or the
 * on-screen touch controls (src/flight/controls.ts), in the units the flight HUD shows
 * (src/ui/flightHud.ts: km/h + m, or kt + ft for the 'mph' setting).
 * Limits: a task line ≤ 70 characters, a remark ≤ 60 (small HUD card on a phone).
 */

export const TASK_MAX = 70;
export const REMARK_MAX = 60;

/** control names as the player sees them */
interface Names {
  engines: string;
  flapsDown: string;
  flapsUp: string;
  parkingBrake: string;
  fullThrottle: string;
  moreThrottle: string;
  lessThrottle: string;
  idle: string;
  pull: string;
  push: string;
  pitch: string;
  left: string;
  right: string;
  roll: string;
  brake: string;
  gear: string;
  autopilot: string;
  reset: string;
}

const KEYS: Names = {
  engines: 'press I',
  flapsDown: 'press ]',
  flapsUp: 'press [',
  parkingBrake: 'press Space',
  fullThrottle: 'press Home',
  moreThrottle: 'Shift',
  lessThrottle: 'V',
  idle: 'End',
  pull: 'S',
  push: 'W',
  pitch: 'S/W',
  left: 'A',
  right: 'D',
  roll: 'A/D',
  brake: 'B',
  gear: 'X',
  autopilot: 'Z',
  reset: 'Backspace',
};

const TOUCH: Names = {
  engines: 'tap ⏻ ENG',
  flapsDown: 'tap FLAP +',
  flapsUp: 'tap FLAP −',
  parkingBrake: 'tap P-BRK',
  fullThrottle: 'slide the throttle to the top',
  moreThrottle: 'throttle up',
  lessThrottle: 'throttle down',
  idle: 'throttle to the bottom',
  pull: 'stick down',
  push: 'stick up',
  pitch: 'the stick',
  left: 'stick left',
  right: 'stick right',
  roll: 'the stick',
  brake: 'BRAKE',
  gear: 'GEAR',
  autopilot: 'HOLD',
  reset: 'Reset',
};

export type Units = 'kmh' | 'mph';

/** All lesson texts for one control scheme and unit system. */
export class LessonWords {
  readonly n: Names;
  readonly touch: boolean;
  readonly metric: boolean;

  constructor(touch: boolean, units: Units, resetLabel?: string) {
    this.touch = touch;
    this.metric = units !== 'mph';
    this.n = { ...(touch ? TOUCH : KEYS) };
    if (resetLabel) this.n.reset = resetLabel;
  }

  /** airspeed as the HUD speed tape shows it, rounded to 5 */
  speed(ms: number): string {
    return this.metric ? `${Math.round((ms * 3.6) / 5) * 5} km/h` : `${Math.round((ms * 1.943844) / 5) * 5} kt`;
  }
  /** altitude / height as the HUD altitude tape shows it (10 m / 100 ft) */
  height(m: number): string {
    return this.metric ? `${Math.round(m / 10) * 10} m` : `${Math.round((m * 3.28084) / 100) * 100} ft`;
  }
  heading(rad: number): string {
    let d = Math.round((rad * 180) / Math.PI) % 360;
    if (d < 0) d += 360;
    if (d === 0) d = 360;
    return `${String(d).padStart(3, '0')}°`;
  }

  // ── part 1 ──
  intro(): string {
    return 'Flight lesson: follow the card, one step at a time';
  }
  engines(): string {
    return `Start the engines: ${this.n.engines}`;
  }
  takeoffFlaps(): string {
    return `Set take-off flaps 1: ${this.n.flapsDown} once`;
  }
  tooMuchFlap(): string {
    return `Flaps 1 is enough: ${this.n.flapsUp}`;
  }
  parkingBrake(): string {
    return `Release the parking brake: ${this.n.parkingBrake}`;
  }
  fullThrottle(): string {
    return this.touch ? 'Full throttle: slide the throttle to the top' : 'Full throttle: press Home (or hold Shift)';
  }
  takeoff(vr: number): string {
    return this.touch
      ? `Roll straight. At ${this.speed(vr)} drag the stick down gently`
      : `Keep straight with Q/E. At ${this.speed(vr)} pull up gently: S`;
  }
  rotate(): string {
    return this.touch ? 'Rotate now: stick down gently' : 'Rotate now: pull back gently (S)';
  }
  waitForSpeed(): string {
    return 'Not yet: wait for the speed';
  }
  keepFullPower(): string {
    return this.touch ? 'Keep the throttle at the top' : 'Keep full throttle (Home)';
  }
  centreline(): string {
    return this.touch ? 'Drifting off the centreline' : 'Back to the centreline: steer with Q/E';
  }
  clean(): string {
    return this.touch ? 'Climbing: tap GEAR, then FLAP − to raise the flaps' : 'Climbing: gear up (X), then flaps up ([)';
  }
  /** `alt` above sea level (what the altitude tape shows), `rel` above the field */
  climb(alt: number, rel: number, v: number): string {
    if (Math.abs(alt - rel) < 15) return `Climb to ${this.height(alt)} at ${this.speed(v)}: nose with ${this.n.pitch}`;
    return `Climb to ${this.height(alt)} (${this.height(rel)} up) at ${this.speed(v)}`;
  }
  speedLowClimb(): string {
    return `Speed low: lower the nose (${this.n.push})`;
  }
  speedHighClimb(): string {
    return `Speed high: raise the nose (${this.n.pull})`;
  }
  level(alt: number): string {
    return this.touch
      ? `Level off at ${this.height(alt)}, throttle back to about 60%`
      : `Level off at ${this.height(alt)} (W), throttle back to 60% (V)`;
  }
  tooHighLevel(alt: number): string {
    return `Too high: descend to ${this.height(alt)}`;
  }
  tooLowLevel(alt: number): string {
    return `Too low: climb back to ${this.height(alt)}`;
  }
  holdIt(): string {
    return 'Good, hold it there';
  }
  turn(left: boolean, hdg: number): string {
    return `Turn ${left ? 'left' : 'right'} to heading ${this.heading(hdg)}: bank about 25° (${left ? this.n.left : this.n.right})`;
  }
  rollOut(left: boolean): string {
    return `Roll out now: level the wings (${left ? this.n.right : this.n.left})`;
  }
  wrongWay(left: boolean): string {
    return `Wrong way: turn ${left ? 'left' : 'right'}`;
  }
  steepBank(): string {
    return 'Shallower: 30° of bank is plenty';
  }
  autopilotOn(): string {
    return `Switch the autopilot on: ${this.touch ? 'tap' : 'press'} ${this.n.autopilot}`;
  }
  autopilotWatch(): string {
    return 'Hands off: the autopilot holds height and heading';
  }
  autopilotBackOn(): string {
    return `Leave it on a moment: ${this.n.autopilot} again`;
  }
  autopilotOff(): string {
    return `Take over: ${this.touch ? 'tap' : 'press'} ${this.n.autopilot} again`;
  }
  partOneDone(): string {
    return 'Part 1 done. Next: approach and landing';
  }

  // ── part 2 ──
  gear(rw: string): string {
    return `On final for runway ${rw}. Gear down: ${this.touch ? 'tap' : 'press'} ${this.n.gear}`;
  }
  autolandTip(): string {
    return `Tip: ${this.n.autopilot} lets the autopilot land (half points)`;
  }
  fullFlaps(max: number): string {
    return `Full flaps: ${this.n.flapsDown} until flaps ${max}`;
  }
  slow(v: number): string {
    return `Slow to ${this.speed(v)}: ${this.touch ? 'slide the throttle back' : 'throttle back with V'}`;
  }
  tooSlow(): string {
    return `Too slow: add power (${this.n.moreThrottle})`;
  }
  tooFast(): string {
    return `Too fast: less power (${this.n.lessThrottle})`;
  }
  glide(): string {
    return this.touch
      ? 'Follow the glide path and centreline with the stick'
      : 'Follow the glide path: S/W for height, A/D to line up';
  }
  tooHigh(): string {
    return this.touch ? 'Too high: push the stick up a moment' : 'Too high: hold W a moment to sink faster';
  }
  tooLow(): string {
    return this.touch ? 'Too low: pull the stick down a moment' : 'Too low: hold S a moment to sink slower';
  }
  leftOfCentre(): string {
    return 'Left of the centreline: turn right';
  }
  rightOfCentre(): string {
    return 'Right of the centreline: turn left';
  }
  flare(): string {
    return this.touch
      ? 'Over the runway: throttle to the bottom, flare gently'
      : 'Over the runway: idle (End), then flare gently (S)';
  }
  flareNow(): string {
    return this.touch ? 'Idle and flare: stick down gently' : 'Idle (End) and flare: S gently';
  }
  idleNextTime(): string {
    return 'Next time: throttle to idle before touchdown';
  }
  firm(): string {
    return 'Firm touchdown: flare a little more';
  }
  stop(): string {
    return `Hold ${this.n.brake} to brake to a full stop`;
  }
  missed(): string {
    return `Missed the runway: ${this.touch ? 'tap' : 'press'} ${this.n.reset} to retry`;
  }
  autolanded(): string {
    return 'Autopilot landing: half the landing points';
  }

  // ── faults and watchdogs ──
  stallWarn(): string {
    return 'Stall warning: lower the nose, add power';
  }
  stallFault(): string {
    return 'Stalling too long: nose down at once';
  }
  bankFault(): string {
    return 'Over 45° of bank: far too steep';
  }
  overspeed(): string {
    return `Too fast: throttle back (${this.n.lessThrottle})`;
  }
  leftRunway(): string {
    return 'You ran off the runway';
  }
  sankBack(): string {
    return 'It sank back onto the runway: keep climbing';
  }
  gearCheck(): string {
    return `Gear still up: ${this.touch ? 'tap' : 'press'} ${this.n.gear}`;
  }
  gearFault(): string {
    return 'Gear still up below 60 m';
  }
  offRunway(): string {
    return 'You touched down off the runway';
  }
  crashed(): string {
    return `Crashed. ${this.touch ? 'Tap' : 'Press'} ${this.n.reset} to fly this part again`;
  }
  crashRemark(): string {
    return 'That one cost points. Try again';
  }
  waitPlacement(): string {
    return 'Stand by…';
  }
  done(): string {
    return 'Lesson complete';
  }
}

export const PRAISE = ['Good.', 'Nicely done.', 'Well flown.', 'Good, thank you.'];
