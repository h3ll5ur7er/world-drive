/**
 * Reverse bay parking: a row of perpendicular bays laid out on the verge
 * beside the street (on an asphalt pad), cars in the neighbours of the target
 * bay. The learner drives past, stops with the rear bumper level with the
 * middle of the next bay and reverses in on full lock. Coaching + scoring.
 *
 * Row layout (local a = along the road from the stretch start, e = distance
 * beyond the road edge on the kerb side):
 *   e ∈ [0, MOUTH_GAP]            pad between road edge and the bay mouths
 *   e ∈ [MOUTH_GAP, +DEPTH]       the bays, side lines every bay width
 *   e = MOUTH_GAP + DEPTH          back (wheel-stop) line
 */
import * as THREE from 'three';
import type { GroundHit, VehicleTelemetry } from '../core/types';
import { Surface } from '../core/types';
import type { ParkingContext } from './parking';
import { DEG, carCorners, findStretch, headingOf, rectGap, type Stretch } from './parkingGeom';
import {
  bayAlignment,
  bayGaps,
  formatBayResult,
  gapsInside,
  makePerpBay,
  perpHeading,
  perpWX,
  perpWZ,
  perpX,
  perpY,
  rowOffsets,
  scoreBay,
  vergeOk,
  type BayAttempt,
  type BayGaps,
  type PerpBay,
} from './bayGeom';
import { DrapeBuilder, PALETTE, disposeParked, makeParkedCar, walkStations, type Parked } from './parkingShared';

export interface BayLevel {
  name: string;
  /** bay width (m) */
  width: number;
}
export const BAY_LEVELS: readonly BayLevel[] = [
  { name: 'easy', width: 2.9 },
  { name: 'medium', width: 2.6 },
  { name: 'hard', width: 2.4 },
];
/** difficulty remembered for the page session */
let sessionBayLevel = 0;

export const BAY_DEPTH = 5.0;
const MOUTH_GAP = 0.3; // road edge → bay mouth (m)
const N_BAYS = 5;
const TARGET = 2; // index of the target bay along the direction of travel
const ROW_MARGIN = 0.6; // pad beyond the outer side lines (m)
const ROOM_AHEAD = 6; // road past the row (m)
const STEP = 1;
const LOOK_AHEAD = 150;
const MIN_AHEAD = 16;
const END_DIST = 200;
const FILL_IDLE = new THREE.Color(0x3fa0ff);
const FILL_INSIDE = new THREE.Color(0x35e06a);
const FILL_BAD = new THREE.Color(0xff5a3a);

type BayPhase =
  | 'approach'
  | 'tooClose'
  | 'tooWide'
  | 'keepGoing'
  | 'stopHere'
  | 'reverseLock'
  | 'tooFar'
  | 'turn'
  | 'straightBack'
  | 'offCentre'
  | 'backLine'
  | 'closeCar'
  | 'inStraighten'
  | 'inStop'
  | 'inHandbrake'
  | 'inHandbrakeFwd'
  | 'done';

export class BayExercise {
  private readonly ctx: ParkingContext;
  private readonly kerbRight: boolean;
  private readonly hit: GroundHit;
  private readonly hints: Record<BayPhase, string>;

  private root: THREE.Group | null = null;
  private parked: Parked[] = [];
  private geoms: THREE.BufferGeometry[] = [];
  private mats: THREE.Material[] = [];
  private fillMat: THREE.MeshBasicMaterial | null = null;
  private bay: PerpBay | null = null;
  private level = 0;
  /** min turning radius of the rear axle (m) */
  private readonly turnR: number;

  // attempt state
  finished = false;
  private phase: BayPhase = 'approach';
  private hintText = '';
  private resultHint = '';
  private started = false;
  private moves = 0;
  private lastDir = 0;
  private time = 0;
  private zoneTime = 0;
  private collisions = 0;
  private collCooldown = 0;
  private holdT = 0;
  private stillT = 0;
  private readonly lastPos = new THREE.Vector3(1e9, 0, 0);

  // scratch
  private readonly corners = new Float64Array(8);
  private readonly gaps: BayGaps = { left: 0, right: 0, back: 0, mouth: 0 };
  private readonly align = { angleDeg: 0, reversed: false };
  private readonly fwd = new THREE.Vector3();
  /** live pose analysis: angle to the bay lines (deg), facing out of the bay, line clearances */
  readonly debug = { angle: 0, reversed: false, gaps: this.gaps };
  lastResult: (BayAttempt & { score: number }) | null = null;
  /** why the last start() looked at / rejected each candidate (debugging) */
  readonly searchLog: string[] = [];
  private vergeVerdict = '';

  constructor(ctx: ParkingContext, kerbRight: boolean, hit: GroundHit) {
    this.ctx = ctx;
    this.kerbRight = kerbRight;
    this.hit = hit;
    this.turnR = ctx.spec.wheelbase / Math.tan(ctx.spec.maxSteer);
    const k = kerbRight ? 'right' : 'left';
    this.hints = {
      approach: `Bay parking on the ${k}: indicate ${k} and drive slowly past the green bay, about 1–1.5 m from the bay ends`,
      tooClose: 'Too close to the bays — keep about 1–1.5 m between your car and the bay ends',
      tooWide: 'Move closer to the bays — about 1–1.5 m from the bay ends',
      keepGoing: 'Keep going — stop when your rear bumper is level with the middle of the next bay',
      stopHere: 'Good spot — stop here',
      reverseLock: `Select reverse (R), full lock ${k}, then creep back slowly`,
      tooFar: 'Too far — reverse straight back until your rear bumper is level with the middle of the next bay',
      turn: `Keep full lock ${k} and reverse slowly — check both bay lines in the mirrors`,
      straightBack: 'Nearly parallel with the lines — wheels straight, reverse slowly until about 30 cm from the back line',
      offCentre: 'Not centred between the lines — pull forward straight, then reverse back in to correct',
      backLine: 'Stop — you are at the back line!',
      closeCar: 'Stop — close to a parked car! Pull forward a little, straighten and try again',
      inStraighten: 'In the bay — straighten up with small moves until parallel with the lines',
      inStop: 'In the bay — stop the car',
      inHandbrake: 'Pull the handbrake (Space) to finish',
      inHandbrakeFwd: 'Forwards in counts, but reversing in scores higher — handbrake (Space) to finish',
      done: '',
    };
  }

  get perpBay(): Readonly<PerpBay> | null {
    return this.bay;
  }
  get levelName(): string {
    return BAY_LEVELS[this.bay ? this.level : sessionBayLevel].name;
  }
  get hint(): string {
    return this.bay ? this.hintText : '';
  }

  /** Find a spot ahead, build the scene. False if there is no room within ~150 m. */
  start(tel: VehicleTelemetry): boolean {
    const ctx = this.ctx;
    const level = sessionBayLevel;
    const W = BAY_LEVELS[level].width;
    const rowLen = N_BAYS * W;
    const need = rowLen + 2 * ROW_MARGIN + ROOM_AHEAD;
    const count = Math.ceil((LOOK_AHEAD + need) / STEP) + 2;
    const p = tel.position;
    const stations = walkStations(ctx, p.x, p.z, this.kerbRight, this.hit, count, STEP);
    this.searchLog.length = 0;
    if (!stations) {
      this.searchLog.push('no road nearby');
      return false;
    }
    let minStart = MIN_AHEAD;
    while (minStart <= LOOK_AHEAD) {
      const st = findStretch(stations, { step: STEP, kerbRight: this.kerbRight, need, minStart, maxStart: LOOK_AHEAD, maxGrade: 0.08 });
      if (!st) {
        this.searchLog.push(`no straight stretch from ${minStart} m`);
        return false;
      }
      const y = this.vergeHeight(st, rowLen);
      this.searchLog.push(`stretch at ${st.i0 * STEP} m: ${this.vergeVerdict}`);
      if (y !== null) {
        this.build(st, W, level, y);
        const k = this.kerbRight ? 'right' : 'left';
        const dist = Math.round(Math.hypot(this.bay!.cx - p.x, this.bay!.cz - p.z));
        ctx.toast(`Bay parking (${BAY_LEVELS[level].name}): reverse into the green bay (${W.toFixed(1)} m wide) on the ${k}, ${dist} m ahead. J to end.`, 5000);
        return true;
      }
      minStart = st.i0 * STEP + 2;
    }
    return false;
  }

  /** Per frame. Returns false if the exercise ended itself (player drove away). */
  update(tel: VehicleTelemetry, dt: number): boolean {
    const bay = this.bay;
    if (!bay) return false;
    const ctx = this.ctx;
    const spec = ctx.spec;
    const p = tel.position;
    if (Math.hypot(p.x - bay.cx, p.z - bay.cz) > END_DIST) {
      ctx.toast('Parking practice ended — you left the practice street (J to start a new one)', 3500);
      return false;
    }
    const jumped = p.distanceToSquared(this.lastPos) > 15 * 15;
    this.lastPos.copy(p);
    if (jumped && !this.finished) this.resetAttempt();

    const f = this.fwd.set(0, 0, -1).applyQuaternion(tel.quaternion);
    const h = headingOf(f.x, f.z);
    const c = carCorners(p.x, p.z, h, spec.length / 2, spec.width / 2, this.corners);
    const px = perpX(bay, p.x, p.z), py = perpY(bay, p.x, p.z);
    const roadSide = -bay.depth / 2 - MOUTH_GAP; // y of the road edge
    const inZone = Math.abs(px) < 16 && py > roadSide - 9;
    const v = tel.speed;

    if (this.finished) {
      if (py < roadSide - 0.5 && Math.abs(px) > bay.width * 1.5) {
        this.resetAttempt();
        ctx.toast(`Try again — same bay (${BAY_LEVELS[this.level].name})`, 2500);
      }
      return true;
    }

    // collisions with the parked cars
    this.collCooldown -= dt;
    if (tel.impact > 0.25 && this.collCooldown <= 0) {
      let near = false;
      for (const pk of this.parked) if (rectGap(c, pk.corners) < 0.4) near = true;
      if (near) {
        this.collisions++;
        this.collCooldown = 1;
        ctx.toast(`Bump! You touched a parked car (${this.collisions})`, 1800, 'warn');
      }
    }

    // direction changes (moves are counted from the first reverse)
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

    bayGaps(bay, c, this.gaps);
    bayAlignment(bay, h, this.align);
    this.debug.angle = this.align.angleDeg;
    this.debug.reversed = this.align.reversed;
    const g = this.gaps;
    const inside = gapsInside(g);
    const partly = g.mouth > -spec.length && g.left > -spec.width && g.right > -spec.width;
    if (this.fillMat) this.fillMat.color.copy(inside ? (g.left < 0 || g.right < 0 ? FILL_BAD : FILL_INSIDE) : partly && (g.left < 0 || g.right < 0) ? FILL_BAD : FILL_IDLE);

    if (inside && Math.abs(v) < 0.3) {
      if (tel.handbrake > 0.5) this.holdT += dt;
      else this.holdT = 0;
      if (Math.abs(v) < 0.1 && (tel.gear === 0 || tel.handbrake > 0.5)) this.stillT += dt;
      else this.stillT = 0;
      if (this.holdT > 0.3 || this.stillT > 2) {
        this.finish();
        return true;
      }
    } else {
      this.holdT = 0;
      this.stillT = 0;
    }
    this.setPhase(this.detectPhase(tel, h, inside, px, py));
    return true;
  }

  dispose(): void {
    disposeParked(this.ctx, this.parked);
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
    this.holdT = 0;
    this.stillT = 0;
    this.resultHint = '';
    this.phase = 'approach';
    this.hintText = this.hints.approach;
    if (this.fillMat) this.fillMat.color.copy(FILL_IDLE);
  }

  private setPhase(ph: BayPhase): void {
    if (ph === this.phase) return;
    this.phase = ph;
    this.hintText = ph === 'done' ? this.resultHint : this.hints[ph];
  }

  private detectPhase(tel: VehicleTelemetry, h: number, inside: boolean, px: number, py: number): BayPhase {
    const bay = this.bay!;
    const spec = this.ctx.spec;
    const g = this.gaps;
    const a = this.align;
    const v = tel.speed;
    const c = this.corners;

    if (inside) {
      // still rolling in: keep coaching the reverse until close to the back line
      if (tel.gear < 0 && a.reversed && g.back > 0.6) return a.angleDeg > 4 ? 'inStraighten' : 'straightBack';
      if (a.angleDeg > 4) return 'inStraighten';
      if (Math.abs(v) > 0.3) return 'inStop';
      return a.reversed ? 'inHandbrake' : 'inHandbrakeFwd';
    }
    // close to something in the direction of motion
    const inRow = g.mouth > -spec.length * 0.7 && Math.abs(px) < bay.width * 1.5;
    if (inRow && g.back < 0.3 && ((tel.gear < 0 && a.reversed) || (tel.gear > 0 && !a.reversed))) return 'backLine';
    if (this.started || inRow) for (const pk of this.parked) if (rectGap(c, pk.corners) < 0.3) return 'closeCar';

    if (this.started && a.angleDeg < 75) {
      if (a.angleDeg > 18) return 'turn'; // cue a little early: the wheel takes a moment to straighten
      // straight in the bay axis: centred enough to just reverse straight back?
      const off = Math.abs(g.left - g.right) / 2;
      if (off > (bay.width - spec.width) / 2 + 0.05) return 'offCentre';
      return 'straightBack';
    }
    // driving along the road, parallel to it
    const fx = Math.sin(h), fz = -Math.cos(h);
    const alongRoad = fx * bay.ax + fz * bay.az; // +1 = direction of travel
    if (alongRoad < 0.85) return this.started ? 'turn' : 'approach';
    if (px < -bay.width) return 'approach';
    const sideGap = -py - bay.depth / 2 - spec.width / 2; // car side ↔ bay mouth line
    // rear axle x relative to the target bay centre line
    const rax = px - (spec.wheelbase / 2) * alongRoad;
    const R = this.turnR;
    if (this.started) return rax > R + 0.8 ? 'tooFar' : 'turn';
    if (sideGap < 0.6) return 'tooClose';
    if (sideGap > 2.3) return 'tooWide';
    if (rax < R - 0.6) return 'keepGoing';
    if (rax > R + 0.8) return 'tooFar';
    return Math.abs(v) > 0.4 ? 'stopHere' : 'reverseLock';
  }

  private finish(): void {
    const bay = this.bay!;
    const spec = this.ctx.spec;
    const g = this.gaps;
    const res: BayAttempt = {
      centreErr: Math.abs(g.left - g.right) / 2,
      centreMax: (bay.width - spec.width) / 2,
      angleDeg: this.align.angleDeg,
      back: g.back,
      mouth: g.mouth,
      lineGap: Math.min(g.left, g.right),
      collisions: this.collisions,
      moves: Math.max(1, this.moves),
      time: this.started ? this.time : this.zoneTime,
      reversed: this.align.reversed,
    };
    const s = scoreBay(res);
    this.lastResult = { ...res, score: s.total };
    this.finished = true;
    const passed = s.total >= 50 && res.reversed;
    let next: string;
    if (passed && this.level < BAY_LEVELS.length - 1) {
      sessionBayLevel = Math.max(sessionBayLevel, this.level + 1);
      next = ` Next: ${BAY_LEVELS[sessionBayLevel].name} — press J.`;
    } else if (passed) next = ' Top level done — J for a new spot.';
    else next = ' Drive out and try again, or J for a new spot.';
    this.ctx.toast(`${formatBayResult(res, s)}${s.tip ? `\n${s.tip}` : ''}`, 10000, passed ? 'info' : 'warn');
    this.resultHint = `Score ${s.total}/100 ·${next}`;
    this.phase = 'approach';
    this.setPhase('done');
  }

  /**
   * Is the verge beside this stretch usable for the bay row? Returns the mean
   * ground height of the pad, or null. Checks: flat (height range < 0.35 m,
   * within 0.2 m of the road edge), no water, no other road ribbon, no building
   * walls / tree trunks (static world colliders) over the footprint.
   */
  private vergeHeight(st: Stretch, rowLen: number): number | null {
    const ctx = this.ctx;
    const hit = this.hit;
    const sx = this.kerbRight ? -st.fz : st.fz, sz = this.kerbRight ? st.fx : -st.fx; // towards the verge
    const aLen = rowLen + 2 * ROW_MARGIN;
    const eMax = MOUTH_GAP + BAY_DEPTH + 0.3;
    const na = Math.ceil(aLen / 0.5) + 1, ne = Math.ceil((eMax - 0.15) / 0.5) + 1;
    const h = new Float64Array(na * ne), expect = new Float64Array(na * ne), bad = new Uint8Array(na * ne);
    let sum = 0;
    for (let i = 0; i < na; i++) {
      const a = (aLen * i) / (na - 1);
      const bx = st.kx + st.fx * a, bz = st.kz + st.fz * a;
      // road edge height just inside the edge (must still be road: the edge is continuous)
      if (!ctx.sample(bx - sx * 0.1, bz - sz * 0.1, hit) || !hit.onRoad) {
        this.vergeVerdict = 'road edge not continuous';
        return null;
      }
      const ye = hit.height;
      for (let j = 0; j < ne; j++) {
        const e = 0.15 + ((eMax - 0.15) * j) / (ne - 1);
        const k = i * ne + j;
        expect[k] = ye;
        if (!ctx.sample(bx + sx * e, bz + sz * e, hit, ye + 1) || hit.onRoad || hit.surface === Surface.Water) bad[k] = 1;
        h[k] = hit.height;
        sum += hit.height;
      }
    }
    if (!vergeOk(h, expect, bad)) {
      let nb = 0, mn = Infinity, mx = -Infinity;
      for (let k = 0; k < h.length; k++) {
        if (bad[k]) nb++;
        else {
          mn = Math.min(mn, h[k] - expect[k]);
          mx = Math.max(mx, h[k] - expect[k]);
        }
      }
      this.vergeVerdict = `verge unsuitable (${nb} road/water samples, height ${mn.toFixed(2)}..${mx.toFixed(2)} m vs road edge)`;
      return null;
    }
    const y = sum / (na * ne);
    // buildings / trees: one box over the whole pad (from 0.2 m to 2.6 m above the ground)
    const R = ctx.rapier;
    const eMid = (eMax - 0.05) / 2 - 0.05;
    const cx = st.kx + st.fx * (aLen / 2) + sx * eMid, cz = st.kz + st.fz * (aLen / 2) + sz * eMid;
    const yaw = Math.atan2(-st.fz, st.fx); // local X → along the road
    const q = { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
    const shape = new R.Cuboid(aLen / 2, 1.2, (eMax + 0.05) / 2);
    const blocked = ctx.physics.intersectionWithShape({ x: cx, y: y + 1.4, z: cz }, q, shape, R.QueryFilterFlags.EXCLUDE_DYNAMIC);
    this.vergeVerdict = blocked ? 'building or tree in the way' : 'ok';
    return blocked ? null : y;
  }

  private build(st: Stretch, W: number, level: number, y: number): void {
    const ctx = this.ctx;
    const spec = ctx.spec;
    const hit = this.hit;
    this.level = level;
    const sx = this.kerbRight ? -st.fz : st.fz, sz = this.kerbRight ? st.fx : -st.fx;
    const a0 = ROW_MARGIN; // first side line
    const aT = a0 + (TARGET + 0.5) * W; // target bay centre line
    const mx = st.kx + st.fx * aT + sx * MOUTH_GAP, mz = st.kz + st.fz * aT + sz * MOUTH_GAP;
    const bay = makePerpBay(mx, mz, st.heading, this.kerbRight, W, BAY_DEPTH);
    this.bay = bay;

    const root = new THREE.Group();
    root.name = 'parking-practice-bay';
    this.root = root;
    ctx.scene.add(root);

    // ── parked cars in the neighbouring bays (and one more from medium on) ──
    const offs = rowOffsets(N_BAYS, TARGET, W);
    const occupied = level > 0 ? [TARGET - 1, TARGET + 1, TARGET - 2] : [TARGET - 1, TARGET + 1];
    const c0 = Math.floor(Math.random() * PALETTE.length);
    occupied.forEach((bi, k) => {
      const reversed = Math.random() < 0.6;
      const x = offs[bi] + (Math.random() - 0.5) * 0.16;
      const yy = bay.depth / 2 - 0.35 - spec.length / 2;
      const hd = perpHeading(bay, reversed) + (Math.random() - 0.5) * 3 * DEG;
      const color = PALETTE[(c0 + 1 + k * 3) % PALETTE.length];
      this.parked.push(makeParkedCar(ctx, root, perpWX(bay, x, yy), perpWZ(bay, x, yy), hd, y, color, k, hit));
    });

    // ── markings ──
    const toX = (a: number, e: number) => st.kx + st.fx * a + sx * e;
    const toZ = (a: number, e: number) => st.kz + st.fz * a + sz * e;
    const heightAt = (x: number, z: number) => {
      ctx.sample(x, z, hit, y + 1);
      return hit.height;
    };
    const eBack = MOUTH_GAP + BAY_DEPTH;
    const rowLen = N_BAYS * W;
    const add = (g: THREE.BufferGeometry, m: THREE.Material, name: string, order: number) => {
      const mesh = new THREE.Mesh(g, m);
      mesh.name = name;
      mesh.renderOrder = order;
      mesh.frustumCulled = false;
      mesh.receiveShadow = order === 0;
      this.geoms.push(g);
      this.mats.push(m);
      root.add(mesh);
    };
    // asphalt pad (visual only; ≤ 3 cm above the sampled ground the wheels drive on)
    {
      const b = new DrapeBuilder(toX, toZ, heightAt, 0.03);
      b.grid(0, rowLen + 2 * ROW_MARGIN, 0, eBack + 0.3, 0.5);
      add(b.build(), new THREE.MeshStandardMaterial({
        color: 0x4a4b4d, roughness: 0.95, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4,
      }), 'parking-bay-pad', 0);
    }
    // target highlight
    {
      const b = new DrapeBuilder(toX, toZ, heightAt, 0.045);
      b.grid(aT - W / 2 + 0.08, aT + W / 2 - 0.08, MOUTH_GAP + 0.05, eBack - 0.08, 0.5);
      const m = new THREE.MeshBasicMaterial({
        color: FILL_IDLE, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -10, toneMapped: false,
      });
      this.fillMat = m;
      add(b.build(), m, 'parking-bay-target', 10);
    }
    // white bay lines + yellow back (wheel-stop) line
    {
      const b = new DrapeBuilder(toX, toZ, heightAt, 0.05);
      for (let i = 0; i <= N_BAYS; i++) b.strip(a0 + i * W, MOUTH_GAP, a0 + i * W, eBack, 0.06);
      add(b.build(), new THREE.MeshBasicMaterial({
        color: 0xf4f4f0, transparent: true, opacity: 1, depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -12, toneMapped: false,
      }), 'parking-bay-lines', 11);
      const k = new DrapeBuilder(toX, toZ, heightAt, 0.05);
      k.strip(a0 - 0.06, eBack, a0 + rowLen + 0.06, eBack, 0.1);
      add(k.build(), new THREE.MeshBasicMaterial({
        color: 0xffd23a, transparent: true, opacity: 1, depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -12, toneMapped: false,
      }), 'parking-bay-backline', 11);
    }
    this.resetAttempt();
  }
}
