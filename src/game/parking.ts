/**
 * Parking practice: sets up a parallel-parking exercise on the street the
 * player is on (two parked cars at the kerb with a marked gap between them),
 * coaches the manoeuvre step by step and scores the attempt.
 *
 * Layout along the kerb, in the direction of travel:
 *   [ rear car ] [ bay (gap) ] [ front car ] [ room to pull up alongside ]
 * The player drives past the gap, stops alongside the front car and reverses in.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { CarSpec, GroundHit, VehicleTelemetry, WheelTelemetry } from '../core/types';
import { Surface, makeGroundHit } from '../core/types';
import type { RoadSpawn } from '../world/roads';
import { CarVisual } from '../car';
import {
  DEG,
  angDiff,
  bayA,
  bayU,
  bayX,
  bayZ,
  carCorners,
  findStretch,
  footprintInBay,
  footprintRangeA,
  formatResult,
  headingOf,
  makeBay,
  rectGap,
  scoreAttempt,
  type AttemptResult,
  type BayFrame,
  type Station,
} from './parkingGeom';

/** What the exercise needs from the game. */
export interface ParkingContext {
  scene: THREE.Scene;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  spec: CarSpec;
  /** ground queries (see GroundSampler) */
  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean;
  /** nearest drivable road point (right-hand lane position, compass heading of travel) */
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  /** true = traffic drives on the left here (park on the left kerb) */
  leftHandTraffic: boolean;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

export interface ParkingLevel {
  name: string;
  /** gap length in car lengths */
  factor: number;
}
export const PARKING_LEVELS: readonly ParkingLevel[] = [
  { name: 'easy', factor: 1.6 },
  { name: 'medium', factor: 1.4 },
  { name: 'hard', factor: 1.25 },
];

/** difficulty remembered for the page session (survives world reloads) */
let sessionLevel = 0;

const STEP = 1; // station spacing along the road (m)
const LOOK_AHEAD = 150; // furthest start of the stretch (m)
const MIN_AHEAD = 16; // nearest start of the stretch (m)
const KERB_GAP = 0.25; // parked cars: body ↔ kerb (m)
const ROOM_AHEAD = 8; // free road past the front car to pull up alongside (m)
const END_DIST = 200; // auto-end beyond this distance from the bay (m)
const PALETTE = [0x2d4f7a, 0x9a9da2, 0x1d1d1f, 0xe8e6df, 0x51606b, 0x6b2a2a, 0x3f5a3a, 0xc8c2b0];
const FILL_IDLE = new THREE.Color(0x3fa0ff);
const FILL_INSIDE = new THREE.Color(0x35e06a);
const FILL_BAD = new THREE.Color(0xff5a3a);

type Phase =
  | 'approach'
  | 'tooFar'
  | 'alongsideMove'
  | 'alongsideStop'
  | 'alongsideReverse'
  | 'tooClose'
  | 'tooWide'
  | 'revStraight'
  | 'revLock'
  | 'revHold'
  | 'revStraighten'
  | 'revCounter'
  | 'revFinal'
  | 'revOver'
  | 'rearClose'
  | 'frontClose'
  | 'adjustWide'
  | 'adjustAlong'
  | 'wrongAngle'
  | 'insideStraighten'
  | 'insideStraightenB'
  | 'insideStop'
  | 'insideHandbrake'
  | 'done';

interface Parked {
  car: CarVisual;
  tel: VehicleTelemetry;
  body: RAPIER.RigidBody;
  corners: Float64Array;
}

/** 'parallel' = kerb-side parallel parking, 'bay' = reversing into a perpendicular bay */
export type ParkingKind = 'parallel' | 'bay';

export class ParkingPractice {
  private readonly ctx: ParkingContext;
  private readonly hit: GroundHit = makeGroundHit();
  private readonly kerbRight: boolean;
  private readonly hints: Record<Phase, string>;

  private root: THREE.Group | null = null;
  private parked: Parked[] = [];
  private geoms: THREE.BufferGeometry[] = [];
  private mats: THREE.Material[] = [];
  private fillMat: THREE.MeshBasicMaterial | null = null;
  private bay: BayFrame | null = null;
  private bayHeading = 0;
  private roadY = 0;
  private level = 0;

  // attempt state
  private finished = false;
  private phase: Phase = 'approach';
  private hintText = '';
  private resultHint = '';
  private started = false; // first reverse seen
  private moves = 0;
  private lastDir = 0;
  private time = 0;
  private zoneTime = 0;
  private collisions = 0;
  private collCooldown = 0;
  private kerbTouches = 0;
  private kerbTouching = false;
  private reached45 = false;
  private holdT = 0;
  private stillT = 0;
  private readonly lastPos = new THREE.Vector3(1e9, 0, 0);

  // scratch (no per-frame allocations)
  private readonly playerCorners = new Float64Array(8);
  private readonly range = { min: 0, max: 0 };
  private readonly fwd = new THREE.Vector3();
  /** live pose analysis (degrees): angle into the bay (+ = rear towards the kerb), parallelism error */
  readonly debug = { into: 0, parallel: 0 };
  /** last result (for tests / the integrator) */
  lastResult: (AttemptResult & { score: number }) | null = null;

  constructor(ctx: ParkingContext) {
    this.ctx = ctx;
    this.kerbRight = !ctx.leftHandTraffic;
    const k = this.kerbRight ? 'right' : 'left';
    const away = this.kerbRight ? 'left' : 'right';
    this.hints = {
      approach: `Parking bay ahead on the ${k} — indicate ${k}, drive past the gap and stop alongside the front car, about 0.5–1 m out`,
      tooFar: 'Too far ahead — reverse (R) until your rear bumper is level with the front car\'s rear bumper',
      alongsideMove: 'Stop when your rear bumper is level with the front car\'s rear bumper',
      alongsideStop: 'Good position — stop here',
      alongsideReverse: 'Good start position. Select reverse (R) and creep back slowly',
      tooClose: 'Too close to the parked car — leave about 0.5–1 m of space beside it',
      tooWide: 'Move closer — about 0.5–1 m beside the front car',
      revStraight: `Reverse slowly, wheels straight. When your rear axle passes the front car's bumper: full lock ${k}`,
      revLock: `Now full lock ${k} (towards the kerb) and keep reversing slowly`,
      revHold: `Keep the full lock ${k} until the car points at about 45° into the gap`,
      revStraighten: 'About 45° — wheels straight, keep reversing until your front clears the front car and the rear wheel nears the kerb',
      rearClose: `Stop — close to the rear car! Select 1st and pull forward, steering ${k} to straighten and centre`,
      frontClose: 'Stop — close to the front car! Reverse a little to centre in the gap',
      revOver: `Turned too far — a little lock ${k} and a short move forward to straighten up`,
      adjustWide: 'Parallel but too far from the kerb — pull forward alongside the front car and try the swing again',
      adjustAlong: 'Wheels straight — move forward/back a little to fit between the cars',
      revCounter: `Now full lock ${away} to swing the front in`,
      revFinal: `Keep the lock ${away} until the car is parallel — watch the rear car behind you`,
      wrongAngle: 'Wrong angle — pull forward alongside the front car and start again',
      insideStraighten: `In the gap — straighten up: keep the lock ${away} while reversing (or steer ${k} going forward) until parallel`,
      insideStraightenB: `In the gap — straighten up: steer ${away} going forward (or ${k} while reversing) until parallel`,
      insideStop: 'In the bay — stop the car',
      insideHandbrake: 'Pull the handbrake (Space) to finish',
      done: '',
    };
  }

  /** true while an exercise is set up */
  get active(): boolean {
    return this.bay !== null;
  }

  /** true once the current attempt has been scored (the scene stays until K) */
  get isFinished(): boolean {
    return this.finished;
  }

  /** current difficulty name ('easy' | 'medium' | 'hard') */
  get levelName(): string {
    return PARKING_LEVELS[this.active ? this.level : sessionLevel].name;
  }

  /** bay frame of the current exercise (read-only; for debugging / tests) */
  get bayFrame(): Readonly<BayFrame> | null {
    return this.bay;
  }

  /** Set up a new exercise near the car (or the next variant if one is active). Returns false if no suitable spot was found. */
  start(tel: VehicleTelemetry, _kind: ParkingKind = 'parallel'): boolean {
    if (this.active) this.stop();
    const ctx = this.ctx;
    const spec = ctx.spec;
    const p = tel.position;
    const road = ctx.nearestRoad(p.x, p.z, 40, true) ?? ctx.nearestRoad(p.x, p.z, 40, false);
    if (!road) return false;
    const streetsOnly = ctx.nearestRoad(p.x, p.z, 40, true) !== null;

    const level = sessionLevel;
    const carL = spec.length;
    const gap = carL * PARKING_LEVELS[level].factor;
    const need = 0.5 + carL * 2 + gap + ROOM_AHEAD;

    // ── walk ahead along the road, probing the kerb ──
    const stations: Station[] = [];
    const count = Math.ceil((LOOK_AHEAD + need) / STEP) + 2;
    let px = road.x, pz = road.z, ph = road.heading;
    stations.push(this.station(road.x, road.z, road.y, road.heading));
    for (let i = 1; i < count; i++) {
      const qx = px + Math.sin(ph) * STEP, qz = pz - Math.cos(ph) * STEP;
      const r = ctx.nearestRoad(qx, qz, 4, streetsOnly);
      // `r.dist` is measured to the centreline; what matters is that the lane point continues our lane
      // (on wide roads the lane itself is > 1.5 m from the centreline)
      if (!r || Math.hypot(r.x - qx, r.z - qz) > 1.5 || r.cls === 'track' || Math.abs(angDiff(r.heading, ph)) > 20 * DEG) {
        stations.push({ x: qx, z: qz, y: stations[i - 1].y, heading: ph, kerb: NaN });
        px = qx;
        pz = qz;
        continue;
      }
      stations.push(this.station(r.x, r.z, r.y, r.heading));
      px = r.x;
      pz = r.z;
      ph = r.heading;
    }
    const st = findStretch(stations, { step: STEP, kerbRight: this.kerbRight, need, minStart: MIN_AHEAD, maxStart: LOOK_AHEAD });
    if (!st) return false;

    // ── layout ──
    const roadY = stations[st.i0].y;
    this.roadY = roadY;
    const width = spec.width + 0.6;
    const aBay = 0.5 + carL + gap / 2;
    const cx = st.kx + st.fx * aBay, cz = st.kz + st.fz * aBay;
    const bay = makeBay(cx, cz, st.heading, this.kerbRight, gap, width);
    this.bay = bay;
    this.bayHeading = st.heading;
    this.level = level;

    const root = new THREE.Group();
    root.name = 'parking-practice';
    this.root = root;
    ctx.scene.add(root);

    const uCar = KERB_GAP + spec.width / 2;
    const offs = [-(gap / 2 + carL / 2), gap / 2 + carL / 2];
    const c0 = Math.floor(Math.random() * PALETTE.length);
    for (let k = 0; k < 2; k++) {
      const a = offs[k];
      const u = uCar + (Math.random() - 0.5) * 0.08;
      const x = bayX(bay, a, u), z = bayZ(bay, a, u);
      const color = PALETTE[(c0 + 1 + k * 3) % PALETTE.length];
      this.parked.push(this.makeParked(x, z, st.heading, color, k));
    }
    this.buildMarkings(bay);

    this.resetAttempt();
    const side = this.kerbRight ? 'right' : 'left';
    const dist = Math.round(Math.hypot(cx - p.x, cz - p.z));
    ctx.toast(
      `Parallel parking (${PARKING_LEVELS[level].name}): ${gap.toFixed(1)} m gap on the ${side}, ${dist} m ahead. K to end.`,
      5000,
    );
    return true;
  }

  /** Remove the exercise. */
  stop(): void {
    for (const pk of this.parked) {
      pk.car.dispose();
      this.ctx.physics.removeRigidBody(pk.body);
    }
    this.parked.length = 0;
    for (const g of this.geoms) g.dispose();
    for (const m of this.mats) m.dispose();
    this.geoms.length = 0;
    this.mats.length = 0;
    this.fillMat = null;
    if (this.root) this.root.removeFromParent();
    this.root = null;
    this.bay = null;
    this.finished = false;
    this.hintText = '';
  }

  /** Per rendered frame while driving. */
  update(tel: VehicleTelemetry, dt: number): void {
    const bay = this.bay;
    if (!bay) return;
    const ctx = this.ctx;
    const spec = ctx.spec;
    const p = tel.position;

    if (Math.hypot(p.x - bay.cx, p.z - bay.cz) > END_DIST) {
      this.stop();
      ctx.toast('Parking practice ended — you left the practice street (K to start a new one)', 3500);
      return;
    }
    // reset / teleport: start the attempt over
    const jumped = p.distanceToSquared(this.lastPos) > 15 * 15;
    this.lastPos.copy(p);
    if (jumped && !this.finished) this.resetAttempt();

    const f = this.fwd.set(0, 0, -1).applyQuaternion(tel.quaternion);
    const h = headingOf(f.x, f.z);
    const corners = carCorners(p.x, p.z, h, spec.length / 2, spec.width / 2, this.playerCorners);
    const pa = bayA(bay, p.x, p.z), pu = bayU(bay, p.x, p.z);
    const hl = bay.length / 2;
    const inZone = pa > -hl - spec.length - 4 && pa < hl + spec.length + 8 && pu < bay.width + 4;
    const v = tel.speed;

    if (this.finished) {
      // drive away to try again
      if (Math.abs(pa) > hl + spec.length + 4 || pu > bay.width + 5) {
        this.resetAttempt();
        ctx.toast(`Try again — same gap (${PARKING_LEVELS[this.level].name})`, 2500);
      }
      return;
    }

    // ── collisions with the parked cars ──
    this.collCooldown -= dt;
    if (tel.impact > 0.25 && this.collCooldown <= 0) {
      let near = false;
      for (const pk of this.parked) if (rectGap(corners, pk.corners) < 0.4) near = true;
      if (near) {
        this.collisions++;
        this.collCooldown = 1;
        ctx.toast(`Bump! You touched a parked car (${this.collisions})`, 1800, 'warn');
      }
    }

    // ── kerb contact (kerb-side wheels off the road surface) ──
    if (inZone) {
      let touching = false;
      for (let i = this.kerbRight ? 1 : 0; i < 4; i += 2) {
        const w = tel.wheels[i].position;
        if (ctx.sample(w.x, w.z, this.hit, w.y) && !this.hit.onRoad) touching = true;
      }
      if (touching && !this.kerbTouching && this.started) {
        this.kerbTouches++;
        ctx.toast('Kerb! A wheel went up the kerb', 1500, 'warn');
      }
      this.kerbTouching = touching;
    }

    // ── direction changes ──
    const dir = v > 0.2 ? 1 : v < -0.2 ? -1 : 0;
    if (dir !== 0 && dir !== this.lastDir) {
      if (!this.started && dir < 0 && inZone) {
        this.started = true;
        this.moves = 1;
      } else if (this.started) this.moves++;
      this.lastDir = dir;
    }
    if (this.started) this.time += dt;
    if (inZone) this.zoneTime += dt;

    // ── inside test + finish ──
    const inside = footprintInBay(bay, corners, 0.3);
    if (this.fillMat) this.fillMat.color.copy(this.kerbTouching && inZone ? FILL_BAD : inside ? FILL_INSIDE : FILL_IDLE);
    if (inside && Math.abs(v) < 0.3) {
      if (tel.handbrake > 0.5) this.holdT += dt;
      else this.holdT = 0;
      if (Math.abs(v) < 0.1 && (tel.gear === 0 || tel.handbrake > 0.5)) this.stillT += dt;
      else this.stillT = 0;
      if (this.holdT > 0.3 || this.stillT > 2) {
        this.finish(tel, h);
        return;
      }
    } else {
      this.holdT = 0;
      this.stillT = 0;
    }

    this.setPhase(this.detectPhase(tel, h, inside, pa, pu));
  }

  /** One-line instruction / status for the HUD hint line ('' if none). */
  get hint(): string {
    return this.bay ? this.hintText : '';
  }

  dispose(): void {
    this.stop();
  }

  // ───────────────────────────── internals ─────────────────────────────

  private resetAttempt(): void {
    this.finished = false;
    this.started = false;
    this.moves = 0;
    this.lastDir = 0;
    this.time = 0;
    this.zoneTime = 0;
    this.collisions = 0;
    this.collCooldown = 0;
    this.kerbTouches = 0;
    this.kerbTouching = false;
    this.reached45 = false;
    this.holdT = 0;
    this.stillT = 0;
    this.resultHint = '';
    this.phase = 'approach';
    this.hintText = this.hints.approach;
    if (this.fillMat) this.fillMat.color.copy(FILL_IDLE);
  }

  private setPhase(ph: Phase): void {
    if (ph === this.phase) return;
    this.phase = ph;
    this.hintText = ph === 'done' ? this.resultHint : this.hints[ph];
  }

  /** Coaching phase from the car pose relative to the bay. */
  private detectPhase(tel: VehicleTelemetry, h: number, inside: boolean, pa: number, pu: number): Phase {
    const bay = this.bay!;
    const spec = this.ctx.spec;
    const hl = bay.length / 2;
    const v = tel.speed;
    const c = this.playerCorners;
    // rear/front centre points (corners: 0 FL, 1 FR, 2 RR, 3 RL)
    const fu = bayU(bay, (c[0] + c[2]) / 2, (c[1] + c[3]) / 2);
    const ra = bayA(bay, (c[4] + c[6]) / 2, (c[5] + c[7]) / 2);
    const ru = bayU(bay, (c[4] + c[6]) / 2, (c[5] + c[7]) / 2);
    // angle into the bay: > 0 when the rear points towards the kerb (reversing-in attitude)
    const into = Math.asin(Math.max(-1, Math.min(1, (fu - ru) / spec.length)));
    const along = Math.abs(angDiff(h, this.bayHeading));
    const parallelDeg = Math.min(along, Math.PI - along) / DEG;
    this.debug.into = into / DEG;
    this.debug.parallel = parallelDeg;
    if (into > 35 * DEG) this.reached45 = true;

    // close to a parked car in the direction of motion
    if (this.started && pu < bay.width + 1.5) {
      footprintRangeA(bay, c, this.range);
      if (tel.gear < 0 && this.range.min < -hl + 0.35) return 'rearClose';
      if (tel.gear > 0 && this.range.max > hl - 0.35 && pu < bay.width) return 'frontClose';
    }
    if (inside) {
      if (parallelDeg > 5) return into > 0 ? 'insideStraighten' : 'insideStraightenB';
      if (Math.abs(v) > 0.3) return 'insideStop';
      return 'insideHandbrake';
    }
    const reversing = tel.gear < 0 || v < -0.1;
    // kerb-side front corner (corner 0 = front-left, 1 = front-right)
    const u0 = bayU(bay, c[0], c[1]), u1 = bayU(bay, c[2], c[3]);
    const innerFrontA = u0 < u1 ? bayA(bay, c[0], c[1]) : bayA(bay, c[2], c[3]);
    const frontCarRear = hl; // along-coordinate of the front car's rear bumper
    const sideU = pu - spec.width / 2; // distance of the near side of the player from the kerb
    const frontCarOuter = KERB_GAP + spec.width;

    if (along > 100 * DEG) return 'wrongAngle';
    if (this.started && (into > 4 * DEG || ra < frontCarRear - 0.3 || this.reached45)) {
      if (this.reached45) {
        if (into > 25 * DEG) {
          // counter-steer when the swing back to parallel (rear axle moves R·(1 − cos θ) towards the kerb)
          // ends with the tyres ~20 cm from the kerb, and only once the front clears the front car
          const k = spec.wheelbase / 2 / (spec.length / 2);
          const axleU = pu + (ru - pu) * k;
          const R = spec.wheelbase / Math.tan(spec.maxSteer);
          const targetU = 0.2 + spec.track / 2 + spec.wheelWidth / 2;
          const swing = axleU - R * (1 - Math.cos(into)) - targetU;
          if (innerFrontA > frontCarRear - 0.1 || swing > 0.1) return 'revStraighten';
          return 'revCounter';
        }
        if (into > 2 * DEG) return 'revFinal';
        if (into < -4 * DEG) return 'revOver';
        return pu + spec.width / 2 > bay.width ? 'adjustWide' : 'adjustAlong';
      }
      if (into < -8 * DEG && reversing) return 'wrongAngle';
      if (into > 10 * DEG) return 'revHold';
      const rearAxleA = pa - (spec.wheelbase / 2) * Math.cos(into);
      return rearAxleA > frontCarRear + 0.3 ? 'revStraight' : 'revLock'; // cue a little early: the wheel takes a moment to reach full lock
    }
    // not yet reversing in: approach / line up alongside the front car
    if (pa < hl || pu > bay.width + 6 || Math.abs(pa) > hl + spec.length + 12) return 'approach';
    const gapSide = sideU - frontCarOuter;
    if (ra > frontCarRear + 1.5 + spec.length) return 'tooFar';
    if (gapSide < 0.35) return 'tooClose';
    if (gapSide > 1.4) return 'tooWide';
    const level = ra > frontCarRear - 0.6 && ra < frontCarRear + 1.2;
    if (reversing) return level || ra < frontCarRear ? 'revStraight' : 'tooFar';
    if (!level) return ra > frontCarRear ? 'tooFar' : 'alongsideMove';
    return Math.abs(v) > 0.4 ? 'alongsideStop' : 'alongsideReverse';
  }

  private finish(tel: VehicleTelemetry, h: number): void {
    const bay = this.bay!;
    const ctx = this.ctx;
    const spec = ctx.spec;
    const hit = this.hit;
    // kerb distance of the kerb-side tyres (measured against the real road edge)
    let sum = 0, mounted = false;
    for (let i = this.kerbRight ? 1 : 0; i < 4; i += 2) {
      const w = tel.wheels[i].position;
      const d = this.kerbDistance(w.x, w.z, w.y);
      if (ctx.sample(w.x, w.z, hit, w.y) && !hit.onRoad) mounted = true;
      sum += d;
    }
    const kerbDist = sum / 2;
    const along = Math.abs(angDiff(h, this.bayHeading));
    const angleDeg = Math.min(along, Math.PI - along) / DEG;
    footprintRangeA(bay, this.playerCorners, this.range);
    const rearGap = this.range.min + bay.length / 2;
    const frontGap = bay.length / 2 - this.range.max;
    const res: AttemptResult = {
      kerbDist,
      mounted,
      kerbTouches: this.kerbTouches,
      angleDeg,
      centreErr: Math.abs(frontGap - rearGap) / 2,
      centreMax: (bay.length - spec.length) / 2,
      collisions: this.collisions,
      moves: Math.max(1, this.moves),
      time: this.started ? this.time : this.zoneTime,
    };
    const s = scoreAttempt(res);
    this.lastResult = { ...res, score: s.total };
    this.finished = true;
    const passed = s.total >= 50;
    let next = '';
    if (passed && this.level < PARKING_LEVELS.length - 1) {
      sessionLevel = Math.max(sessionLevel, this.level + 1);
      next = ` Next: ${PARKING_LEVELS[sessionLevel].name} — press K.`;
    } else if (passed) next = ' Top level done — K for a new street.';
    else next = ' Drive out and try again, or K for a new spot.';
    ctx.toast(`${formatResult(res, s)}${s.tip ? `\n${s.tip}` : ''}`, 10000, passed ? 'info' : 'warn');
    this.resultHint = `Score ${s.total}/100 ·${next}`;
    this.phase = 'approach';
    this.setPhase('done');
  }

  /**
   * Distance from the outer edge of a tyre (centre x/z) to the road edge on the
   * kerb side; negative if the tyre is already over the edge.
   */
  private kerbDistance(x: number, z: number, y: number): number {
    const bay = this.bay!;
    const ww = this.ctx.spec.wheelWidth / 2;
    const sx = -bay.ix, sz = -bay.iz; // towards the kerb
    const hit = this.hit;
    const on = (t: number) => this.ctx.sample(x + sx * t, z + sz * t, hit, y) && hit.onRoad;
    if (!on(ww)) {
      // over the edge: walk back inwards until on the road
      for (let t = ww; t > -1.5; t -= 0.01) if (on(t)) return t - ww;
      return -0.5;
    }
    for (let t = ww; t < ww + 1.5; t += 0.01) if (!on(t)) return t - ww - 0.005;
    // no edge found nearby: fall back to the fitted kerb line
    return bayU(bay, x, z) - ww;
  }

  /** Probe the kerb from a lane point. */
  private station(x: number, z: number, y: number, heading: number): Station {
    const ctx = this.ctx;
    const hit = this.hit;
    const sgn = this.kerbRight ? 1 : -1;
    const sx = Math.cos(heading) * sgn, sz = Math.sin(heading) * sgn;
    const s: Station = { x, z, y, heading, kerb: NaN };
    // paved roads only (no gravel / forest tracks)
    if (!ctx.sample(x, z, hit, y + 0.5) || !hit.onRoad || hit.surface !== Surface.Asphalt || Math.abs(hit.height - y) > 0.5) return s;
    let t = 0.1;
    for (; t < 4.6; t += 0.1) {
      if (!ctx.sample(x + sx * t, z + sz * t, hit, y + 0.5)) return s;
      if (!hit.onRoad) break;
    }
    if (t >= 4.6) return s;
    // refine
    let lo = t - 0.1, hi = t;
    for (let k = 0; k < 6; k++) {
      const m = (lo + hi) / 2;
      ctx.sample(x + sx * m, z + sz * m, hit, y + 0.5);
      if (hit.onRoad) lo = m;
      else hi = m;
    }
    // road height at the edge vs ground just beyond: a big drop means a bridge / wall / embankment
    ctx.sample(x + sx * (lo - 0.05), z + sz * (lo - 0.05), hit, y + 0.5);
    const hr = hit.height;
    ctx.sample(x + sx * (hi + 0.5), z + sz * (hi + 0.5), hit, y + 0.5);
    if (Math.abs(hit.height - hr) > 0.4) return s;
    s.kerb = (lo + hi) / 2;
    return s;
  }

  /** A static parked car seated on the ground, with a fixed collider. */
  private makeParked(x: number, z: number, heading: number, color: number, k: number): Parked {
    const ctx = this.ctx;
    const spec = ctx.spec;
    const R = ctx.rapier;
    const tel = makeStaticTelemetry(spec);
    seatCar(tel, x, z, heading, this.roadY, spec, ctx, this.hit);
    const plate = `BE ${100000 + Math.floor(Math.random() * 899999)}`;
    const car = new CarVisual(spec, { color, mirrors: false, plate });
    car.group.name = `parking-car-${k}`;
    // nobody sits in a parked car
    const interior = (car as unknown as { interior?: { driver?: THREE.Object3D } }).interior;
    if (interior?.driver) interior.driver.visible = false;
    car.update(tel, 0);
    this.root!.add(car.group);

    // fixed collider: body box from just above the ground to roof height
    const yRest = -spec.height / 2 + spec.rideHeight;
    const groundLocal = yRest - spec.wheelRadius;
    const top = groundLocal + 1.45;
    const bottom = groundLocal + 0.15;
    const body = ctx.physics.createRigidBody(
      R.RigidBodyDesc.fixed()
        .setTranslation(tel.position.x, tel.position.y, tel.position.z)
        .setRotation({ x: tel.quaternion.x, y: tel.quaternion.y, z: tel.quaternion.z, w: tel.quaternion.w }),
    );
    ctx.physics.createCollider(
      R.ColliderDesc.cuboid(spec.width / 2, (top - bottom) / 2, spec.length / 2)
        .setTranslation(0, (top + bottom) / 2, 0)
        .setFriction(0.6),
      body,
    );
    const corners = carCorners(x, z, heading, spec.length / 2, spec.width / 2, new Float64Array(8));
    return { car, tel, body, corners };
  }

  /** Bay outline + translucent fill + two cones, draped on the road surface. */
  private buildMarkings(bay: BayFrame): void {
    const ctx = this.ctx;
    const hit = this.hit;
    const yHint = this.roadY + 1;
    const heightAt = (a: number, u: number) => {
      ctx.sample(bayX(bay, a, u), bayZ(bay, a, u), hit, yHint);
      return hit.height;
    };
    const hl = bay.length / 2;
    const W = bay.width;

    // ── fill: grid draped on the road ──
    {
      const na = Math.max(2, Math.ceil(bay.length / 0.5)) + 1;
      const nu = Math.max(2, Math.ceil(W / 0.5)) + 1;
      const pos: number[] = [];
      const idx: number[] = [];
      for (let i = 0; i < na; i++)
        for (let j = 0; j < nu; j++) {
          const a = -hl + (bay.length * i) / (na - 1);
          const u = (W * j) / (nu - 1);
          pos.push(bayX(bay, a, u), heightAt(a, u) + 0.02, bayZ(bay, a, u));
        }
      for (let i = 0; i < na - 1; i++)
        for (let j = 0; j < nu - 1; j++) {
          const q = i * nu + j;
          idx.push(q, q + 1, q + nu, q + 1, q + nu + 1, q + nu);
        }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setIndex(idx);
      const m = new THREE.MeshBasicMaterial({
        color: FILL_IDLE, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -10, toneMapped: false,
      });
      this.fillMat = m;
      const mesh = new THREE.Mesh(g, m);
      mesh.name = 'parking-bay-fill';
      mesh.renderOrder = 10;
      mesh.frustumCulled = false;
      this.geoms.push(g);
      this.mats.push(m);
      this.root!.add(mesh);
    }

    // ── outline strips ──
    {
      const pos: number[] = [];
      const idx: number[] = [];
      const lw = 0.07; // half line width
      const strip = (a0: number, u0: number, a1: number, u1: number) => {
        const len = Math.hypot(a1 - a0, u1 - u0);
        const n = Math.max(1, Math.ceil(len / 0.5));
        const da = (a1 - a0) / len, du = (u1 - u0) / len;
        const na = -du * lw, nu = da * lw; // perpendicular in (a,u)
        const base = pos.length / 3;
        for (let i = 0; i <= n; i++) {
          const a = a0 + ((a1 - a0) * i) / n, u = u0 + ((u1 - u0) * i) / n;
          for (const sgn of [-1, 1]) {
            const aa = a + na * sgn, uu = u + nu * sgn;
            pos.push(bayX(bay, aa, uu), heightAt(aa, uu) + 0.03, bayZ(bay, aa, uu));
          }
        }
        for (let i = 0; i < n; i++) {
          const q = base + i * 2;
          idx.push(q, q + 1, q + 2, q + 1, q + 3, q + 2);
        }
      };
      const k = lw + 0.02; // keep the kerb line on the road
      strip(-hl, k, hl, k); // along the kerb
      strip(-hl, W, hl, W); // outer edge
      strip(-hl, k - lw, -hl, W + lw); // rear end
      strip(hl, k - lw, hl, W + lw); // front end
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setIndex(idx);
      const m = new THREE.MeshBasicMaterial({
        // transparent pass: drawn after all opaque road layers (which are themselves pulled forward with polygonOffset)
        color: 0xffd23a, transparent: true, opacity: 1, depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -12, toneMapped: false,
      });
      const mesh = new THREE.Mesh(g, m);
      mesh.name = 'parking-bay-outline';
      mesh.renderOrder = 11;
      mesh.frustumCulled = false;
      this.geoms.push(g);
      this.mats.push(m);
      this.root!.add(mesh);
    }

    // ── two traffic cones on the pavement at the bay ends (visual only) ──
    {
      const coneG = new THREE.ConeGeometry(0.16, 0.5, 12, 1, true);
      coneG.translate(0, 0.25 + 0.03, 0);
      const baseG = new THREE.BoxGeometry(0.38, 0.03, 0.38);
      baseG.translate(0, 0.015, 0);
      const coneM = new THREE.MeshStandardMaterial({ color: 0xff5a14, roughness: 0.6 });
      const baseM = new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.9 });
      this.geoms.push(coneG, baseG);
      this.mats.push(coneM, baseM);
      for (const a of [-hl, hl]) {
        const u = -0.35;
        const x = bayX(bay, a, u), z = bayZ(bay, a, u);
        ctx.sample(x, z, hit, yHint);
        const y = hit.height;
        const cone = new THREE.Mesh(coneG, coneM);
        const base = new THREE.Mesh(baseG, baseM);
        cone.position.set(x, y, z);
        base.position.set(x, y, z);
        cone.castShadow = true;
        this.root!.add(cone, base);
      }
    }
  }
}

// ───────────────────────────── helpers ─────────────────────────────

function makeStaticTelemetry(spec: CarSpec): VehicleTelemetry {
  const wheel = (): WheelTelemetry => ({
    position: new THREE.Vector3(), spin: Math.random() * 6, steer: 0, compression: 0.4, onGround: true, surface: 0,
    slipRatio: 0, slipAngle: 0, skid: 0,
  });
  return {
    spec, position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), velocity: new THREE.Vector3(),
    angularVelocity: new THREE.Vector3(), speed: 0, accelLong: 0, accelLat: 0, rpm: 0, gear: 0, engineRunning: false,
    stalled: false, engineLoad: 0, transmission: 'manual', throttle: 0, brake: 0, clutch: 0, handbrake: 1, steer: 0,
    indicators: 'off', indicatorLit: false, headlights: false, brakeLights: false, reverseLights: false, horn: false,
    wheels: [wheel(), wheel(), wheel(), wheel()], odometer: 0, impact: 0,
  };
}

const _m = new THREE.Matrix4();
const _R = new THREE.Vector3();
const _N = new THREE.Vector3();
const _B = new THREE.Vector3();

/**
 * Seat a car at rest on the ground (same contact-plane fit as Vehicle.teleport):
 * pitch/roll follow the four tyre contact points, wheels touch the surface.
 */
export function seatCar(
  tel: VehicleTelemetry,
  x: number,
  z: number,
  heading: number,
  yHint: number,
  spec: CarSpec,
  ground: { sample(x: number, z: number, out: GroundHit, yHint?: number): boolean },
  hit: GroundHit,
): void {
  const fx = Math.sin(heading), fz = -Math.cos(heading);
  const rx = -fz, rz = fx;
  const mx = [-spec.track / 2, spec.track / 2, -spec.track / 2, spec.track / 2];
  const mz = [-spec.wheelbase / 2, -spec.wheelbase / 2, spec.wheelbase / 2, spec.wheelbase / 2];
  const wx: number[] = [], wy: number[] = [], wz: number[] = [];
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    wx[i] = x + rx * mx[i] - fx * mz[i];
    wz[i] = z + rz * mx[i] - fz * mz[i];
    const ok = ground.sample(wx[i], wz[i], hit, yHint + 1);
    wy[i] = ok && Math.abs(hit.height - yHint) < 2 ? hit.height : yHint;
    sum += wy[i];
  }
  // plane normal from the diagonals (1→2) × (0→3)
  const ax = wx[1] - wx[2], ay = wy[1] - wy[2], az = wz[1] - wz[2];
  const bx = wx[0] - wx[3], by = wy[0] - wy[3], bz = wz[0] - wz[3];
  let nx = by * az - bz * ay, ny = bz * ax - bx * az, nz = bx * ay - by * ax;
  if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
  const l = Math.hypot(nx, ny, nz) || 1;
  nx /= l; ny /= l; nz /= l;
  if (ny < 0.5) { nx = 0; ny = 1; nz = 0; }
  _N.set(nx, ny, nz);
  _R.set(-fz * ny, fz * nx - fx * nz, fx * ny).normalize();
  _B.crossVectors(_R, _N);
  _m.makeBasis(_R, _N, _B);
  tel.quaternion.setFromRotationMatrix(_m);
  const yRest = -spec.height / 2 + spec.rideHeight;
  const lift = spec.wheelRadius - yRest;
  const gy = sum / 4;
  tel.position.set(x + nx * lift, gy + ny * lift, z + nz * lift);
  for (let i = 0; i < 4; i++) {
    tel.wheels[i].position.set(mx[i], yRest, mz[i]).applyQuaternion(tel.quaternion).add(tel.position);
  }
}
