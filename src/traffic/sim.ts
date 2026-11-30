/**
 * Kinematic traffic simulation on the WorldGraph (no rendering, no physics):
 * route planning through junctions, IDM car following against AI cars, the
 * player and pedestrians, right of way / gap acceptance at junctions, and
 * spawning / despawning around a reference point.
 *
 * Every car follows a chain of path pieces (lane, curve, lane, curve, …)
 * planned ~5 s ahead. Allocation-free in steady state (cars and pieces are pooled).
 */
import type { Actor, ActorRegistry } from '../sim/actors';
import type { Control, RoadRules } from '../sim/rules';
import { makeActor } from '../sim/actors';
import type { GraphEdge, GraphNode, WorldGraph } from '../world/graph';
import {
  armDir,
  bendAt,
  conflictPoint,
  CONFLICT,
  canLeave,
  classWeight,
  curveDistance,
  evalPiece,
  laneCount,
  laneOffset,
  Piece,
  PIECE_CURVE,
  PIECE_LANE,
  trimAt,
  CURVE_PTS,
  type PathPoint,
} from './path';

/** Dimensions / behaviour of one body style (the sim only needs the footprint). */
export interface StyleDims {
  halfLength: number;
  halfWidth: number;
  wheelbase: number;
  /** relative spawn weight */
  weight: number;
  /** acceleration multiplier (heavy vehicles < 1) */
  accel: number;
  /** cruise speed multiplier */
  speed: number;
}

export interface SimView {
  /** centre of the traffic bubble (the player) */
  x: number;
  z: number;
  /** is a point (with ~3 m radius) potentially on screen? */
  visible(x: number, y: number, z: number): boolean;
}

export interface SimOptions {
  graph: WorldGraph;
  actors: ActorRegistry;
  leftHandTraffic: boolean;
  styles: StyleDims[];
  rng?: () => number;
  /** traffic lights, signs, speed limits, crossings (optional: without them the default right-of-way rules apply) */
  rules?: RoadRules;
  /** called just before a car is removed (free its render slot / physics body) */
  onRemove?: (car: SimCar) => void;
  /** called after a car is spawned */
  onSpawn?: (car: SimCar) => void;
}

/** max path pieces planned per car (current included) */
const MAXP = 16;
/** lookahead samples */
const MAXS = 64;
const B_COMF = 2.0;
/** deceleration planned for slowing before curves / lower limits (tracking keeps headroom up to 2.5) */
const B_PLAN = 1.6;
const A_LAT = 2.0;
const B_MAX = 8;
/** junction gap acceptance: required margin after we clear, s */
const GAP_T = 2.5;
/** cars wait this far before the start of a junction curve, m */
const STOP_BACK = 1.0;
/** half width of a marked pedestrian crossing along the road, m */
const CROSS_HALF = 2.0;
/** comfortable braking used when stopping at a line (signal, stop sign, crossing), m/s² */
const B_LINE = 1.3;
/** amber: stop only if it needs no more than this deceleration, m/s² */
const B_AMBER = 3.0;
const SPAWN_MIN_HIDDEN = 50;
const SPAWN_MIN_VISIBLE = 140;
const STUCK_DESPAWN = 30;

export class SimCar {
  id = 0;
  alive = false;
  style = 0;
  hl = 2.1;
  hw = 0.9;
  wb = 2.6;
  readonly pieces: Piece[] = [];
  np = 0;
  /** distance travelled along pieces[0] */
  u = 0;
  v = 0;
  acc = 0;
  // driver personality
  speedFactor = 1;
  /** how this driver treats posted speed limits (0.92–1.03 × limit) */
  limitFactor = 1;
  aMax = 1.5;
  T = 1.4;
  s0 = 2.2;
  lanePref = 0;
  /** optional forced route: ids of the next edges to take at junctions (tests / scripted cars) */
  route: number[] = [];
  routeIdx = 0;
  /** ring edges planned in a row (roundabout) */
  ringHops = 0;
  /** the plan ends where the car leaves the loaded area: despawn on arrival */
  endOfPlan = false;
  dead = false;
  // pose (path point; the renderer refines the height)
  x = 0;
  y = 0;
  z = 0;
  tx = 0;
  tz = -1;
  heading = 0;
  /** render pose: body origin height and pitch / roll (set by the owner; defaults to the path) */
  ry = 0;
  pitch = 0;
  roll = 0;
  // perception (refreshed when the car thinks, then dead-reckoned)
  /** gap from the front bumper to the nearest obstacle on the path, m */
  gap = Infinity;
  leadV = 0;
  /** centre-to-obstacle distance along the path */
  leadDist = Infinity;
  /** what the gap refers to: car id, -1 player, -2 pedestrian, 0 path end / nothing */
  blocker = 0;
  /** gap to a stop line we must hold at (Infinity = none) */
  stopGap = Infinity;
  /** gap to a line where road rules make us stop: red light, stop sign, busy crossing (Infinity = none) */
  ruleGap = Infinity;
  /** gap to the stop point before a busy marked crossing ahead (from perception) */
  crossGap = Infinity;
  /** stop sign: already came to a full stop at the line for the current junction */
  stopDone = false;
  stopTimer = 0;
  /** waiting because of a rule (red light, stop sign, crossing) or queued behind such a car: not "stuck" */
  ruleWait = false;
  vLimit = 10;
  // junction
  jp: Piece | null = null;
  /** distance from the car centre to the start of jp (≤ 0 = inside) */
  jDist = Infinity;
  /** a second junction curve right after jp (committed together) */
  jp2: Piece | null = null;
  jDist2 = Infinity;
  committed = false;
  /** committed to jp2 as well */
  committed2 = false;
  holding = false;
  wait = 0;
  readonly prevJ = new Piece();
  prevActive = false;
  prevDist = 0;
  // state
  stuck = 0;
  /** > 0 while stopped after a collision with the player, s */
  hit = 0;
  /** touching the player (one toast per incident) */
  contact = false;
  /** metres still to back up (making room for a vehicle stuck in a junction) */
  backUp = 0;
  reversing = false;
  /** -1 left, 0 off, 1 right, 2 hazards */
  indicator = 0;
  brake = false;
  thinkAcc = 0;
  /** distance to the player (updated each frame) */
  dPlayer = 0;
  actor: Actor = makeActor('car', 2.1, 0.9);
  /** owner data for the render / physics layer */
  slot = -1;
  body: unknown = null;
  paint = 0;

  constructor() {
    for (let i = 0; i < MAXP; i++) this.pieces.push(new Piece());
  }
}

interface Entry {
  car: SimCar | null;
  piece: Piece;
  node: number;
  dStop: number;
  eta: number;
  committed: boolean;
  holding: boolean;
  wait: number;
  id: number;
}

const P: PathPoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
const P2: PathPoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
const V2 = { x: 0, z: 0 };
const SX = new Float32Array(MAXS);
const SZ = new Float32Array(MAXS);
const STX = new Float32Array(MAXS);
const STZ = new Float32Array(MAXS);
const SD = new Float32Array(MAXS);
const SV = new Float32Array(MAXS);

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

export class TrafficSim {
  readonly cars: SimCar[] = [];
  /** desired number of cars (< 0: scripted, no automatic spawning or thinning) */
  target = 0;
  spawnRadius = 420;
  despawnRadius = 470;
  /** spawn attempts per frame while below target */
  spawnAttempts = 3;
  frame = 0;
  time = 0;
  /** statistics (tests / diagnostics) */
  readonly stats = { spawned: 0, despawned: 0, despawnStuck: 0, despawnFar: 0, despawnEnd: 0, despawnDead: 0 };

  private graph: WorldGraph;
  private actors: ActorRegistry;
  private rules: RoadRules | null;
  private rulesVersion = -1;
  private lht: boolean;
  private styles: StyleDims[];
  private styleCum: number[] = [];
  private rng: () => number;
  private onRemove?: (car: SimCar) => void;
  private onSpawn?: (car: SimCar) => void;
  private pool: SimCar[] = [];
  private nextId = 1;
  private graphVersion = -1;
  // junction entries
  private entries: Entry[] = [];
  private nEntries = 0;
  // player
  private player: Actor | null = null;
  private playerStop = 0;
  private playerEntryNode = -1;
  private playerEntryFrame = -1;
  private playerEntry: Entry;
  private playerPiece = new Piece();
  // spawn candidates
  private cand: GraphEdge[] = [];
  private candCum: number[] = [];
  private candTotal = 0;
  private candX = Infinity;
  private candZ = Infinity;
  private candVersion = -1;
  private bbox = new WeakMap<GraphEdge, Float32Array>();
  // scratch for route choice
  private choiceE: GraphEdge[] = [];
  private choiceW: number[] = [];

  constructor(o: SimOptions) {
    this.graph = o.graph;
    this.actors = o.actors;
    this.rules = o.rules ?? null;
    this.lht = o.leftHandTraffic;
    this.styles = o.styles;
    let acc = 0;
    for (const s of o.styles) this.styleCum.push((acc += s.weight));
    this.rng = o.rng ?? Math.random;
    this.onRemove = o.onRemove;
    this.onSpawn = o.onSpawn;
    this.playerEntry = {
      car: null, piece: this.playerPiece, node: -1, dStop: 0, eta: 0, committed: false, holding: false, wait: 0, id: 0,
    };
  }

  static seeded(seed: number): () => number {
    return mulberry32(seed);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  /** Remove every car. */
  clear(): void {
    for (let i = this.cars.length - 1; i >= 0; i--) this.removeAt(i);
    this.candVersion = -1;
  }

  private removeAt(i: number): void {
    const c = this.cars[i];
    this.onRemove?.(c);
    this.actors.remove(c.actor);
    c.alive = false;
    c.body = null;
    c.slot = -1;
    const last = this.cars.length - 1;
    this.cars[i] = this.cars[last];
    this.cars.pop();
    this.pool.push(c);
    this.stats.despawned++;
  }

  /**
   * Place a car on `edge` at arclength `s`, travelling `dir` (+1 = a→b) in lane `lane`.
   * Returns null if the spot is unusable (too close to the edge's ends).
   */
  spawnOn(edge: GraphEdge, s: number, dir: number, lane = 0, v = -1, style = -1): SimCar | null {
    if (!edge.alive) return null;
    const g = this.graph;
    const nEnd = dir > 0 ? edge.b : edge.a;
    const tEnd = trimAt(g, g.nodes.get(nEnd), edge);
    const s1 = dir > 0 ? edge.length - tEnd : tEnd;
    if ((s1 - s) * dir < 0.5) return null;
    const c = this.pool.pop() ?? new SimCar();
    c.id = this.nextId++;
    c.alive = true;
    c.dead = false;
    c.endOfPlan = false;
    let st = style >= 0 && style < this.styles.length ? style : this.pickStyle();
    // lorries and buses only start on main roads
    for (let k = 0; k < 4 && style < 0 && this.styles[st].halfLength > 3 && edge.rank < 4; k++) st = this.pickStyle();
    if (style < 0 && this.styles[st].halfLength > 3 && edge.rank < 4) st = 0;
    const sd = this.styles[st];
    c.style = st;
    c.hl = sd.halfLength;
    c.hw = sd.halfWidth;
    c.wb = sd.wheelbase;
    const r = this.rng;
    c.speedFactor = (0.9 + r() * 0.14) * sd.speed;
    c.limitFactor = (0.92 + r() * 0.11) * Math.min(1, sd.speed);
    c.aMax = (1.2 + r() * 0.6) * sd.accel;
    c.T = 1.2 + r() * 0.6;
    c.s0 = 2.0 + r() * 0.8;
    c.lanePref = lane;
    c.route.length = 0;
    c.routeIdx = 0;
    c.ringHops = edge.roundabout ? 1 : 0;
    const nl = laneCount(edge);
    const ln = lane < nl ? lane : nl - 1;
    c.pieces[0].setLane(edge, dir, ln, laneOffset(edge, dir, ln, this.lht), s, s1);
    c.np = 1;
    c.u = 0;
    c.jp = c.jp2 = null;
    c.jDist = c.jDist2 = Infinity;
    c.committed = c.committed2 = c.holding = false;
    c.wait = 0;
    c.prevActive = false;
    c.stuck = 0;
    c.hit = 0;
    c.contact = false;
    c.backUp = 0;
    c.reversing = false;
    c.indicator = 0;
    c.brake = false;
    c.gap = c.stopGap = c.leadDist = c.ruleGap = c.crossGap = Infinity;
    c.stopDone = false;
    c.stopTimer = 0;
    c.ruleWait = false;
    c.leadV = 0;
    c.thinkAcc = 1;
    c.acc = 0;
    c.v = v >= 0 ? v : Math.min(edge.speed * c.speedFactor, 12) * 0.75;
    c.actor.halfLength = c.hl;
    c.actor.halfWidth = c.hw;
    this.plan(c);
    this.pose(c);
    this.cars.push(c);
    this.actors.add(c.actor);
    this.stats.spawned++;
    this.onSpawn?.(c);
    return c;
  }

  /** Force the next junction choices of a car (edge ids) and re-plan from its current lane. */
  setRoute(c: SimCar, edgeIds: number[]): void {
    c.route = edgeIds.slice();
    c.routeIdx = 0;
    if (c.pieces[0].kind === PIECE_LANE) {
      c.np = 1;
      c.endOfPlan = false;
      c.jp = c.jp2 = null;
      c.committed = c.committed2 = false;
      this.plan(c);
    }
  }

  private pickStyle(): number {
    const cum = this.styleCum;
    const x = this.rng() * cum[cum.length - 1];
    for (let i = 0; i < cum.length; i++) if (x < cum[i]) return i;
    return cum.length - 1;
  }

  // ───────────────────────────── planning ─────────────────────────────

  private remaining(c: SimCar): number {
    let d = c.pieces[0].len - c.u;
    for (let i = 1; i < c.np; i++) d += c.pieces[i].len;
    return d;
  }

  private plan(c: SimCar): void {
    let rem = this.remaining(c);
    const want = Math.min(220, 70 + c.v * 6);
    let guard = 0;
    while (!c.endOfPlan && c.np <= MAXP - 2 && rem < want && guard++ < 8) {
      if (!this.extend(c)) break;
      rem += c.pieces[c.np - 2].len + c.pieces[c.np - 1].len;
    }
  }

  /** Append (curve, lane) through the node at the end of the last lane piece. */
  private extend(c: SimCar): boolean {
    const g = this.graph;
    const last = c.pieces[c.np - 1];
    if (last.kind !== PIECE_LANE) return false;
    const e = last.edge!;
    if (!e.alive) return false;
    const nodeId = last.dir > 0 ? e.b : e.a;
    const node = g.nodes.get(nodeId);
    if (!node) {
      c.endOfPlan = true;
      return false;
    }
    // ── choose the next edge
    const ce = this.choiceE;
    const cw = this.choiceW;
    ce.length = cw.length = 0;
    let total = 0;
    armDir(e, nodeId, V2);
    const inX = -V2.x, inZ = -V2.z; // travel direction arriving at the node
    for (let k = 0; k < node.edges.length; k++) {
      const id = node.edges[k];
      if (id === e.id) continue;
      const f = g.edges.get(id);
      if (!f || !f.alive || !canLeave(f, nodeId)) continue;
      let w = classWeight(f);
      if (w <= 0) continue;
      armDir(f, nodeId, V2);
      const cos = inX * V2.x + inZ * V2.z;
      if (cos < -0.6) w *= 0.08; // nearly a U-turn
      else w *= 0.35 + 0.65 * Math.max(0, cos) + 0.3;
      if (f.name && f.name === e.name) w *= 4;
      if (c.hl > 3 && f.rank < 4) w *= 0.05; // lorries / buses keep to main roads where they can
      if (f.rank === e.rank) w *= 1.5;
      if (e.roundabout) {
        // in a roundabout: usually leave at one of the next exits, never circle for ever
        if (f.roundabout) w *= c.ringHops >= 4 ? 0.01 : 0.6;
        else w *= 2.5;
      }
      ce.push(f);
      cw.push(w);
      total += w;
    }
    let ne: GraphEdge;
    let uturn = false;
    let forced: GraphEdge | null = null;
    if (c.routeIdx < c.route.length) {
      for (const f of ce) if (f.id === c.route[c.routeIdx]) forced = f;
      if (forced) c.routeIdx++;
    }
    if (forced) ne = forced;
    else if (ce.length === 0) {
      // leaving the loaded area, or a one-way dead end (no legal U-turn): vanish out of sight
      if ((node.open || e.oneway) && this.farFromView(node.x, node.z, node.open ? 160 : 60)) {
        c.endOfPlan = true;
        return false;
      }
      ne = e;
      uturn = true;
    } else {
      let x = this.rng() * total;
      let i = 0;
      for (; i < ce.length - 1; i++) {
        x -= cw[i];
        if (x < 0) break;
      }
      ne = ce[i];
    }
    const ndir = uturn ? -last.dir : ne.a === nodeId ? 1 : -1;
    c.ringHops = ne.roundabout ? c.ringHops + 1 : 0;
    const nl = laneCount(ne);
    const lane = c.lanePref < nl ? c.lanePref : nl - 1;
    const farId = ndir > 0 ? ne.b : ne.a;
    const tE = trimAt(g, g.nodes.get(farId), ne);
    let s0: number;
    if (uturn) s0 = last.s0 + last.dir * last.len;
    else {
      const tS = trimAt(g, node, ne);
      s0 = ndir > 0 ? tS : ne.length - tS;
    }
    const s1 = ndir > 0 ? ne.length - tE : tE;
    const curve = c.pieces[c.np];
    const next = c.pieces[c.np + 1];
    next.setLane(ne, ndir, lane, laneOffset(ne, ndir, lane, this.lht), s0, s1);
    evalPiece(g, last, last.len, P);
    evalPiece(g, next, 0, P2);
    curve.setCurve(P.x, P.y, P.z, P.tx, P.tz, P2.x, P2.y, P2.z, P2.tx, P2.tz);
    curve.node = nodeId;
    curve.uturn = uturn;
    curve.inEdge = e.id;
    curve.inDir = last.dir;
    curve.inLane = last.lane;
    curve.outEdge = ne.id;
    curve.outDir = ndir;
    curve.outLane = lane;
    curve.rank = e.rank;
    curve.ring = e.roundabout;
    curve.outRing = ne.roundabout;
    curve.laneChange = !uturn && node.edges.length < 3 && lane !== last.lane;
    // sharp bends take part in right of way too: long vehicles sweep into the other lane
    curve.junctionGeo = node.edges.length >= 3 || curve.laneChange || uturn || bendAt(g, node) > 0.6;
    this.applyRules(curve);
    c.np += 2;
    return true;
  }

  /** Cache the posted control / stop line of junction curve p (needs node, inEdge, junctionGeo). */
  private applyRules(p: Piece): void {
    const R = this.rules;
    p.control = 'none';
    p.stopExtra = 0;
    if (R && !p.uturn) {
      p.control = R.controlAt(p.node, p.inEdge);
      if (p.control !== 'none') {
        const sd = R.stopDistance(p.node, p.inEdge);
        const e = this.graph.edges.get(p.inEdge);
        if (sd > 0 && e) {
          const extra = sd - trimAt(this.graph, this.graph.nodes.get(p.node), e);
          p.stopExtra = extra > 0 ? extra : 0;
        }
      }
    }
    p.junction = p.junctionGeo || p.control !== 'none';
  }

  private farFromView(x: number, z: number, r: number): boolean {
    const p = this.player;
    if (!p) return true;
    return (p.x - x) ** 2 + (p.z - z) ** 2 > r * r;
  }

  /** Drop planned pieces that use dead edges; false if the current piece is dead. */
  private validate(c: SimCar): boolean {
    for (let i = 0; i < c.np; i++) {
      const pc = c.pieces[i];
      if (pc.kind === PIECE_LANE && !pc.edge!.alive) {
        if (i === 0) return false;
        // keep everything up to the last alive lane piece before i
        let k = i - 1;
        while (k > 0 && c.pieces[k].kind !== PIECE_LANE) k--;
        if (k === 0 && c.pieces[0].kind !== PIECE_LANE) return false;
        c.np = k + 1;
        c.endOfPlan = false;
        if (c.jp && !this.inPlan(c, c.jp)) {
          c.jp = null;
          c.committed = false;
        }
        if (c.jp2 && !this.inPlan(c, c.jp2)) c.jp2 = null;
        this.plan(c);
        return true;
      }
    }
    return true;
  }

  private inPlan(c: SimCar, p: Piece): boolean {
    for (let i = 0; i < c.np; i++) if (c.pieces[i] === p) return true;
    return false;
  }

  // ───────────────────────────── main step ─────────────────────────────

  step(dt: number, view: SimView): void {
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;
    this.frame++;
    this.time += dt;
    // player
    this.player = null;
    for (const a of this.actors.actors)
      if (a.kind === 'player') {
        this.player = a;
        break;
      }
    const pl = this.player;
    if (pl) {
      if (Math.hypot(pl.vx, pl.vz) < 0.5) this.playerStop += dt;
      else this.playerStop = 0;
    }
    // graph changes
    if (this.graph.version !== this.graphVersion) {
      this.graphVersion = this.graph.version;
      for (let i = this.cars.length - 1; i >= 0; i--)
        if (!this.validate(this.cars[i])) {
          this.stats.despawnDead++;
          this.removeAt(i);
        }
    }
    const cars = this.cars;
    if (this.rules && this.rules.version !== this.rulesVersion) {
      this.rulesVersion = this.rules.version;
      for (const c of cars)
        for (let i = 0; i < c.np; i++) if (c.pieces[i].kind === PIECE_CURVE) this.applyRules(c.pieces[i]);
    }
    // A: perception for thinking cars
    for (const c of cars) {
      c.thinkAcc += dt;
      c.dPlayer = Math.hypot(c.x - view.x, c.z - view.z);
      const k = c.dPlayer < 150 ? 1 : c.dPlayer < 300 ? 2 : 3;
      if (k === 1 || (this.frame + c.id) % k === 0) this.perceive(c);
      else c.thinkAcc = -c.thinkAcc - 1; // mark "not thinking this frame" (negative), restored below
    }
    // B: junction entries
    this.buildEntries();
    // C: decisions
    for (const c of cars) {
      if (c.thinkAcc < 0) {
        c.thinkAcc = -c.thinkAcc - 1;
        continue;
      }
      this.decide(c, c.thinkAcc);
      c.thinkAcc = 0;
    }
    // a car stuck inside a junction because a waiting car's nose is in its way:
    // the waiting car backs up a little (as people do for a turning lorry)
    for (const c of cars) {
      if (c.stuck < 3 || c.blocker <= 0 || !c.committed || c.gap > 2) continue;
      for (const o of cars)
        if (o.id === c.blocker) {
          if (!o.committed && o.v < 0.3 && o.pieces[0].kind === PIECE_LANE && o.backUp <= 0) o.backUp = 2.5;
          break;
        }
    }
    // D: move
    for (let i = cars.length - 1; i >= 0; i--) {
      const c = cars[i];
      if (c.backUp > 0) this.reverse(c, dt);
      else this.move(c, dt);
    }
    this.maintain(view, dt);
  }

  // ───────────────────────────── perception ─────────────────────────────

  private perceive(c: SimCar): void {
    const g = this.graph;
    if (!c.endOfPlan) this.plan(c);
    const v = c.v;
    const L = Math.min(150, Math.max(35, 20 + v * 3 + (v * v) / (2 * B_COMF)));
    const step = Math.min(4, Math.max(1.5, 1.5 + v * 0.15));
    // ── junctions ahead
    let jp: Piece | null = null;
    let jd = Infinity;
    let jp2: Piece | null = null;
    let jd2 = Infinity;
    {
      let d = -c.u;
      for (let i = 0; i < c.np; i++) {
        const pc = c.pieces[i];
        if (pc.kind === PIECE_CURVE && pc.junction) {
          if (!jp) {
            jp = pc;
            jd = d;
          } else {
            // a second junction right behind the first one: treat both as one crossing
            if (d - jd - jp.len < 12) {
              jp2 = pc;
              jd2 = d;
            }
            break;
          }
        } else if (jp && pc.kind === PIECE_LANE && d + pc.len - jd - jp.len > 12) break;
        d += pc.len;
        if (d > 150) break;
      }
    }
    if (jp !== c.jp) {
      c.committed = false;
      c.wait = 0;
      c.jp = jp;
      c.holding = false;
      c.stopDone = false;
      c.stopTimer = 0;
    }
    c.jDist = jd;
    if (jp2 !== c.jp2) c.committed2 = false;
    c.jp2 = jp2;
    c.jDist2 = jd2;
    if (jp && jd <= 0.01) c.committed = true; // inside the junction: always committed
    // ── sample the path ahead
    let ns = 0;
    let pi = 0;
    let u = c.u;
    let d = 0;
    let ended = false;
    let endDist = Infinity;
    for (;;) {
      const pc = c.pieces[pi];
      evalPiece(g, pc, u, P);
      SX[ns] = P.x;
      SZ[ns] = P.z;
      STX[ns] = P.tx;
      STZ[ns] = P.tz;
      SD[ns] = d;
      SV[ns] = this.cruiseAt(c, pi, u);
      ns++;
      if (d >= L || ns >= MAXS) break;
      let rem = step;
      for (;;) {
        const left = c.pieces[pi].len - u;
        if (rem <= left) {
          u += rem;
          break;
        }
        rem -= left;
        pi++;
        u = 0;
        if (pi >= c.np) {
          ended = true;
          break;
        }
      }
      if (ended) {
        endDist = d + step - rem;
        break;
      }
      d += step;
    }
    // ── speed limit: cruise speed + curvature, looked ahead with comfortable braking
    let vl = SV[0];
    let j = 0;
    for (let i = 0; i < ns; i++) {
      if (j < i) j = i;
      while (j < ns - 1 && SD[j] - SD[i] < 6) j++;
      // (front bumper reaches the point; 0.4 s earlier to absorb the tracking lag)
      const dd0 = SD[i] - c.hl - 0.4 * v;
      const dd = dd0 > 0 ? dd0 : 0;
      let vc = SV[i];
      if (j > i) {
        const cr = STX[i] * STZ[j] - STZ[i] * STX[j];
        const dt = STX[i] * STX[j] + STZ[i] * STZ[j];
        const ang = Math.abs(Math.atan2(cr, dt));
        const kappa = ang / Math.max(1, SD[j] - SD[i]);
        if (kappa > 1e-4) {
          const vk = Math.sqrt(A_LAT / kappa);
          if (vk < vc) vc = vk;
        }
      }
      const va = Math.sqrt(vc * vc + 2 * B_PLAN * dd);
      if (va < vl) vl = va;
    }
    if (vl < 1.5) vl = 1.5;
    c.vLimit = vl;
    // ── obstacles: other cars, the player, pedestrians
    let gap = Infinity;
    let leadV = 0;
    let leadDist = Infinity;
    let blocker = 0;
    const reach = L + 8;
    const cars = this.cars;
    for (let k = 0; k < cars.length; k++) {
      const o = cars[k];
      if (o === c) continue;
      const r = this.scanOne(c, ns, o.x, o.z, o.v * o.tx, o.v * o.tz, o.tx, o.tz, o.hl, o.hw, 0.25, reach, gap);
      if (r < gap) {
        gap = r;
        leadV = this.scanV;
        leadDist = this.scanAlong;
        blocker = o.id;
      }
    }
    const acts = this.actors.actors;
    for (let k = 0; k < acts.length; k++) {
      const a = acts[k];
      if (a.kind === 'car') continue;
      const fx = Math.sin(a.heading), fz = -Math.cos(a.heading);
      const ped = a.kind === 'pedestrian';
      const r = this.scanOne(c, ns, a.x, a.z, a.vx, a.vz, fx, fz, a.halfLength, a.halfWidth, ped ? 0.7 : 0.3, reach, gap);
      if (r < gap) {
        gap = r;
        leadV = ped ? 0 : this.scanV;
        leadDist = this.scanAlong;
        blocker = ped ? -2 : -1;
      }
    }
    // path ends without a plan (e.g. stuck planning): stop at the end
    if (ended && !c.endOfPlan) {
      const g2 = endDist - c.hl - 0.5;
      if (g2 < gap) {
        gap = g2;
        leadV = 0;
        leadDist = endDist;
      }
    }
    c.gap = gap;
    c.leadV = leadV;
    c.leadDist = leadDist;
    c.blocker = blocker;
    c.crossGap = this.scanCrossings(c);
  }

  private scanV = 0;
  private scanAlong = 0;

  /** Gap to one obstacle footprint if it lies in our corridor, else Infinity. */
  private scanOne(
    c: SimCar, ns: number, ox: number, oz: number, ovx: number, ovz: number,
    ofx: number, ofz: number, ohl: number, ohw: number, margin: number, reach: number, best: number,
  ): number {
    const dx0 = ox - c.x, dz0 = oz - c.z;
    const dd0 = dx0 * dx0 + dz0 * dz0;
    if (dd0 > reach * reach) return Infinity;
    // near field: sweep our footprint along the path and test it against the obstacle's
    let fg = Infinity;
    const near = c.hl + ohl + 10;
    if (dd0 < near * near) {
      for (let i = 1; i < ns && SD[i] < 12; i++) {
        if (obbOverlap(SX[i], SZ[i], STX[i], STZ[i], c.hl + 0.15, c.hw + 0.15, ox, oz, ofx, ofz, ohl, ohw)) {
          fg = SD[i - 1];
          break;
        }
      }
    }
    // nearest sample
    let bi = -1;
    let bd = Infinity;
    for (let i = 0; i < ns; i++) {
      const dx = ox - SX[i], dz = oz - SZ[i];
      const d2 = dx * dx + dz * dz;
      if (d2 < bd) {
        bd = d2;
        bi = i;
      }
    }
    if (bi < 0) return this.footHit(fg, ovx, ovz, best);
    const tx = STX[bi], tz = STZ[bi];
    const rx = ox - SX[bi], rz = oz - SZ[bi];
    const along = SD[bi] + rx * tx + rz * tz;
    if (along <= 0.2) return this.footHit(fg, ovx, ovz, best);
    const lat = Math.abs(rx * -tz + rz * tx);
    const cosA = Math.abs(ofx * tx + ofz * tz);
    const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
    const extT = ohl * cosA + ohw * sinA;
    const extN = ohl * sinA + ohw * cosA;
    const vAlong = ovx * tx + ovz * tz;
    // oncoming traffic in the other lane (nearly anti-parallel and moving towards us):
    // only a threat when really in our lane
    let lim = c.hw + extN + margin;
    if (vAlong < -1 && ofx * tx + ofz * tz < -0.9) lim = Math.min(lim, 1.2);
    if (lat > lim || (bi === ns - 1 && along - SD[bi] > 3)) return this.footHit(fg, ovx, ovz, best);
    let g = along - extT - c.hl;
    // already beside us (overlapping lengthwise, e.g. on a diverging lane): only the swept
    // footprint decides, otherwise two cars side by side would each wait for the other
    if (g < -0.3) return this.footHit(fg, ovx, ovz, best);
    if (fg < g) g = fg;
    if (g < best) {
      this.scanV = vAlong > 0 ? vAlong : 0;
      this.scanAlong = along;
    }
    return g;
  }

  private footHit(fg: number, ovx: number, ovz: number, best: number): number {
    if (fg < best) {
      const v = ovx * STX[0] + ovz * STZ[0];
      this.scanV = v > 0 ? v : 0;
      this.scanAlong = fg + 2;
    }
    return fg;
  }

  /** This driver's cruise speed on a lane piece at distance u along it (road speed, posted limit). */
  private laneCruise(c: SimCar, pc: Piece, u: number): number {
    const e = pc.edge!;
    let v = e.speed * c.speedFactor;
    if (this.rules) {
      const lim = this.rules.speedLimit(e, pc.s0 + pc.dir * u, pc.dir > 0 ? 1 : -1);
      if (lim > 0 && lim * c.limitFactor < v) v = lim * c.limitFactor;
    }
    return v;
  }

  /** Cruise speed at distance u along piece pi (curves take the slower of their two lanes' ends). */
  private cruiseAt(c: SimCar, pi: number, u: number): number {
    const pc = c.pieces[pi];
    if (pc.kind === PIECE_LANE) return this.laneCruise(c, pc, u);
    const a = pi > 0 ? c.pieces[pi - 1] : null;
    const b = pi + 1 < c.np ? c.pieces[pi + 1] : null;
    const va = a && a.edge ? this.laneCruise(c, a, a.len) : 14 * c.speedFactor;
    const vb = b && b.edge ? this.laneCruise(c, b, 0) : va;
    return va < vb ? va : vb;
  }

  /** Crossings ahead: gap to stop before the first one that is busy (or that we would block in a queue). */
  private scanCrossings(c: SimCar): number {
    const R = this.rules;
    if (!R) return Infinity;
    let best = Infinity;
    let d = -c.u;
    for (let i = 0; i < c.np && d < 70; i++) {
      const pc = c.pieces[i];
      if (pc.kind === PIECE_LANE && pc.len > 0) {
        const xs = R.crossings(pc.edge!);
        for (let k = 0; k < xs.length; k++) {
          const uc = (xs[k] - pc.s0) * pc.dir;
          if (uc < 0 || uc > pc.len) continue;
          const dist = d + uc; // our centre → crossing centreline
          const g = dist - CROSS_HALF - c.hl - 0.8; // front bumper → stop point
          if (g < -0.5 || dist > 70 || g >= best) continue;
          // queueing: do not stop ON the crossing if the car ahead leaves no room behind it
          const blocked = c.leadDist > dist && c.leadV < 2 && c.leadDist - 2.2 - (dist + CROSS_HALF) < 2 * c.hl + c.s0;
          if (blocked || this.crossingBusy(pc.edge!, xs[k])) best = g > 0 ? g : 0;
        }
      }
      d += pc.len;
    }
    return best;
  }

  /** A pedestrian on the carriageway at the crossing, or waiting within ~1.5 m of the kerb there. */
  private crossingBusy(e: GraphEdge, s: number): boolean {
    this.graph.pointAt(e, s, 0, P2);
    const acts = this.actors.actors;
    const reach = e.halfWidth + 1.5;
    for (let k = 0; k < acts.length; k++) {
      const a = acts[k];
      if (a.kind !== 'pedestrian') continue;
      const rx = a.x - P2.x, rz = a.z - P2.z;
      const along = rx * P2.tx + rz * P2.tz;
      if (along > CROSS_HALF + 1 || along < -CROSS_HALF - 1) continue;
      const lat = Math.abs(rx * -P2.tz + rz * P2.tx);
      if (lat < reach) return true;
    }
    return false;
  }

  // ───────────────────────────── junctions ─────────────────────────────

  private entry(i: number): Entry {
    let e = this.entries[i];
    if (!e) {
      e = { car: null, piece: this.playerPiece, node: -1, dStop: 0, eta: 0, committed: false, holding: false, wait: 0, id: 0 };
      this.entries[i] = e;
    }
    return e;
  }

  private buildEntries(): void {
    let n = 0;
    for (const c of this.cars) {
      if (c.prevActive) {
        const e = this.entry(n++);
        e.car = c;
        e.piece = c.prevJ;
        e.node = c.prevJ.node;
        e.dStop = -c.prevDist;
        e.eta = 0;
        e.committed = true;
        e.holding = false;
        e.wait = 0;
        e.id = c.id;
      }
      if (c.jp && c.jDist < 90) {
        const e = this.entry(n++);
        this.fillEntry(e, c, c.jp, c.jDist, c.committed);
        if (c.jp2) this.fillEntry(this.entry(n++), c, c.jp2, c.jDist2, c.committed && c.committed2);
      }
    }
    this.nEntries = n;
  }

  private fillEntry(e: Entry, c: SimCar, p: Piece, dist: number, committed: boolean): void {
    e.car = c;
    e.piece = p;
    e.node = p.node;
    e.dStop = dist;
    const g = dist - c.hl - STOP_BACK;
    // queued behind a slow car that is itself before the junction: cannot arrive soon
    const queued = c.leadDist < dist && c.leadV < 1;
    e.eta = queued && !committed ? Infinity : (g > 0 ? g : 0) / Math.max(c.v, 1);
    e.committed = committed;
    e.holding = c.holding;
    e.wait = c.wait;
    e.id = c.id;
  }

  private decide(c: SimCar, dt: number): void {
    c.stopGap = Infinity;
    const jp = c.jp;
    // indicators: announce the turn ~45 m ahead and keep it on through the curve
    let ind = 0;
    if (jp && c.jDist < 45) {
      if (!(jp.outRing && !jp.ring)) {
        if (jp.turn > 0.4) ind = 1;
        else if (jp.turn < -0.4) ind = -1;
        else if (jp.ring && !jp.outRing) ind = this.lht ? -1 : 1;
      }
    }
    c.indicator = c.hit > 0 ? 2 : ind;
    c.ruleGap = c.crossGap;
    let ruleWait = c.crossGap < 5;
    // posted control: stop at red / at a stop sign before any right-of-way reasoning
    const R = this.rules;
    const posted = R !== null && jp !== null && jp.control !== 'none';
    let hold = false;
    if (posted && !c.committed) {
      const gR = c.jDist - jp!.stopExtra - c.hl - 0.3; // front bumper → posted line
      if (jp!.control === 'signal') {
        const col = R!.signalAt(jp!.node, jp!.inEdge);
        if (col === 'red' || col === 'redamber') hold = true;
        else if (col === 'amber') {
          // dilemma zone: stop only if that is comfortable, otherwise clear the junction
          hold = gR > 0 && (c.v * c.v) / (2 * Math.max(gR, 0.1)) <= B_AMBER;
        } else if (col === 'green' && gR > 0) {
          // about to change before we get there: ease off early instead of braking hard later
          const tc = R!.signalChangeIn(jp!.node, jp!.inEdge);
          if (tc < 4 && tc < gR / Math.max(c.v, 1) && (c.v * c.v) / (2 * gR) < 1.5) hold = true;
        }
      } else if (jp!.control === 'stop' && !c.stopDone) {
        hold = true;
        if (gR < 1.2 && c.v < 0.15) {
          c.stopTimer += dt;
          if (c.stopTimer >= 1.0) c.stopDone = true;
        } else c.stopTimer = 0;
      }
      if (hold) {
        const g = gR > 0 ? gR : 0;
        if (g < c.ruleGap) c.ruleGap = g;
        c.holding = false;
        if (g < 5) ruleWait = true;
      }
    }
    if (!ruleWait && c.blocker > 0 && c.gap < 5) {
      for (const o of this.cars)
        if (o.id === c.blocker) {
          ruleWait = o.ruleWait;
          break;
        }
    }
    c.ruleWait = ruleWait;
    if (jp && !c.committed && !hold) {
      const gStop = posted ? c.jDist - jp.stopExtra - c.hl - 0.3 : c.jDist - c.hl - STOP_BACK;
      if (gStop < 90) {
        let go = this.mayGo(c, jp, gStop, c.jDist);
        if (go && c.jp2) go = this.mayGo(c, c.jp2, gStop, c.jDist2);
        const noReturn = (c.v * c.v) / (2 * B_COMF * 1.25) + 1;
        if (go && gStop <= noReturn + 0.5) {
          c.committed = true;
          c.committed2 = c.jp2 !== null;
          c.holding = false;
        } else if (!go) {
          // (past the line already, e.g. on short ring segments: stop where we are)
          c.stopGap = gStop > 0 ? gStop : 0;
          c.holding = gStop < 5 && c.v < 0.6;
          if (c.holding) c.wait += dt;
        }
      }
    }
    // ── IDM
    const v = c.v;
    const a = c.aMax;
    let v0 = c.vLimit;
    if (v0 < 0.1) v0 = 0.1;
    const r = v / v0;
    const free = 1 - r * r * r * r;
    let acc = a * free;
    // above the look-ahead speed profile (curve, slower road, lower limit ahead): track it
    if (v > v0) acc = Math.max(-2.5, (v0 - v) / 0.3);
    const sqab = 2 * Math.sqrt(a * B_COMF);
    if (c.gap < Infinity) {
      const s = c.gap > 0.1 ? c.gap : 0.1;
      const ss = c.s0 + Math.max(0, v * c.T + (v * (v - c.leadV)) / sqab);
      const q = ss / s;
      let al = a * (free - q * q);
      if (al < -B_COMF) {
        // IDM over-brakes when closing in on a slowing queue: brake only as hard as needed to stop
        // s0 behind where the leader will stop (assuming it can brake at 3 m/s²)
        const room = c.gap - c.s0 + (c.leadV * c.leadV) / 6;
        const need = room > 0.1 ? (v * v) / (2 * room) : B_MAX;
        if (-1.1 * need > al) al = -1.1 * need;
      }
      if (al < acc) acc = al;
    }
    if (c.stopGap < Infinity) {
      const s = c.stopGap > 0.1 ? c.stopGap : 0.1;
      const ss = 0.4 + Math.max(0, v * 1.0 + (v * v) / sqab);
      const q = ss / s;
      const al = a * (free - q * q);
      if (al < acc) acc = al;
    }
    if (c.ruleGap < Infinity) {
      // stop at a line with (nearly) constant comfortable deceleration
      const s = c.ruleGap - 0.1 > 0.01 ? c.ruleGap - 0.1 : 0.01;
      const bReq = (v * v) / (2 * s);
      let al: number;
      if (bReq >= B_LINE) al = -bReq;
      else {
        const vT = Math.sqrt(2 * B_LINE * s);
        al = Math.min(a * free, vT - v);
      }
      if (al < acc) acc = al;
    }
    if (acc < -B_MAX) acc = -B_MAX;
    if (c.gap < 0.3 || c.stopGap < 0.05 || c.ruleGap < 0.05) acc = Math.min(acc, -B_MAX);
    c.acc = acc;
  }

  /** May car c go through junction curve p now? (gap acceptance + right of way) */
  private mayGo(c: SimCar, p: Piece, gStop: number, jDist: number): boolean {
    // never enter a junction we cannot clear
    const exitNeed = jDist + p.len + 2 * c.hl + 3;
    if (c.leadDist < exitNeed && c.leadDist > jDist - c.hl && c.leadV < 2.5) return false;
    void gStop;
    const node = p.node;
    for (let i = 0; i < this.nEntries; i++) {
      const e = this.entries[i];
      if (e.node !== node || e.car === c) continue;
      if (!this.threat(c, p, e, jDist)) continue;
      return false;
    }
    const pe = this.playerEntryAt(node);
    if (pe && this.threat(c, p, pe, jDist)) return false;
    return true;
  }

  /**
   * Is entry e (another car or the player at the same node) a reason for car c
   * not to enter junction curve p (which starts jDist ahead of c's centre)?
   * Compares the times both reach / clear the point where their paths meet.
   */
  private threat(c: SimCar, p: Piece, e: Entry, jDist: number): boolean {
    const q = e.piece;
    const isPlayer = e.car === null;
    const sameArm = q.inEdge === p.inEdge && q.inDir === p.inDir;
    if (sameArm && (isPlayer || q.inLane === p.inLane)) return false; // following: car following handles it
    if (this.rules && q.control === 'signal' && !e.committed) {
      // traffic held by its red light is no threat (the player only once actually stopping for it)
      const col = this.rules.signalAt(e.node, q.inEdge);
      if (col === 'red' || col === 'redamber') {
        if (!isPlayer) return false;
        const pl = this.player!;
        if (Math.hypot(pl.vx, pl.vz) < 2) return false;
      } else if (col === 'amber' && !isPlayer && e.car!.ruleGap < Infinity) return false;
    }
    let la: number, lb: number, ehl: number, ev: number;
    if (isPlayer) {
      const pl = this.player!;
      ehl = pl.halfLength;
      ev = Math.hypot(pl.vx, pl.vz);
      if (e.committed) {
        // the player is in the junction box: a threat if near our curve
        return this.distToCurve(p, pl.x, pl.z) < pl.halfLength + c.hw + 1.5;
      }
      la = p.len * 0.3;
      lb = 0;
    } else {
      const o = e.car!;
      const dc = c.hw + o.hw + 0.5 + swing(c) + swing(o);
      if (!conflictPoint(p, q, dc)) return false;
      la = CONFLICT.la;
      lb = CONFLICT.lb;
      ehl = e.car!.hl;
      ev = e.car!.v;
    }
    // the other one's rear has passed the conflict point already
    const dOut = e.dStop + lb + ehl + 1;
    if (dOut < 0) return false;
    const dIn = e.dStop + lb - ehl;
    // our time to clear the conflict point (rear past it)
    const tOut = this.clearTime(c, p, jDist, la + c.hl + 1);
    // their arrival time at the conflict point, assuming they accelerate
    const ea = isPlayer ? 2.5 : e.car!.aMax;
    const tIn = dIn <= 0 ? 0 : (Math.sqrt(ev * ev + 2 * ea * dIn) - ev) / ea;
    const yields = this.yields(c, p, e);
    // a committed car we must give way to is always waited for; one that should give way
    // to us but has gone anyway only if it reaches the conflict point before we clear it
    if (e.committed) return dIn <= 0 || yields || tIn < tOut + 1;
    if (!yields) return false;
    if (e.eta === Infinity) return false; // queued behind a waiting car
    // impatience: after a long wait drivers accept shorter (still safe) gaps
    const gapT = c.wait > 8 ? Math.max(1.0, GAP_T - (c.wait - 8) * 0.1) : GAP_T;
    if (tIn > tOut + gapT) return false;
    // deadlock breaker: everybody waiting for everybody → the longest waiter goes
    if (e.holding && c.holding && c.wait > 2.5 && (e.wait < c.wait || (e.wait === c.wait && e.id > c.id))) return false;
    if (e.holding && c.holding && c.wait > 12) return false;
    return true;
  }

  /** Time for car c to reach curve p (jDist ahead) and then cover `inCurve` metres of it. */
  private clearTime(c: SimCar, p: Piece, jDist: number, inCurve: number): number {
    // speed through the curve (radius from length and turn angle)
    const ang = Math.acos(p.turnCos < -1 ? -1 : p.turnCos > 1 ? 1 : p.turnCos);
    const R = ang > 0.05 ? p.len / ang : 1e3;
    let vc = Math.sqrt(A_LAT * R);
    if (vc > c.vLimit) vc = c.vLimit;
    if (vc > 12) vc = 12;
    if (vc < 2) vc = 2;
    const a = c.aMax;
    const v = c.v;
    let t = 0;
    const d = jDist > 0 ? jDist : 0;
    if (d > 0) {
      // accelerate (or roll) towards vc over the approach
      const vAvg = v < vc ? Math.min((v + Math.sqrt(v * v + 2 * a * d)) / 2, (v + vc) / 2 + 0.5 * vc) : (v + vc) / 2;
      t = d / Math.max(vAvg, 1);
    }
    const v1 = Math.min(vc, Math.sqrt(v * v + 2 * a * d));
    // in the curve: accelerate from v1 up to vc
    const tAcc = (Math.sqrt(v1 * v1 + 2 * a * inCurve) - v1) / a;
    const tMin = inCurve / vc;
    return t + (tAcc > tMin ? tAcc : tMin);
  }

  private distToCurve(p: Piece, x: number, z: number): number {
    let best = Infinity;
    const pts = p.pts;
    for (let i = 0; i < CURVE_PTS; i++) {
      const d = Math.hypot(pts[i * 2] - x, pts[i * 2 + 1] - z);
      if (d < best) best = d;
    }
    return best;
  }

  /** Must the car on curve pa give way to entry e? */
  private yields(c: SimCar, pa: Piece, e: Entry): boolean {
    const pb = e.piece;
    if (pa.inEdge === pb.inEdge && pa.inDir === pb.inDir) {
      if (pa.laneChange !== pb.laneChange) return pa.laneChange;
      return this.tie(c, e);
    }
    if (this.rules) {
      const ca = pa.control, cb = pb.control;
      if (ca === 'signal' && cb === 'signal') {
        // both on green (permissive): a car turning across oncoming traffic gives way
        return this.oncomingRule(c, pa, e, true);
      }
      if (ca === 'signal' || cb === 'signal') return cb === 'signal';
      const la = level(ca), lb = level(cb);
      if (la !== lb) return la < lb;
    }
    if (pb.ring && !pa.ring) return true;
    if (pa.ring && !pb.ring) return false;
    if (pb.rank > pa.rank) return true;
    if (pb.rank < pa.rank) return false;
    // equal rank: priority to the right (left under left-hand traffic)
    const vx = -pb.ax, vz = -pb.az; // where B comes from, seen from the node
    const dx = pa.ax, dz = pa.az;
    const sgn = this.lht ? -1 : 1;
    const side = (vx * -dz + vz * dx) * sgn;
    const fwd = vx * dx + vz * dz;
    const ang = Math.atan2(side, fwd);
    if (ang > 0.6 && ang < 2.6) return true;
    if (ang < -0.6 && ang > -2.6) return false;
    if (Math.abs(ang) <= 0.6) {
      // oncoming: the one turning across the other's path gives way
      const aAcross = pa.turn * sgn < -0.35 || pa.uturn;
      const bAcross = e.car ? pb.turn * sgn < -0.35 || pb.uturn : false;
      if (aAcross !== bAcross) return aAcross;
    }
    return this.tie(c, e);
  }

  /** Oncoming (or any) pair without a priority difference: the one turning across gives way, else tie. */
  private oncomingRule(c: SimCar, pa: Piece, e: Entry, _signal: boolean): boolean {
    const pb = e.piece;
    const vx = -pb.ax, vz = -pb.az;
    const dx = pa.ax, dz = pa.az;
    const sgn = this.lht ? -1 : 1;
    const side = (vx * -dz + vz * dx) * sgn;
    const fwd = vx * dx + vz * dz;
    if (Math.abs(Math.atan2(side, fwd)) <= 0.6) {
      const aAcross = pa.turn * sgn < -0.35 || pa.uturn;
      const bAcross = e.car ? pb.turn * sgn < -0.35 || pb.uturn : false;
      if (aAcross !== bAcross) return aAcross;
    }
    return this.tie(c, e);
  }

  private tie(c: SimCar, e: Entry): boolean {
    const ga = c.jDist - c.hl;
    const etaA = (ga > 0 ? ga : 0) / Math.max(c.v, 1);
    if (etaA > e.eta + 0.3) return true;
    if (etaA < e.eta - 0.3) return false;
    return c.id > e.id;
  }

  /** The player as a junction participant at `nodeId` (cached per frame). */
  private playerEntryAt(nodeId: number): Entry | null {
    if (this.playerEntryNode === nodeId && this.playerEntryFrame === this.frame) return this.playerEntry.node >= 0 ? this.playerEntry : null;
    this.playerEntryNode = nodeId;
    this.playerEntryFrame = this.frame;
    const e = this.playerEntry;
    e.node = -1;
    const pl = this.player;
    if (!pl) return null;
    const node = this.graph.nodes.get(nodeId);
    if (!node) return null;
    const dx = pl.x - node.x, dz = pl.z - node.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 70) return null;
    let radius = 3;
    for (const id of node.edges) {
      const f = this.graph.edges.get(id);
      if (f && f.halfWidth + 1.2 > radius) radius = f.halfWidth + 1.2;
    }
    const pp = this.playerPiece;
    const speed = Math.hypot(pl.vx, pl.vz);
    if (dist < radius) {
      e.node = nodeId;
      e.committed = true;
      e.dStop = -1;
      e.eta = 0;
      e.holding = false;
      pp.inEdge = -1;
      pp.inDir = 0;
      pp.control = 'none';
      return e;
    }
    let best: GraphEdge | null = null;
    let bestLat = Infinity;
    let bx = 0, bz = 0, bAlong = 0;
    for (const id of node.edges) {
      const f = this.graph.edges.get(id);
      if (!f || f.kind !== 'road') continue;
      armDir(f, nodeId, V2);
      const along = dx * V2.x + dz * V2.z;
      const lat = Math.abs(dx * V2.z - dz * V2.x);
      if (along > 0 && lat < f.halfWidth + 2 && lat < bestLat) {
        bestLat = lat;
        best = f;
        bx = V2.x;
        bz = V2.z;
        bAlong = along;
      }
    }
    if (!best) return null;
    const toward = -(pl.vx * bx + pl.vz * bz);
    const fx = Math.sin(pl.heading), fz = -Math.cos(pl.heading);
    const facing = -(fx * bx + fz * bz);
    const approaching = toward > 0.8 || (speed < 0.8 && facing > 0.5 && bAlong < radius + 15);
    if (!approaching) return null;
    const g = Math.max(0, bAlong - radius - pl.halfLength);
    e.node = nodeId;
    e.committed = false;
    e.dStop = bAlong - radius;
    e.eta = g / Math.max(toward, 1);
    e.holding = speed < 0.6 && this.playerStop > 3;
    e.wait = this.playerStop;
    e.id = 0;
    pp.inEdge = best.id;
    pp.control = this.rules ? this.rules.controlAt(nodeId, best.id) : 'none';
    pp.inDir = best.b === nodeId ? 1 : -1;
    pp.inLane = -1;
    pp.rank = best.rank;
    pp.ring = best.roundabout;
    pp.ax = -bx;
    pp.az = -bz;
    pp.turn = 0;
    pp.uturn = false;
    pp.laneChange = false;
    return e;
  }

  // ───────────────────────────── motion ─────────────────────────────

  private move(c: SimCar, dt: number): void {
    let v = c.v;
    if (c.hit > 0) {
      c.hit -= dt;
      v -= 6 * dt;
      c.indicator = 2;
    } else v += c.acc * dt;
    if (!(v > 0)) v = 0;
    let ds = v * dt;
    let lim = (c.gap < c.stopGap ? c.gap : c.stopGap) - 0.1;
    if (c.ruleGap - 0.1 < lim) lim = c.ruleGap - 0.1;
    if (ds > lim) {
      ds = lim > 0 ? lim : 0;
      v = Math.min(v, ds / dt);
    }
    c.v = v;
    c.brake = c.acc < -0.7 || v < 0.3 || c.hit > 0;
    c.gap -= ds;
    c.stopGap -= ds;
    c.ruleGap -= ds;
    c.leadDist -= ds;
    c.jDist -= ds;
    c.jDist2 -= ds;
    if (v < 0.2) {
      if (!c.ruleWait) c.stuck += dt;
    } else c.stuck = 0;
    this.advance(c, ds);
    if (c.prevActive) {
      c.prevDist += ds;
      if (c.prevDist > c.prevJ.len + 2 * c.hl + 1.5) c.prevActive = false;
    }
    this.pose(c);
  }

  /** Back up slowly along the current lane piece (only if the car behind leaves room). */
  private reverse(c: SimCar, dt: number): void {
    let room = c.u - 0.05;
    for (const o of this.cars) if (o.blocker === c.id && o.gap - 1 < room) room = o.gap - 1;
    let du = 0.8 * dt;
    if (du > c.backUp) du = c.backUp;
    if (du > room) du = room;
    c.v = 0;
    c.brake = false;
    c.reversing = true;
    if (du <= 0) {
      c.backUp = 0;
      c.reversing = false;
      return;
    }
    c.u -= du;
    c.backUp -= du;
    c.gap += du;
    c.stopGap += du;
    c.ruleGap += du;
    c.jDist += du;
    c.jDist2 += du;
    c.leadDist += du;
    for (const o of this.cars) if (o.blocker === c.id) o.gap -= du;
    if (c.backUp <= 0.01) {
      c.backUp = 0;
      c.reversing = false;
    }
    this.pose(c);
  }

  private advance(c: SimCar, ds: number): void {
    c.u += ds;
    let guard = 0;
    while (c.u >= c.pieces[0].len && guard++ < 32) {
      if (c.np <= 1) {
        c.u = c.pieces[0].len;
        if (c.endOfPlan) c.dead = true;
        else {
          this.plan(c);
          if (c.np <= 1) {
            c.v = 0;
            break;
          }
        }
        continue;
      }
      const over = c.u - c.pieces[0].len;
      const old = c.pieces[0];
      if (old.kind === PIECE_CURVE && old.junction) {
        c.prevJ.copyFrom(old);
        c.prevActive = true;
        c.prevDist = old.len + over;
      }
      if (old === c.jp) {
        if (c.jp2 && c.committed && c.committed2) {
          c.jp = c.jp2;
          c.jDist = c.jDist2;
          c.jp2 = null;
          c.jDist2 = Infinity;
        } else {
          c.jp = null;
          c.committed = false;
          c.jDist = Infinity;
        }
        c.wait = 0;
        c.holding = false;
      }
      const ps = c.pieces;
      for (let i = 0; i < MAXP - 1; i++) ps[i] = ps[i + 1];
      ps[MAXP - 1] = old;
      c.np--;
      c.u = over;
      this.plan(c);
    }
    if (c.np > 0 && c.u > c.pieces[0].len) c.u = c.pieces[0].len;
  }

  private pose(c: SimCar): void {
    evalPiece(this.graph, c.pieces[0], c.u, P);
    c.x = P.x;
    c.y = P.y;
    c.z = P.z;
    c.tx = P.tx;
    c.tz = P.tz;
    c.heading = Math.atan2(P.tx, -P.tz);
    c.ry = P.y;
    const a = c.actor;
    a.x = P.x;
    a.y = P.y;
    a.z = P.z;
    a.vx = c.v * P.tx;
    a.vz = c.v * P.tz;
    a.heading = c.heading;
  }

  // ───────────────────────────── spawning ─────────────────────────────

  private maintain(view: SimView, dt: number): void {
    void dt;
    const cars = this.cars;
    // despawn
    // target < 0: scripted mode (no automatic spawning / thinning)
    let excess = this.target < 0 ? 0 : cars.length - this.target;
    for (let i = cars.length - 1; i >= 0; i--) {
      const c = cars[i];
      let why = 0;
      if (c.dead) why = 1;
      else if (!Number.isFinite(c.x + c.z + c.y + c.v)) why = 2;
      else if (c.dPlayer > this.despawnRadius) why = 3;
      else if (c.stuck > STUCK_DESPAWN && c.dPlayer > 25 && !view.visible(c.x, c.y, c.z)) why = 4;
      else if (excess > 0 && c.dPlayer > 120 && !view.visible(c.x, c.y, c.z)) why = 5;
      if (why) {
        if (why === 1) this.stats.despawnEnd++;
        else if (why === 3) this.stats.despawnFar++;
        else if (why === 4) this.stats.despawnStuck++;
        this.removeAt(i);
        excess--;
      }
    }
    if (cars.length >= this.target) return;
    this.updateCandidates(view);
    if (this.candTotal <= 0) return;
    const n = cars.length < this.target * 0.6 ? this.spawnAttempts * 3 : this.spawnAttempts;
    for (let k = 0; k < n && cars.length < this.target; k++) this.trySpawn(view);
  }

  private edgeBox(e: GraphEdge): Float32Array {
    let b = this.bbox.get(e);
    if (!b) {
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (let i = 0; i < e.n; i++) {
        const x = e.x[i], z = e.z[i];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (z < z0) z0 = z;
        if (z > z1) z1 = z;
      }
      b = new Float32Array([x0, z0, x1, z1]);
      this.bbox.set(e, b);
    }
    return b;
  }

  private updateCandidates(view: SimView): void {
    const moved = Math.hypot(view.x - this.candX, view.z - this.candZ);
    if (this.candVersion === this.graph.version && moved < 40) return;
    this.candVersion = this.graph.version;
    this.candX = view.x;
    this.candZ = view.z;
    const R = this.spawnRadius;
    this.cand.length = 0;
    this.candCum.length = 0;
    let total = 0;
    for (const e of this.graph.edges.values()) {
      const w = classWeight(e);
      if (w <= 0 || e.length < 20 || !e.alive) continue;
      const b = this.edgeBox(e);
      const dx = view.x < b[0] ? b[0] - view.x : view.x > b[2] ? view.x - b[2] : 0;
      const dz = view.z < b[1] ? b[1] - view.z : view.z > b[3] ? view.z - b[3] : 0;
      if (dx * dx + dz * dz > R * R) continue;
      // two-way roads carry twice the traffic; multi-lane roads more
      total += w * e.length * (e.oneway ? 1 : 2) * Math.min(2, laneCount(e));
      this.cand.push(e);
      this.candCum.push(total);
    }
    this.candTotal = total;
  }

  private trySpawn(view: SimView): SimCar | null {
    const r = this.rng;
    const x = r() * this.candTotal;
    const cum = this.candCum;
    let lo = 0, hi = cum.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (cum[m] <= x) lo = m + 1;
      else hi = m;
    }
    const e = this.cand[lo];
    if (!e || !e.alive) return null;
    const g = this.graph;
    const dir = e.oneway ? 1 : r() < 0.5 ? 1 : -1;
    const tA = trimAt(g, g.nodes.get(e.a), e);
    const tB = trimAt(g, g.nodes.get(e.b), e);
    const lo2 = tA + 8, hi2 = e.length - tB - 8;
    if (hi2 <= lo2) return null;
    const s = lo2 + r() * (hi2 - lo2);
    const nl = laneCount(e);
    const lane = nl > 1 ? Math.floor(r() * nl) : 0;
    g.pointAt(e, s, laneOffset(e, dir, lane, this.lht), P);
    const d = Math.hypot(P.x - view.x, P.z - view.z);
    if (d > this.spawnRadius) return null;
    if (d < SPAWN_MIN_VISIBLE && (d < SPAWN_MIN_HIDDEN || view.visible(P.x, P.y, P.z))) return null;
    for (const c of this.cars) if ((c.x - P.x) ** 2 + (c.z - P.z) ** 2 < 24 * 24) return null;
    for (const a of this.actors.actors)
      if (a.kind !== 'car' && (a.x - P.x) ** 2 + (a.z - P.z) ** 2 < 15 * 15) return null;
    return this.spawnOn(e, s, dir, lane);
  }

  /** Debug / test helper: is (x,z) footprint of car a overlapping car b? */
  static overlap(a: SimCar, b: SimCar, inflate = 0): boolean {
    return obbOverlap(a.x, a.z, a.tx, a.tz, a.hl + inflate, a.hw + inflate, b.x, b.z, b.tx, b.tz, b.hl, b.hw);
  }
}

/** Right-of-way level of a posted control: give way / stop < nothing posted < priority road. */
function level(k: Control): number {
  return k === 'giveway' || k === 'stop' ? 0 : k === 'priority' ? 2 : 1;
}

/** extra sideways sweep of a long vehicle's overhangs in a turn, m */
function swing(c: SimCar): number {
  const o = c.hl - 2.2;
  return o > 0 ? o * 0.35 : 0;
}

/** 2-D oriented box overlap (separating axis); (fx,fz) = unit forward. */
export function obbOverlap(
  ax: number, az: number, afx: number, afz: number, ahl: number, ahw: number,
  bx: number, bz: number, bfx: number, bfz: number, bhl: number, bhw: number,
): boolean {
  const dx = bx - ax, dz = bz - az;
  for (let k = 0; k < 4; k++) {
    const nx = k === 0 ? afx : k === 1 ? -afz : k === 2 ? bfx : -bfz;
    const nz = k === 0 ? afz : k === 1 ? afx : k === 2 ? bfz : bfx;
    const ra = ahl * Math.abs(afx * nx + afz * nz) + ahw * Math.abs(-afz * nx + afx * nz);
    const rb = bhl * Math.abs(bfx * nx + bfz * nz) + bhw * Math.abs(-bfz * nx + bfx * nz);
    if (Math.abs(dx * nx + dz * nz) > ra + rb) return false;
  }
  return true;
}

export type { GraphNode };
