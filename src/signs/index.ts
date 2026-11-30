/**
 * Traffic lights, road signs and road markings that go with them (stop lines,
 * zebra crossings), plus the rule set they imply (see sim/rules.ts) and checks
 * of the player's driving against it.
 *
 * Data: OpenStreetMap via the Overpass API, one request per loaded zoom-14
 * chunk (signals, stop / give-way signs, crossings, mini-roundabouts, maxspeed
 * ways), matched geometrically onto the WorldGraph; plausible graph-only rules
 * where OSM is unavailable (see ruleset.ts). Rules are rebuilt (debounced)
 * whenever the graph changes or data arrives; `version` is bumped then.
 */
import type * as THREE from 'three';
import { CHUNK_ZOOM, type GeoFrame } from '../core/geo';
import type { GroundSampler, Quality, VehicleTelemetry } from '../core/types';
import type { ActorRegistry } from '../sim/actors';
import type { Control, RoadRules, SignalColor } from '../sim/rules';
import type { GraphEdge, WorldGraph } from '../world/graph';
import { expandCompact, OverpassClient, type OsmCtl, type OsmWay, type TileData } from './overpass';
import { PlayerChecks, type PlayerRuleState } from './player';
import { regionAt, signNumber, type Region } from './region';
import { buildRules, key, RuleSet, type RuleStats, type TileMode } from './ruleset';
import { SignsRenderer } from './render';

export type { PlayerRuleState } from './player';

export interface SignsContext {
  scene: THREE.Scene;
  frame: GeoFrame;
  graph: WorldGraph;
  ground: GroundSampler;
  actors: ActorRegistry;
  quality: Quality;
  /** traffic drives on the left here (signs go on the left, mirrored layouts) */
  leftHandTraffic: boolean;
  /** true where the map marks a built-up area (land use); improves guessed speed limits */
  isBuiltUp?(x: number, z: number): boolean;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

/** Optional knobs (tests, dev harness). */
export interface SignsOptions {
  /** fetch OSM data from Overpass (default true) */
  network?: boolean;
  /** supply chunk data directly instead (dev harness / tests); null = no data for that chunk */
  data?: (tx: number, ty: number) => TileData | null;
  fetchFn?: typeof fetch;
  /** build the 3D furniture (default: when a DOM is available) */
  render?: boolean;
}

interface TileRec {
  tx: number;
  ty: number;
  state: 'pending' | 'ok' | 'failed';
  data: TileData | null;
  /** has stop / give-way / signal nodes (else the graph fallback decides junction controls) */
  controls: boolean;
  since: number;
}

const EMPTY: readonly number[] = Object.freeze([]) as readonly number[];
const MAX_POSTS: Record<Quality, number> = { low: 500, medium: 1100, high: 1800 };
/** pending chunks fall back to graph rules after this long, s */
const WAIT_FALLBACK = 12;

export class RoadSigns implements RoadRules {
  version = 0;
  readonly player: PlayerRuleState;
  readonly region: Region;

  private rules = new RuleSet();
  private time = 0;
  private tiles = new Map<string, TileRec>();
  private client: OverpassClient | null;
  private renderer: SignsRenderer | null = null;
  private checks: PlayerChecks;
  private builtGraphVersion = -1;
  private dataGen = 0;
  private builtDataGen = -1;
  private dirtySince = -1;
  private lastBuild = -1e9;
  private streamT = 0;
  private disposed = false;
  private px = 0;
  private pz = 0;
  private lastTile = '';

  constructor(
    private ctx: SignsContext,
    private opts: SignsOptions = {},
  ) {
    this.region = regionAt(ctx.frame.lat0, ctx.frame.lon0);
    this.client = opts.network === false || opts.data ? null : new OverpassClient(opts.fetchFn);
    const doRender = opts.render ?? typeof document !== 'undefined';
    if (doRender) this.renderer = new SignsRenderer(ctx.scene, ctx.ground, this.region.style, this.region.mph, ctx.quality);
    this.checks = new PlayerChecks(this, ctx.actors, ctx.toast);
    this.checks.limitText = (ms) => `${signNumber(this.region, ms)} ${this.region.mph ? 'mph' : 'km/h'}`;
    this.player = this.checks.state;
  }

  get graph(): WorldGraph {
    return this.ctx.graph;
  }

  // ───────────────────────────── RoadRules ─────────────────────────────

  controlAt(nodeId: number, edgeId: number): Control {
    const a = this.rules.approaches.get(key(nodeId, edgeId));
    return a ? a.control : 'none';
  }
  signalAt(nodeId: number, edgeId: number): SignalColor {
    const a = this.rules.approaches.get(key(nodeId, edgeId));
    return a && a.ctrl ? a.ctrl.color(a.phase, this.time) : 'off';
  }
  signalChangeIn(nodeId: number, edgeId: number): number {
    const a = this.rules.approaches.get(key(nodeId, edgeId));
    return a && a.ctrl ? a.ctrl.changeIn(a.phase, this.time) : Infinity;
  }
  stopDistance(nodeId: number, edgeId: number): number {
    const a = this.rules.approaches.get(key(nodeId, edgeId));
    return a ? a.stopDist : 0;
  }
  speedLimit(edge: GraphEdge, _s: number, dir: 1 | -1): number {
    const r = this.rules.edges.get(edge.id);
    return r ? (dir === 1 ? r.fwd : r.back) : 0;
  }
  crossings(edge: GraphEdge): readonly number[] {
    const r = this.rules.edges.get(edge.id);
    return r && r.crossings.length ? r.crossings : EMPTY;
  }
  crossingSignal(edge: GraphEdge, s: number): SignalColor {
    const r = this.rules.edges.get(edge.id);
    if (!r) return 'off';
    const c = r.crossings;
    for (let i = 0; i < c.length; i++) {
      if (Math.abs(c[i] - s) > 1) continue;
      const p = r.crossSig[i];
      return p ? p.ctrl.pedColor(p.phase, this.time) : 'off';
    }
    return 'off';
  }
  pedestrianSignal(nodeId: number, edgeId: number): SignalColor {
    const p = this.rules.peds.get(key(nodeId, edgeId));
    if (p) return p.ctrl.pedColor(p.phase, this.time);
    const r = this.rules.edges.get(edgeId);
    if (r && r.mid.length) return r.mid[0].ctrl.pedColor(0, this.time);
    return 'off';
  }

  // ───────────────────────────── extras ─────────────────────────────

  /**
   * Vehicle light at the signalised mid-block crossing at arclength `s` on `edge` (a value from
   * crossings()); 'off' for zebras and junction crossings (those are governed by signalAt of the approach).
   */
  crossingVehicleSignal(edge: GraphEdge, s: number): SignalColor {
    const r = this.rules.edges.get(edge.id);
    if (!r) return 'off';
    for (let i = 0; i < r.mid.length; i++) if (Math.abs(r.mid[i].s - s) < 6) return r.mid[i].ctrl.color(0, this.time);
    return 'off';
  }

  /** Simulation clock of the signals (s). */
  get clock(): number {
    return this.time;
  }

  /** Diagnostics: rule / data / render counts. */
  stats(): {
    rules: RuleStats | null;
    tiles: { key: string; state: string; nodes: number; ways: number; controls: boolean }[];
    overpass: OverpassClient['stats'] | null;
    render: ReturnType<SignsRenderer['stats']> | null;
    region: string;
    version: number;
  } {
    return {
      rules: this.rules.stats ?? null,
      tiles: [...this.tiles.entries()].map(([k, t]) => ({ key: k, state: t.state, nodes: t.data?.nodes.length ?? 0, ways: t.data?.ways.length ?? 0, controls: t.controls })),
      overpass: this.client?.stats ?? null,
      render: this.renderer?.stats() ?? null,
      region: this.region.code,
      version: this.version,
    };
  }

  /** The current rule set (read-only use: tests, harness). */
  get ruleSet(): RuleSet {
    return this.rules;
  }

  /** Player check diagnostics. */
  get playerDebug() {
    return this.checks.debug;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  setNight(on: boolean): void {
    this.renderer?.setNight(on);
  }

  /** Per rendered frame while driving: signal phases, streaming of signs around the player, player rule checks. */
  update(tel: VehicleTelemetry, dt: number, camera: THREE.Camera): void {
    if (this.disposed) return;
    this.time += dt;
    this.px = tel.position.x;
    this.pz = tel.position.z;
    this.streamT -= dt;
    if (this.streamT <= 0) {
      this.streamT = 1;
      this.stream();
    }
    this.maybeRebuild();
    if (this.renderer) {
      const m = camera.matrixWorld.elements;
      this.renderer.updateLamps(this.time, m[12], m[14]);
    }
    this.checks.update(tel, dt);
  }

  /** Forget the player's approach state (after a teleport / reset). */
  resetPlayer(): void {
    this.checks.reset();
    this.streamT = 0;
  }

  /** Force a rebuild now (tests / harness). */
  rebuild(): void {
    this.build();
  }

  /** Advance the signal clock without a player (tests / harness). */
  advance(dt: number): void {
    this.time += dt;
  }

  dispose(): void {
    this.disposed = true;
    this.client?.dispose();
    this.client = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.tiles.clear();
    this.rules = new RuleSet();
    this.version++;
  }

  // ───────────────────────────── internals ─────────────────────────────

  /** Request data for the 3×3 chunks around the player; forget far ones. */
  private stream(): void {
    const f = this.ctx.frame;
    const t = f.tileAt(this.px, this.pz, CHUNK_ZOOM);
    const tk = `${t.x}/${t.y}`;
    const want: string[] = [];
    for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
      const tx = t.x + dx, ty = t.y + dy;
      const k = `${tx}/${ty}`;
      want.push(k);
      if (this.tiles.has(k)) continue;
      this.request(tx, ty, k);
    }
    if (tk !== this.lastTile) {
      this.lastTile = tk;
      this.client?.prioritise(want);
      // drop data far from the player (keeps memory bounded on long drives)
      for (const [k, r] of this.tiles) if (Math.abs(r.tx - t.x) > 2 || Math.abs(r.ty - t.y) > 2) {
        this.tiles.delete(k);
        this.dataGen++;
      }
    }
  }

  private request(tx: number, ty: number, k: string): void {
    const rec: TileRec = { tx, ty, state: 'pending', data: null, controls: false, since: this.time };
    this.tiles.set(k, rec);
    const done = (d: TileData | null) => {
      if (this.disposed || this.tiles.get(k) !== rec) return;
      rec.state = d ? 'ok' : 'failed';
      rec.data = d;
      rec.controls = !!d && d.nodes.some((n) => n.kind === 'signals' || n.kind === 'stop' || n.kind === 'giveway');
      this.dataGen++;
    };
    if (this.opts.data) {
      done(this.opts.data(tx, ty));
      return;
    }
    if (!this.client) {
      rec.state = 'failed';
      return;
    }
    const f = this.ctx.frame;
    const b = f.tileBounds(CHUNK_ZOOM, tx, ty);
    const nw = f.toLatLon(b.minX, b.minZ);
    const se = f.toLatLon(b.maxX, b.maxZ);
    void this.client.request(k, se.lat, nw.lon, nw.lat, se.lon).then((c) => done(c ? expandCompact(c, f) : null));
  }

  private tileMode = (x: number, z: number): TileMode => {
    const t = this.ctx.frame.tileAt(x, z, CHUNK_ZOOM);
    const r = this.tiles.get(`${t.x}/${t.y}`);
    if (!r) return 'guess';
    if (r.state === 'pending') return this.time - r.since < WAIT_FALLBACK ? 'wait' : 'guess';
    if (r.state === 'failed') return 'guess';
    return r.controls ? 'osm' : 'guess';
  };

  private maybeRebuild(): void {
    const gv = this.ctx.graph.version;
    // pending chunks turning into fallback after a while also changes the rules
    let waitExpired = false;
    for (const r of this.tiles.values())
      if (r.state === 'pending' && this.time - r.since >= WAIT_FALLBACK && this.time - r.since < WAIT_FALLBACK + 1.5) waitExpired = true;
    if (gv !== this.builtGraphVersion || this.dataGen !== this.builtDataGen || (waitExpired && this.time - this.lastBuild > 2)) {
      if (this.dirtySince < 0) this.dirtySince = this.time;
      // debounce: let a burst of chunk loads / responses settle, at most one rebuild per second
      const first = this.builtGraphVersion < 0 || this.rules.approaches.size === 0;
      if ((this.time - this.dirtySince >= 0.3 || first) && this.time - this.lastBuild >= 1) this.build();
    }
  }

  private build(): void {
    const nodes: OsmCtl[] = [];
    const ways: OsmWay[] = [];
    const seenN = new Set<number>();
    const seenW = new Set<number>();
    for (const r of this.tiles.values()) {
      if (!r.data) continue;
      for (const n of r.data.nodes) if (!seenN.has(n.id)) (seenN.add(n.id), nodes.push(n));
      for (const w of r.data.ways) if (!seenW.has(w.id)) (seenW.add(w.id), ways.push(w));
    }
    this.builtGraphVersion = this.ctx.graph.version;
    this.builtDataGen = this.dataGen;
    this.dirtySince = -1;
    this.lastBuild = this.time;
    this.rules = buildRules({
      graph: this.ctx.graph,
      region: this.region,
      leftHand: this.ctx.leftHandTraffic,
      builtUp: this.ctx.isBuiltUp,
      nodes,
      ways,
      tileMode: this.tileMode,
      cx: this.px,
      cz: this.pz,
      maxPosts: MAX_POSTS[this.ctx.quality] ?? 1100,
    });
    this.renderer?.build(this.rules);
    this.version++;
  }
}
