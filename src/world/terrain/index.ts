/**
 * TERRAIN module: near chunks (exact height field + draped imagery), a
 * camera-following high-resolution imagery detail patch, and far LOD rings to
 * the horizon (60–150 km).
 *
 * Usage (integrator):
 *   const terrain = new Terrain({ frame, elevation, renderer, imagery, quality });
 *   scene.add(terrain.group);
 *   await terrain.addChunk(tx, ty, deform);     // after DEM tiles of the chunk + 8 neighbours are loaded
 *   each frame: terrain.update(focusPosition, dt);
 */
import * as THREE from 'three';
import { CHUNK_ZOOM, type Bounds2, type GeoFrame } from '../../core/geo';
import type { GroundHit, ImageryChoice, Quality } from '../../core/types';
import type { ElevationSource } from '../../data/elevation';
import { DetailPatch } from './detail';
import { FAR_CONFIG, FarTerrain } from './far';
import { ImageryService, PROVIDERS, TileQueue } from './imagery';
import { MASK_N, makeGrainTexture, makeFarMaterial, makeFarOverdrawMaterial, makeNearMaterial, makeTerrainUniforms, type TerrainUniforms } from './material';
import { NearChunk, type Deform, type ImageryCtx } from './nearChunk';
import { StorageTexture, Uploader } from './texture';

export interface TerrainOptions {
  frame: GeoFrame;
  elevation: ElevationSource;
  renderer: THREE.WebGLRenderer;
  imagery: ImageryChoice;
  quality: Quality;
}

export interface TerrainChunk {
  readonly tx: number;
  readonly ty: number;
  readonly bounds: Bounds2;
  /** must match the rendered triangles (≤ 1 cm) */
  heightAt(x: number, z: number): number;
  /** height + unit normal; surface = Surface.Grass, onRoad = false */
  sample(x: number, z: number, out: GroundHit): void;
}

interface QualityCfg {
  /** grid cells per chunk side */
  grid: number;
  /** imagery zoom of the base chunk texture (256·2^(zoom-14) px) */
  baseZoom: number;
  /** zoom of upgraded textures near the focus (0 = none) */
  hiZoom: number;
  /** max number of upgraded chunks at once */
  maxHi: number;
  /** distance (m) from focus to chunk within which chunks are upgraded */
  hiRadius: number;
  detail: boolean;
  /** max texture copies per frame */
  uploadBudget: number;
  /** near render LOD: distance (m, focus → 32-cell block) below which blocks use stride 1, then stride 2; beyond stride 4 */
  lod: [number, number];
}

const QUALITY: Record<Quality, QualityCfg> = {
  low: { grid: 128, baseZoom: 15, hiZoom: 16, maxHi: 1, hiRadius: 300, detail: false, uploadBudget: 8, lod: [150, 1000] },
  medium: { grid: 256, baseZoom: 16, hiZoom: 17, maxHi: 2, hiRadius: 600, detail: true, uploadBudget: 12, lod: [150, 600] },
  high: { grid: 384, baseZoom: 16, hiZoom: 17, maxHi: 4, hiRadius: 900, detail: true, uploadBudget: 16, lod: [250, 900] },
};

const DETAIL_MAX_ZOOM = 19;

/** hysteresis (m) of the per-block render LOD distances (QualityCfg.lod) */
const LOD_HYST = 40;

export class Terrain {
  /** add to the scene once; contains near chunks and far terrain */
  readonly group = new THREE.Group();
  private readonly o: TerrainOptions;
  private readonly q: QualityCfg;
  private readonly nearGroup = new THREE.Group();
  private readonly chunks = new Map<string, NearChunk>();
  private readonly building = new Map<string, Promise<TerrainChunk>>();
  private readonly imagery: ImageryService;
  private readonly queue = new TileQueue(8);
  private readonly uploader: Uploader;
  private readonly uniforms: TerrainUniforms;
  private readonly far: FarTerrain;
  private detail: DetailPatch | null = null;
  private readonly ctx: ImageryCtx;
  private readonly anisotropy: number;
  // near-coverage mask (far terrain sinks below loaded near chunks)
  private readonly maskData = new Uint8Array(MASK_N * MASK_N);
  private readonly mask: THREE.DataTexture;
  private maskOx = Number.NaN;
  private maskOy = Number.NaN;
  private maskDirty = false;
  private lastManage = 0;
  private updates = 0;
  private focus = new THREE.Vector3();
  private disposed = false;

  constructor(o: TerrainOptions) {
    this.o = o;
    this.q = QUALITY[o.quality] ?? QUALITY.medium;
    this.group.name = 'terrain';
    this.nearGroup.name = 'terrain-near';
    this.group.add(this.nearGroup);
    this.anisotropy = Math.min(8, o.renderer.capabilities.getMaxAnisotropy());
    this.imagery = new ImageryService(o.frame, o.imagery);
    this.uploader = new Uploader(o.renderer);
    this.uniforms = makeTerrainUniforms();
    this.uniforms.uNoise.value = makeGrainTexture(this.anisotropy);
    this.mask = new THREE.DataTexture(this.maskData, MASK_N, MASK_N, THREE.RedFormat, THREE.UnsignedByteType);
    this.mask.unpackAlignment = 1;
    this.mask.needsUpdate = true;
    this.uniforms.uMask.value = this.mask;
    this.uniforms.uChunkSize.value = o.frame.tileSize(CHUNK_ZOOM);
    this.ctx = { frame: o.frame, imagery: this.imagery, queue: this.queue, uploader: this.uploader, anisotropy: this.anisotropy };
    this.far = new FarTerrain(
      o.frame,
      FAR_CONFIG[o.quality] ?? FAR_CONFIG.medium,
      this.imagery,
      this.queue,
      this.uploader,
      (cell) => makeFarMaterial(this.uniforms, cell),
      this.anisotropy,
    );
    this.group.add(this.far.group);
    this.makeDetail();
  }

  // ───────────────────────── near chunks ─────────────────────────

  addChunk(tx: number, ty: number, deform?: Deform): Promise<TerrainChunk> {
    const key = `${tx},${ty}`;
    const have = this.chunks.get(key);
    if (have && !this.building.has(key)) return Promise.resolve(have);
    const pending = this.building.get(key);
    if (pending) return pending;
    const chunk = new NearChunk(this.o.frame, tx, ty, this.q.grid);
    this.chunks.set(key, chunk);
    const p = chunk.build(this.o.elevation, deform, makeNearMaterial(this.uniforms)).then(() => {
      this.building.delete(key);
      if (chunk.disposed || this.disposed) throw new Error(`terrain chunk ${key} removed while building`);
      this.nearGroup.add(chunk.mesh);
      chunk.onFirstPaint = () => this.setMask(tx, ty, 1);
      chunk.startImagery(this.ctx, Math.min(this.q.baseZoom, this.imagery.maxZoom()));
      const ov = this.pendingOverlay.get(key);
      this.pendingOverlay.delete(key);
      if (ov) this.addOverlay(tx, ty, ov);
      else if (this.lidCount) this.refreshNormals(chunk); // neighbours' lids shade our border
      return chunk as TerrainChunk;
    });
    this.building.set(key, p);
    return p;
  }

  /**
   * Draw extra ground with the same surface as chunk (tx,ty) — e.g. the hill on top of a tunnel whose trench
   * was cut into the terrain by `deform`. `geometry.position` holds WORLD-space triangles whose vertices lie on
   * this chunk's terrain lattice (bounds.min + i·cell, i ∈ [0,N]); triangles should face up (CCW seen from
   * above; clockwise ones are flipped). Normals/uvs are derived here (normals with the chunk's height-field rule
   * using the overlay heights, and the chunk's own normals around the rim are adjusted to match, also across
   * chunk borders). The input geometry is copied, not retained or disposed.
   * Calling again replaces the overlay; `null`/empty geometry removes it. Visual only: heightAt/sample are
   * unchanged. If the chunk is still building, the overlay is applied once it is built; it is disposed with
   * the chunk (removeChunk / dispose).
   */
  addOverlay(tx: number, ty: number, geometry: THREE.BufferGeometry | null): void {
    const key = `${tx},${ty}`;
    if (this.building.has(key)) {
      if (geometry) this.pendingOverlay.set(key, geometry);
      else this.pendingOverlay.delete(key);
      return;
    }
    const c = this.chunks.get(key);
    if (!c || !c.mesh) {
      console.warn(`[terrain] addOverlay: chunk ${key} is not loaded`);
      return;
    }
    const had = c.lid !== null;
    c.setOverlay(geometry);
    this.lidCount += (c.lid ? 1 : 0) - (had ? 1 : 0);
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) {
        const n = this.chunks.get(`${tx + i},${ty + j}`);
        if (n?.mesh && !this.building.has(`${tx + i},${ty + j}`)) this.refreshNormals(n);
      }
  }

  private pendingOverlay = new Map<string, THREE.BufferGeometry>();
  private lidCount = 0;

  /** Recompute rim normals of chunk `c` from its own and its neighbours' lids. */
  private refreshNormals(c: NearChunk): void {
    const N = c.N, V = N + 1;
    const lidAt = (i: number, j: number): number => {
      const gi = c.tx * N + i, gj = c.ty * N + j;
      const ax = Math.floor(gi / N), ay = Math.floor(gj / N);
      for (let cy = ay; cy >= ay - (gj - ay * N === 0 ? 1 : 0); cy--)
        for (let cx = ax; cx >= ax - (gi - ax * N === 0 ? 1 : 0); cx--) {
          const o = cx === c.tx && cy === c.ty ? c : this.chunks.get(`${cx},${cy}`);
          const h = o?.lid?.get((gj - cy * N) * V + (gi - cx * N));
          if (h !== undefined) return h;
        }
      return NaN;
    };
    const pts: [number, number][] = [];
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const o = dx === 0 && dy === 0 ? c : this.chunks.get(`${c.tx + dx},${c.ty + dy}`);
        if (!o?.lid) continue;
        for (const k of o.lid.keys()) {
          const i = (k % V) + dx * N, j = Math.floor(k / V) + dy * N;
          if (i >= -1 && i <= N + 1 && j >= -1 && j <= N + 1) pts.push([i, j]);
        }
      }
    c.refreshNormals(lidAt, pts);
  }

  removeChunk(tx: number, ty: number): void {
    const key = `${tx},${ty}`;
    const c = this.chunks.get(key);
    if (!c) return;
    this.chunks.delete(key);
    this.building.delete(key);
    this.pendingOverlay.delete(key);
    this.setMask(tx, ty, 0);
    const hadLid = c.lid !== null;
    c.dispose(this.ctx);
    if (hadLid) {
      this.lidCount--;
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          const n = this.chunks.get(`${tx + i},${ty + j}`);
          if (n?.mesh && !this.building.has(`${tx + i},${ty + j}`)) this.refreshNormals(n);
        }
    }
  }

  getChunk(tx: number, ty: number): TerrainChunk | undefined {
    const key = `${tx},${ty}`;
    return this.building.has(key) ? undefined : this.chunks.get(key);
  }

  /** Convenience: the loaded chunk containing world (x,z), if any. */
  chunkAt(x: number, z: number): TerrainChunk | undefined {
    const t = this.o.frame.tileAt(x, z, CHUNK_ZOOM);
    return this.getChunk(t.x, t.y);
  }

  // ───────────────────────── per frame ─────────────────────────

  update(focus: THREE.Vector3, dt: number): void {
    if (this.disposed) return;
    void dt;
    const now = performance.now();
    this.focus.copy(focus);
    this.queue.focusX = focus.x;
    this.queue.focusZ = focus.z;
    const T = this.debugTimings;
    let t = now;
    const measure = ++this.updates > 3;
    const lap = (k: string) => {
      const n = performance.now();
      if (measure && n - t > T[k]) T[k] = n - t;
      t = n;
    };
    this.updateMask(focus);
    this.far.update(focus.x, focus.z, now);
    lap('far');
    this.detail?.update(focus.x, focus.z, now);
    lap('detail');
    for (const c of this.chunks.values()) {
      if (!c.mesh) continue;
      c.tick(this.ctx, now);
      // per-block render LOD (physics stays on the full grid)
      if (this.lodEnabled) c.updateLod(focus.x, focus.z, this.q.lod[0], this.q.lod[1], LOD_HYST);
    }
    if (now - this.lastManage > 500) {
      this.lastManage = now;
      this.manageUpgrades(now);
    }
    lap('near');
    this.uploader.flush(this.q.uploadBudget);
    lap('upload');
    if (this.maskDirty) {
      this.mask.needsUpdate = true;
      this.maskDirty = false;
      this.far.nearChanged(this.loadedRect(), this.sunkAt);
    }
  }

  /** max ms spent per update() section since creation (diagnostics) */
  readonly debugTimings: Record<string, number> = { far: 0, detail: 0, near: 0, upload: 0 };

  private manageUpgrades(now: number): void {
    const { hiZoom, maxHi, hiRadius } = this.q;
    const base = Math.min(this.q.baseZoom, this.imagery.maxZoom());
    const hz = Math.min(hiZoom, this.imagery.maxZoom());
    const list: { c: NearChunk; d: number }[] = [];
    for (const c of this.chunks.values()) {
      if (!c.mesh || !c.firstPaintDone) continue;
      const b = c.bounds;
      const dx = Math.max(b.minX - this.focus.x, 0, this.focus.x - b.maxX);
      const dz = Math.max(b.minZ - this.focus.z, 0, this.focus.z - b.maxZ);
      list.push({ c, d: Math.hypot(dx, dz) });
    }
    list.sort((a, b) => a.d - b.d);
    let n = 0;
    for (const { c, d } of list) {
      const isHi = c.texZoom >= hz || c.hiTarget === hz;
      const want = hz > base && n < maxHi && d < (isHi ? hiRadius * 1.5 : hiRadius);
      if (want) {
        n++;
        if (c.texZoom < hz && c.hiTarget !== hz && now - c.hiFailedAt > 15000) c.upgrade(this.ctx, hz);
      } else if (c.texZoom > base || c.hiTarget) c.downgrade(this.ctx, base);
    }
  }

  // ───────────────────────── near mask ─────────────────────────

  private updateMask(focus: THREE.Vector3): void {
    const t = this.o.frame.tileAt(focus.x, focus.z, CHUNK_ZOOM);
    const h = MASK_N / 2, m = 8;
    if (t.x - this.maskOx >= m && t.x - this.maskOx < MASK_N - m && t.y - this.maskOy >= m && t.y - this.maskOy < MASK_N - m) return;
    this.maskOx = t.x - h;
    this.maskOy = t.y - h;
    const b = this.o.frame.tileBounds(CHUNK_ZOOM, this.maskOx, this.maskOy);
    this.uniforms.uMaskOrigin.value.set(b.minX, b.minZ);
    this.maskData.fill(0);
    for (const c of this.chunks.values()) if (c.firstPaintDone) this.writeMask(c.tx, c.ty, 1);
    this.maskDirty = true;
  }

  /** Same rule as the far vertex shader: a point is sunk if all 4 chunks around it (±0.01 chunk) are loaded. */
  private readonly sunkAt = (x: number, z: number): boolean => {
    const cs = this.uniforms.uChunkSize.value, o = this.uniforms.uMaskOrigin.value;
    const mx = (x - o.x) / cs, mz = (z - o.y) / cs, E = 0.01;
    return this.maskBit(mx - E, mz - E) && this.maskBit(mx + E, mz - E) && this.maskBit(mx - E, mz + E) && this.maskBit(mx + E, mz + E);
  };

  private maskBit(mx: number, mz: number): boolean {
    const i = Math.floor(mx), j = Math.floor(mz);
    return i >= 0 && j >= 0 && i < MASK_N && j < MASK_N && this.maskData[j * MASK_N + i] !== 0;
  }

  private loadedRect(): { minX: number; minZ: number; maxX: number; maxZ: number } | null {
    let r: { minX: number; minZ: number; maxX: number; maxZ: number } | null = null;
    for (const c of this.chunks.values()) {
      if (!c.firstPaintDone) continue;
      const b = c.bounds;
      if (!r) r = { ...b };
      else {
        r.minX = Math.min(r.minX, b.minX);
        r.minZ = Math.min(r.minZ, b.minZ);
        r.maxX = Math.max(r.maxX, b.maxX);
        r.maxZ = Math.max(r.maxZ, b.maxZ);
      }
    }
    return r;
  }

  /** render-LOD switch (diagnostics / A-B tests); physics is unaffected either way */
  get lodEnabled(): boolean {
    return this._lod;
  }
  set lodEnabled(v: boolean) {
    this._lod = v;
    if (!v) for (const c of this.chunks.values()) if (c.mesh) c.setUniformLod(1);
  }
  private _lod = true;

  private writeMask(tx: number, ty: number, v: number): void {
    const i = tx - this.maskOx, j = ty - this.maskOy;
    if (i >= 0 && j >= 0 && i < MASK_N && j < MASK_N) this.maskData[j * MASK_N + i] = v ? 255 : 0;
  }

  private setMask(tx: number, ty: number, v: number): void {
    this.writeMask(tx, ty, v);
    this.maskDirty = true;
  }

  // ───────────────────────── imagery ─────────────────────────

  private makeDetail(): void {
    this.detail?.dispose();
    this.detail = null;
    const maxZ = this.imagery.maxZoom();
    if (!this.q.detail || maxZ < 17) return;
    this.detail = new DetailPatch(this.o.frame, Math.min(DETAIL_MAX_ZOOM, maxZ), this.imagery, this.queue, this.uploader, this.uniforms, this.anisotropy);
  }

  setImagery(choice: ImageryChoice): void {
    const prev = this.imagery.primary;
    this.imagery.setChoice(choice);
    if (this.imagery.primary === prev) return;
    this.makeDetail();
    this.far.resetImagery();
    const base = Math.min(this.q.baseZoom, this.imagery.maxZoom());
    for (const c of this.chunks.values()) if (c.mesh) c.startImagery(this.ctx, base);
  }

  /**
   * Tune how the imagery reacts to the scene lighting (optional; defaults suit a
   * sun of ~3 + hemisphere ~1 with ACES tone mapping).
   *  flatten:    0 = full normal-based shading, 1 = lighting ignores relief (imagery has baked shading). Default 0.55
   *  albedo:     imagery brightness multiplier. Default 1.12
   *  saturation: 1 = unchanged. Default 1.05
   *  grain:      close-range (<80 m) procedural grain amplitude. Default 0.4
   */
  setLook(p: { flatten?: number; albedo?: number; saturation?: number; grain?: number }): void {
    const u = this.uniforms;
    if (p.flatten !== undefined) u.uFlatten.value = p.flatten;
    if (p.albedo !== undefined) u.uAlbedo.value = p.albedo;
    if (p.saturation !== undefined) u.uSat.value = p.saturation;
    if (p.grain !== undefined) u.uGrain.value = p.grain;
  }

  /** imagery attribution string currently in use */
  attribution(): string {
    return this.imagery.attribution();
  }

  // ───────────────────────── diagnostics ─────────────────────────

  /** Diagnostics (not part of the integration contract). */
  stats() {
    let nearBytes = 0, nearTris = 0, nearVisible = 0;
    for (const c of this.chunks.values()) {
      nearBytes += c.textureBytes;
      if (c.mesh) {
        nearTris += c.renderTriangles;
        if (c.mesh.visible) nearVisible++;
      }
    }
    const far = this.far.stats;
    const detailBytes = this.detail?.bytes ?? 0;
    return {
      nearChunks: this.chunks.size,
      nearVisible,
      nearTris,
      farTiles: far.tiles,
      farReady: far.ready,
      farVisible: far.visible,
      farTris: far.triangles,
      textureMB: +((nearBytes + far.textureBytes + detailBytes) / 2 ** 20).toFixed(1),
      nearTextureMB: +(nearBytes / 2 ** 20).toFixed(1),
      farTextureMB: +(far.textureBytes / 2 ** 20).toFixed(1),
      detailTextureMB: +(detailBytes / 2 ** 20).toFixed(1),
      liveImageryTextures: StorageTexture.live,
      queued: this.queue.size,
      uploadsPending: this.uploader.pending,
      provider: this.imagery.primary,
      imageryStats: { ...this.imagery.stats },
      detailZoom: this.detail?.zoom ?? 0,
      timings: Object.fromEntries(Object.entries(this.debugTimings).map(([k, v]) => [k, +v.toFixed(2)])),
      chunkZooms: [...this.chunks.values()].map((c) => `${c.tx},${c.ty}:z${c.texZoom}/s${c.lod}`).join(' '),
      uploads: this.uploader.copies,
    };
  }

  /** Diagnostics: additive depth-test-off material with the real far vertex shader (sink + curvature). */
  debugFarOverdrawMaterial(mesh: THREE.Mesh): THREE.Material {
    const cell = ((mesh.material as THREE.Material).userData.cell as THREE.IUniform<number> | undefined)?.value ?? 100;
    return makeFarOverdrawMaterial(this.uniforms, cell);
  }

  /** True while imagery / far tiles are still streaming (for loading screens / tests). */
  get busy(): boolean {
    return this.queue.size > 0 || this.uploader.pending > 0 || !this.far.complete;
  }

  dispose(): void {
    this.disposed = true;
    for (const c of this.chunks.values()) c.dispose(this.ctx);
    this.chunks.clear();
    this.building.clear();
    this.pendingOverlay.clear();
    this.far.dispose();
    this.detail?.dispose();
    this.detail = null;
    this.uploader.dispose();
    this.mask.dispose();
    this.uniforms.uNoise.value?.dispose();
    this.group.removeFromParent();
  }
}

export { PROVIDERS };
export type { Deform };
