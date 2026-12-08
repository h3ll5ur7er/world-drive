/**
 * World streaming: decides which chunks (zoom-14 tiles) exist around the
 * player, runs the per-chunk build pipeline
 *
 *   DEM + vector tile → roads → water → terrain (deformed) → scenery → colliders
 *
 * and implements the GroundSampler used by physics, cameras and placement.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { SOURCES } from '../core/config';
import { CHUNK_ZOOM, GeoFrame } from '../core/geo';
import { isLeftHandTraffic } from '../core/traffic';
import {
  Surface,
  makeGroundHit,
  type CylinderCollider,
  type GroundHit,
  type GroundSampler,
  type PlaceFeature,
  type PrismCollider,
  type Settings,
  type VectorChunk,
} from '../core/types';
import { ElevationSource } from '../data/elevation';
import { builtUpRaster } from '../data/builtUp';
import { VectorTileSource } from '../data/vectorTiles';
import { buildAirportChunk, type AirportChunk } from './airport';
import { WorldGraph } from './graph';
import { buildRoadChunkAsync, traceChainHints, type RoadChunk, type RoadSpawn } from './roads';
import { buildScenery, buildWater, type SceneryChunk, type WaterChunk } from './scenery';
import { SurfaceMask } from './surfaceMask';
import { Terrain, type TerrainChunk } from './terrain';

interface Chunk {
  tx: number;
  ty: number;
  key: number;
  vc: VectorChunk;
  roads: RoadChunk;
  water: WaterChunk;
  airport: AirportChunk | null;
  terrain: TerrainChunk;
  surfaces: SurfaceMask;
  scenery: SceneryChunk | null;
  collider: RAPIER.Collider | null;
  group: THREE.Group;
}

const TERRAIN_RES: Record<Settings['quality'], number> = { low: 128, medium: 256, high: 384 };

/** Chunks within this Chebyshev tile distance of the player are loaded… */
const LOAD_RADIUS = 1;
/** …and dropped once farther than this. */
const KEEP_RADIUS = 2;

const ckey = (tx: number, ty: number) => tx * 65536 + ty;

/** low-resolution elevation used under an aircraft where no chunk is loaded: zoom and loaded reach (m) */
const COARSE_ZOOM = 10;
const COARSE_REACH = 9000;

export interface WorldOptions {
  frame: GeoFrame;
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  rapier: typeof RAPIER;
  physics: RAPIER.World;
  settings: Settings;
}

export class World implements GroundSampler {
  readonly frame: GeoFrame;
  readonly elevation: ElevationSource;
  readonly vector: VectorTileSource;
  readonly terrain: Terrain;
  readonly group = new THREE.Group();
  /** routable road graph of the loaded chunks (traffic, pedestrians) */
  readonly graph = new WorldGraph();
  /** traffic drives on the left around the frame origin */
  readonly leftHandTraffic: boolean;

  private scene: THREE.Scene;
  private rapier: typeof RAPIER;
  private physics: RAPIER.World;
  private settings: Settings;
  private chunks = new Map<number, Chunk>();
  private building = new Set<number>();
  private jobs = new Map<number, Promise<void>>();
  private failedAt = new Map<number, number>();
  private queue: { tx: number; ty: number }[] = [];
  private busy = false;
  private disposed = false;
  private centerTx = NaN;
  private centerTy = NaN;
  private tileSize: number;
  private originTx: number;
  private originTy: number;
  private originX: number;
  private originZ: number;
  private lastChunk: Chunk | null = null;
  private tmpHit = makeGroundHit();
  private apHit = makeGroundHit();
  private staticBody: RAPIER.RigidBody;
  /** flying: detailed chunks around the focus are only streamed when this is on (low and slow) */
  private nearStreaming = true;
  /** behind the loading screen: build in big slices */
  private initialLoad = false;
  /** smoothed frame time, ms */
  private frameMs = 16;
  private night = false;
  /** chunks kept loaded wherever the focus is (the destination airport) */
  private pinned = new Set<number>();
  private pinnedTiles: { tx: number; ty: number }[] = [];
  /** flying: low-resolution elevation for the ground far below, where no chunk is loaded */
  private coarse: ElevationSource | null = null;
  private coarseAt = { x: NaN, z: NaN };
  /** tower rasters for the elevation fallback, per tile */
  private towers = new Map<string, Promise<Float32Array | null>>();

  constructor(o: WorldOptions) {
    this.frame = o.frame;
    this.scene = o.scene;
    this.rapier = o.rapier;
    this.physics = o.physics;
    this.settings = o.settings;
    this.leftHandTraffic = isLeftHandTraffic(o.frame.lat0, o.frame.lon0);
    this.elevation = new ElevationSource(o.frame, SOURCES.elevation.maxZoom);
    this.vector = new VectorTileSource(o.frame, CHUNK_ZOOM);
    // where the elevation is only a coarse surface model (roofs included), the map's towers tell it what is no ground
    if (this.elevation.zoom === CHUNK_ZOOM) this.elevation.builtUp = (tx, ty, n) => this.towersOf(tx, ty, n);
    this.terrain = new Terrain({
      frame: o.frame,
      elevation: this.elevation,
      renderer: o.renderer,
      imagery: o.settings.imagery,
      quality: o.settings.quality,
    });
    this.group.name = 'world';
    this.group.add(this.terrain.group);
    this.scene.add(this.group);
    this.staticBody = this.physics.createRigidBody(this.rapier.RigidBodyDesc.fixed());

    this.tileSize = o.frame.tileSize(CHUNK_ZOOM);
    const t0 = o.frame.tileAt(0, 0, CHUNK_ZOOM);
    this.originTx = t0.x;
    this.originTy = t0.y;
    const b = o.frame.tileBounds(CHUNK_ZOOM, t0.x, t0.y);
    this.originX = b.minX;
    this.originZ = b.minZ;
  }

  // ───────────── chunk lookup ─────────────

  private tileX(x: number): number {
    return this.originTx + Math.floor((x - this.originX) / this.tileSize);
  }
  private tileY(z: number): number {
    return this.originTy + Math.floor((z - this.originZ) / this.tileSize);
  }

  private chunkAt(x: number, z: number): Chunk | null {
    const tx = this.tileX(x);
    const ty = this.tileY(z);
    const last = this.lastChunk;
    if (last && last.tx === tx && last.ty === ty) return last;
    const c = this.chunks.get(ckey(tx, ty)) ?? null;
    if (c) this.lastChunk = c;
    return c;
  }

  // ───────────── flying ─────────────

  /**
   * Detailed chunks around the focus on / off. Off while flying high: only the far terrain (and pinned
   * chunks) are shown, nothing is built under the aircraft.
   */
  setNearStreaming(on: boolean): void {
    if (on === this.nearStreaming) return;
    this.nearStreaming = on;
    if (this.centerTx === this.centerTx) this.refreshQueue();
  }

  /** Keep the chunks under these points loaded wherever the player is (runways of the airport to land on). */
  setPinned(points: readonly { x: number; z: number }[]): void {
    this.pinned.clear();
    this.pinnedTiles = [];
    for (const p of points) {
      const tx = this.tileX(p.x);
      const ty = this.tileY(p.z);
      const k = ckey(tx, ty);
      if (this.pinned.has(k)) continue;
      this.pinned.add(k);
      this.pinnedTiles.push({ tx, ty });
    }
    if (this.centerTx === this.centerTx) {
      this.refreshQueue();
      this.unloadFar();
    }
  }

  /** Map data of the chunk at (x,z), if loaded. */
  vectorChunkAt(x: number, z: number): VectorChunk | null {
    const c = this.chunkAt(x, z);
    return c ? c.vc : null;
  }

  /** Night: runway lights on. */
  setNight(on: boolean): void {
    this.night = on;
    for (const c of this.chunks.values()) c.airport?.setNight?.(on);
  }

  /** Share of each cell of an n×n raster of a tile under towers (elevation.ts BuiltUpProvider); cached, a few are kept. */
  private towersOf(tx: number, ty: number, n: number): Promise<Float32Array | null> {
    const key = tx + '/' + ty + '/' + n;
    let p = this.towers.get(key);
    if (p) return p;
    p = this.vector.load(tx, ty).then((vc) => {
      // (a tile that failed to load is asked for again next time)
      if (!vc) this.towers.delete(key);
      return vc ? builtUpRaster(vc, n) : null;
    });
    this.towers.set(key, p);
    if (this.towers.size > 160) this.towers.delete(this.towers.keys().next().value!);
    return p;
  }

  /** Start streaming around (x,z) without waiting for anything to be built (arriving in the air). */
  beginAt(x: number, z: number): void {
    this.centerTx = this.tileX(x);
    this.centerTy = this.tileY(z);
    this.refreshQueue();
  }

  /** Flying: make sure low-resolution elevation is (being) loaded around (x,z). Cheap to call every frame. */
  ensureCoarse(x: number, z: number): void {
    const c = (this.coarse ??= new ElevationSource(this.frame, COARSE_ZOOM));
    if (Math.hypot(x - this.coarseAt.x, z - this.coarseAt.z) < 1500) return;
    this.coarseAt.x = x;
    this.coarseAt.z = z;
    void c.ensureArea(x - COARSE_REACH, z - COARSE_REACH, x + COARSE_REACH, z + COARSE_REACH);
    const t = this.frame.tileAt(x, z, COARSE_ZOOM);
    c.prune(t.x, t.y, 2);
  }

  /** Wait for the low-resolution elevation around (x,z). */
  async loadCoarse(x: number, z: number): Promise<void> {
    const c = (this.coarse ??= new ElevationSource(this.frame, COARSE_ZOOM));
    await c.ensureArea(x - 2000, z - 2000, x + 2000, z + 2000);
  }

  /** Ground height from the low-resolution elevation (NaN where it is not loaded). */
  coarseHeight(x: number, z: number): number {
    return this.coarse ? this.coarse.sampleRaw(x, z) : NaN;
  }

  /**
   * Ground for an aircraft: the real surface where a chunk is loaded, otherwise the low-resolution
   * terrain (so a mountain is solid before its chunk exists). False where nothing is known yet.
   */
  sampleForFlight(x: number, z: number, out: GroundHit, yHint?: number): boolean {
    if (this.chunkAt(x, z)) return this.sample(x, z, out, yHint);
    let h = this.elevation.sampleRaw(x, z);
    if (h !== h) h = this.coarseHeight(x, z);
    out.nx = 0;
    out.ny = 1;
    out.nz = 0;
    out.surface = Surface.Grass;
    out.onRoad = false;
    if (h !== h) {
      out.height = 0;
      return false;
    }
    out.height = h;
    return true;
  }

  /** Height of the ground put back over a covered tunnel at (x,z): NaN where there is none (or nothing is loaded). */
  lidHeightAt(x: number, z: number): number {
    const c = this.chunkAt(x, z);
    return c && c.roads.lidHeight ? c.roads.lidHeight(x, z) : NaN;
  }

  /** true if the chunk containing (x,z) is fully built */
  isLoaded(x: number, z: number): boolean {
    return this.chunkAt(x, z) !== null;
  }

  // ───────────── GroundSampler ─────────────

  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean {
    const c = this.chunkAt(x, z);
    if (!c) {
      const h = this.elevation.sampleRaw(x, z);
      out.height = h === h ? h : 0;
      out.nx = 0;
      out.ny = 1;
      out.nz = 0;
      out.surface = Surface.Grass;
      out.onRoad = false;
      return false;
    }
    if (c.roads.sample(x, z, out, yHint)) {
      // a road that crosses a runway or an apron at its level: the pavement is the surface (no step for
      // aircraft). A road leaving that level (a ramp down to a service tunnel, up to a deck) takes over
      // gradually — pavement up to 0.15 m apart, the road from 0.6 m — instead of in one step.
      const ap = c.airport;
      if (ap && ap.sample(x, z, this.apHit)) {
        const h = this.apHit;
        const d = Math.abs(h.height - out.height);
        if (d < 0.6) {
          let t = d <= 0.15 ? 0 : (d - 0.15) / 0.45;
          t = t * t * (3 - 2 * t);
          out.height = h.height + (out.height - h.height) * t;
          if (t < 0.5) {
            out.nx = h.nx;
            out.ny = h.ny;
            out.nz = h.nz;
            out.surface = h.surface;
            out.onRoad = h.onRoad;
          }
        }
      }
      return true;
    }
    if (c.airport && c.airport.sample(x, z, out, yHint)) return true;
    c.terrain.sample(x, z, out);
    out.onRoad = false;
    out.surface = c.water.levelAt(x, z) > out.height ? Surface.Water : c.surfaces.at(x, z);
    return true;
  }

  heightAt(x: number, z: number): number {
    this.sample(x, z, this.tmpHit);
    return this.tmpHit.height;
  }

  /** True where the map's land use marks a built-up area (false where nothing is loaded). */
  isBuiltUp(x: number, z: number): boolean {
    const c = this.chunkAt(x, z);
    return c ? c.surfaces.builtUp(x, z) : false;
  }

  /** Water surface height at (x,z) or -Infinity. */
  waterLevelAt(x: number, z: number): number {
    const c = this.chunkAt(x, z);
    return c ? c.water.levelAt(x, z) : -Infinity;
  }

  // ───────────── queries ─────────────

  /** Nearest drivable road point over the loaded chunks around (x,z). */
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly = false): RoadSpawn | null {
    let best: RoadSpawn | null = null;
    const tx = this.tileX(x);
    const ty = this.tileY(z);
    const r = Math.max(1, Math.ceil(maxDist / this.tileSize));
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const c = this.chunks.get(ckey(tx + dx, ty + dy));
        if (!c) continue;
        // skip chunks that cannot contain anything closer than the current best
        const b = c.vc.bounds;
        const ddx = Math.max(b.minX - x, 0, x - b.maxX);
        const ddz = Math.max(b.minZ - z, 0, z - b.maxZ);
        const lim = best ? best.dist : maxDist;
        if (ddx * ddx + ddz * ddz > lim * lim) continue;
        const s = c.roads.nearestRoad(x, z, lim, streetsOnly);
        if (s && (!best || s.dist < best.dist)) best = s;
      }
    return best;
  }

  /** Name of the nearest town/village/suburb label among the loaded chunks. */
  placeNameAt(x: number, z: number): string {
    let best: PlaceFeature | null = null;
    let bestScore = Infinity;
    for (const c of this.chunks.values()) {
      for (const p of c.vc.places) {
        if (!p.name) continue;
        const d = Math.hypot(p.x - x, p.z - z);
        // bigger places (lower rank) are allowed to be farther away
        const score = d * (p.cls === 'city' || p.cls === 'town' ? 0.35 : p.cls === 'village' ? 0.6 : 1);
        if (score < bestScore) {
          bestScore = score;
          best = p;
        }
      }
    }
    return best ? best.name : '';
  }

  attribution(): string {
    return [this.terrain.attribution(), SOURCES.vector.attribution, SOURCES.elevation.attribution]
      .filter(Boolean)
      .join(' · ');
  }

  get loadedChunkCount(): number {
    return this.chunks.size;
  }

  // ───────────── streaming ─────────────

  /**
   * Load everything needed to start driving at (x,z): the chunk under the
   * player first (resolves `ready` as soon as that one exists), neighbours
   * keep streaming in afterwards.
   */
  async loadInitial(x: number, z: number, onProgress: (f: number, label: string) => void): Promise<void> {
    this.initialLoad = true;
    try {
      await this.loadInitialNow(x, z, onProgress);
    } finally {
      this.initialLoad = false;
    }
  }

  private async loadInitialNow(x: number, z: number, onProgress: (f: number, label: string) => void): Promise<void> {
    const tx = this.tileX(x);
    const ty = this.tileY(z);
    this.centerTx = tx;
    this.centerTy = ty;
    onProgress(0.05, 'Downloading elevation and map data…');
    // warm the caches for the whole neighbourhood in parallel
    const b = this.frame.tileBounds(CHUNK_ZOOM, tx, ty);
    const m = this.tileSize * 0.9;
    const warm = this.elevation.ensureArea(b.minX - m, b.minZ - m, b.maxX + m, b.maxZ + m);
    for (let dy = -LOAD_RADIUS; dy <= LOAD_RADIUS; dy++)
      for (let dx = -LOAD_RADIUS; dx <= LOAD_RADIUS; dx++) void this.vector.load(tx + dx, ty + dy);
    await warm;
    onProgress(0.35, 'Building roads and terrain…');
    await this.buildChunk(tx, ty);
    if (!this.chunks.has(ckey(tx, ty)))
      throw new Error(
        this.elevation.hasTile(tx, ty) ? 'Could not load map data for this location.' : 'Could not load elevation data for this location.',
      );
    onProgress(0.7, 'Building surroundings…');
    // the quadrant the player is closest to, so nearby streets exist right away
    const sx = x - b.minX > this.tileSize / 2 ? 1 : -1;
    const sz = z - b.minZ > this.tileSize / 2 ? 1 : -1;
    const near: [number, number][] = [
      [sx, 0],
      [0, sz],
      [sx, sz],
    ];
    let done = 0;
    for (const [dx, dy] of near) {
      await this.buildChunk(tx + dx, ty + dy);
      onProgress(0.7 + (++done / near.length) * 0.3, 'Building surroundings…');
    }
    this.refreshQueue();
  }

  /** Per frame. Schedules chunk loads/unloads around the focus and updates terrain LOD/imagery. */
  update(focus: THREE.Vector3, dt: number): void {
    const tx = this.tileX(focus.x);
    const ty = this.tileY(focus.z);
    if (tx !== this.centerTx || ty !== this.centerTy) {
      this.centerTx = tx;
      this.centerTy = ty;
      this.refreshQueue();
      this.unloadFar();
    }
    if (!this.busy && this.queue.length) void this.pump();
    if (dt > 0) this.frameMs += (Math.min(dt, 0.25) * 1000 - this.frameMs) * 0.1;
    this.terrain.update(focus, dt);
  }

  private refreshQueue(): void {
    const q: { tx: number; ty: number; d: number }[] = [];
    const now = performance.now();
    const want = (tx: number, ty: number, d: number) => {
      const k = ckey(tx, ty);
      if (this.chunks.has(k) || this.building.has(k)) return;
      const failed = this.failedAt.get(k);
      if (failed !== undefined && now - failed < 15000) return;
      q.push({ tx, ty, d });
    };
    if (this.nearStreaming)
      for (let dy = -LOAD_RADIUS; dy <= LOAD_RADIUS; dy++)
        for (let dx = -LOAD_RADIUS; dx <= LOAD_RADIUS; dx++) want(this.centerTx + dx, this.centerTy + dy, Math.abs(dx) + Math.abs(dy));
    // pinned chunks: after the ones under the player, nearest first
    for (const p of this.pinnedTiles) {
      if (this.nearStreaming && Math.abs(p.tx - this.centerTx) <= LOAD_RADIUS && Math.abs(p.ty - this.centerTy) <= LOAD_RADIUS) continue;
      want(p.tx, p.ty, 3 + Math.abs(p.tx - this.centerTx) + Math.abs(p.ty - this.centerTy));
    }
    q.sort((a, b) => a.d - b.d);
    this.queue = q;
  }

  private async pump(): Promise<void> {
    this.busy = true;
    try {
      while (this.queue.length && !this.disposed) {
        const next = this.queue.shift()!;
        const near = Math.abs(next.tx - this.centerTx) <= LOAD_RADIUS && Math.abs(next.ty - this.centerTy) <= LOAD_RADIUS;
        if (!(near && this.nearStreaming) && !this.pinned.has(ckey(next.tx, next.ty))) continue;
        await this.buildChunk(next.tx, next.ty);
      }
    } finally {
      this.busy = false;
    }
  }

  private unloadFar(): void {
    for (const c of [...this.chunks.values()]) {
      if (this.pinned.has(c.key)) continue;
      if (Math.abs(c.tx - this.centerTx) > KEEP_RADIUS || Math.abs(c.ty - this.centerTy) > KEEP_RADIUS) {
        this.disposeChunk(c);
      }
    }
    // a chunk being built far from the player (pinned) still needs its tiles
    if (this.building.size) return;
    this.elevation.prune(this.centerTx, this.centerTy, KEEP_RADIUS + 1);
    this.vector.prune(this.centerTx, this.centerTy, KEEP_RADIUS + 1);
  }

  /** Build a chunk; a second request for a chunk that is being built waits for the same build. */
  private buildChunk(tx: number, ty: number): Promise<void> {
    const key = ckey(tx, ty);
    if (this.chunks.has(key)) return Promise.resolve();
    let job = this.jobs.get(key);
    if (!job) {
      job = this.buildChunkNow(tx, ty, key).finally(() => this.jobs.delete(key));
      this.jobs.set(key, job);
    }
    return job;
  }

  private async buildChunkNow(tx: number, ty: number, key: number): Promise<void> {
    this.building.add(key);
    try {
      const b = this.frame.tileBounds(CHUNK_ZOOM, tx, ty);
      const m = this.tileSize * 0.9;
      // The 8 neighbouring vector tiles are needed too: bridges, tunnels and junctions near the border
      // must come out the same in both chunks, which takes more context than the tile's own small buffer.
      const around: Promise<VectorChunk | null>[] = [];
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) if (dx || dy) around.push(this.vector.load(tx + dx, ty + dy));
      const [, vc, neighbours] = await Promise.all([
        this.elevation.ensureArea(b.minX - m, b.minZ - m, b.maxX + m, b.maxZ + m),
        this.vector.load(tx, ty),
        Promise.all(around),
      ]);
      if (this.disposed) return;
      if (!vc || !this.elevation.hasTile(tx, ty)) {
        this.failedAt.set(key, performance.now());
        return;
      }
      const quality = this.settings.quality;
      const cell = this.tileSize / TERRAIN_RES[quality];

      // built in slices of a few milliseconds so driving stays smooth while a chunk streams in
      // (bigger slices behind the loading screen, where only the total time matters)
      const nbs = neighbours.filter((n): n is VectorChunk => n !== null);
      // long bridges / tunnels: their far ends, followed through further tiles (cached per session)
      const chainHints = await traceChainHints(vc, nbs, this.elevation, (x, y) => this.vector.load(x, y)).catch((err) => {
        console.warn('[roads] chain trace', err);
        return undefined;
      });
      if (this.disposed) return;
      // airport pavement first: roads on an apron or across a taxiway lie on it
      const airport = buildAirportChunk(vc, this.elevation, this.frame, { terrainCellSize: cell, quality });
      airport?.setNight?.(this.night);
      const roads = await buildRoadChunkAsync(vc, this.elevation, {
        terrainCellSize: cell,
        quality,
        leftHandTraffic: this.leftHandTraffic,
        neighbours: nbs,
        chainHints,
        ground: airport ? (x, z, h) => airport.roadGround(x, z, h) : undefined,
        // one slice per frame: about half a frame of work, so a slow device does not take forever
        budgetMs: this.initialLoad ? 150 : Math.max(8, Math.min(80, this.frameMs * 0.5)),
      });
      if (this.disposed) {
        roads.dispose();
        airport?.dispose();
        return;
      }
      await nextFrame();
      const water = buildWater(vc, this.elevation, { quality });
      await nextFrame();
      const terrain = await this.terrain.addChunk(
        tx,
        ty,
        airport
          ? (x, z, h) => roads.deform(x, z, airport.deform(x, z, water.deform(x, z, h)))
          : (x, z, h) => roads.deform(x, z, water.deform(x, z, h)),
      );
      if (this.disposed) {
        roads.dispose();
        water.dispose();
        airport?.dispose();
        return;
      }
      // Covered tunnels: the terrain is cut open along a tunnel; the roads module supplies the piece of
      // ground that goes back on top, and the terrain draws it with its own surface so the hill looks intact.
      if (roads.tunnelLids) this.terrain.addOverlay?.(tx, ty, roads.tunnelLids);

      const group = new THREE.Group();
      group.name = `chunk ${tx}/${ty}`;
      group.add(roads.group, water.group);
      if (airport) group.add(airport.group);
      this.group.add(group);

      const surfaces = new SurfaceMask(vc);
      const chunk: Chunk = { tx, ty, key, vc, roads, water, airport, terrain, surfaces, scenery: null, collider: null, group };
      // Roads + terrain are enough to drive on: publish the chunk now, decorate it afterwards.
      this.chunks.set(key, chunk);
      this.lastChunk = null;
      this.graph.addChunk(tx, ty, roads);
      await nextFrame();

      const hit = makeGroundHit();
      const ground: GroundSampler = {
        sample: (x, z, out, yHint) => this.sample(x, z, out, yHint),
        heightAt: (x, z) => {
          // scenery placement wants the terrain, not bridge decks
          const c = this.chunkAt(x, z);
          if (!c) {
            const h = this.elevation.sampleRaw(x, z);
            return h === h ? h : 0;
          }
          // over a covered tunnel the ground is the lid, not the floor of the cut underneath
          const lid = c.roads.lidHeight ? c.roads.lidHeight(x, z) : NaN;
          return lid === lid ? lid : c.terrain.heightAt(x, z);
        },
      };
      // a road surface well above the terrain: a bridge deck
      const deckAt = (x: number, z: number): number => {
        if (!roads.sample(x, z, hit) || !hit.onRoad) return NaN;
        const d = hit.height;
        return d - terrain.heightAt(x, z) > 2.5 ? d : NaN;
      };
      const isBlocked = (x: number, z: number, r: number): boolean => {
        if (water.isWater(x, z)) return true;
        if (roads.sample(x, z, hit)) return true;
        if (r <= 0) return false;
        return (
          roads.sample(x + r, z, hit) ||
          roads.sample(x - r, z, hit) ||
          roads.sample(x, z + r, hit) ||
          roads.sample(x, z - r, hit)
        );
      };
      const scenery = await buildScenery(vc, ground, { quality, isBlocked, deckAt });
      if (this.disposed || !this.chunks.has(key)) {
        scenery.dispose();
        return;
      }
      chunk.scenery = scenery;
      group.add(scenery.group);
      await nextFrame();
      // buildings + tree trunks + whatever the roads want solid (bridge parapets, tunnel walls)
      chunk.collider = this.buildCollider(
        roads.barriers ? scenery.prisms.concat(roads.barriers) : scenery.prisms,
        scenery.cylinders,
      );
    } catch (err) {
      console.error(`[world] chunk ${tx}/${ty} failed`, err);
      this.failedAt.set(key, performance.now());
    } finally {
      this.building.delete(key);
    }
  }

  /** One static trimesh per chunk: building walls + tree trunks (as hexagonal prisms). */
  private buildCollider(prisms: PrismCollider[], cylinders: CylinderCollider[]): RAPIER.Collider | null {
    let nv = 0;
    let ni = 0;
    for (const p of prisms) {
      const n = p.ring.length / 2;
      nv += n * 2;
      ni += n * 6;
    }
    const SIDES = 6;
    nv += cylinders.length * SIDES * 2;
    ni += cylinders.length * SIDES * 6;
    if (!nv) return null;
    const verts = new Float32Array(nv * 3);
    const idx = new Uint32Array(ni);
    let v = 0;
    let i = 0;
    const wall = (base: number, n: number) => {
      for (let k = 0; k < n; k++) {
        const a = base + k * 2;
        const b = base + ((k + 1) % n) * 2;
        idx[i++] = a;
        idx[i++] = b;
        idx[i++] = a + 1;
        idx[i++] = b;
        idx[i++] = b + 1;
        idx[i++] = a + 1;
      }
    };
    for (const p of prisms) {
      const n = p.ring.length / 2;
      const base = v / 3;
      for (let k = 0; k < n; k++) {
        const x = p.ring[k * 2];
        const z = p.ring[k * 2 + 1];
        verts[v++] = x;
        verts[v++] = p.y0;
        verts[v++] = z;
        verts[v++] = x;
        verts[v++] = p.y1;
        verts[v++] = z;
      }
      wall(base, n);
    }
    for (const c of cylinders) {
      const base = v / 3;
      for (let k = 0; k < SIDES; k++) {
        const a = (k / SIDES) * Math.PI * 2;
        const x = c.x + Math.cos(a) * c.radius;
        const z = c.z + Math.sin(a) * c.radius;
        verts[v++] = x;
        verts[v++] = c.y - 0.5;
        verts[v++] = z;
        verts[v++] = x;
        verts[v++] = c.y + c.height;
        verts[v++] = z;
      }
      wall(base, SIDES);
    }
    const desc = this.rapier.ColliderDesc.trimesh(verts, idx).setFriction(0.4).setRestitution(0.05);
    return this.physics.createCollider(desc, this.staticBody);
  }

  private disposeChunk(c: Chunk): void {
    this.chunks.delete(c.key);
    if (this.lastChunk === c) this.lastChunk = null;
    this.graph.removeChunk(c.tx, c.ty);
    this.group.remove(c.group);
    c.roads.dispose();
    c.water.dispose();
    c.airport?.dispose();
    c.scenery?.dispose();
    if (c.collider) this.physics.removeCollider(c.collider, false);
    this.terrain.removeChunk(c.tx, c.ty);
  }

  dispose(): void {
    this.disposed = true;
    for (const c of [...this.chunks.values()]) this.disposeChunk(c);
    this.queue.length = 0;
    this.terrain.dispose();
    this.scene.remove(this.group);
    this.physics.removeRigidBody(this.staticBody);
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function' && document.visibilityState === 'visible') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}
