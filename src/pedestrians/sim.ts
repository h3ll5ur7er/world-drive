/**
 * Pedestrian simulation (no rendering): walking along kerb lanes and paths,
 * routing around junctions, waiting at the kerb and crossing with gap
 * acceptance, dodging vehicles, and spawning / despawning around the player.
 *
 * Pure logic on top of WorldGraph / GroundSampler / ActorRegistry so it can be
 * unit-tested with synthetic graphs. Allocation-free per frame (all state is
 * pooled).
 */
import type { GroundHit, GroundSampler } from '../core/types';
import { makeActor, type Actor, type ActorRegistry } from '../sim/actors';
import type { EdgePoint, GraphEdge, WorldGraph } from '../world/graph';
import type { RoadRules } from '../sim/rules';
import { strideLength } from './gait';
import { buildNodeInfo, crossable, kerbLateral, laneLateral, sFromNode, spawnWeight, walkable, type NodeInfo } from './routing';
import {
  acceptGap,
  clearLateral,
  crossingThreat,
  inEnvelope,
  overlaps,
  PED_R,
  pushClear,
  toLocal,
  type Corridor,
  type LocalPos,
} from './safety';

export const MODE_LANE = 0;
export const MODE_APPROACH = 1;
export const MODE_KERB = 2;
export const MODE_CROSS = 3;
export const MODE_IDLE = 4;
export const MODE_DODGE = 5;
export const MODE_STARTLE = 6;
/** taxi fare: walking to the hailing spot */
export const MODE_FARE_GO = 7;
/** taxi fare: standing at the kerb, waving */
export const MODE_FARE_WAIT = 8;
/** taxi fare: walking to the taxi's door (then standing there) */
export const MODE_FARE_WALK = 9;
/** taxi fare: stepping into the car (shrinks away, then despawns) */
export const MODE_BOARD = 10;

/** A pedestrian hailing a taxi (wrapped into a FareHandle by index.ts). */
export class FareRec {
  /** 0 = waiting, 1 = approaching, 2 = gone */
  state = 0;
  /** walking target after approach() */
  tx = 0;
  tz = 0;
  /** hailing spot (feet), the road edge it is on and the heading along the kerb */
  sx = 0;
  sz = 0;
  edge: GraphEdge | null = null;
  kerbHeading = 0;
  roadHeading = 0;
  constructor(
    readonly id: number,
    public ped: Ped | null,
    readonly seed: number,
  ) {}
}

const AFTER_LANE = 0;
const AFTER_KERB = 1;
const AFTER_NEXT = 2;
const AFTER_CROSS = 3;

const STEP_LANE = 1;
const STEP_CROSS = 2;
const STEP_GOTO = 3;
/** cross a carriageway between two explicit points (path crossing a road without a shared node) */
const STEP_CROSSPT = 4;
/** approach the far kerb of an interrupted crossing, then continue the plan */
const AFTER_CROSSEND = 4;

const TAU = Math.PI * 2;

class Step {
  kind = 0;
  edge: GraphEdge | null = null;
  s = 0;
  dir = 1;
  sigma = 1;
  fromLat = 0;
  toLat = 0;
  gx = 0;
  gz = 0;
  hx = 0;
  hz = 0;
  road: GraphEdge | null = null;
  /** crossing control: CTL_NONE / CTL_ZEBRA / CTL_SIGNAL, and the node the pedestrian signal belongs to */
  ctl = 0;
  node = -1;
}

/** unmarked crossing (gap acceptance) */
export const CTL_NONE = 0;
/** zebra: pedestrians have priority (stopping-distance rule only) */
export const CTL_ZEBRA = 1;
/** pedestrian signal: wait for green */
export const CTL_SIGNAL = 2;

const NO_CROSSINGS: readonly number[] = [];

/** Where a path edge runs over a carriageway (no shared node): arclength intervals + the road. */
interface PathCrossings {
  s0: number[];
  s1: number[];
  road: GraphEdge[];
}

export class Ped {
  readonly slot: number;
  active = false;
  /** world position (y = ground under the feet) */
  x = 0;
  y = 0;
  z = 0;
  /** reference height (edge surface) for ground queries */
  ey = 0;
  /** compass heading of travel / attention (target) and as displayed (smoothed) */
  heading = 0;
  yaw = 0;
  vx = 0;
  vz = 0;
  speed = 0;
  walkSpeed = 1.4;
  followSpeed = 99;
  kerb = 0.8;
  spread = 0.5;
  mode = MODE_LANE;
  after = AFTER_LANE;
  // lane
  edge: GraphEdge | null = null;
  s = 0;
  dir = 1;
  sigma = 1;
  lat = 0;
  latOff = 0;
  latShift = 0;
  sEnd = 0;
  midS = -1;
  /** index of the road crossing (without a shared node) the path lane reaches at midS, else -1 */
  pathX = -1;
  idleS = -1;
  // approach target
  tx = 0;
  tz = 0;
  // crossing
  cEdge: GraphEdge | null = null;
  c0x = 0;
  c0z = 0;
  c1x = 0;
  c1z = 0;
  cWait = 0;
  cCheck = 0;
  cRisky = false;
  /** control of the current crossing (CTL_*), signal node, will cross on red (tiny tunable fraction) */
  cCtl = 0;
  cNode = -1;
  cRed = false;
  cSpeed = 1.5;
  // dodge
  dPrev = MODE_LANE;
  dTx = 0;
  dTz = 0;
  /** current waypoint (kept for resuming after a dodge) */
  dGx = 0;
  dGz = 0;
  timer = 0;
  // plan
  readonly steps: Step[] = Array.from({ length: 8 }, () => new Step());
  stepLen = 0;
  stepIdx = 0;
  // animation (read by the renderer)
  phase = 0;
  walk = 0;
  look = 0;
  lookTarget = 0;
  lookT = 0;
  /** body height scale (1 = 1.75 m) and girth */
  h = 1;
  w = 1;
  /** appearance seed (renderer picks colours from it) */
  seed = 0;
  // bookkeeping
  readonly actor: Actor;
  registered = false;
  /** walking back after a dodge (possibly across the carriageway) */
  recovering = false;
  lodAcc = 0;
  distP = 0;
  fresh = true;
  /** taxi fare this pedestrian is (null = ordinary) */
  fare: FareRec | null = null;
  /** arm wave 0..1 (renderer) and body scale (boarding shrink) */
  wave = 0;
  scale = 1;

  constructor(slot: number) {
    this.slot = slot;
    this.actor = makeActor('pedestrian', PED_R, PED_R);
  }
}

export interface SimParams {
  /** desired number of pedestrians around the player */
  target: number;
  spawnRadius: number;
  despawnRadius: number;
  /** chance that a crossing pedestrian accepts a short gap in front of the player (still stoppable) */
  riskyProb: number;
  /** chance per walked road edge to cross mid-block near the next junction */
  midBlockProb: number;
  /** chance per walked edge to stop and stand for a while */
  idleProb: number;
  /** chance a spawned pedestrian starts standing (bus stop, chatting) */
  standProb: number;
  /** chance to spawn a companion walking alongside */
  pairProb: number;
  /** chance per walked lane on a road with marked crossings that the pedestrian crosses at one (if within reach ahead) */
  markedUseProb: number;
  /** marked crossings this far along the kerb are worth walking to, m */
  markedReach: number;
  /** on roads with marked crossings, chance of crossing elsewhere relative to the plain mid-block rate */
  markedMidFactor: number;
  /** chance a pedestrian starts on red (only when no vehicle is within its stopping distance); default 0 */
  redRunProb: number;
}

export const DEFAULT_PARAMS: SimParams = {
  target: 40,
  spawnRadius: 180,
  despawnRadius: 215,
  riskyProb: 0.05,
  midBlockProb: 0.14,
  idleProb: 0.05,
  standProb: 0.07,
  pairProb: 0.2,
  markedUseProb: 0.35,
  markedReach: 40,
  markedMidFactor: 0.15,
  redRunProb: 0,
};

export interface SimHooks {
  /** true if a pedestrian may appear / vanish at this point without being seen popping */
  hidden(x: number, y: number, z: number): boolean;
  /** a vehicle's footprint touched a pedestrian (who was moved clear) */
  contact(vehicle: Actor): void;
}

const EP: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
const LP: LocalPos = { f: 0, r: 0 };
const XZ = { x: 0, z: 0 };
const COR: Corridor = { cx: 0, cz: 0, dx: 1, dz: 0, halfLen: 1, halfWid: 1 };
const THREAT = { speed: 0 };

export class PedSim {
  readonly peds: Ped[] = [];
  params: SimParams;
  /** number of active pedestrians */
  count = 0;
  /** diagnostics */
  contacts = 0;
  dodges = 0;
  crossings = 0;

  private graph: WorldGraph;
  private ground: GroundSampler;
  private actors: ActorRegistry;
  private rng: () => number;
  private hooks: SimHooks;
  private hit: GroundHit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  private ver = -1;
  private nodeCache = new Map<number, NodeInfo>();
  private urb = new WeakMap<GraphEdge, number>();
  private urbBudget = 0;
  private near: GraphEdge[] = [];
  private veh: Actor[] = [];
  private candEdges: GraphEdge[] = [];
  private candCum: number[] = [];
  private candTotal = 0;
  private candX = 1e9;
  private candZ = 1e9;
  private candT = 0;
  private candVer = -1;
  private time = 0;
  private followT = 0;
  /** signals / marked crossings (null = none posted: behaves exactly as without rules) */
  rules: RoadRules | null = null;
  /** per road edge: bit 1 = right side (+lateral), bit 2 = left side covered by a parallel footway */
  private par = new WeakMap<GraphEdge, number>();
  private parBudget = 0;
  private warm = 0;
  private px = 0;
  private pz = 0;

  constructor(graph: WorldGraph, ground: GroundSampler, actors: ActorRegistry, maxPeds: number, rng: () => number, hooks: SimHooks, params: Partial<SimParams> = {}) {
    this.graph = graph;
    this.ground = ground;
    this.actors = actors;
    this.rng = rng;
    this.hooks = hooks;
    this.params = { ...DEFAULT_PARAMS, ...params };
    for (let i = 0; i < maxPeds; i++) this.peds.push(new Ped(i));
  }

  get capacity(): number {
    return this.peds.length;
  }

  /** Remove everyone (teleport / density off). */
  clear(keepFares = false): void {
    for (const p of this.peds) if (p.active && !(keepFares && p.fare)) this.despawn(p);
    this.candVer = -1;
  }

  update(px: number, pz: number, dt: number): void {
    if (dt > 0.1) dt = 0.1;
    if (dt < 0) dt = 0;
    this.time += dt;
    this.px = px;
    this.pz = pz;
    const g = this.graph;
    if (g.version !== this.ver) {
      this.ver = g.version;
      this.nodeCache.clear();
      this.par = new WeakMap();
    }
    this.urbBudget = 12;
    this.parBudget = 8;
    // vehicles near the player
    const veh = this.veh;
    veh.length = 0;
    const all = this.actors.actors;
    for (let i = 0; i < all.length; i++) if (all[i].kind !== 'pedestrian') veh.push(all[i]);

    const P = this.params;
    const peds = this.peds;
    for (let i = 0; i < peds.length; i++) {
      const p = peds[i];
      if (!p.active) continue;
      if (!this.edgesAlive(p)) {
        this.despawn(p);
        continue;
      }
      const dx = p.x - px;
      const dz = p.z - pz;
      const d = Math.sqrt(dx * dx + dz * dz);
      p.distP = d;
      if (d > (p.fare ? 250 : P.despawnRadius)) {
        this.despawn(p);
        continue;
      }
      const crit = p.mode === MODE_KERB || p.mode === MODE_CROSS || p.mode === MODE_DODGE || p.mode === MODE_STARTLE || p.mode >= MODE_FARE_GO;
      const interval = crit || d < 50 ? 0 : d < 110 ? 0.06 : 0.15;
      p.lodAcc += dt;
      if (p.lodAcc >= interval) {
        const h = p.lodAcc;
        p.lodAcc = 0;
        this.step(p, h);
      }
    }

    this.safety();

    this.followT -= dt;
    if (this.followT <= 0) {
      this.followT = 0.25;
      this.follow();
    }

    // pre-compute path/road crossings of nearby paths, a couple per frame (keeps lane starts cheap)
    for (let k = 0, n = this.candEdges.length; k < 2 && n > 0; k++) {
      this.warm = (this.warm + 1) % n;
      const e = this.candEdges[this.warm];
      if (e.kind === 'path' && e.alive) this.pathCrossings(e);
    }

    // population control
    if (this.count < P.target && g.edges.size > 0) {
      this.refreshCandidates();
      for (let k = 0; k < 3 && this.count < P.target; k++) this.trySpawn();
    } else if (this.count > P.target) {
      this.cull();
    }
    this.syncActors();
  }

  /** Debug / harness: place a pedestrian on a lane (ignores the spawn rules). */
  debugSpawn(e: GraphEdge, s: number, dir: number, sigma: number, stand = false): Ped | null {
    const p = this.freePed();
    if (!p) return null;
    this.initLook(p);
    const sp = this.params.standProb;
    this.params.standProb = 0;
    this.activate(p, e, s, dir, sigma);
    this.params.standProb = sp;
    if (stand) {
      this.standStill(p, 1e6);
      p.walk = 0;
      p.speed = 0;
    }
    return p;
  }

  /** Debug / harness: make a walking pedestrian cross its street here (kerb wait, gap check, cross). */
  debugCross(p: Ped): void {
    if (p.edge && p.edge.kind === 'road') {
      p.mode = MODE_LANE;
      this.planMidCross(p);
    }
  }

  // ───────────────────────────── taxi fares ─────────────────────────────

  /** live fares (waiting / approaching) */
  readonly fares: FareRec[] = [];
  private nextFare = 1;
  private fareEdges: GraphEdge[] = [];
  private fareCum: number[] = [];
  /** set by the owner: is right/left-hand traffic (kerb side for one-way roads) */
  leftHandTraffic = false;

  /** Is road `e` a place where a taxi can pull up (rank ≥ 3, not service/track/bridge/tunnel/roundabout/fast)? */
  static fareRoad(e: GraphEdge): boolean {
    if (e.kind !== 'road' || !e.alive || e.rank < 3 || e.cls === 'service' || e.cls === 'track') return false;
    if (e.brunnel !== 'none' || e.roundabout || e.a === e.b) return false;
    if (e.cls === 'motorway' || e.cls === 'trunk' || (e.rank >= 5 && e.speed >= 20) || e.halfWidth > 8) return false;
    return e.length >= 26;
  }

  /**
   * Up to `count` people hailing a taxi between minDist and maxDist of (x, z).
   * Keeps waiting fares that are still in range (and releases the others), tops
   * up by recruiting nearby pedestrians or spawning new ones out of sight.
   */
  requestFares(x: number, z: number, minDist: number, maxDist: number, count: number, out: FareRec[]): FareRec[] {
    out.length = 0;
    const lo = minDist * 0.6;
    const hi = maxDist * 1.25;
    for (let i = this.fares.length - 1; i >= 0; i--) if (this.fares[i].state === 2 || !this.fares[i].ped) this.fares.splice(i, 1);
    for (let i = 0; i < this.fares.length; i++) {
      const f = this.fares[i];
      if (f.state !== 0) continue;
      const d = Math.hypot(f.sx - x, f.sz - z);
      if (d >= lo && d <= hi && out.length < count) out.push(f);
      else this.releaseFare(f);
    }
    if (out.length >= count) return out;
    this.collectFareEdges(x, z, minDist, maxDist);
    for (let attempt = 0; attempt < 40 && out.length < count; attempt++) {
      const f = this.tryFare(x, z, minDist, maxDist);
      if (f) out.push(f);
    }
    return out;
  }

  private collectFareEdges(x: number, z: number, minD: number, maxD: number): void {
    const E = this.fareEdges;
    const C = this.fareCum;
    E.length = 0;
    C.length = 0;
    let total = 0;
    const R2 = (maxD + 10) * (maxD + 10);
    const r2 = Math.max(0, minD - 60) ** 2;
    for (const e of this.graph.edges.values()) {
      if (!PedSim.fareRoad(e)) continue;
      let inside = false;
      for (let i = 0; i < e.n; i += 2) {
        const dx = e.x[i] - x;
        const dz = e.z[i] - z;
        const d2 = dx * dx + dz * dz;
        if (d2 <= R2 && d2 >= r2) {
          inside = true;
          break;
        }
      }
      if (!inside) continue;
      total += e.length - 24;
      E.push(e);
      C.push(total);
    }
  }

  private tryFare(x: number, z: number, minD: number, maxD: number): FareRec | null {
    const C = this.fareCum;
    if (!C.length) return null;
    const r = this.rng() * C[C.length - 1];
    let k = 0;
    while (k < C.length - 1 && C[k] < r) k++;
    const e = this.fareEdges[k];
    const g = this.graph;
    const s = 12 + this.rng() * (e.length - 24);
    // kerb side: either side of a two-way road; on a one-way road the side of the driving direction's kerb
    const sigma = e.oneway ? (this.leftHandTraffic ? -1 : 1) : this.rng() < 0.5 ? 1 : -1;
    const lat = sigma * (e.halfWidth + 0.5);
    g.pointAt(e, s, lat, EP);
    const fx = EP.x;
    const fz = EP.z;
    const fy = EP.y;
    const tx = EP.tx;
    const tz = EP.tz;
    const d = Math.hypot(fx - x, fz - z);
    if (d < minD || d > maxD) return null;
    // clear of junctions (any node with ≥ 3 streets within 12 m) and of other fares
    this.near.length = 0;
    g.edgesNear(fx, fz, 14, this.near);
    for (let i = 0; i < this.near.length; i++) {
      const f = this.near[i];
      for (const nid of [f.a, f.b]) {
        const nd = g.nodes.get(nid);
        if (nd && nd.edges.length >= 3 && Math.hypot(nd.x - fx, nd.z - fz) < 12) {
          this.near.length = 0;
          return null;
        }
      }
      // another carriageway right here (dual carriageway, slip road): not a clean kerb
      if (f !== e && f.kind === 'road') {
        const h = g.nearestEdge(fx, fz, 6, 'road');
        if (h && h.edge !== e && h.dist < h.edge.halfWidth + 0.3) {
          this.near.length = 0;
          return null;
        }
      }
    }
    this.near.length = 0;
    for (const f of this.fares) if (f.state < 2 && Math.hypot(f.sx - fx, f.sz - fz) < 20) return null;

    const rec = new FareRec(this.nextFare++, null, 0);
    rec.sx = fx;
    rec.sz = fz;
    rec.edge = e;
    rec.kerbHeading = Math.atan2(tx, -tz);
    // facing the road: towards the centreline (−sigma side normal)
    const nx = tz * sigma; // right normal of (tx,tz) is (-tz, tx); facing the centre = -sigma·right
    const nz = -tx * sigma;
    rec.roadHeading = Math.atan2(nx, -nz);

    // recruit an ordinary pedestrian on this side of this street nearby
    let best: Ped | null = null;
    let bestD = 35;
    for (const p of this.peds) {
      if (!p.active || p.fare || p.registered || (p.mode !== MODE_LANE && p.mode !== MODE_IDLE)) continue;
      const dp = Math.hypot(p.x - fx, p.z - fz);
      if (dp >= bestD) continue;
      const h = g.nearestEdge(p.x, p.z, 15, 'road');
      if (!h || h.edge !== e || Math.sign(h.lateral) !== sigma) continue;
      best = p;
      bestD = dp;
    }
    let p = best;
    if (!p) {
      if (!this.hooks.hidden(fx, fy, fz)) return null;
      p = this.freePed() ?? this.stealPed();
      if (!p) return null;
      this.initLook(p);
      const sp = this.params.standProb;
      this.params.standProb = 0;
      this.activate(p, e, s, 1, sigma);
      this.params.standProb = sp;
      p.x = fx;
      p.z = fz;
      p.yaw = p.heading = rec.roadHeading;
      p.speed = 0;
      p.walk = 0;
    }
    rec.ped = p;
    (rec as { seed: number }).seed = p.seed;
    p.fare = rec;
    p.edge = e;
    p.ey = fy;
    p.mode = MODE_FARE_GO;
    p.stepLen = p.stepIdx = 0;
    p.cEdge = null;
    p.recovering = false;
    this.fares.push(rec);
    return rec;
  }

  /** A hidden ordinary pedestrian to reuse when the pool is full. */
  private stealPed(): Ped | null {
    let best: Ped | null = null;
    for (const p of this.peds) {
      if (!p.active || p.fare || p.registered) continue;
      if (!this.hooks.hidden(p.x, p.y, p.z) && p.distP < 120) continue;
      if (!best || p.distP > best.distP) best = p;
    }
    if (best) this.despawn(best);
    return best;
  }

  /** Fare walks briskly to (x, z) (the taxi's door). */
  approachFare(f: FareRec, x: number, z: number): void {
    const p = f.ped;
    if (f.state === 2 || !p) return;
    f.state = 1;
    f.tx = x;
    f.tz = z;
    if (p.mode !== MODE_DODGE && p.mode !== MODE_STARTLE) p.mode = MODE_FARE_WALK;
  }

  fareArrived(f: FareRec): boolean {
    const p = f.ped;
    return f.state === 1 && !!p && Math.hypot(p.x - f.tx, p.z - f.tz) <= 1;
  }

  /** Gets into the car: shrinks away over ~0.5 s, then is removed. */
  boardFare(f: FareRec): void {
    const p = f.ped;
    f.state = 2;
    f.ped = null;
    if (!p) return;
    p.fare = null;
    p.mode = MODE_BOARD;
    p.timer = 0.5;
    p.speed = 0;
    p.wave = 0;
  }

  /** No longer a fare: carries on as an ordinary pedestrian from where they stand. */
  releaseFare(f: FareRec): void {
    const p = f.ped;
    f.state = 2;
    f.ped = null;
    if (!p) return;
    p.fare = null;
    p.wave = 0;
    if (!this.toNearestLane(p)) this.despawn(p);
  }

  /** A passenger steps out of the taxi at (x, z) and walks off. */
  alight(x: number, z: number, heading: number, seed: number): Ped | null {
    const p = this.freePed() ?? this.stealPed();
    if (!p) return null;
    this.initLook(p);
    p.seed = seed >>> 0;
    p.active = true;
    p.fresh = true;
    p.recovering = false;
    p.cEdge = null;
    p.stepLen = p.stepIdx = 0;
    p.x = x;
    p.z = z;
    p.ey = this.ground.heightAt(x, z);
    p.yaw = p.heading = heading;
    p.speed = 0;
    p.walk = 0;
    p.phase = 0;
    p.lodAcc = 0;
    p.followSpeed = 99;
    p.scale = 1;
    this.count++;
    if (!this.toNearestLane(p)) {
      this.despawn(p);
      return null;
    }
    this.step(p, 0);
    return p;
  }

  /** Put `p` on the nearest kerb lane / path (walking there first). false if there is none near. */
  private toNearestLane(p: Ped): boolean {
    const g = this.graph;
    let h = g.nearestEdge(p.x, p.z, 30);
    if (!h) return false;
    let e = h.edge;
    let sigma = h.lateral >= 0 ? 1 : -1;
    if (e.kind === 'road' && (!this.canWalk(e) || !this.sideOk(e, sigma))) {
      const hp = g.nearestEdge(p.x, p.z, 30, 'path');
      if (hp) {
        h = hp;
        e = hp.edge;
        sigma = hp.lateral >= 0 ? 1 : -1;
      }
    }
    const dir = this.rng() < 0.5 ? 1 : -1;
    this.startLane(p, e, Math.max(0, Math.min(e.length, h.s)), dir, sigma, true);
    return true;
  }

  private stepFare(p: Ped, dt: number): void {
    const f = p.fare;
    if (p.mode === MODE_BOARD) {
      p.timer -= dt;
      p.scale = Math.max(0, p.timer / 0.5);
      if (p.timer <= 0) this.despawn(p);
      return;
    }
    if (!f) {
      this.toNearestLane(p) || this.despawn(p);
      return;
    }
    if (p.mode === MODE_FARE_GO) {
      if (this.moveToward(p, f.sx, f.sz, dt)) {
        p.mode = MODE_FARE_WAIT;
        p.speed = 0;
      }
      p.wave = Math.max(0, p.wave - dt * 3);
      return;
    }
    if (p.mode === MODE_FARE_WALK) {
      const dx = f.tx - p.x;
      const dz = f.tz - p.z;
      if (dx * dx + dz * dz > 0.36) this.moveToward(p, f.tx, f.tz, dt);
      else p.speed = 0;
      p.wave = Math.max(0, p.wave - dt * 3);
      return;
    }
    // waiting at the kerb: face the road, look out for the taxi, wave when it comes
    p.heading = f.roadHeading;
    p.speed = 0;
    let waveT = 0;
    let look = 0;
    for (const a of this.veh) {
      if (a.kind !== 'player') continue;
      const dx = p.x - a.x;
      const dz = p.z - a.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d < 90) {
        // head towards the car (relative to the body), clamped
        let rel = Math.atan2(a.x - p.x, -(a.z - p.z)) - p.yaw;
        rel -= Math.round(rel / TAU) * TAU;
        look = Math.max(-1.2, Math.min(1.2, rel));
      }
      const closing = d > 0.1 ? (a.vx * dx + a.vz * dz) / d : 0;
      if (d < 60 && (closing > 0.8 || (d < 25 && Math.hypot(a.vx, a.vz) < 3))) waveT = 1;
    }
    p.lookTarget = look;
    p.lookT = 1;
    p.wave += Math.max(-dt * 3, Math.min(dt * 3, waveT - p.wave));
  }

  // ───────────────────────────── per-pedestrian step ─────────────────────────────

  private step(p: Ped, dt: number): void {
    const ox = p.x;
    const oz = p.z;
    let want = 0;
    switch (p.mode) {
      case MODE_LANE:
        want = Math.min(p.walkSpeed, p.followSpeed);
        break;
      case MODE_APPROACH:
        want = p.walkSpeed;
        break;
      case MODE_CROSS:
        want = p.cSpeed;
        break;
      case MODE_DODGE:
        want = 3.8;
        break;
      case MODE_FARE_GO:
        want = p.walkSpeed;
        break;
      case MODE_FARE_WALK:
        want = Math.max(1.5, p.walkSpeed * 1.15);
        break;
      default:
        want = 0;
    }
    if (p.mode === MODE_DODGE) p.speed = want;
    else {
      const acc = 2.5 * dt;
      p.speed += Math.max(-acc * 2, Math.min(acc, want - p.speed));
    }

    switch (p.mode) {
      case MODE_LANE:
        this.stepLane(p, dt);
        break;
      case MODE_APPROACH:
        if (this.moveToward(p, p.tx, p.tz, dt)) this.arrive(p);
        break;
      case MODE_KERB:
        this.stepKerb(p, dt);
        break;
      case MODE_CROSS:
        this.stepCross(p, dt);
        break;
      case MODE_IDLE:
        p.timer -= dt;
        if (p.timer <= 0) {
          p.mode = MODE_LANE;
          p.heading = this.laneHeading(p);
        }
        break;
      case MODE_DODGE:
        if (this.moveToward(p, p.dTx, p.dTz, dt)) {
          p.mode = MODE_STARTLE;
          p.timer = 0.6 + this.rng() * 0.6;
          p.speed = 0;
        }
        break;
      case MODE_STARTLE:
        p.timer -= dt;
        if (p.timer <= 0) this.resume(p);
        break;
      case MODE_FARE_GO:
      case MODE_FARE_WAIT:
      case MODE_FARE_WALK:
      case MODE_BOARD:
        this.stepFare(p, dt);
        break;
    }

    // look around: scanning at the kerb, glancing while idle
    p.lookT -= dt;
    if (p.lookT <= 0) {
      if (p.mode === MODE_KERB) {
        p.lookTarget = p.lookTarget > 0.3 ? -1.05 : p.lookTarget < -0.3 ? 1.05 : this.rng() < 0.5 ? 1.05 : -1.05;
        p.lookT = 0.7 + this.rng() * 0.9;
      } else if (p.mode === MODE_IDLE) {
        p.lookTarget = (this.rng() - 0.5) * 1.4;
        p.lookT = 1.5 + this.rng() * 3;
      } else if (p.mode === MODE_CROSS) {
        p.lookTarget = (this.rng() - 0.5) * 1.2;
        p.lookT = 0.8 + this.rng();
      } else {
        p.lookTarget = this.rng() < 0.15 ? (this.rng() - 0.5) * 1.2 : 0;
        p.lookT = 1 + this.rng() * 3;
      }
    }
    const lr = 4 * dt;
    p.look += Math.max(-lr, Math.min(lr, p.lookTarget - p.look));

    // facing
    let dh = p.heading - p.yaw;
    dh -= Math.round(dh / TAU) * TAU;
    const turn = (p.mode === MODE_DODGE ? 16 : 6) * dt;
    p.yaw += dh > turn ? turn : dh < -turn ? -turn : dh;

    // ground height
    const ok = this.ground.sample(p.x, p.z, this.hit, p.ey + 0.3);
    let gy = ok ? this.hit.height : p.ey;
    if (!ok || gy > p.ey + 3 || gy < p.ey - 4) gy = p.ey; // no data / wild miss
    else if (p.mode === MODE_LANE && p.edge!.brunnel === 'bridge' && gy < p.ey - 0.5) gy = p.ey; // stay on the deck
    if (p.fresh) {
      p.y = gy;
      p.fresh = false;
    } else p.y += (gy - p.y) * Math.min(1, dt * 12);

    // velocity + gait phase from the distance actually covered
    const mx = p.x - ox;
    const mz = p.z - oz;
    const moved = Math.sqrt(mx * mx + mz * mz);
    if (dt > 0) {
      p.vx = mx / dt;
      p.vz = mz / dt;
    }
    if (moved > 0) {
      p.phase += (TAU * moved) / strideLength(Math.max(p.speed, 0.6), p.h);
      if (p.phase > TAU) p.phase -= TAU;
    }
    const wt = p.speed > 0.15 ? 1 : 0;
    p.walk += Math.max(-4 * dt, Math.min(4 * dt, wt - p.walk));
  }

  private stepLane(p: Ped, dt: number): void {
    const e = p.edge!;
    p.s += p.dir * p.speed * dt;
    p.latOff += Math.max(-dt, Math.min(dt, p.latShift - p.latOff));
    if (p.midS >= 0 && (p.dir > 0 ? p.s >= p.midS : p.s <= p.midS)) {
      p.s = p.midS;
      p.midS = -1;
      this.setOnLane(p);
      if (p.pathX >= 0) this.planPathCross(p);
      else this.planMidCross(p);
      return;
    }
    if (p.idleS >= 0 && (p.dir > 0 ? p.s >= p.idleS : p.s <= p.idleS)) {
      p.idleS = -1;
      this.setOnLane(p);
      this.standStill(p, 6 + this.rng() * 20);
      return;
    }
    if (p.dir > 0 ? p.s >= p.sEnd : p.s <= p.sEnd) {
      p.s = p.sEnd;
      this.setOnLane(p);
      this.planAtNode(p, p.dir > 0 ? e.b : e.a);
      return;
    }
    this.setOnLane(p);
  }

  private setOnLane(p: Ped): void {
    const e = p.edge!;
    let lat = p.lat + p.latOff * p.dir;
    if (e.kind === 'road') {
      // never step off the kerb while walking along (passing shifts included)
      const min = e.brunnel === 'bridge' ? e.halfWidth - 0.4 : e.halfWidth + 0.4;
      if (p.sigma > 0 ? lat < min : lat > -min) lat = p.sigma * min;
    }
    this.graph.pointAt(e, p.s, lat, EP);
    p.x = EP.x;
    p.z = EP.z;
    p.ey = EP.y;
    if (p.mode === MODE_LANE) p.heading = Math.atan2(EP.tx * p.dir, -EP.tz * p.dir);
  }

  private laneHeading(p: Ped): number {
    this.graph.pointAt(p.edge!, p.s, 0, EP);
    return Math.atan2(EP.tx * p.dir, -EP.tz * p.dir);
  }

  private standStill(p: Ped, t: number): void {
    p.mode = MODE_IDLE;
    p.timer = t;
    const e = p.edge!;
    if (e.kind === 'road') {
      // face the street
      this.graph.pointAt(e, p.s, 0, EP);
      p.heading = Math.atan2(EP.x - p.x, -(EP.z - p.z));
    }
  }

  /** Walk straight toward (tx, tz) at p.speed; true when there. */
  private moveToward(p: Ped, tx: number, tz: number, dt: number): boolean {
    const dx = tx - p.x;
    const dz = tz - p.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const st = Math.max(p.speed, 0.4) * dt;
    if (d > 0.05) p.heading = Math.atan2(dx, -dz);
    if (d <= st + 0.02) {
      p.x = tx;
      p.z = tz;
      return true;
    }
    p.x += (dx / d) * st;
    p.z += (dz / d) * st;
    return false;
  }

  private arrive(p: Ped): void {
    p.recovering = false;
    switch (p.after) {
      case AFTER_LANE:
        p.mode = MODE_LANE;
        p.heading = this.laneHeading(p);
        break;
      case AFTER_KERB:
        p.mode = MODE_KERB;
        p.cWait = 0;
        p.cCheck = 0.7 + this.rng() * 1.3; // look both ways first
        if (p.cCtl === CTL_SIGNAL) p.cRed = this.params.redRunProb > 0 && this.rng() < this.params.redRunProb;
        p.lookT = 0;
        p.heading = Math.atan2(p.c1x - p.c0x, -(p.c1z - p.c0z));
        break;
      case AFTER_CROSS:
        p.mode = MODE_CROSS;
        break;
      default: // AFTER_NEXT, AFTER_CROSSEND
        this.nextStep(p);
    }
  }

  private stepKerb(p: Ped, dt: number): void {
    p.cWait += dt;
    p.cCheck -= dt;
    p.heading = Math.atan2(p.c1x - p.c0x, -(p.c1z - p.c0z));
    if (p.cCheck > 0) return;
    p.cCheck = 0.25;
    const e = p.cEdge!;
    const len = Math.hypot(p.c1x - p.c0x, p.c1z - p.c0z);
    this.corridor(p.c0x, p.c0z, p.c1x, p.c1z);
    let speed = Math.max(1.35, p.walkSpeed * 1.15);
    let go: boolean;
    let ctl = p.cCtl;
    if (ctl === CTL_SIGNAL) {
      const sig = this.rules ? this.rules.pedestrianSignal(p.cNode, e.id) : 'off';
      if (sig === 'off') ctl = CTL_ZEBRA; // light switched off / no longer known: treat as a marked crossing
      else if (sig === 'green') go = acceptGap(this.veh, COR, len / speed, false, 1.5, true);
      // red: never — unless this one runs it, and only with a full normal gap
      else go = p.cRed && acceptGap(this.veh, COR, len / speed, false);
    }
    if (ctl === CTL_ZEBRA) {
      speed = Math.max(1.1, p.walkSpeed);
      go = acceptGap(this.veh, COR, len / speed, false, 1.5, true);
    } else if (ctl === CTL_NONE) go = acceptGap(this.veh, COR, len / speed, p.cRisky);
    if (go!) {
      p.mode = MODE_CROSS;
      p.cSpeed = speed;
      this.crossings++;
    } else if (p.cWait > 90 && e && ctl !== CTL_SIGNAL) {
      // give up: walk on along this side instead
      p.cRisky = false;
      p.stepIdx = p.stepLen;
      this.uTurnOrContinue(p);
    }
  }

  private stepCross(p: Ped, dt: number): void {
    if (p.cCtl === CTL_SIGNAL && this.rules && p.cEdge) {
      const sig = this.rules.pedestrianSignal(p.cNode, p.cEdge.id);
      if (sig !== 'green' && sig !== 'off' && p.cSpeed < 2) p.cSpeed = 2; // turned red: finish briskly
    }
    // threat check on the remaining part of the crossing
    const rx = p.c1x - p.x;
    const rz = p.c1z - p.z;
    const rem = Math.sqrt(rx * rx + rz * rz);
    if (rem > 0.6) {
      this.corridor(p.x, p.z, p.c1x, p.c1z);
      const t = crossingThreat(this.veh, COR, rem / Math.max(p.speed, 0.8) + 1, THREAT);
      if (t < Infinity) {
        const total = Math.hypot(p.c1x - p.c0x, p.c1z - p.c0z) || 1;
        const progress = 1 - rem / total;
        if (progress < 0.3 && t > 0.5 && THREAT.speed > 3) {
          // step back to the kerb and wait again
          p.tx = p.c0x;
          p.tz = p.c0z;
          p.mode = MODE_APPROACH;
          p.after = AFTER_KERB;
          p.speed = 2.2;
          return;
        }
        p.cSpeed = 2.5; // hurry
      }
    }
    if (this.moveToward(p, p.c1x, p.c1z, dt)) this.nextStep(p);
  }

  private corridor(x0: number, z0: number, x1: number, z1: number): void {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const L = Math.sqrt(dx * dx + dz * dz) || 1;
    COR.cx = (x0 + x1) * 0.5;
    COR.cz = (z0 + z1) * 0.5;
    COR.dx = dx / L;
    COR.dz = dz / L;
    COR.halfLen = L * 0.5 + 0.5;
    COR.halfWid = 1.2;
  }

  /** After a dodge: carry on sensibly from wherever the pedestrian ended up. */
  private resume(p: Ped): void {
    const prev = p.dPrev;
    if (p.fare && p.fare.state < 2) {
      // back to the hailing spot / on towards the taxi
      p.mode = p.fare.state === 1 ? MODE_FARE_WALK : MODE_FARE_GO;
      return;
    }
    p.recovering = true;
    if ((prev === MODE_CROSS || prev === MODE_KERB || (prev === MODE_APPROACH && (p.after === AFTER_KERB || p.after === AFTER_CROSS))) && p.cEdge) {
      const ax = p.c1x - p.c0x;
      const az = p.c1z - p.c0z;
      const t = ((p.x - p.c0x) * ax + (p.z - p.c0z) * az) / (ax * ax + az * az || 1);
      p.mode = MODE_APPROACH;
      if (t > 0.6 && prev === MODE_CROSS) {
        p.tx = p.c1x;
        p.tz = p.c1z;
        p.after = AFTER_CROSSEND;
      } else {
        p.tx = p.c0x;
        p.tz = p.c0z;
        p.after = AFTER_KERB;
      }
      return;
    }
    if (prev === MODE_APPROACH && (p.after === AFTER_NEXT || p.after === AFTER_CROSSEND)) {
      p.mode = MODE_APPROACH;
      if (p.after === AFTER_NEXT) {
        p.tx = p.dGx;
        p.tz = p.dGz;
      }
      return;
    }
    // back onto the lane
    this.graph.pointAt(p.edge!, p.s, p.lat, EP);
    p.tx = EP.x;
    p.tz = EP.z;
    p.mode = MODE_APPROACH;
    p.after = AFTER_LANE;
  }

  // ───────────────────────────── planning ─────────────────────────────

  private nodeInfo(id: number): NodeInfo | null {
    let ni = this.nodeCache.get(id);
    if (ni) return ni;
    const n = this.graph.nodes.get(id);
    if (!n) return null;
    ni = buildNodeInfo(this.graph, n);
    this.nodeCache.set(id, ni);
    return ni;
  }

  private urbanity(e: GraphEdge, force: boolean): number {
    const u = this.urb.get(e);
    if (u !== undefined) return u;
    if (!force && this.urbBudget <= 0) return -1;
    this.urbBudget--;
    const mid = e.length * 0.5;
    this.graph.pointAt(e, mid, 0, EP);
    this.near.length = 0;
    this.graph.edgesNear(EP.x, EP.z, 45, this.near);
    const n = this.near.length;
    this.near.length = 0;
    this.urb.set(e, n);
    return n;
  }

  private canWalk(e: GraphEdge): boolean {
    return walkable(e, this.urbanity(e, true));
  }

  /**
   * Sides of road `e` that have a separately mapped footway running parallel
   * within ~6 m of the carriageway edge for most of the edge's length
   * (bit 1 = right of a→b, bit 2 = left). -1 if not computed yet and `force` is false.
   */
  footwaySides(e: GraphEdge, force = true): number {
    if (e.kind !== 'road') return 0;
    const c = this.par.get(e);
    if (c !== undefined) return c;
    if (!force && this.parBudget <= 0) return -1;
    this.parBudget--;
    const g = this.graph;
    const n = Math.min(24, Math.max(3, Math.round(e.length / 6)));
    let res = 0;
    for (let side = 0; side < 2; side++) {
      const sg = side === 0 ? 1 : -1;
      let hits = 0;
      for (let i = 0; i < n; i++) {
        const s = ((i + 0.5) / n) * e.length;
        g.pointAt(e, s, sg * (e.halfWidth + 3.2), EP);
        const tx = EP.tx;
        const tz = EP.tz;
        const h = g.nearestEdge(EP.x, EP.z, 3.6, 'path');
        if (!h) continue;
        g.pointAt(h.edge, h.s, 0, EP);
        if (Math.abs(EP.tx * tx + EP.tz * tz) > 0.85) hits++;
      }
      if (hits >= 0.6 * n) res |= side === 0 ? 1 : 2;
    }
    this.par.set(e, res);
    return res;
  }

  /** May pedestrians walk the kerb lane on side `sigma` of `e` (no parallel footway there)? */
  private sideOk(e: GraphEdge, sigma: number): boolean {
    if (e.kind !== 'road') return true;
    return (this.footwaySides(e) & (sigma > 0 ? 1 : 2)) === 0;
  }

  private resetPlan(p: Ped): void {
    p.stepLen = 0;
    p.stepIdx = 0;
  }

  private pushLane(p: Ped, e: GraphEdge, s: number, dir: number, sigma: number): void {
    const st = p.steps[p.stepLen++];
    st.kind = STEP_LANE;
    st.edge = e;
    st.s = s;
    st.dir = dir;
    st.sigma = sigma;
  }

  private pushCross(p: Ped, e: GraphEdge, s: number, sigmaFrom: number, node = -1): void {
    const st = p.steps[p.stepLen++];
    st.kind = STEP_CROSS;
    st.edge = e;
    st.s = this.crossControl(st, e, s, node, 4, (p.spread - 0.5) * 1.8);
    st.fromLat = kerbLateral(e, sigmaFrom);
    st.toLat = kerbLateral(e, -sigmaFrom);
  }

  private nextStep(p: Ped): void {
    if (p.stepIdx >= p.stepLen) {
      this.uTurnOrContinue(p);
      return;
    }
    const st = p.steps[p.stepIdx++];
    const e = st.edge!;
    if (!e.alive) {
      this.despawn(p);
      return;
    }
    if (st.kind === STEP_LANE) {
      this.startLane(p, e, st.s, st.dir, st.sigma, true);
    } else if (st.kind === STEP_CROSSPT) {
      if (!st.road!.alive) {
        this.despawn(p);
        return;
      }
      p.cEdge = st.road;
      p.cCtl = st.ctl;
      p.cNode = st.node;
      p.c0x = st.gx;
      p.c0z = st.gz;
      p.c1x = st.hx;
      p.c1z = st.hz;
      p.cRisky = this.rng() < this.params.riskyProb;
      p.tx = p.c0x;
      p.tz = p.c0z;
      p.mode = MODE_APPROACH;
      p.after = AFTER_KERB;
    } else if (st.kind === STEP_GOTO) {
      p.tx = p.dGx = st.gx;
      p.tz = p.dGz = st.gz;
      p.mode = MODE_APPROACH;
      p.after = AFTER_NEXT;
    } else {
      p.cEdge = e;
      p.cCtl = st.ctl;
      p.cNode = st.node;
      this.graph.pointAt(e, st.s, st.fromLat, EP);
      p.c0x = EP.x;
      p.c0z = EP.z;
      p.ey = EP.y;
      this.graph.pointAt(e, st.s, st.toLat, EP);
      p.c1x = EP.x;
      p.c1z = EP.z;
      p.cRisky = this.rng() < this.params.riskyProb;
      p.tx = p.c0x;
      p.tz = p.c0z;
      p.mode = MODE_APPROACH;
      p.after = AFTER_KERB;
    }
  }

  /** Start walking a lane; with `approach` the pedestrian first walks to the lane start point. */
  private startLane(p: Ped, e: GraphEdge, s: number, dir: number, sigma: number, approach: boolean): void {
    p.edge = e;
    p.s = s;
    p.dir = dir;
    p.sigma = sigma;
    p.lat = laneLateral(e, sigma, dir, p.kerb, p.spread);
    p.latOff = 0;
    p.latShift = 0;
    const far = dir > 0 ? e.b : e.a;
    const ni = this.nodeInfo(far);
    let trim = 1;
    if (ni) {
      const i = ni.ids.indexOf(e.id);
      if (i >= 0) trim = ni.trim[i];
    }
    p.sEnd = sFromNode(e, far, trim);
    if (dir > 0 ? p.sEnd < s : p.sEnd > s) p.sEnd = s;
    const rem = Math.abs(p.sEnd - s);
    p.midS = -1;
    p.idleS = -1;
    p.pathX = -1;
    if (e.kind === 'path') {
      // carriageways crossed by this path without a junction node: stop at the kerb first
      const pc = this.pathCrossings(e);
      for (let k = 0; k < pc.s0.length; k++) {
        const i = dir > 0 ? k : pc.s0.length - 1 - k;
        const a = pc.s0[i];
        const b = pc.s1[i];
        if (dir > 0 ? b <= s + 0.2 : a >= s - 0.2) continue;
        const touchEnd = dir > 0 ? b >= e.length - 0.5 : a <= 0.5;
        if (touchEnd) {
          // the path ends on the road: stop short of it
          const lim = dir > 0 ? Math.max(s, a - 0.6) : Math.min(s, b + 0.6);
          if (dir > 0 ? lim < p.sEnd : lim > p.sEnd) p.sEnd = lim;
          break;
        }
        const at = dir > 0 ? a - 0.6 : b + 0.6;
        if (dir > 0 ? at >= s && at < p.sEnd : at <= s && at > p.sEnd) {
          p.midS = at;
          p.pathX = i;
        }
        break;
      }
    }
    const cr = this.rules && e.kind === 'road' ? this.rules.crossings(e) : NO_CROSSINGS;
    if (p.pathX >= 0) {
      // scheduled above
    } else if (cr.length > 0 && crossable(e)) {
      // a road with marked crossings: cross there (if one is within reach ahead), elsewhere only rarely
      if (this.rng() < this.params.markedUseProb) {
        const reach = this.params.markedReach;
        let at = -1;
        for (let k = 0; k < cr.length; k++) {
          const c = cr[dir > 0 ? k : cr.length - 1 - k];
          const ahead = (c - s) * dir;
          if (ahead > 0.5 && ahead <= reach && (p.sEnd - c) * dir >= 0) {
            at = c;
            break;
          }
        }
        if (at >= 0) p.midS = at;
        else if (rem > 14 && this.rng() < this.params.markedMidFactor) p.midS = s + dir * rem * (0.55 + 0.4 * this.rng());
      } else if (rem > 14 && this.rng() < this.params.midBlockProb * this.params.markedMidFactor) {
        p.midS = s + dir * rem * (0.55 + 0.4 * this.rng());
      }
    } else if (e.kind === 'road' && rem > 14 && crossable(e) && this.rng() < this.params.midBlockProb) {
      // mid-block crossing, usually near the next junction
      p.midS = s + dir * rem * (0.55 + 0.4 * this.rng());
    } else if (rem > 10 && this.rng() < this.params.idleProb) {
      p.idleS = s + dir * rem * this.rng();
    }
    this.graph.pointAt(e, s, p.lat, EP);
    p.ey = EP.y;
    if (approach && Math.hypot(EP.x - p.x, EP.z - p.z) > 0.35) {
      p.tx = EP.x;
      p.tz = EP.z;
      p.mode = MODE_APPROACH;
      p.after = AFTER_LANE;
    } else {
      p.mode = MODE_LANE;
      p.x = EP.x;
      p.z = EP.z;
      p.heading = Math.atan2(EP.tx * dir, -EP.tz * dir);
    }
  }

  private planPathCross(p: Ped): void {
    const e = p.edge!;
    const pc = this.pathCrossings(e);
    const i = p.pathX;
    p.pathX = -1;
    if (i < 0 || i >= pc.s0.length || !pc.road[i].alive) return;
    const sNear = p.s;
    const sFar = p.dir > 0 ? pc.s1[i] + 0.6 : pc.s0[i] - 0.6;
    this.resetPlan(p);
    const st = p.steps[p.stepLen++];
    st.kind = STEP_CROSSPT;
    st.edge = e;
    st.road = pc.road[i];
    this.graph.pointAt(e, sNear, p.lat, EP);
    st.gx = EP.x;
    st.gz = EP.z;
    this.graph.pointAt(e, sFar, p.lat, EP);
    st.hx = EP.x;
    st.hz = EP.z;
    // footway crossings are usually the marked ones
    const hit = this.graph.nearestEdge((st.gx + st.hx) * 0.5, (st.gz + st.hz) * 0.5, 15, 'road');
    if (hit && hit.edge === st.road) this.crossControl(st, st.road, hit.s, -1, 6);
    else {
      st.ctl = CTL_NONE;
      st.node = -1;
    }
    this.pushLane(p, e, Math.max(0, Math.min(e.length, sFar)), p.dir, p.sigma);
    this.nextStep(p);
  }

  private pathX = new WeakMap<GraphEdge, PathCrossings>();

  /**
   * Where path `e` runs over a road carriageway without a shared node:
   * segment–centreline intersections (± the road's half width along the path),
   * plus path ends lying on a carriageway. Cached per edge.
   */
  pathCrossings(e: GraphEdge): PathCrossings {
    let pc = this.pathX.get(e);
    if (pc) return pc;
    pc = { s0: [], s1: [], road: [] };
    this.pathX.set(e, pc);
    if (e.brunnel !== 'none') return pc;
    const g = this.graph;
    const near = this.near;
    const ex = e.x;
    const ez = e.z;
    for (let i = 0; i + 1 < e.n; i++) {
      const ax = ex[i];
      const az = ez[i];
      const dx = ex[i + 1] - ax;
      const dz = ez[i + 1] - az;
      const segLen = Math.sqrt(dx * dx + dz * dz);
      if (segLen < 1e-6) continue;
      near.length = 0;
      g.edgesNear(ax + dx * 0.5, az + dz * 0.5, segLen * 0.5 + 10, near);
      for (let q = 0; q < near.length; q++) {
        const r = near[q];
        if (r.kind !== 'road' || r.brunnel !== 'none') continue;
        for (let k = 0; k + 1 < r.n; k++) {
          const bx = r.x[k];
          const bz = r.z[k];
          const fx = r.x[k + 1] - bx;
          const fz = r.z[k + 1] - bz;
          const den = dx * fz - dz * fx;
          if (Math.abs(den) < 1e-9) continue;
          const t = ((bx - ax) * fz - (bz - az) * fx) / den; // along the path segment
          const u = ((bx - ax) * dz - (bz - az) * dx) / den; // along the road segment
          if (t < 0 || t > 1 || u < 0 || u > 1) continue;
          if (Math.abs(e.y[i] + (e.y[i + 1] - e.y[i]) * t - (r.y[k] + (r.y[k + 1] - r.y[k]) * u)) > 3) continue; // over/under
          const fl = Math.sqrt(fx * fx + fz * fz) || 1;
          const sin = Math.abs(den) / (segLen * fl);
          const half = Math.min(25, (r.halfWidth + 0.3) / Math.max(sin, 0.2));
          const sc = e.s[i] + segLen * t;
          pc.s0.push(Math.max(0, sc - half));
          pc.s1.push(Math.min(e.length, sc + half));
          pc.road.push(r);
        }
      }
    }
    near.length = 0;
    // path ends resting on a carriageway (no vertex shared with the road)
    for (const atEnd of [false, true]) {
      const sEnd = atEnd ? e.length : 0;
      g.pointAt(e, sEnd, 0, EP);
      const hit = g.nearestEdge(EP.x, EP.z, 12, 'road');
      if (!hit || hit.edge.brunnel !== 'none' || hit.dist >= hit.edge.halfWidth + 0.3) continue;
      const node = g.nodes.get(atEnd ? e.b : e.a);
      if (node && node.edges.length > 1) continue; // a real junction: handled by the node logic
      let d = 0;
      for (; d < 20; d += 0.5) {
        g.pointAt(e, atEnd ? e.length - d : d, 0, EP);
        const h2 = g.nearestEdge(EP.x, EP.z, 12, 'road');
        if (!h2 || h2.dist >= h2.edge.halfWidth + 0.3) break;
      }
      pc.s0.push(atEnd ? Math.max(0, e.length - d) : 0);
      pc.s1.push(atEnd ? e.length : Math.min(e.length, d));
      pc.road.push(hit.edge);
    }
    // sort + merge overlapping / nearly touching intervals (dual carriageways, splitter islands)
    const idx = pc.s0.map((_, i) => i).sort((a, b) => pc!.s0[a] - pc!.s0[b]);
    const s0: number[] = [];
    const s1: number[] = [];
    const road: GraphEdge[] = [];
    for (const i of idx) {
      const n = s0.length;
      if (n && pc.s0[i] - s1[n - 1] < 2) {
        if (pc.s1[i] > s1[n - 1]) s1[n - 1] = pc.s1[i];
      } else {
        s0.push(pc.s0[i]);
        s1.push(pc.s1[i]);
        road.push(pc.road[i]);
      }
    }
    pc.s0 = s0;
    pc.s1 = s1;
    pc.road = road;
    return pc;
  }

  /**
   * Control of a crossing of road `e` at arclength `s`: a marked crossing within
   * `snap` m (zebra; `s` snaps to it) and/or a pedestrian light — at a junction arm
   * (`node`), or at a marked crossing / near an end (then the nearer end node).
   * Writes st.ctl / st.node, returns the (snapped) arclength.
   */
  private crossControl(st: Step, e: GraphEdge, s: number, node: number, snap: number, spreadOff = 0): number {
    st.ctl = CTL_NONE;
    st.node = node;
    const R = this.rules;
    if (!R || e.kind !== 'road') return s;
    const cr = R.crossings(e);
    for (let i = 0; i < cr.length; i++)
      if (Math.abs(cr[i] - s) <= snap) {
        // people spread over the width of the marked crossing
        s = Math.max(0, Math.min(e.length, cr[i] + spreadOff));
        st.ctl = CTL_ZEBRA;
        break;
      }
    let nd = node;
    const dA = s;
    const dB = e.length - s;
    if (nd < 0 && (st.ctl === CTL_ZEBRA || Math.min(dA, dB) < 20)) nd = dA <= dB ? e.a : e.b;
    if (nd >= 0 && R.pedestrianSignal(nd, e.id) !== 'off') {
      st.ctl = CTL_SIGNAL;
      st.node = nd;
    }
    return s;
  }

  /** Where to cross `B` near `node`: a marked crossing within reach along the kerb, else `d` from the node. */
  private junctionCrossS(B: GraphEdge, node: number, d: number): number {
    const def = sFromNode(B, node, d);
    const R = this.rules;
    if (!R || B.kind !== 'road') return def;
    const cr = R.crossings(B);
    let best = def;
    let bestD = Infinity;
    for (let i = 0; i < cr.length; i++) {
      const dn = B.a === node ? cr[i] : B.length - cr[i];
      if (dn < Math.max(1, d - 6) || dn > this.params.markedReach) continue;
      const dd = Math.abs(dn - d);
      if (dd < bestD) {
        bestD = dd;
        best = cr[i];
      }
    }
    return best;
  }

  private planMidCross(p: Ped): void {
    const e = p.edge!;
    if (!this.sideOk(e, -p.sigma)) return; // the far side has its own footway: stay on this side
    this.resetPlan(p);
    this.pushCross(p, e, p.s, p.sigma);
    const s2 = Math.max(0, Math.min(e.length, p.s + p.dir * 0.5));
    this.pushLane(p, e, s2, p.dir, -p.sigma);
    this.nextStep(p);
  }

  /** Turn around on the same side of the street. */
  private uTurnOrContinue(p: Ped): void {
    const e = p.edge;
    if (!e || !e.alive) {
      this.despawn(p);
      return;
    }
    this.startLane(p, e, p.s, -p.dir, p.sigma, true);
  }

  private static readonly optM: number[] = [0, 0, 0, 0, 0, 0];
  private static readonly optW: number[] = [0, 0, 0, 0, 0, 0];

  /** Reached the end of a lane at `nodeId`: choose how to continue (turn the corner, cross a side street, …). */
  private planAtNode(p: Ped, nodeId: number): void {
    const E = p.edge!;
    const node = this.graph.nodes.get(nodeId);
    const ni = this.nodeInfo(nodeId);
    if (!node || !ni) {
      this.uTurnOrContinue(p);
      return;
    }
    if (node.open) {
      // street continues into an unloaded chunk
      if (this.hooks.hidden(p.x, p.y, p.z)) this.despawn(p);
      else this.uTurnOrContinue(p);
      return;
    }
    const k = ni.ids.length;
    const iE = ni.ids.indexOf(E.id);
    if (iE < 0 || k < 2) {
      // dead end: turn back, sometimes over to the other side first
      this.resetPlan(p);
      if (E.kind === 'road' && crossable(E) && this.rng() < 0.4 && this.sideOk(E, -p.sigma)) {
        this.pushCross(p, E, p.s, p.sigma);
        this.pushLane(p, E, p.s, -p.dir, -p.sigma);
        this.nextStep(p);
      } else this.uTurnOrContinue(p);
      return;
    }
    const sigma = p.lat >= 0 ? 1 : -1;
    const delta = sigma * ni.out[iE]; // +1: sweep to increasing index
    // options: m = 1..3 → exit along the m-th bound, crossing the ones in between; m = -1 → cross E first
    const M = PedSim.optM;
    const W = PedSim.optW;
    let nOpt = 0;
    let total = 0;
    for (let m = 1; m <= 3 && m < k; m++) {
      let ok = true;
      for (let j = 1; j < m && ok; j++) ok = crossable(this.graph.edges.get(ni.ids[(iE + j * delta + 2 * k) % k])!);
      const iXm = (iE + m * delta + 2 * k) % k;
      const X = this.graph.edges.get(ni.ids[iXm])!;
      if (!ok || X === E || !this.canWalk(X) || !this.sideOk(X, -delta * ni.out[iXm])) continue;
      const w = k === 2 ? 1 : m === 1 ? 0.45 : m === 2 ? 0.42 : 0.06;
      M[nOpt] = m;
      W[nOpt++] = w;
      total += w;
    }
    if (k >= 2 && E.kind === 'road' && crossable(E)) {
      const iXr = (iE - delta + 2 * k) % k;
      const X = this.graph.edges.get(ni.ids[iXr])!;
      if (X !== E && this.canWalk(X) && this.sideOk(X, delta * ni.out[iXr])) {
        const w = k === 2 ? 0.04 : 0.1;
        M[nOpt] = -1;
        W[nOpt++] = w;
        total += w;
      }
    }
    if (nOpt === 0) {
      this.uTurnOrContinue(p);
      return;
    }
    let r = this.rng() * total;
    let choice = M[nOpt - 1];
    for (let i = 0; i < nOpt; i++) {
      r -= W[i];
      if (r <= 0) {
        choice = M[i];
        break;
      }
    }
    this.resetPlan(p);
    if (choice === -1) {
      // cross the street we came along, then walk away along the next one on that side
      const iX = (iE - delta + 2 * k) % k;
      const sE = this.junctionCrossS(E, nodeId, ni.trim[iE] + 1);
      this.pushCross(p, E, sE, sigma, nodeId);
      this.pushCorner(p, ni, node, iE, iX, -delta);
      this.pushExit(p, ni, iX, nodeId, delta);
    } else {
      let iPrev = iE;
      for (let j = 1; j < choice; j++) {
        const iB = (iE + j * delta + 2 * k) % k;
        const B = this.graph.edges.get(ni.ids[iB])!;
        this.pushCorner(p, ni, node, iPrev, iB, delta);
        iPrev = iB;
        if (B.kind !== 'road') continue; // paths are crossed without stopping
        const sigB = -delta * ni.out[iB];
        this.pushCross(p, B, this.junctionCrossS(B, nodeId, ni.trim[iB] + 1), sigB, nodeId);
      }
      const iX = (iE + choice * delta + 2 * k) % k;
      this.pushCorner(p, ni, node, iPrev, iX, delta);
      this.pushExit(p, ni, iX, nodeId, -delta);
    }
    this.nextStep(p);
  }

  /**
   * Walking round the outside of a bend (sector wider than a half turn) the
   * straight line between the two kerb lanes would cut across the carriageway:
   * go via the outer corner point.
   */
  private pushCorner(p: Ped, ni: NodeInfo, node: { x: number; z: number }, iFrom: number, iTo: number, sweep: number): void {
    let span = (ni.ang[iTo] - ni.ang[iFrom]) * sweep;
    span -= Math.floor(span / TAU) * TAU;
    if (span === 0) span = TAU;
    if (span < Math.PI + 0.15) return;
    const A = this.graph.edges.get(ni.ids[iFrom])!;
    const B = this.graph.edges.get(ni.ids[iTo])!;
    const la = A.kind === 'road' ? A.halfWidth + p.kerb : 0.5;
    const lb = B.kind === 'road' ? B.halfWidth + p.kerb : 0.5;
    const L = la > lb ? la : lb;
    const half = span * 0.5;
    const r = Math.min(L / Math.sin(half), 2.5 * L);
    const beta = ni.ang[iFrom] + sweep * half;
    const st = p.steps[p.stepLen++];
    st.kind = STEP_GOTO;
    st.edge = A;
    st.gx = node.x + Math.cos(beta) * r;
    st.gz = node.z + Math.sin(beta) * r;
  }

  /** Lane step leaving the node along ids[i], on its side `os` (+1 = right of outgoing). */
  private pushExit(p: Ped, ni: NodeInfo, i: number, nodeId: number, os: number): void {
    const X = this.graph.edges.get(ni.ids[i])!;
    const out = ni.out[i];
    const sigma = os * out;
    this.pushLane(p, X, sFromNode(X, nodeId, ni.trim[i]), out, sigma);
  }

  private edgesAlive(p: Ped): boolean {
    if (p.edge && !p.edge.alive) return false;
    if (p.cEdge && !p.cEdge.alive) {
      if (p.mode === MODE_KERB || p.mode === MODE_CROSS || p.after === AFTER_KERB) return false;
      p.cEdge = null;
    }
    for (let i = p.stepIdx; i < p.stepLen; i++) if (!p.steps[i].edge!.alive) return false;
    return true;
  }

  // ───────────────────────────── safety ─────────────────────────────

  private safety(): void {
    const veh = this.veh;
    const peds = this.peds;
    for (let pass = 0; pass < 2; pass++) {
      let moved = false;
      for (let v = 0; v < veh.length; v++) {
        const a = veh[v];
        const sp = Math.hypot(a.vx, a.vz);
        const reach = a.halfLength + a.halfWidth + 3 + sp * 0.6 + (sp * sp) / 12 + 1.5;
        for (let i = 0; i < peds.length; i++) {
          const p = peds[i];
          if (!p.active) continue;
          const dx = p.x - a.x;
          const dz = p.z - a.z;
          if (dx > reach || dx < -reach || dz > reach || dz < -reach) continue;
          toLocal(a, p.x, p.z, LP);
          if (overlaps(a, LP)) {
            pushClear(a, LP, XZ);
            p.x = XZ.x;
            p.z = XZ.z;
            this.contacts++;
            this.hooks.contact(a);
            this.startle(p, a);
            moved = true;
          } else if (pass === 0 && p.mode !== MODE_DODGE && inEnvelope(a, LP, p.fare ? 0.05 : 0.35)) {
            this.startDodge(p, a, LP);
          }
        }
      }
      if (!moved) break;
    }
  }

  private startle(p: Ped, a: Actor): void {
    if (p.mode !== MODE_DODGE && p.mode !== MODE_STARTLE) p.dPrev = p.mode;
    p.mode = MODE_STARTLE;
    p.timer = 0.8 + this.rng() * 0.5;
    p.speed = 0;
    p.heading = Math.atan2(a.x - p.x, -(a.z - p.z));
    p.yaw = p.heading;
  }

  private startDodge(p: Ped, a: Actor, L: LocalPos): void {
    if (p.mode !== MODE_STARTLE) p.dPrev = p.mode;
    const side = L.r >= 0 ? 1 : -1;
    const r = side * clearLateral(a);
    const fx = Math.sin(a.heading);
    const fz = -Math.cos(a.heading);
    p.dTx = a.x + fx * L.f - fz * r;
    p.dTz = a.z + fz * L.f + fx * r;
    p.mode = MODE_DODGE;
    p.speed = 3.8;
    this.dodges++;
  }

  // ───────────────────────────── crowd ─────────────────────────────

  /** Same-lane following and passing (keep right) — every 0.25 s. */
  private follow(): void {
    const peds = this.peds;
    for (let i = 0; i < peds.length; i++) {
      const p = peds[i];
      if (!p.active) continue;
      p.followSpeed = 99;
      p.latShift = 0;
    }
    for (let i = 0; i < peds.length; i++) {
      const p = peds[i];
      if (!p.active || p.mode !== MODE_LANE) continue;
      for (let j = 0; j < peds.length; j++) {
        const q = peds[j];
        if (j === i || !q.active || q.edge !== p.edge) continue;
        const ds = (q.s - p.s) * p.dir;
        if (ds <= 0 || ds > 2.2) continue;
        const dl = Math.abs(q.lat + q.latOff * q.dir - (p.lat + p.latOff * p.dir));
        if (dl > 0.55) continue;
        if (q.dir === p.dir) {
          if (ds < 1.4) p.followSpeed = Math.min(p.followSpeed, q.mode === MODE_LANE ? q.speed : 0.6);
        } else {
          p.latShift = 0.35; // step to my right (applied × dir in setOnLane)
        }
      }
    }
  }

  // ───────────────────────────── population ─────────────────────────────

  private refreshCandidates(): void {
    const dx = this.px - this.candX;
    const dz = this.pz - this.candZ;
    if (this.candVer === this.graph.version && dx * dx + dz * dz < 25 * 25 && this.time - this.candT < 4) return;
    this.candVer = this.graph.version;
    this.candX = this.px;
    this.candZ = this.pz;
    this.candT = this.time;
    const E = this.candEdges;
    const C = this.candCum;
    E.length = 0;
    C.length = 0;
    const R = this.params.spawnRadius + 10;
    const R2 = R * R;
    const px = this.px;
    const pz = this.pz;
    let total = 0;
    let unknown = false;
    for (const e of this.graph.edges.values()) {
      // any sample within the radius (cheap: edges are sampled ≤ 8 m apart)
      let inside = false;
      const ex = e.x;
      const ez = e.z;
      for (let i = 0; i < e.n; i++) {
        const ddx = ex[i] - px;
        const ddz = ez[i] - pz;
        if (ddx * ddx + ddz * ddz < R2) {
          inside = true;
          break;
        }
      }
      if (!inside) continue;
      const u = this.urbanity(e, false);
      if (u < 0) {
        unknown = true;
        continue;
      }
      const fs = this.footwaySides(e, false);
      if (fs < 0) {
        unknown = true;
        continue;
      }
      // sides with their own mapped footway get no kerb walkers (the footway gets them)
      const w = spawnWeight(e, u) * e.length * (fs === 3 ? 0 : fs ? 0.5 : 1);
      if (w <= 0) continue;
      total += w;
      E.push(e);
      C.push(total);
    }
    this.candTotal = total;
    if (unknown) this.candVer = -1; // finish the urbanity estimates over the next frames
  }

  private pickEdge(): GraphEdge | null {
    const C = this.candCum;
    if (this.candTotal <= 0 || C.length === 0) return null;
    const r = this.rng() * this.candTotal;
    let lo = 0;
    let hi = C.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (C[mid] < r) lo = mid + 1;
      else hi = mid;
    }
    const e = this.candEdges[lo];
    return e && e.alive ? e : null;
  }

  private freePed(): Ped | null {
    for (const p of this.peds) if (!p.active) return p;
    return null;
  }

  private trySpawn(): void {
    const e = this.pickEdge();
    if (!e) return;
    // keep clear of the junction boxes at both ends
    const na = this.nodeInfo(e.a);
    const nb = this.nodeInfo(e.b);
    const ta = na ? na.trim[na.ids.indexOf(e.id)] ?? 1 : 1;
    const tb = nb ? nb.trim[nb.ids.indexOf(e.id)] ?? 1 : 1;
    if (e.length - ta - tb < 2) return;
    const s = ta + this.rng() * (e.length - ta - tb);
    if (e.kind === 'path') {
      const pc = this.pathCrossings(e);
      for (let i = 0; i < pc.s0.length; i++) if (s > pc.s0[i] - 1.5 && s < pc.s1[i] + 1.5) return;
    }
    let sigma = this.rng() < 0.5 ? 1 : -1;
    const dir = this.rng() < 0.5 ? 1 : -1;
    if (!this.sideOk(e, sigma)) {
      if (!this.sideOk(e, -sigma)) return;
      sigma = -sigma;
    }
    const p = this.freePed();
    if (!p) return;
    this.initLook(p);
    const lat = laneLateral(e, sigma, dir, p.kerb, p.spread);
    this.graph.pointAt(e, s, lat, EP);
    const dx = EP.x - this.px;
    const dz = EP.z - this.pz;
    const d2 = dx * dx + dz * dz;
    const R = this.params.spawnRadius;
    if (d2 > R * R || d2 < 12 * 12) return;
    if (!this.hooks.hidden(EP.x, EP.y, EP.z)) return;
    this.activate(p, e, s, dir, sigma);
    if (this.rng() < this.params.pairProb && this.count < this.params.target) {
      const q = this.freePed();
      if (!q) return;
      this.initLook(q);
      q.walkSpeed = p.walkSpeed;
      q.kerb = p.kerb + (p.kerb > 0.85 ? -0.55 : 0.55);
      q.spread = Math.min(1, p.spread + 0.5);
      const s2 = Math.max(0, Math.min(e.length, s + (this.rng() - 0.5) * 0.8));
      this.activate(q, e, s2, dir, sigma);
      if (p.mode === MODE_IDLE) this.standStill(q, p.timer + this.rng() * 3);
    }
  }

  private initLook(p: Ped): void {
    const r = this.rng;
    p.seed = Math.floor(r() * 0x7fffffff);
    const tall = r();
    p.h = 0.89 + 0.2 * (r() + r() + tall) / 3; // ~1.56–1.91 m
    p.w = 0.9 + 0.25 * r() * r() + 0.06 * (tall - 0.5);
    p.walkSpeed = 1.1 + 0.6 * (r() * 0.6 + tall * 0.4);
    p.kerb = 0.6 + 0.6 * r();
    p.spread = r();
  }

  private activate(p: Ped, e: GraphEdge, s: number, dir: number, sigma: number): void {
    p.active = true;
    p.fresh = true;
    p.recovering = false;
    p.cEdge = null;
    p.stepLen = 0;
    p.stepIdx = 0;
    p.speed = p.walkSpeed;
    p.walk = 1;
    p.phase = this.rng() * TAU;
    p.look = 0;
    p.lookTarget = 0;
    p.lookT = this.rng() * 2;
    p.lodAcc = 0;
    p.followSpeed = 99;
    p.x = 0;
    p.z = 0;
    this.startLane(p, e, s, dir, sigma, false);
    p.yaw = p.heading;
    if (this.rng() < this.params.standProb) {
      this.standStill(p, 8 + this.rng() * 40);
      p.yaw = p.heading;
      p.speed = 0;
      p.walk = 0;
    }
    this.count++;
    this.step(p, 0);
  }

  private despawn(p: Ped): void {
    if (!p.active) return;
    if (p.fare) {
      p.fare.state = 2;
      p.fare.ped = null;
      p.fare = null;
    }
    p.scale = 1;
    p.wave = 0;
    p.active = false;
    p.edge = null;
    p.cEdge = null;
    p.stepLen = 0;
    if (p.registered) {
      this.actors.remove(p.actor);
      p.registered = false;
    }
    this.count--;
  }

  /** Too many (density lowered): remove one that nobody sees. */
  private cull(): void {
    let best: Ped | null = null;
    for (const p of this.peds) {
      if (!p.active || p.registered || p.fare) continue;
      if (!best || p.distP > best.distP) best = p;
    }
    if (best && (this.hooks.hidden(best.x, best.y, best.z) || best.distP > 120)) this.despawn(best);
  }

  /** Register pedestrians on or about to step onto a carriageway with the shared actor registry. */
  private syncActors(): void {
    for (const p of this.peds) {
      if (!p.active) continue;
      const want =
        p.mode === MODE_KERB ||
        p.mode === MODE_CROSS ||
        p.mode === MODE_DODGE ||
        p.mode === MODE_STARTLE ||
        p.mode === MODE_FARE_WAIT ||
        p.mode === MODE_FARE_GO ||
        p.mode === MODE_FARE_WALK ||
        p.recovering ||
        (p.mode === MODE_APPROACH && (p.after === AFTER_KERB || p.after === AFTER_CROSS || p.after === AFTER_CROSSEND) && p.cEdge !== null);
      if (want && !p.registered) {
        this.actors.add(p.actor);
        p.registered = true;
      } else if (!want && p.registered) {
        this.actors.remove(p.actor);
        p.registered = false;
      }
      if (p.registered) {
        const a = p.actor;
        a.x = p.x;
        a.y = p.y;
        a.z = p.z;
        if (p.mode === MODE_FARE_WAIT && p.fare) {
          // hailing, not crossing: still, facing along the kerb
          a.heading = p.fare.kerbHeading;
          a.vx = 0;
          a.vz = 0;
        } else if (p.mode === MODE_KERB || (p.mode === MODE_APPROACH && p.after === AFTER_KERB)) {
          // waiting to cross: face across the road, not moving yet
          a.heading = Math.atan2(p.c1x - p.c0x, -(p.c1z - p.c0z));
          a.vx = 0;
          a.vz = 0;
        } else {
          a.vx = p.vx;
          a.vz = p.vz;
          a.heading = p.yaw;
          if (p.mode === MODE_CROSS) {
            // intended crossing velocity (cars can tell where they are going from the first step)
            const dx = p.c1x - p.x;
            const dz = p.c1z - p.z;
            const L = Math.sqrt(dx * dx + dz * dz);
            if (L > 0.05) {
              a.vx = (dx / L) * p.cSpeed;
              a.vz = (dz / L) * p.cSpeed;
            }
            a.heading = Math.atan2(p.c1x - p.c0x, -(p.c1z - p.c0z));
          }
        }
      }
    }
  }
}
