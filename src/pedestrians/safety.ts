/**
 * Pure road-safety logic for pedestrians: gap acceptance before crossing,
 * threat detection while crossing, the "stopping envelope" in front of a
 * moving vehicle (dodge) and instant resolution of footprint overlaps.
 *
 * Frame: +X east, +Z south; compass heading h: forward = (sin h, -cos h),
 * right = (cos h, sin h).
 */
import type { Actor } from '../sim/actors';

/** pedestrian footprint half extent, m */
export const PED_R = 0.3;
/** braking a learner (or AI) is expected to manage comfortably, m/s² */
export const NORMAL_DECEL = 4;
/** reaction time assumed for the stopping distance, s */
export const REACTION = 1.0;
/** extra metres on top of the stopping distance before anyone steps out */
export const STOP_MARGIN = 3;

export function stoppingDistance(v: number, decel = NORMAL_DECEL, reaction = REACTION): number {
  const a = v < 0 ? -v : v;
  return a * reaction + (a * a) / (2 * decel);
}

/** Rectangle swept by a crossing: centre, unit direction of the crossing, half extents. */
export interface Corridor {
  cx: number;
  cz: number;
  /** unit vector of the crossing (from the start kerb to the far kerb) */
  dx: number;
  dz: number;
  /** half the crossing length (+ a little) */
  halfLen: number;
  /** half width along the road (pedestrian + buffer) */
  halfWid: number;
}

export interface Interval {
  t0: number;
  t1: number;
}

/**
 * Time interval during which `a`'s footprint overlaps the corridor at constant
 * velocity. t0 = +Infinity if it never does; t0 ≤ 0 ≤ t1 if it does now.
 */
export function corridorInterval(a: Actor, c: Corridor, out: Interval): Interval {
  const fx = Math.sin(a.heading);
  const fz = -Math.cos(a.heading);
  // footprint extents projected onto the corridor axes
  const fd = Math.abs(fx * c.dx + fz * c.dz);
  const fp = Math.abs(-fx * c.dz + fz * c.dx);
  const ec = a.halfLength * fd + a.halfWidth * fp;
  const er = a.halfLength * fp + a.halfWidth * fd;
  const rx = a.x - c.cx;
  const rz = a.z - c.cz;
  const pc = rx * c.dx + rz * c.dz;
  const pr = -rx * c.dz + rz * c.dx;
  const vc = a.vx * c.dx + a.vz * c.dz;
  const vr = -a.vx * c.dz + a.vz * c.dx;
  let t0 = -Infinity;
  let t1 = Infinity;
  // slab along the crossing axis
  const hc = c.halfLen + ec;
  if (Math.abs(vc) < 1e-4) {
    if (pc < -hc || pc > hc) return never(out);
  } else {
    let a0 = (-hc - pc) / vc;
    let a1 = (hc - pc) / vc;
    if (a0 > a1) {
      const t = a0;
      a0 = a1;
      a1 = t;
    }
    t0 = a0;
    t1 = a1;
  }
  // slab along the road axis
  const hr = c.halfWid + er;
  if (Math.abs(vr) < 1e-4) {
    if (pr < -hr || pr > hr) return never(out);
  } else {
    let b0 = (-hr - pr) / vr;
    let b1 = (hr - pr) / vr;
    if (b0 > b1) {
      const t = b0;
      b0 = b1;
      b1 = t;
    }
    if (b0 > t0) t0 = b0;
    if (b1 < t1) t1 = b1;
  }
  if (t0 > t1 || t1 < 0) return never(out);
  out.t0 = t0;
  out.t1 = t1;
  return out;
}

function never(out: Interval): Interval {
  out.t0 = Infinity;
  out.t1 = Infinity;
  return out;
}

const IV: Interval = { t0: 0, t1: 0 };

const isVehicle = (a: Actor) => a.kind !== 'pedestrian';

/**
 * Gap acceptance: may a pedestrian start crossing `c` now, needing `crossTime`
 * seconds? Never when any vehicle would need to stop and is closer than its
 * stopping distance (normal braking) + margin; normally also requires the
 * vehicle to arrive no earlier than the crossing takes + `spare` seconds.
 * `riskyVsPlayer` waives the time gap (not the stopping distance) for the
 * player's car: the learner must brake — always possible. `priority` (zebra,
 * pedestrian green) waives the time gap for every vehicle: they must give way
 * and can still stop comfortably.
 */
export function acceptGap(actors: readonly Actor[], c: Corridor, crossTime: number, riskyVsPlayer = false, spare = 1.5, priority = false): boolean {
  for (let i = 0; i < actors.length; i++) {
    const a = actors[i];
    if (!isVehicle(a)) continue;
    const iv = corridorInterval(a, c, IV);
    if (iv.t0 === Infinity) continue; // not heading into the crossing (incl. stopped cars)
    if (iv.t0 <= 0) return false; // in the crossing right now
    const v = Math.hypot(a.vx, a.vz);
    const d = iv.t0 * v;
    if (d < stoppingDistance(v) + STOP_MARGIN) return false;
    if (priority) continue; // zebra / green light: vehicles must give way — only the stopping distance matters
    if (riskyVsPlayer && a.kind === 'player') continue;
    if (v < 1.5) continue; // creeping / yielding car with room to stop
    if (iv.t0 < crossTime + spare) return false;
  }
  return true;
}

/**
 * Earliest time (s) a vehicle enters the remaining crossing corridor, or
 * Infinity. Sets `threatSpeed` to that vehicle's speed.
 */
export function crossingThreat(actors: readonly Actor[], c: Corridor, horizon: number, res: { speed: number }): number {
  let best = Infinity;
  res.speed = 0;
  for (let i = 0; i < actors.length; i++) {
    const a = actors[i];
    if (!isVehicle(a)) continue;
    const v = Math.hypot(a.vx, a.vz);
    if (v < 0.5) continue;
    const iv = corridorInterval(a, c, IV);
    if (iv.t0 < best && iv.t0 < horizon) {
      best = iv.t0 < 0 ? 0 : iv.t0;
      res.speed = v;
    }
  }
  return best;
}

/** Pedestrian position in a vehicle's frame. */
export interface LocalPos {
  /** along the vehicle's forward axis, m */
  f: number;
  /** to the vehicle's right, m */
  r: number;
}

export function toLocal(a: Actor, x: number, z: number, out: LocalPos): LocalPos {
  const fx = Math.sin(a.heading);
  const fz = -Math.cos(a.heading);
  const dx = x - a.x;
  const dz = z - a.z;
  out.f = dx * fx + dz * fz;
  out.r = dx * -fz + dz * fx;
  return out;
}

/** true if a pedestrian at local position `p` overlaps the vehicle footprint */
export function overlaps(a: Actor, p: LocalPos): boolean {
  return Math.abs(p.f) < a.halfLength + PED_R && Math.abs(p.r) < a.halfWidth + PED_R;
}

/** Dodge envelope: stopping distance with a quick reaction and hard braking (the car "bearing down"). */
export function envelopeLength(v: number): number {
  return v < 0.4 ? 0.25 : stoppingDistance(v, 6, 0.6) + 1;
}

/** Lateral clearance a dodging pedestrian aims for (from the vehicle's centre line). */
export function clearLateral(a: Actor): number {
  return a.halfWidth + PED_R + 0.7;
}

/**
 * true if the pedestrian is inside the vehicle's stopping envelope: in its
 * path (with a small lateral pad) and within the distance it needs to stop,
 * in the direction it is moving.
 */
export function inEnvelope(a: Actor, p: LocalPos, pad = 0.35): boolean {
  if (Math.abs(p.r) > a.halfWidth + PED_R + pad) return false;
  const fx = Math.sin(a.heading);
  const fz = -Math.cos(a.heading);
  const vf = a.vx * fx + a.vz * fz;
  const ahead = vf >= 0 ? p.f : -p.f;
  const L = envelopeLength(Math.abs(vf));
  return ahead > -(a.halfLength + PED_R) && ahead < a.halfLength + PED_R + L;
}

/**
 * Move a pedestrian out of the footprint sideways (to the side it is already
 * on). Writes the new world position to `out` (x in f, z in r).
 */
export function pushClear(a: Actor, p: LocalPos, out: { x: number; z: number }): void {
  const side = p.r >= 0 ? 1 : -1;
  const r = side * (a.halfWidth + PED_R + 0.25);
  const fx = Math.sin(a.heading);
  const fz = -Math.cos(a.heading);
  out.x = a.x + fx * p.f + -fz * r;
  out.z = a.z + fz * p.f + fx * r;
}
