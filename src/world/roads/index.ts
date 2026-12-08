/**
 * ROADS module: road / path / rail ribbons built from OSM (OpenMapTiles
 * `transportation`) for one chunk, plus the queries the rest of the game
 * needs (ground sampling for physics, terrain deformation, spawn points).
 *
 * Pipeline (see network.ts / mesh.ts / spatial.ts):
 *   HeightField (Gaussian-smoothed DEM on the global DEM lattice)
 *   → RoadNet (graph, merge, corner rounding, resampling, heights, bridge /
 *     tunnel / pier chains, junction blends)
 *   → fillets → RoadQueries (spatial grids) → meshes.
 */
import type * as THREE from 'three';
import { makeGroundHit, type GroundHit, type PrismCollider, type Quality, type RoadClass, type RoadFeature, type VectorChunk } from '../../core/types';
import type { ElevationSource } from '../../data/elevation';
import type { EdgeInput } from '../graph';
import { buildGraphEdges } from './graphExport';
import { HeightField, ROAD_SIGMA_PX } from './heightField';
import { buildFillets, buildMeshesSteps } from './mesh';
import { drain, runSliced, type SliceStats, type Work } from './slice';
import type { RoadLod } from './lod';
import { RoadNet } from './network';
import { ROAD_CONTEXT, stitchRoads, type StitchedRoad } from './stitch';
import { corridorWidth } from './corridor';
import type { ChainHints } from './chainTrace';
import { RoadQueries } from './spatial';

export { disposeRoadMaterials } from './material';
export { newSliceStats, type SliceStats } from './slice';
export { traceChainHints, type ChainHints } from './chainTrace';

export interface RoadSpawn {
  x: number;
  y: number;
  z: number;
  /** compass heading in radians of the direction of travel: 0 = north (-Z), +π/2 = east (+X); forward vector = (sin h, 0, -cos h) */
  heading: number;
  cls: RoadClass;
  name: string;
  /** horizontal distance from the query point */
  dist: number;
}

export interface RoadChunk {
  readonly group: THREE.Group;
  /** If (x,z) lies on a road ribbon: fill `out` (height, unit normal, surface, onRoad = true) and return true. With stacked ribbons (bridge over road) pick the highest one whose height ≤ yHint + 1.5; without yHint the topmost. */
  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean;
  /** Terrain deformation: final terrain height for a terrain vertex at (x,z) whose raw DEM height is rawH. */
  deform(x: number, z: number, rawH: number): number;
  /** Nearest point on a car-drivable road within maxDist, in the correct (right-hand) lane, heading along the direction of travel. */
  /** `streetsOnly` skips driveways, parking aisles and tracks (used to pick a sensible spawn point). */
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  /**
   * Ground to put back on top of covered tunnels (world-space triangles on the terrain lattice, at the height
   * the terrain would have without the tunnel cut); drawn by the terrain module. Optional until implemented.
   */
  readonly tunnelLids?: THREE.BufferGeometry | null;
  /** Height of the ground put back over a covered tunnel at (x,z); NaN where there is none. */
  lidHeight?(x: number, z: number): number;
  /**
   * Solid obstacles along the roads for the physics world: bridge parapets / railings, tunnel walls, portal
   * faces — as thin extruded prisms (outline ring + bottom/top height). Optional until implemented.
   */
  readonly barriers?: import('../../core/types').PrismCollider[];
  /** Centrelines of this chunk for the routable world graph (see world/graph.ts). Optional until implemented. */
  graphEdges?(): import('../graph').EdgeInput[];
  /**
   * Distance LOD of the meshes. Nothing to call per frame: each road mesh picks full detail for the
   * parts of the chunk within ~230 m of the camera (170 m at 'low') and the decimated version beyond,
   * in its own onBeforeRender. `setLod(0 | 1)` forces one level for the whole chunk, `setLod(null)`
   * returns to distance-based selection. Optional.
   */
  setLod?(level: 0 | 1 | null): void;
  dispose(): void;
}

/** Build diagnostics (also handy for the dev harness). */
export interface RoadBuildStats {
  ms: number;
  msHeightField: number;
  msNetwork: number;
  msIndex: number;
  msMesh: number;
  features: number;
  edges: number;
  segments: number;
  vertices: number;
  /** triangles at full detail (LOD0) / all-distant (LOD1), and per category [LOD0, LOD1] */
  triangles: number;
  trianglesLod1: number;
  cats: Record<string, [number, number]>;
  /** shoulder (verge strip) triangles, guard-rail runs, barrier prisms, ms in the shoulder pass (part of msMesh) */
  shoulderTris: number;
  railRuns: number;
  barriers: number;
  msShoulders: number;
}

const SIGMA_PX = ROAD_SIGMA_PX;
/** Height-field margin around the chunk (covers the tile buffer + junction / deform reach). */
const HF_MARGIN = 75;
/** how far beyond the tile the neighbours' roads are taken into account */
const CONTEXT = ROAD_CONTEXT;

class RoadChunkImpl implements RoadChunk {
  readonly group: THREE.Group;
  readonly stats: RoadBuildStats;
  /** internals, exposed for diagnostics only */
  readonly net: RoadNet;
  readonly queries: RoadQueries;
  private readonly classOf: RoadClass[];
  /** set by buildRoadChunk: spawn points use the left lane */
  leftHandTraffic = false;
  private graphCache: EdgeInput[] | null = null;
  /** ms spent in the last graphEdges() build (diagnostics) */
  graphMs = 0;
  /** bridge parapets / railings, guard rails, tunnel walls + portals (see mesh.ts) */
  barriers: PrismCollider[] = [];

  constructor(group: THREE.Group, net: RoadNet, q: RoadQueries, stats: RoadBuildStats, classOf: RoadClass[], readonly lod: RoadLod) {
    this.group = group;
    this.net = net;
    this.queries = q;
    this.stats = stats;
    this.classOf = classOf;
  }

  /** Ground over covered tunnels, on the terrain lattice (see RoadChunk.tunnelLids). */
  get tunnelLids(): THREE.BufferGeometry | null {
    this.queries.ensureLattice();
    return this.queries.lid;
  }

  lidHeight(x: number, z: number): number {
    return this.queries.lidHeight(x, z);
  }

  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean {
    return this.queries.sample(x, z, out, yHint);
  }

  deform(x: number, z: number, rawH: number): number {
    return this.queries.deform(x, z, rawH);
  }

  nearestRoad(x: number, z: number, maxDist: number, streetsOnly = false): RoadSpawn | null {
    const r = this.queries.nearestRoad(x, z, maxDist, streetsOnly);
    if (!r) return null;
    const net = this.net;
    const k = r.k;
    const e = net.edges[net.sEdge[k]];
    const fx = net.sdx[k], fz = net.sdz[k];
    const cx = net.sx0[k] + (net.sx1[k] - net.sx0[k]) * r.t;
    const cz = net.sz0[k] + (net.sz1[k] - net.sz0[k]) * r.t;
    // right of travel direction: (-fz, fx)
    const hw = e.style.hw;
    const off = e.oneway ? (hw > 3.6 ? hw - 1.8 : 0) : Math.min(hw / 2, 1.9);
    // Left-hand traffic: on a two-way road the lane right of the point order is the correct lane
    // when travelling against the point order; on a one-way road keep the direction, mirror the lane.
    const lht = this.leftHandTraffic;
    const side = lht && e.oneway ? -1 : 1;
    const sx = cx - fz * off * side, sz = cz + fx * off * side;
    const flip = lht && !e.oneway;
    return {
      x: sx,
      y: this.surfaceY(k, sx, sz),
      z: sz,
      heading: flip ? Math.atan2(-fx, fz) : Math.atan2(fx, -fz),
      cls: this.classOf[e.id],
      name: e.name,
      dist: r.d,
    };
  }

  private readonly hit = makeGroundHit();
  /** The surface sample() returns at (x,z) for the ribbon of segment k (stacked surfaces resolved by its own height). */
  private surfaceY(k: number, x: number, z: number): number {
    const h = this.net.heightOnSeg(k, x, z);
    return this.queries.sample(x, z, this.hit, h + 0.5) ? this.hit.height : h;
  }

  graphEdges(): EdgeInput[] {
    if (!this.graphCache) {
      const t0 = performance.now();
      this.graphCache = buildGraphEdges(this.net);
      this.graphMs = performance.now() - t0;
    }
    return this.graphCache;
  }

  setLod(level: 0 | 1 | null): void {
    this.lod.setForced(level);
    // (meshes recompose on their next draw; also now, for code that reads the geometry)
    this.group.traverse((o) => (o.userData.lodCompose as (() => void) | undefined)?.());
  }

  dispose(): void {
    this.queries.lid?.dispose();
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) m.geometry.dispose(); // materials are shared across chunks
    });
    this.group.removeFromParent();
  }
}

export interface RoadBuildOpts {
  terrainCellSize: number;
  quality: Quality;
  leftHandTraffic?: boolean;
  /** the (up to 8) neighbouring tiles' data, for context beyond the tile's own ~26 m buffer */
  neighbours?: VectorChunk[];
  /**
   * Far ends of the bridges / tunnels of this chunk's context (chainTrace.ts, traceChainHints): anchor
   * heights, clearance pins and graph distances from every point where a chain leaves the context, so
   * every chunk a long structure passes through computes the same profile.
   */
  chainHints?: ChainHints;
  /**
   * Ground a road sees instead of the plain DEM: (x, z, smoothed DEM height) → ground height. Used for
   * man-made ground the roads lie on (airport pavement, see AirportChunk.roadGround); a pure function
   * of position, identity where there is nothing.
   */
  ground?: (x: number, z: number, h: number) => number;
}

/** Build the roads of one chunk synchronously (tests, harnesses). Same result as buildRoadChunkAsync. */
export function buildRoadChunk(vc: VectorChunk, elevation: ElevationSource, opts: RoadBuildOpts): RoadChunk {
  return drain(buildSteps(vc, elevation, opts));
}

/**
 * Build the roads of one chunk time-sliced: about `budgetMs` (default 8) of work per slice, then a
 * frame is awaited (requestAnimationFrame while the document is visible, else setTimeout(0); outside
 * a browser a resolved promise). Bit-identical to buildRoadChunk (the same generator, drained there).
 * `stats` (optional) receives the slice statistics (longest slice etc.).
 */
export function buildRoadChunkAsync(
  vc: VectorChunk,
  elevation: ElevationSource,
  opts: RoadBuildOpts & { budgetMs?: number; stats?: SliceStats },
): Promise<RoadChunk> {
  return runSliced(buildSteps(vc, elevation, opts), opts.budgetMs ?? 8, opts.stats);
}

function* buildSteps(vc: VectorChunk, elevation: ElevationSource, opts: RoadBuildOpts): Work<RoadChunk> {
  const t0 = performance.now();
  const b = vc.bounds;
  // neighbour context: roads within CONTEXT of the border come from the tile they lie in, so both
  // chunks at a shared border compute heights from the same input there
  const nb = opts.neighbours?.length ? opts.neighbours : null;
  const ctx = nb ? CONTEXT : 0;
  const stitched = nb ? stitchRoads(vc, nb, CONTEXT) : undefined;
  yield 'stitch';
  const roadWidth = yield* streetWidths(vc, nb, stitched);
  const hm = HF_MARGIN + ctx;
  const hf = new HeightField(elevation, b.minX - hm, b.minZ - hm, b.maxX + hm, b.maxZ + hm, SIGMA_PX);
  hf.conform = opts.ground ?? null;
  yield 'heightField';
  const t1 = performance.now();
  const nopts = roadWidth ? { ...opts, roadWidth } : opts;
  const net = new RoadNet(vc, elevation, hf, nopts, stitched, ctx, true);
  yield* net.build(vc, nopts, stitched);
  yield 'network';
  const fil = buildFillets(net);
  yield 'fillets';
  const t2 = performance.now();
  const cell = opts.terrainCellSize;
  const q = new RoadQueries(net, fil.tris, { cell }, true);
  yield 'queries';
  yield* q.packSteps();
  const t3 = performance.now();
  const { group, stats, barriers, lod } = yield* buildMeshesSteps(net, q, fil, { quality: opts.quality, cell });
  const t4 = performance.now();
  // class per edge (for RoadSpawn)
  const classOf: RoadClass[] = net.edges.map((e) => edgeClass(e.style.key));
  const st: RoadBuildStats = {
    ms: t4 - t0,
    msHeightField: t1 - t0,
    msNetwork: t2 - t1,
    msIndex: t3 - t2,
    msMesh: t4 - t3,
    features: vc.roads.length,
    edges: net.edges.length,
    segments: net.nSeg,
    vertices: stats.vertices,
    triangles: stats.triangles,
    trianglesLod1: stats.trianglesLod1,
    cats: stats.cats,
    shoulderTris: stats.shoulderTris,
    railRuns: stats.railRuns,
    barriers: barriers.length,
    msShoulders: stats.msShoulders,
  };
  const rc = new RoadChunkImpl(group, net, q, st, classOf, lod);
  rc.leftHandTraffic = opts.leftHandTraffic === true;
  rc.barriers = barriers;
  return rc;
}

/**
 * Street widths from the building corridor (corridor.ts) for the features this chunk builds: each
 * stitched piece is measured as the feature of the tile it comes from (the tile whose bounds hold its
 * first segment, in stitch.ts's tile order), with that tile's data only, so every chunk agrees.
 * (diagnostics: globalThis.__roadsSkip containing 'width' keeps the class widths)
 */
function* streetWidths(vc: VectorChunk, nb: VectorChunk[] | null, stitched: StitchedRoad[] | undefined): Work<((f: RoadFeature) => number) | null> {
  const skip = (globalThis as { __roadsSkip?: string }).__roadsSkip ?? '';
  if (skip.includes('width')) return null;
  const tiles = [vc, ...(nb ?? []).filter((n) => n !== vc)];
  const order = tiles.slice().sort((a, b) => a.bounds.minZ - b.bounds.minZ || a.bounds.minX - b.bounds.minX);
  const source = (f: RoadFeature): [VectorChunk, RoadFeature] | null => {
    if (!stitched) return [vc, f];
    const p = f.points;
    if (p.length < 4) return null;
    const mx = (p[0] + p[2]) / 2, mz = (p[1] + p[3]) / 2;
    for (const t of order) {
      const b = t.bounds;
      if (mx >= b.minX && mx <= b.maxX && mz >= b.minZ && mz <= b.maxZ) {
        const g = t.roads[f.id];
        return g && g.id === f.id && g.cls === f.cls && g.subclass === f.subclass ? [t, g] : null;
      }
    }
    return null;
  };
  const w = new Map<RoadFeature, number>();
  let k = 0;
  for (const f of stitched ?? vc.roads) {
    const s = source(f);
    const v = s ? corridorWidth(s[0], s[1]) : 0;
    if (v > 0) w.set(f, v);
    if (++k % 64 === 0) yield 'widths';
  }
  yield 'widths';
  // (RoadNet may pass a copy of the feature, e.g. a roundabout ring made one-way: look it up by source)
  return (f: RoadFeature) => {
    const v = w.get(f);
    if (v !== undefined) return v;
    const s = source(f);
    return s ? corridorWidth(s[0], s[1]) : 0;
  };
}

function edgeClass(styleKey: string): RoadClass {
  const c = styleKey.split(':')[0];
  return c as RoadClass;
}
