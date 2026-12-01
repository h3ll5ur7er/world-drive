/**
 * Near terrain chunk: one CHUNK_ZOOM tile as an N×N regular grid with exact
 * height queries, plus its draped imagery texture (progressively upgraded).
 */
import * as THREE from 'three';
import { CHUNK_ZOOM, type Bounds2, type GeoFrame } from '../../core/geo';
import { Surface, type GroundHit } from '../../core/types';
import type { ElevationSource } from '../../data/elevation';
import { buildGridGeometry, disposeGridGeometry, innerLineBase } from './grid';
import { TIER, TILE_PX, type ImageryService, type QueuedJob, type TileQueue } from './imagery';
import { StorageTexture, type Uploader } from './texture';

/**
 * Conservative per-vertex sink for the stride-2 / stride-4 index buffers: for every coarse triangle that covers
 * a vertex changed by `deform` (road beds, water, tunnel cuts — where thin road/water/lid meshes lie just above
 * the terrain) the
 * largest amount by which it rises above the full-resolution surface (checked at all full-res vertices it
 * covers, which is exact for piecewise-linear surfaces sharing the a→d diagonal), applied to its vertices.
 * Result: normalized uint16 pairs (stride 2, stride 4) in mm, incl. skirt vertices (copied from the edge).
 */
function computeLodSink(H: Float32Array, deformed: Uint8Array, N: number): Uint16Array {
  const V = N + 1, nGrid = V * V;
  const out = new Uint16Array((nGrid + 4 * V) * 2);
  const sink = new Float32Array(nGrid);
  for (let si = 0; si < 2; si++) {
    const s = si === 0 ? 2 : 4;
    const M = N / s;
    sink.fill(0);
    for (let J = 0; J < M; J++)
      for (let I = 0; I < M; I++) {
        const a = J * s * V + I * s, b = a + s, c = a + s * V, d = c + s;
        const ha = H[a], hb = H[b], hc = H[c], hd = H[d];
        let m0 = 0, m1 = 0, d0 = 0, d1 = 0;
        for (let j = 0; j <= s; j++)
          for (let i = 0; i <= s; i++) {
            const fu = i / s, fv = j / s;
            const hf = H[a + j * V + i], df = deformed[a + j * V + i];
            if (fu >= fv) {
              const e = ha + (hb - ha) * fu + (hd - hb) * fv - hf;
              if (e > m0) m0 = e;
              d0 |= df;
            }
            if (fu <= fv) {
              const e = ha + (hc - ha) * fv + (hd - hc) * fu - hf;
              if (e > m1) m1 = e;
              d1 |= df;
            }
          }
        // natural terrain: no sink (nothing thin lies on it; objects on it are tall). Deformed: never rise above.
        if (!d0) m0 = 0;
        if (!d1) m1 = 0;
        const m = m0 > m1 ? m0 : m1;
        if (m > sink[a]) sink[a] = m;
        if (m > sink[d]) sink[d] = m;
        if (m0 > sink[b]) sink[b] = m0;
        if (m1 > sink[c]) sink[c] = m1;
      }
    for (let v = 0; v < nGrid; v++) out[v * 2 + si] = Math.min(65535, Math.ceil(sink[v] * 1000));
    for (let e = 0; e < 4; e++)
      for (let k = 0; k <= N; k++) {
        const i = e === 0 || e === 1 ? k : e === 2 ? 0 : N;
        const j = e === 2 || e === 3 ? k : e === 0 ? 0 : N;
        out[(nGrid + e * V + k) * 2 + si] = out[(j * V + i) * 2 + si];
      }
  }
  return out;
}

/**
 * Skirt depth along one grid line (vertex ids `vid(0..N)`). Where blocks of the same stride meet, edges match
 * exactly; at a stride change the coarse edge deviates from the fine one by its interpolation error plus its
 * LOD sink, so skirts reach just that deep (+0.5 m). Short skirts matter: a skirt facing the camera is
 * rasterised (log depth = no early-Z) even though it is hidden.
 */
function skirtAlong(H: Float32Array, lodSink: Uint16Array, N: number, vid: (q: number) => number, out: Float32Array, o: number): void {
  for (let k = 0; k <= N; k++) out[o + k] = 0.5;
  for (let si = 0; si < 2; si++) {
    const s = si === 0 ? 2 : 4;
    for (let K = 0; K < N / s; K++) {
      const a = vid(K * s), b = vid((K + 1) * s);
      let m = 0;
      for (let q = 1; q < s; q++) {
        const d = Math.abs(H[a] + ((H[b] - H[a]) * q) / s - H[vid(K * s + q)]);
        if (d > m) m = d;
      }
      m += Math.max(lodSink[a * 2 + si], lodSink[b * 2 + si]) / 1000;
      // stride 2 vs 4 neighbours deviate by up to the sum of both errors: accumulate
      for (let q = 0; q <= s; q++) out[o + K * s + q] += m;
    }
  }
}

/** Chunk-edge skirt depths (edges N,S,W,E). */
function computeSkirts(H: Float32Array, lodSink: Uint16Array, N: number): Float32Array {
  const V = N + 1;
  const out = new Float32Array(4 * V);
  skirtAlong(H, lodSink, N, (q) => q, out, 0);
  skirtAlong(H, lodSink, N, (q) => N * V + q, out, V);
  skirtAlong(H, lodSink, N, (q) => q * V, out, 2 * V);
  skirtAlong(H, lodSink, N, (q) => q * V + N, out, 3 * V);
  return out;
}

/** Internal block-boundary skirt depths, lines in innerLineBase order (vertical lines, then horizontal). */
function computeInnerSkirts(H: Float32Array, lodSink: Uint16Array, N: number): Float32Array {
  const V = N + 1, n = N / LOD_BLOCK - 1;
  const out = new Float32Array(2 * n * V);
  for (let k = 1; k <= n; k++) {
    const i = k * LOD_BLOCK;
    skirtAlong(H, lodSink, N, (q) => q * V + i, out, (k - 1) * V);
    skirtAlong(H, lodSink, N, (q) => i * V + q, out, (n + k - 1) * V);
  }
  return out;
}

/** Near chunks render in blocks of this many cells (per-block LOD). N must be a multiple. */
export const LOD_BLOCK = 32;

/** Overlays are lifted by this much (m) so they win the depth test over coincident chunk triangles. */
const OVERLAY_LIFT = 0.01;

export type Deform = (x: number, z: number, rawH: number) => number;

/** Yield to the event loop (lets rendering / input run between build slices). */
function yieldToMain(): Promise<void> {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (s?.yield) return s.yield();
  return new Promise((r) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => r();
    ch.port2.postMessage(0);
  });
}

export interface ImageryCtx {
  frame: GeoFrame;
  imagery: ImageryService;
  queue: TileQueue;
  uploader: Uploader;
  anisotropy: number;
}

export class NearChunk {
  readonly tx: number;
  readonly ty: number;
  readonly bounds: Bounds2;
  readonly N: number;
  readonly cell: number;
  /** (N+1)² vertex heights, row-major j*(N+1)+i, exactly as rendered */
  heights!: Float32Array;
  mesh!: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  /** rendered heights incl. a one-vertex border: (N+3)², element (i+1)+(j+1)(N+3) = vertex (i,j), i,j ∈ [-1,N+1] */
  hb!: Float32Array;
  /** overlay ("tunnel lid") heights on this chunk's lattice: key j*(N+1)+i → height (visual surface override) */
  lid: Map<number, number> | null = null;
  overlay: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null = null;
  /** lattice index (key) of each overlay vertex, -1 if off-lattice */
  private overlayKeys: Int32Array | null = null;
  /** chunk vertices whose normals currently differ from the plain height-field normals */
  private lidTouched = new Set<number>();
  buildMs = 0;
  disposed = false;

  // imagery state
  /** texture being filled (target) and texture currently on the material */
  tex: StorageTexture | null = null;
  private shown: StorageTexture | null = null;
  texZoom = 0;
  private hi: StorageTexture | null = null;
  private hiZoom = 0;
  private hiRemaining = 0;
  private jobs: QueuedJob[] = [];
  private hiJobs: QueuedJob[] = [];
  private retryAt = 0;
  /** time of the last failed hi-res upgrade (manager backs off) */
  hiFailedAt = -1e9;
  private missing: number[] = []; // base sub-tiles (index) that failed
  private generation = 0;
  /** called once when the chunk first gets imagery (or timed out) */
  onFirstPaint: (() => void) | null = null;
  firstPaintDone = false;
  createdAt = performance.now();

  constructor(frame: GeoFrame, tx: number, ty: number, N: number) {
    this.tx = tx;
    this.ty = ty;
    this.N = N;
    this.bounds = frame.tileBounds(CHUNK_ZOOM, tx, ty);
    this.cell = (this.bounds.maxX - this.bounds.minX) / N;
  }

  async build(elev: ElevationSource, deform: Deform | undefined, material: THREE.MeshStandardMaterial, sliceMs = 6): Promise<void> {
    let busy = 0;
    const N = this.N, B = N + 3;
    const { minX, minZ, maxX, maxZ } = this.bounds;
    const cell = this.cell;
    const hb = new Float32Array(B * B);
    // vertices changed by `deform` (roads, water, tunnel cuts): only coarse triangles touching them get a LOD sink
    const deformed = new Uint8Array((N + 1) * (N + 1));
    let tSlice = performance.now();
    let nanCount = 0;
    for (let j = -1; j <= N + 1; j++) {
      const z = j === 0 ? minZ : j === N ? maxZ : minZ + j * cell;
      const row = (j + 1) * B + 1;
      for (let i = -1; i <= N + 1; i++) {
        const x = i === 0 ? minX : i === N ? maxX : minX + i * cell;
        let h = elev.sampleRaw(x, z);
        if (h !== h) {
          nanCount++;
          h = 0;
        }
        const hd = deform ? deform(x, z, h) : h;
        hb[row + i] = hd;
        if (hd !== h && i >= 0 && j >= 0 && i <= N && j <= N && Math.abs(hd - h) > 0.005) deformed[j * (N + 1) + i] = 1;
      }
      if (performance.now() - tSlice > sliceMs) {
        busy += performance.now() - tSlice;
        await yieldToMain();
        if (this.disposed) return;
        tSlice = performance.now();
      }
    }
    if (nanCount) console.warn(`[terrain] chunk ${this.tx},${this.ty}: ${nanCount} samples without DEM data (set to 0)`);
    const V = N + 1;
    const heights = new Float32Array(V * V);
    for (let j = 0; j <= N; j++) heights.set(hb.subarray((j + 1) * B + 1, (j + 1) * B + 1 + V), j * V);
    this.heights = heights;
    this.hb = hb;
    this.deformed = deformed;
    const lodSink = computeLodSink(heights, deformed, N);
    const geo = buildGridGeometry(N, maxX - minX, hb, computeSkirts(heights, lodSink, N), LOD_BLOCK, computeInnerSkirts(heights, lodSink, N));
    geo.setAttribute('lodSink', new THREE.BufferAttribute(lodSink, 2, true));
    // private index, rebuilt when block strides change
    const nb = N / LOD_BLOCK;
    const cap = N * N * 6 + 4 * N * 6 + 2 * (nb - 1) * N * 6 * 2;
    this.index = new THREE.BufferAttribute(new Uint32Array(cap), 1);
    geo.setIndex(this.index);
    this.blockStride = new Uint8Array(nb * nb).fill(1);
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.visible = false; // shown on first imagery paint
    mesh.name = `terrain-chunk-${this.tx}-${this.ty}`;
    mesh.updateMatrixWorld(true);
    mesh.matrixAutoUpdate = false;
    this.mesh = mesh;
    this.rebuildIndex(); // all blocks at stride 1 until the first updateLod()
    busy += performance.now() - tSlice;
    this.buildMs = busy;
  }

  // ───────────────────────── overlay (tunnel lids) ─────────────────────────

  /**
   * Replace the overlay with `src` (world-space triangles on this chunk's lattice). The overlay is a child of
   * the chunk mesh and shares its material, so imagery swaps/upgrades, the detail patch, fog, shadows and
   * visibility follow automatically. Normals are filled in later by `refreshNormals`.
   */
  setOverlay(src: THREE.BufferGeometry | null): void {
    this.clearOverlay();
    if (!src || !this.mesh) return;
    const pos = src.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos) return;
    const index = src.getIndex();
    const nTri = Math.floor((index ? index.count : pos.count) / 3);
    if (!nTri) return;
    const N = this.N, V = N + 1, cell = this.cell;
    const { minX, minZ, maxX, maxZ } = this.bounds;
    const size = maxX - minX, half = size / 2;
    const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
    // dedupe vertices: lattice vertices by lattice key, others by source index
    const map = new Map<string, number>();
    const P: number[] = [], U: number[] = [], K: number[] = [];
    const lid = new Map<number, number>();
    const idx = new Uint32Array(nTri * 3);
    let off = 0;
    const vert = (s: number): number => {
      const x = pos.getX(s), y = pos.getY(s), z = pos.getZ(s);
      const fi = (x - minX) / cell, fj = (z - minZ) / cell;
      const i = Math.round(fi), j = Math.round(fj);
      const onLattice = Math.abs(fi - i) < 0.02 && Math.abs(fj - j) < 0.02 && i >= 0 && j >= 0 && i <= N && j <= N;
      const mk = onLattice ? `L${i},${j}` : `S${s}`;
      let v = map.get(mk);
      if (v !== undefined) return v;
      v = K.length;
      map.set(mk, v);
      if (onLattice) {
        // identical float math to grid.ts so shared vertices coincide bit for bit with the chunk mesh
        P.push(i === N ? half : -half + i * cell, y + OVERLAY_LIFT, j === N ? half : -half + j * cell);
        U.push(i / N, j / N);
        K.push(j * V + i);
        lid.set(j * V + i, y);
      } else {
        off++;
        P.push(x - cx, y + OVERLAY_LIFT, z - cz);
        U.push((x - minX) / size, (z - minZ) / size);
        K.push(-1);
      }
      return v;
    };
    let flipped = 0;
    for (let t = 0; t < nTri; t++) {
      const a = vert(index ? index.getX(t * 3) : t * 3);
      const b = vert(index ? index.getX(t * 3 + 1) : t * 3 + 1);
      const c = vert(index ? index.getX(t * 3 + 2) : t * 3 + 2);
      // must face up (counter-clockwise seen from +Y); fix if not
      const ux = P[b * 3] - P[a * 3], uz = P[b * 3 + 2] - P[a * 3 + 2];
      const vx = P[c * 3] - P[a * 3], vz = P[c * 3 + 2] - P[a * 3 + 2];
      const ny = uz * vx - ux * vz; // y of (b-a)×(c-a)
      if (ny < 0) {
        idx[t * 3] = a; idx[t * 3 + 1] = c; idx[t * 3 + 2] = b;
        flipped++;
      } else {
        idx[t * 3] = a; idx[t * 3 + 1] = b; idx[t * 3 + 2] = c;
      }
    }
    if (off) console.warn(`[terrain] overlay ${this.tx},${this.ty}: ${off} vertices are not on the terrain lattice (shading may not match)`);
    if (flipped) console.warn(`[terrain] overlay ${this.tx},${this.ty}: ${flipped} of ${nTri} triangles were wound clockwise (fixed)`);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(P), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(P.length), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(U), 2));
    geo.setAttribute('lodSink', new THREE.BufferAttribute(new Uint16Array(K.length * 2), 2, true)); // overlay never sinks
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    const m = new THREE.Mesh(geo, this.mesh.material);
    m.name = `terrain-overlay-${this.tx}-${this.ty}`;
    m.receiveShadow = true;
    m.castShadow = false;
    m.matrixAutoUpdate = false;
    this.mesh.add(m);
    m.updateMatrixWorld(true);
    this.overlay = m;
    this.overlayKeys = new Int32Array(K);
    this.lid = lid;
    this.recomputeLodSink();
  }

  clearOverlay(): void {
    if (this.overlay) {
      this.overlay.removeFromParent();
      this.overlay.geometry.dispose();
      this.overlay = null;
    }
    this.overlayKeys = null;
    const had = this.lid !== null;
    this.lid = null;
    if (had && !this.disposed) this.recomputeLodSink();
  }

  /**
   * Recompute normals that depend on overlay heights: chunk vertices next to any lid vertex (own or a
   * neighbour chunk's) and all overlay vertices, using the chunk's central-difference rule with lid heights
   * substituted. `lidAt(i, j)` returns the lid height at local lattice (i,j) ∈ [-1, N+1]² (any chunk's lid), or NaN.
   */
  refreshNormals(lidAt: (i: number, j: number) => number, lidPoints: Iterable<[number, number]>): void {
    if (!this.mesh) return;
    const N = this.N, V = N + 1, B = N + 3, hb = this.hb, inv2c = 1 / (2 * this.cell);
    const H = (i: number, j: number) => {
      const l = lidAt(i, j);
      return l === l ? l : hb[(j + 1) * B + i + 1];
    };
    const normalAt = (i: number, j: number, out: Float32Array | number[], o: number) => {
      const dx = (H(i + 1, j) - H(i - 1, j)) * inv2c;
      const dz = (H(i, j + 1) - H(i, j - 1)) * inv2c;
      const l = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
      out[o] = -dx * l;
      out[o + 1] = l;
      out[o + 2] = -dz * l;
    };
    // chunk vertices adjacent to lid points
    const touched = new Set<number>();
    for (const [i, j] of lidPoints) {
      if (i - 1 >= 0 && i - 1 <= N && j >= 0 && j <= N) touched.add(j * V + i - 1);
      if (i + 1 >= 0 && i + 1 <= N && j >= 0 && j <= N) touched.add(j * V + i + 1);
      if (j - 1 >= 0 && j - 1 <= N && i >= 0 && i <= N) touched.add((j - 1) * V + i);
      if (j + 1 >= 0 && j + 1 <= N && i >= 0 && i <= N) touched.add((j + 1) * V + i);
    }
    const nAttr = this.mesh.geometry.getAttribute('normal') as THREE.BufferAttribute;
    const nor = nAttr.array as Float32Array;
    let changed = false;
    for (const k of new Set([...touched, ...this.lidTouched])) {
      normalAt(k % V, Math.floor(k / V), nor, k * 3);
      changed = true;
    }
    this.lidTouched = touched;
    if (changed) nAttr.needsUpdate = true;
    if (this.overlay && this.overlayKeys) {
      const on = this.overlay.geometry.getAttribute('normal') as THREE.BufferAttribute;
      const arr = on.array as Float32Array;
      const keys = this.overlayKeys;
      const op = this.overlay.geometry.getAttribute('position') as THREE.BufferAttribute;
      const half = (this.bounds.maxX - this.bounds.minX) / 2;
      for (let v = 0; v < keys.length; v++) {
        let i: number, j: number;
        if (keys[v] >= 0) {
          i = keys[v] % V;
          j = Math.floor(keys[v] / V);
        } else {
          i = Math.min(N, Math.max(0, Math.round((op.getX(v) + half) / this.cell)));
          j = Math.min(N, Math.max(0, Math.round((op.getZ(v) + half) / this.cell)));
        }
        normalAt(i, j, arr, v * 3);
      }
      on.needsUpdate = true;
    }
  }

  // ───────────────────────── render LOD ─────────────────────────
  //
  // The chunk is drawn as LOD_BLOCK×LOD_BLOCK-cell blocks, each with its own stride (1, 2 or 4) over the same
  // vertex buffer. Internal skirt lines (extra vertices) hide the T-junction cracks between blocks of different
  // strides; chunk-edge skirts those to neighbouring chunks. Per vertex, the shader lowers coarse blocks by the
  // conservative `lodSink` of the coarsest block touching the vertex. Physics always uses the full grid.

  private index: THREE.BufferAttribute | null = null;
  /** vertices changed by deform (see computeLodSink) */
  private deformed: Uint8Array | null = null;

  /**
   * Recompute the LOD sink (and skirt depths) against the VISIBLE surface: overlay (tunnel lid) heights where
   * an overlay exists — coarse blocks must stay below the lid, not below the hidden trench floor.
   */
  private recomputeLodSink(): void {
    if (!this.mesh || !this.deformed) return;
    const N = this.N, V = N + 1;
    let H = this.heights, def = this.deformed;
    if (this.lid) {
      H = this.heights.slice();
      def = this.deformed.slice();
      for (const [k, h] of this.lid) {
        if (h > H[k]) H[k] = h;
        def[k] = 1;
      }
    }
    const geo = this.mesh.geometry;
    const ls = computeLodSink(H, def, N);
    const la = geo.getAttribute('lodSink') as THREE.BufferAttribute;
    (la.array as Uint16Array).set(ls);
    la.needsUpdate = true;
    // skirt vertices hang from their grid vertex by the recomputed depths
    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    const P = pos.array as Float32Array;
    const edge = computeSkirts(H, ls, N), inner = computeInnerSkirts(H, ls, N);
    const nGrid = V * V, n = N / LOD_BLOCK - 1;
    for (let e = 0; e < 4; e++)
      for (let k = 0; k <= N; k++) {
        const i = e === 0 || e === 1 ? k : e === 2 ? 0 : N;
        const j = e === 2 || e === 3 ? k : e === 0 ? 0 : N;
        P[(nGrid + e * V + k) * 3 + 1] = P[(j * V + i) * 3 + 1] - edge[e * V + k];
      }
    for (let l = 0; l < 2 * n; l++) {
      const dir = l < n ? 0 : 1, kk = (l % n) + 1;
      for (let q = 0; q <= N; q++) {
        const i = dir === 0 ? kk * LOD_BLOCK : q, j = dir === 0 ? q : kk * LOD_BLOCK;
        P[(nGrid + 4 * V + l * V + q) * 3 + 1] = P[(j * V + i) * 3 + 1] - inner[l * V + q];
      }
    }
    pos.needsUpdate = true;
    geo.computeBoundingSphere();
  }
  /** stride per block, row-major (bj * nb + bi) */
  blockStride = new Uint8Array(0);
  private lodDirty = true;

  /** Pick block strides by distance from the focus (hysteresis `h`), rebuilding the index if anything changed. */
  updateLod(fx: number, fz: number, d1: number, d2: number, h: number): void {
    if (!this.mesh) return;
    const nb = this.N / LOD_BLOCK, bs = this.cell * LOD_BLOCK;
    const { minX, minZ } = this.bounds;
    let changed = this.lodDirty;
    for (let bj = 0; bj < nb; bj++)
      for (let bi = 0; bi < nb; bi++) {
        const x0 = minX + bi * bs, z0 = minZ + bj * bs;
        const dx = Math.max(x0 - fx, 0, fx - x0 - bs), dz = Math.max(z0 - fz, 0, fz - z0 - bs);
        const d = Math.sqrt(dx * dx + dz * dz);
        const k = bj * nb + bi, cur = this.blockStride[k];
        let st: number;
        if (cur === 1) st = d > d1 + h ? (d > d2 + h ? 4 : 2) : 1;
        else if (cur === 2) st = d < d1 - h ? 1 : d > d2 + h ? 4 : 2;
        else st = d < d1 - h ? 1 : d < d2 - h ? 2 : 4;
        if (st !== cur) {
          this.blockStride[k] = st;
          changed = true;
        }
      }
    if (changed) this.rebuildIndex();
  }

  /** Force every block to `stride` (A/B tests). */
  setUniformLod(stride: number): void {
    this.blockStride.fill(stride);
    this.rebuildIndex();
  }

  private rebuildIndex(): void {
    this.lodDirty = false;
    const N = this.N, V = N + 1, nGrid = V * V, nb = N / LOD_BLOCK, B = LOD_BLOCK;
    const idx = this.index!.array as Uint32Array;
    const st = this.blockStride;
    let p = 0;
    const skirt = (g: (q: number) => number, sk: (q: number) => number, q0: number, s: number, flip: boolean) => {
      for (let q = q0; q < q0 + B; q += s) {
        const g0 = g(q), g1 = g(q + s), s0 = sk(q), s1 = sk(q + s);
        if (!flip) {
          idx[p++] = g0; idx[p++] = g1; idx[p++] = s0;
          idx[p++] = g1; idx[p++] = s1; idx[p++] = s0;
        } else {
          idx[p++] = g0; idx[p++] = s0; idx[p++] = g1;
          idx[p++] = g1; idx[p++] = s0; idx[p++] = s1;
        }
      }
    };
    for (let bj = 0; bj < nb; bj++)
      for (let bi = 0; bi < nb; bi++) {
        const s = st[bj * nb + bi], i0 = bi * B, j0 = bj * B;
        for (let J = j0; J < j0 + B; J += s)
          for (let I = i0; I < i0 + B; I += s) {
            const a = J * V + I, b = a + s, c = a + s * V, d = c + s;
            idx[p++] = a; idx[p++] = d; idx[p++] = b;
            idx[p++] = a; idx[p++] = c; idx[p++] = d;
          }
        // north edge (j = j0): faces -Z
        if (bj === 0) skirt((q) => q, (q) => nGrid + q, i0, s, false);
        else if (st[(bj - 1) * nb + bi] !== s) {
          const base = innerLineBase(N, B, 1, bj);
          skirt((q) => j0 * V + q, (q) => base + q, i0, s, false);
        }
        // south edge (j = j0 + B): faces +Z
        if (bj === nb - 1) skirt((q) => N * V + q, (q) => nGrid + V + q, i0, s, true);
        else if (st[(bj + 1) * nb + bi] !== s) {
          const base = innerLineBase(N, B, 1, bj + 1);
          skirt((q) => (j0 + B) * V + q, (q) => base + q, i0, s, true);
        }
        // west edge (i = i0): faces -X
        if (bi === 0) skirt((q) => q * V, (q) => nGrid + 2 * V + q, j0, s, true);
        else if (st[bj * nb + bi - 1] !== s) {
          const base = innerLineBase(N, B, 0, bi);
          skirt((q) => q * V + i0, (q) => base + q, j0, s, true);
        }
        // east edge (i = i0 + B): faces +X
        if (bi === nb - 1) skirt((q) => q * V + N, (q) => nGrid + 3 * V + q, j0, s, false);
        else if (st[bj * nb + bi + 1] !== s) {
          const base = innerLineBase(N, B, 0, bi + 1);
          skirt((q) => q * V + i0 + B, (q) => base + q, j0, s, false);
        }
      }
    this.index!.needsUpdate = true;
    this.mesh.geometry.setDrawRange(0, p);
    // block strides for the vertex shader's LOD sink (4 per vec4)
    const ub = this.mesh.material.userData.blocks as THREE.IUniform<THREE.Vector4[]>;
    for (let k = 0; k < ub.value.length; k++) {
      const v = ub.value[k];
      v.set(st[k * 4] ?? 1, st[k * 4 + 1] ?? 1, st[k * 4 + 2] ?? 1, st[k * 4 + 3] ?? 1);
    }
    (this.mesh.material.userData.nb as THREE.IUniform<number>).value = nb;
    (this.mesh.material.userData.gridN as THREE.IUniform<number>).value = N;
  }

  get renderTriangles(): number {
    return this.mesh ? (this.mesh.geometry.drawRange.count / 3) | 0 : 0;
  }

  /** coarsest block stride (diagnostics) */
  get lod(): number {
    let m = 1;
    for (const v of this.blockStride) if (v > m) m = v;
    return m;
  }

  // ───────────────────────── queries ─────────────────────────

  heightAt(x: number, z: number): number {
    const N = this.N;
    let u = (x - this.bounds.minX) / this.cell;
    let v = (z - this.bounds.minZ) / this.cell;
    u = u < 0 ? 0 : u > N ? N : u;
    v = v < 0 ? 0 : v > N ? N : v;
    let i = Math.floor(u), j = Math.floor(v);
    if (i >= N) i = N - 1;
    if (j >= N) j = N - 1;
    const fu = u - i, fv = v - j;
    const V = N + 1, H = this.heights;
    const a = j * V + i;
    const ha = H[a], hd = H[a + V + 1];
    if (fu >= fv) {
      const hb = H[a + 1];
      return ha + (hb - ha) * fu + (hd - hb) * fv;
    }
    const hc = H[a + V];
    return ha + (hc - ha) * fv + (hd - hc) * fu;
  }

  sample(x: number, z: number, out: GroundHit): void {
    const N = this.N;
    let u = (x - this.bounds.minX) / this.cell;
    let v = (z - this.bounds.minZ) / this.cell;
    u = u < 0 ? 0 : u > N ? N : u;
    v = v < 0 ? 0 : v > N ? N : v;
    let i = Math.floor(u), j = Math.floor(v);
    if (i >= N) i = N - 1;
    if (j >= N) j = N - 1;
    const fu = u - i, fv = v - j;
    const V = N + 1, H = this.heights;
    const a = j * V + i;
    const ha = H[a], hd = H[a + V + 1];
    let dhdu: number, dhdv: number;
    if (fu >= fv) {
      const hb = H[a + 1];
      dhdu = hb - ha;
      dhdv = hd - hb;
      out.height = ha + dhdu * fu + dhdv * fv;
    } else {
      const hc = H[a + V];
      dhdu = hd - hc;
      dhdv = hc - ha;
      out.height = ha + dhdv * fv + dhdu * fu;
    }
    const gx = dhdu / this.cell, gz = dhdv / this.cell;
    const l = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
    out.nx = -gx * l;
    out.ny = l;
    out.nz = -gz * l;
    out.surface = Surface.Grass;
    out.onRoad = false;
  }

  // ───────────────────────── imagery ─────────────────────────

  /** Start (or restart) loading the base texture at `zoom` (≥ CHUNK_ZOOM). The previous texture stays visible until the new one has its first paint. */
  startImagery(ctx: ImageryCtx, zoom: number): void {
    this.cancelImagery(ctx);
    this.generation++;
    const gen = this.generation;
    const size = TILE_PX << (zoom - CHUNK_ZOOM);
    if (this.tex && this.tex !== this.shown) {
      ctx.uploader.drop(this.tex);
      this.tex.dispose();
    }
    const tex = new StorageTexture(size, ctx.anisotropy);
    this.tex = tex;
    this.texZoom = zoom;
    this.missing.length = 0;
    const cx = (this.bounds.minX + this.bounds.maxX) / 2, cz = (this.bounds.minZ + this.bounds.maxZ) / 2;
    const painted = () => {
      if (gen !== this.generation || this.disposed) return;
      this.show(ctx, tex);
      this.firstPaint();
    };

    // 1) quick first paint: the single CHUNK_ZOOM tile stretched over the whole chunk
    const first: QueuedJob = {
      cx, cz, tier: TIER.firstPaint,
      run: async (signal) => {
        let bmp: ImageBitmap | null = null;
        try {
          const t = await ctx.imagery.loadTile(CHUNK_ZOOM, this.tx, this.ty, signal);
          bmp = size === TILE_PX ? t : await createImageBitmap(t, { resizeWidth: size, resizeHeight: size, resizeQuality: 'medium' });
          if (bmp !== t) t.close();
        } catch {
          if (signal.aborted) return;
        }
        if (gen !== this.generation || this.disposed) return bmp?.close();
        if (bmp) ctx.uploader.push(tex, bmp, 0, 0, painted);
        else ctx.uploader.fillNeutral(tex, 0, 0, size, size, painted);
        // 2) then the full-resolution tiles (queued after the first paint so they overwrite it)
        if (zoom > CHUNK_ZOOM) this.queueBase(ctx, gen, zoom);
      },
    };
    this.jobs.push(ctx.queue.add(first));
  }

  /** Put `tex` on the material, disposing whatever was shown before. */
  private show(ctx: ImageryCtx, tex: StorageTexture): void {
    if (this.shown === tex) return;
    if (this.shown) {
      ctx.uploader.drop(this.shown);
      this.shown.dispose();
    }
    this.shown = tex;
    this.mesh.material.map = tex.texture;
    this.mesh.material.needsUpdate = true;
  }

  private queueBase(ctx: ImageryCtx, gen: number, zoom: number, only?: number[]): void {
    const k = 1 << (zoom - CHUNK_ZOOM);
    const tex = this.tex!;
    const list = only ?? Array.from({ length: k * k }, (_, i) => i);
    for (const idx of list) {
      const i = idx % k, j = Math.floor(idx / k);
      const x = this.tx * k + i, y = this.ty * k + j;
      const b = ctx.frame.tileBounds(zoom, x, y);
      const job: QueuedJob = {
        cx: (b.minX + b.maxX) / 2, cz: (b.minZ + b.maxZ) / 2, tier: TIER.nearBase,
        run: async (signal) => {
          try {
            const bmp = await ctx.imagery.loadTile(zoom, x, y, signal);
            if (gen !== this.generation || this.disposed) return bmp.close();
            ctx.uploader.push(tex, bmp, i * TILE_PX, j * TILE_PX);
          } catch {
            if (!signal.aborted && gen === this.generation) {
              this.missing.push(idx);
              this.retryAt = performance.now() + 20000;
            }
          }
        },
      };
      this.jobs.push(ctx.queue.add(job));
    }
  }

  private firstPaint(): void {
    if (this.firstPaintDone || this.disposed) return;
    this.firstPaintDone = true;
    this.mesh.visible = true;
    this.onFirstPaint?.();
  }

  /** Per-frame upkeep: first-paint timeout and retries of failed tiles. */
  tick(ctx: ImageryCtx, now: number): void {
    if (!this.firstPaintDone && now - this.createdAt > 4000) this.firstPaint();
    if (this.missing.length && now > this.retryAt) {
      const m = this.missing.splice(0);
      this.queueBase(ctx, this.generation, this.texZoom, m);
    }
  }

  get hiRes(): boolean {
    return this.hi !== null || this.hiZoom > 0;
  }

  /** Begin streaming a higher-zoom texture; it replaces the base texture once complete. */
  upgrade(ctx: ImageryCtx, zoom: number): void {
    if (this.hiZoom === zoom || zoom <= this.texZoom) return;
    this.cancelHi(ctx);
    const size = TILE_PX << (zoom - CHUNK_ZOOM);
    const hi = new StorageTexture(size, ctx.anisotropy);
    this.hi = hi;
    this.hiZoom = zoom;
    const k = 1 << (zoom - CHUNK_ZOOM);
    this.hiRemaining = k * k;
    let pushed = 0;
    const gen = this.generation;
    for (let j = 0; j < k; j++)
      for (let i = 0; i < k; i++) {
        const x = this.tx * k + i, y = this.ty * k + j;
        const b = ctx.frame.tileBounds(zoom, x, y);
        const job: QueuedJob = {
          cx: (b.minX + b.maxX) / 2, cz: (b.minZ + b.maxZ) / 2, tier: TIER.upgrade,
          run: async (signal) => {
            try {
              const bmp = await ctx.imagery.loadTile(zoom, x, y, signal);
              if (this.hi !== hi || gen !== this.generation) return bmp.close();
              // not shown until complete: only the last copy regenerates the mip chain
              ctx.uploader.push(
                hi, bmp, i * TILE_PX, j * TILE_PX,
                () => {
                  if (this.hi !== hi) return;
                  if (--this.hiRemaining === 0) this.swapInHi(ctx);
                },
                ++pushed === k * k,
              );
            } catch {
              // give up this upgrade; it is retried later by the terrain manager
              if (!signal.aborted && this.hi === hi) {
                this.hiFailedAt = performance.now();
                this.cancelHi(ctx);
              }
            }
          },
        };
        this.hiJobs.push(ctx.queue.add(job));
      }
  }

  private swapInHi(ctx: ImageryCtx): void {
    const hi = this.hi!;
    if (this.tex && this.tex !== this.shown) {
      ctx.uploader.drop(this.tex);
      this.tex.dispose();
    }
    // base jobs for the old texture are obsolete
    for (const j of this.jobs) ctx.queue.cancel(j);
    this.jobs.length = 0;
    this.missing.length = 0;
    this.tex = hi;
    this.texZoom = this.hiZoom;
    this.hi = null;
    this.hiZoom = 0;
    this.hiJobs.length = 0;
    this.show(ctx, hi);
    this.firstPaint();
  }

  /** Drop to a lower zoom instantly by blitting mip level(s) of the current texture. */
  downgrade(ctx: ImageryCtx, zoom: number): void {
    this.cancelHi(ctx);
    if (!this.tex || this.tex !== this.shown || zoom >= this.texZoom || !this.tex.painted) return;
    ctx.uploader.flushInto(this.tex); // pending copies into the source must land first
    let src = this.tex;
    let z = this.texZoom;
    while (z > zoom) {
      const dst = new StorageTexture(src.size / 2, ctx.anisotropy);
      ctx.uploader.downsample(src, dst);
      if (src !== this.tex) src.dispose();
      src = dst;
      z--;
    }
    for (const j of this.jobs) ctx.queue.cancel(j);
    this.jobs.length = 0;
    this.missing.length = 0;
    this.tex = src;
    this.texZoom = zoom;
    this.show(ctx, src);
  }

  get hiTarget(): number {
    return this.hiZoom;
  }

  private cancelHi(ctx: ImageryCtx): void {
    for (const j of this.hiJobs) ctx.queue.cancel(j);
    this.hiJobs.length = 0;
    if (this.hi) {
      ctx.uploader.drop(this.hi);
      this.hi.dispose();
      this.hi = null;
    }
    this.hiZoom = 0;
  }

  cancelImagery(ctx: ImageryCtx): void {
    for (const j of this.jobs) ctx.queue.cancel(j);
    this.jobs.length = 0;
    this.cancelHi(ctx);
  }

  get textureBytes(): number {
    return (this.tex?.bytes ?? 0) + (this.hi?.bytes ?? 0) + (this.shown && this.shown !== this.tex ? this.shown.bytes : 0);
  }

  dispose(ctx: ImageryCtx): void {
    this.disposed = true;
    if (!this.mesh) return;
    this.cancelImagery(ctx);
    for (const t of new Set([this.tex, this.shown])) {
      if (!t) continue;
      ctx.uploader.drop(t);
      t.dispose();
    }
    this.tex = this.shown = null;
    this.mesh.removeFromParent();
    this.clearOverlay();
    disposeGridGeometry(this.mesh.geometry);
    this.mesh.material.dispose();
  }
}
