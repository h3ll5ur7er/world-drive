/**
 * Fixed-time signal controllers. A controller runs a cycle of phases; each
 * phase gets a slot  [red+amber][green][amber][all-red]  during which only its
 * approaches move. Everything else is red. Pure functions of time, so the
 * drawn lamps, the AI's view (signalAt / signalChangeIn) and the player
 * checks always agree.
 *
 * Pedestrian signals: people crossing an arm whose vehicles belong to phase p
 * get green from the end of p's slot until `PED_CLEAR` s before p's next
 * red+amber; the last `PED_FLASH` s of that window are reported as 'amber'
 * (flashing green: finish crossing, do not start).
 *
 * A mid-block pedestrian crossing is a 2-phase controller: phase 0 = vehicles,
 * phase 1 = the pedestrian phase (no vehicle approaches); the people crossing
 * use pedColor(0, t).
 */
import type { SignalColor } from '../sim/rules';

export const AMBER = 3;
export const ALL_RED = 2;
export const RED_AMBER = 1.5;
export const PED_CLEAR = 4;
export const PED_FLASH = 3;

export class SignalCtrl {
  /** start of each phase's slot within the cycle (s) */
  readonly start: number[] = [];
  readonly green: number[] = [];
  readonly cycle: number;
  /** red+amber duration (0 where not used) */
  readonly ra: number;

  constructor(
    greens: readonly number[],
    /** cycle offset, s (deterministic per junction so neighbours are not synchronised) */
    readonly offset: number,
    redAmber: boolean,
  ) {
    this.ra = redAmber ? RED_AMBER : 0;
    let t = 0;
    for (const g of greens) {
      this.start.push(t);
      this.green.push(g);
      t += this.ra + g + AMBER + ALL_RED;
    }
    this.cycle = t;
  }

  get phases(): number {
    return this.green.length;
  }

  /** time into phase p's slot, in [0, cycle) */
  private local(p: number, t: number): number {
    const c = this.cycle;
    let u = (t + this.offset - this.start[p]) % c;
    if (u < 0) u += c;
    return u;
  }

  color(p: number, t: number): SignalColor {
    if (p < 0 || p >= this.green.length) return 'off';
    const u = this.local(p, t);
    const ra = this.ra;
    if (u < ra) return 'redamber';
    const g = this.green[p];
    if (u < ra + g) return 'green';
    if (u < ra + g + AMBER) return 'amber';
    return 'red';
  }

  /** seconds until phase p's colour changes */
  changeIn(p: number, t: number): number {
    if (p < 0 || p >= this.green.length) return Infinity;
    const u = this.local(p, t);
    const ra = this.ra;
    const g = this.green[p];
    if (u < ra) return ra - u;
    if (u < ra + g) return ra + g - u;
    if (u < ra + g + AMBER) return ra + g + AMBER - u;
    return this.cycle - u;
  }

  /** numeric state for the shader: 0 off, 1 red, 2 amber, 3 red+amber, 4 green */
  code(p: number, t: number): number {
    if (p < 0 || p >= this.green.length) return 0;
    const u = this.local(p, t);
    const ra = this.ra;
    if (u < ra) return 3;
    const g = this.green[p];
    if (u < ra + g) return 4;
    if (u < ra + g + AMBER) return 2;
    return 1;
  }

  /** Pedestrian light for crossing an arm whose vehicles run in phase p. */
  pedColor(p: number, t: number): SignalColor {
    if (p < 0 || p >= this.green.length) return 'off';
    const u = this.local(p, t);
    const slotEnd = this.ra + this.green[p] + AMBER + ALL_RED;
    const winEnd = this.cycle - PED_CLEAR;
    if (u < slotEnd || u >= winEnd) return 'red';
    return u >= winEnd - PED_FLASH ? 'amber' : 'green';
  }

  /** shader code for a pedestrian head: 1 red, 4 green, 5 flashing green */
  pedCode(p: number, t: number): number {
    const c = this.pedColor(p, t);
    return c === 'green' ? 4 : c === 'amber' ? 5 : c === 'red' ? 1 : 0;
  }
}

/** Green time for a phase from the most important road in it (rank 1..5), s. */
export function greenFor(rank: number, single: boolean): number {
  const g = Math.min(25, Math.max(12, 10 + 3 * rank));
  return single ? Math.max(12, Math.round(g * 0.75)) : g;
}

/** Deterministic pseudo-random [0,1) from a position (cycle offsets, sparse fallback choices). */
export function hash01(x: number, z: number, salt = 0): number {
  let h = Math.imul(Math.round(x * 2) | 0, 0x27d4eb2d) ^ Math.imul(Math.round(z * 2) | 0, 0x165667b1) ^ Math.imul(salt + 1, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
