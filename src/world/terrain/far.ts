/**
 * Far terrain: nested LOD rings of XYZ tiles at decreasing zoom around the
 * focus, out to 50–150 km.
 *
 * Level z covers a 6×6 block of zoom-z tiles aligned to even indices, so the
 * next finer level's block is exactly a 3×3 hole of whole tiles in it. Every
 * level loads its full block (hole included): a coarse tile inside the hole is
 * drawn as fallback until all four of its children are ready, so moving never
 * opens holes. Neighbouring tiles of different levels are joined by skirts.
 *
 * Heights come from a DEM two zooms coarser than the tile (128 DEM px per
 * tile), imagery from the tile's own zoom (+1 for the finest level).
 */
import * as THREE from 'three';
import { SOURCES } from '../../core/config';
import { tileKey, type Bounds2, type GeoFrame } from '../../core/geo';
import { fetchDemTile, type DemTile } from '../../data/elevation';
import { buildGridGeometry, disposeGridGeometry, gridIndex } from './grid';
import { TIER, TILE_PX, type ImageryService, type QueuedJob, type TileQueue } from './imagery';
import { StorageTexture, type Uploader } from './texture';

const BLOCK = 6;

// ───────────────────────────── DEM cache (one zoom) ─────────────────────────────

type DemEntry = DemTile | 'sea' | Promise<void> | number; // number = retry-after timestamp

class DemCache {
  private tiles = new Map<string, DemEntry>();
  private pxPerMerc: number;
  private ts = SOURCES.elevation.tileSize;
  constructor(private frame: GeoFrame, readonly zoom: number) {
    this.pxPerMerc = 2 ** zoom * this.ts;
  }

  /** Returns true if every DEM tile intersecting the world rectangle is available (starts loads otherwise). */
  ensure(minX: number, minZ: number, maxX: number, maxZ: number, now: number): boolean {
    const a = this.frame.tileAt(minX, minZ, this.zoom);
    const b = this.frame.tileAt(maxX, maxZ, this.zoom);
    const n = 2 ** this.zoom;
    let ok = true;
    for (let ty = a.y; ty <= b.y; ty++)
      for (let tx = a.x; tx <= b.x; tx++) {
        if (ty < 0 || ty >= n) continue;
        const key = tileKey(this.zoom, tx, ty);
        const e = this.tiles.get(key);
        if (e === undefined || (typeof e === 'number' && now >= e)) {
          ok = false;
          const p = fetchDemTile(this.zoom, tx, ty)
            .then((t) => {
              this.tiles.set(key, t);
              this.lastTx = NaN;
            })
            .catch((err: Error) => {
              // 404 = no land data (open ocean)
              if (/HTTP 404/.test(err.message)) this.tiles.set(key, 'sea');
              else this.tiles.set(key, performance.now() + 8000);
              this.lastTx = NaN;
            });
          this.tiles.set(key, p);
        } else if (typeof e === 'number' || e instanceof Promise) ok = false;
      }
    return ok;
  }

  private lastTx = NaN;
  private lastTy = NaN;
  private lastData: Float32Array | null = null;

  private px(gi: number, gj: number): number {
    const ts = this.ts;
    const tx = Math.floor(gi / ts), ty = Math.floor(gj / ts);
    let data: Float32Array | null;
    if (tx === this.lastTx && ty === this.lastTy) data = this.lastData;
    else {
      const e = this.tiles.get(tileKey(this.zoom, tx, ty));
      data = !e || e === 'sea' || typeof e === 'number' || e instanceof Promise ? null : e.data;
      this.lastTx = tx;
      this.lastTy = ty;
      this.lastData = data;
    }
    return data ? data[(gj - ty * ts) * ts + (gi - tx * ts)] : 0;
  }

  sample(x: number, z: number): number {
    const fx = this.frame.xToMerc(x) * this.pxPerMerc - 0.5;
    const fz = this.frame.zToMerc(z) * this.pxPerMerc - 0.5;
    const i = Math.floor(fx), j = Math.floor(fz);
    const u = fx - i, v = fz - j;
    const h = (this.px(i, j) * (1 - u) + this.px(i + 1, j) * u) * (1 - v) + (this.px(i, j + 1) * (1 - u) + this.px(i + 1, j + 1) * u) * v;
    return h === h ? h : 0;
  }

  prune(keep: (tx: number, ty: number) => boolean): void {
    for (const [key, e] of this.tiles) {
      if (e instanceof Promise) continue;
      const [, xs, ys] = key.split('/');
      if (!keep(+xs, +ys)) this.tiles.delete(key);
    }
    this.lastTx = NaN;
  }
}

// ───────────────────────────── tiles ─────────────────────────────

class FarTile {
  readonly key: string;
  readonly bounds: Bounds2;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null = null;
  tex: StorageTexture | null = null;
  /** previous texture kept on screen while `tex` reloads after an imagery change */
  oldTex: StorageTexture | null = null;
  imgRemaining = 0;
  imgStarted = false;
  imgRetryAt = 0;
  failed: number[] = [];
  jobs: QueuedJob[] = [];
  generation = 0;
  /** private index: grid triangles minus those fully sunk under loaded near chunks, plus skirts only on
   *  edges that do not border a drawn tile of the same level (same-level edges match exactly) */
  culledIndex: THREE.BufferAttribute | null = null;
  /** skirt edges in the current index (bits N,S,W,E), -1 = index not built yet */
  edgeMask = -1;
  /** wanted skirt edges, set by resolve() */
  wantEdges = 15;
  constructor(readonly level: number, readonly z: number, readonly x: number, readonly y: number, frame: GeoFrame) {
    this.key = tileKey(z, x, y);
    this.bounds = frame.tileBounds(z, x, y);
  }
  get ready(): boolean {
    return this.mesh !== null && this.imgStarted && (this.imgRemaining === 0 || this.oldTex !== null);
  }
}

export interface FarConfig {
  /** zooms, finest first */
  zooms: number[];
  /** grid cells per tile, per level */
  cells: number[];
  /** texture px per tile, per level (256 = one imagery tile at the tile's zoom, 512 = 2×2 at zoom+1) */
  texPx: number[];
}

export const FAR_CONFIG: Record<'low' | 'medium' | 'high', FarConfig> = {
  low: { zooms: [13, 12, 11, 10, 9], cells: [24, 24, 32, 32, 24], texPx: [256, 256, 256, 256, 256] },
  medium: { zooms: [13, 12, 11, 10, 9], cells: [32, 40, 48, 48, 32], texPx: [512, 256, 256, 256, 256] },
  high: { zooms: [13, 12, 11, 10, 9], cells: [48, 56, 64, 64, 40], texPx: [512, 512, 256, 256, 256] },
};

export class FarTerrain {
  readonly group = new THREE.Group();
  private tiles = new Map<string, FarTile>();
  private dems = new Map<number, DemCache>();
  private blockX: number[] = [];
  private blockY: number[] = [];
  private dirty = true;
  private generation = 0;
  stats = { tiles: 0, visible: 0, triangles: 0, textureBytes: 0, ready: 0 };
  /** near-coverage: world rect of loaded near chunks (null = none) and the per-vertex "sunk" rule of the shader */
  private nearRect: { minX: number; minZ: number; maxX: number; maxZ: number } | null = null;
  private sunkAt: ((x: number, z: number) => boolean) | null = null;

  /**
   * The set of loaded near chunks changed. Far triangles whose three vertices are all sunk under near chunks
   * (vertex shader rule) are removed from the index buffer, so they are neither rasterised nor shaded.
   */
  nearChanged(rect: { minX: number; minZ: number; maxX: number; maxZ: number } | null, sunkAt: (x: number, z: number) => boolean): void {
    this.nearRect = rect;
    this.sunkAt = sunkAt;
    for (const t of this.tiles.values()) this.applyIndex(t, true);
    this.dirty = true;
  }

  private sunkScratch = new Uint8Array(0);

  /** (Re)build the tile's private index from the cull state and wanted skirt edges. */
  private applyIndex(t: FarTile, cullChanged = false): void {
    const mesh = t.mesh;
    if (!mesh) return;
    if (!cullChanged && t.edgeMask === t.wantEdges) return;
    const geo = mesh.geometry;
    const C = this.cfg.cells[t.level];
    const src = gridIndex(C).array as Uint32Array;
    const nGridIdx = C * C * 6, perEdge = C * 6;
    const r = this.nearRect, b = t.bounds;
    const overlaps = r !== null && this.sunkAt !== null && b.minX < r.maxX && b.maxX > r.minX && b.minZ < r.maxZ && b.maxZ > r.minZ;
    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    const n = pos.count;
    if (this.sunkScratch.length < n) this.sunkScratch = new Uint8Array(n);
    const sunk = this.sunkScratch;
    if (overlaps) {
      const ox = mesh.position.x, oz = mesh.position.z;
      for (let v = 0; v < n; v++) sunk[v] = this.sunkAt!(pos.getX(v) + ox, pos.getZ(v) + oz) ? 1 : 0;
    } else sunk.fill(0, 0, n);
    if (!t.culledIndex) {
      t.culledIndex = new THREE.BufferAttribute(new Uint16Array(src.length), 1);
      geo.setIndex(t.culledIndex);
    }
    const dst = t.culledIndex.array as Uint16Array;
    let k = 0;
    const emit = (from: number, to: number) => {
      for (let i = from; i < to; i += 3) {
        const a = src[i], bb = src[i + 1], c = src[i + 2];
        if (sunk[a] && sunk[bb] && sunk[c]) continue;
        dst[k++] = a;
        dst[k++] = bb;
        dst[k++] = c;
      }
    };
    emit(0, nGridIdx);
    for (let e = 0; e < 4; e++) if (t.wantEdges & (1 << e)) emit(nGridIdx + e * perEdge, nGridIdx + (e + 1) * perEdge);
    t.culledIndex.needsUpdate = true;
    geo.setDrawRange(0, k);
    t.edgeMask = t.wantEdges;
  }

  constructor(
    private frame: GeoFrame,
    private cfg: FarConfig,
    private imagery: ImageryService,
    private queue: TileQueue,
    private uploader: Uploader,
    private makeMaterial: (cell: number) => THREE.MeshStandardMaterial,
    private anisotropy: number,
  ) {
    this.group.name = 'terrain-far';
    for (const z of cfg.zooms) this.dems.set(z - 2, new DemCache(frame, z - 2));
  }

  /** All levels' blocks loaded and displayable. */
  get complete(): boolean {
    for (const t of this.tiles.values()) if (!t.ready) return false;
    return this.tiles.size > 0;
  }

  private dem(z: number): DemCache {
    return this.dems.get(z - 2)!;
  }

  private inBlock(level: number, x: number, y: number): boolean {
    const bx = this.blockX[level], by = this.blockY[level];
    return x >= bx && x < bx + BLOCK && y >= by && y < by + BLOCK;
  }

  update(fx: number, fz: number, now: number): void {
    const zooms = this.cfg.zooms;
    // 1) blocks
    let changed = false;
    for (let l = 0; l < zooms.length; l++) {
      const z = zooms[l];
      // block = zoom-z tiles [2(p-1), 2(p+2)); finest: p = parent of the focus tile,
      // coarser: p = parent of the finer level's p (finer block start = 2(fp-1) → fp = start/2 + 1)
      let p: number, q: number;
      if (l === 0) {
        const t = this.frame.tileAt(fx, fz, z);
        p = Math.floor(t.x / 2);
        q = Math.floor(t.y / 2);
      } else {
        p = Math.floor((this.blockX[l - 1] / 2 + 1) / 2);
        q = Math.floor((this.blockY[l - 1] / 2 + 1) / 2);
      }
      const bx = 2 * (p - 1), by = 2 * (q - 1);
      if (bx !== this.blockX[l] || by !== this.blockY[l]) {
        this.blockX[l] = bx;
        this.blockY[l] = by;
        changed = true;
      }
    }
    if (changed) {
      const needed = new Set<string>();
      for (let l = 0; l < zooms.length; l++) {
        const z = zooms[l], n = 2 ** z;
        for (let j = 0; j < BLOCK; j++)
          for (let i = 0; i < BLOCK; i++) {
            const x = this.blockX[l] + i, y = this.blockY[l] + j;
            if (y < 0 || y >= n) continue;
            const key = tileKey(z, x, y);
            needed.add(key);
            if (!this.tiles.has(key)) this.tiles.set(key, new FarTile(l, z, x, y, this.frame));
          }
      }
      for (const [key, t] of this.tiles)
        if (!needed.has(key)) {
          this.disposeTile(t);
          this.tiles.delete(key);
        }
      for (let l = 0; l < zooms.length; l++) {
        const z = zooms[l];
        const d = this.dem(z);
        const tx0 = this.blockX[l] >> 2, ty0 = this.blockY[l] >> 2;
        d.prune((tx, ty) => tx >= tx0 - 1 && tx <= tx0 + 3 && ty >= ty0 - 1 && ty <= ty0 + 3);
      }
      this.dirty = true;
    }

    // 2) build geometry / start imagery
    const tBuild = performance.now();
    let builds = 0;
    for (const t of this.tiles.values()) {
      if (!t.imgStarted) this.startImagery(t);
      else if (t.failed.length && now > t.imgRetryAt) this.retryImagery(t);
      if (t.mesh || (builds > 0 && performance.now() - tBuild > 3)) continue;
      const C = this.cfg.cells[t.level];
      const cell = (t.bounds.maxX - t.bounds.minX) / C;
      const b = t.bounds;
      if (!this.dem(t.z).ensure(b.minX - cell, b.minZ - cell, b.maxX + cell, b.maxZ + cell, now)) continue;
      this.buildTile(t);
      builds++;
      this.dirty = true;
    }

    // 3) which tiles to draw
    if (this.dirty) {
      this.dirty = false;
      this.resolve();
    }
  }

  private buildTile(t: FarTile): void {
    const C = this.cfg.cells[t.level];
    const { minX, minZ, maxX, maxZ } = t.bounds;
    const size = maxX - minX, cell = size / C, B = C + 3;
    const hb = new Float32Array(B * B);
    const dem = this.dem(t.z);
    for (let j = -1; j <= C + 1; j++) {
      const z = j === 0 ? minZ : j === C ? maxZ : minZ + j * cell;
      for (let i = -1; i <= C + 1; i++) {
        const x = i === 0 ? minX : i === C ? maxX : minX + i * cell;
        hb[(j + 1) * B + i + 1] = dem.sample(x, z);
      }
    }
    // skirts only need to reach the neighbouring levels' surfaces (they are only drawn on level borders):
    // per edge vertex, down to the lower of the next coarser / finer level's DEM surface + margin
    const coarser = this.dems.get(this.cfg.zooms[Math.min(t.level + 1, this.cfg.zooms.length - 1)] - 2)!;
    const finer = this.dems.get(this.cfg.zooms[Math.max(t.level - 1, 0)] - 2)!;
    const skirt = new Float32Array(4 * (C + 1));
    const maxSk = size * 0.03, minSk = Math.max(4, cell * 0.05);
    for (let e = 0; e < 4; e++)
      for (let k = 0; k <= C; k++) {
        const i = e === 0 || e === 1 ? k : e === 2 ? 0 : C;
        const j = e === 2 || e === 3 ? k : e === 0 ? 0 : C;
        const x = i === C ? maxX : minX + i * cell, z = j === C ? maxZ : minZ + j * cell;
        const h = hb[(j + 1) * B + i + 1];
        const lo = Math.min(coarser.sample(x, z), finer.sample(x, z));
        skirt[e * (C + 1) + k] = Math.min(maxSk, Math.max(minSk, h - lo + minSk));
      }
    const geo = buildGridGeometry(C, size, hb, skirt);
    // open water: the elevation data is exactly level there (sea = 0, lakes at their surface). The material
    // draws such vertices in the colour of the water near the player instead of the satellite picture.
    const water = new Float32Array(geo.getAttribute('position').count);
    for (let j = 0; j <= C; j++)
      for (let i = 0; i <= C; i++) {
        const k = (j + 1) * B + i + 1, h = hb[k];
        if (Math.abs(hb[k - 1] - h) < 0.02 && Math.abs(hb[k + 1] - h) < 0.02 && Math.abs(hb[k - B] - h) < 0.02 && Math.abs(hb[k + B] - h) < 0.02)
          water[j * (C + 1) + i] = 1;
      }
    geo.setAttribute('aWater', new THREE.BufferAttribute(water, 1));
    const mat = this.makeMaterial(cell);
    const shown = t.oldTex ?? t.tex;
    if (shown) mat.map = shown.texture;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
    mesh.updateMatrixWorld(true);
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    mesh.receiveShadow = false;
    mesh.castShadow = false;
    mesh.name = `terrain-far-${t.key}`;
    t.mesh = mesh;
    this.group.add(mesh);
    this.applyIndex(t, true);
  }

  private startImagery(t: FarTile): void {
    const px = this.cfg.texPx[t.level];
    const k = px / TILE_PX; // 1 or 2
    t.tex = new StorageTexture(px, this.anisotropy);
    if (t.mesh) t.mesh.material.map = t.tex.texture;
    t.imgStarted = true;
    t.imgRemaining = k * k;
    t.failed.length = 0;
    t.generation = this.generation;
    this.queueImagery(t, Array.from({ length: k * k }, (_, i) => i));
  }

  private retryImagery(t: FarTile): void {
    const list = t.failed.splice(0);
    this.queueImagery(t, list);
  }

  private queueImagery(t: FarTile, list: number[]): void {
    const px = this.cfg.texPx[t.level];
    const k = px / TILE_PX;
    const zi = t.z + Math.log2(k);
    const tex = t.tex!;
    const gen = t.generation;
    for (const idx of list) {
      const i = idx % k, j = Math.floor(idx / k);
      const x = t.x * k + i, y = t.y * k + j;
      const job: QueuedJob = {
        cx: (t.bounds.minX + t.bounds.maxX) / 2,
        cz: (t.bounds.minZ + t.bounds.maxZ) / 2,
        tier: t.level <= 1 ? TIER.farFine : TIER.farCoarse,
        run: async (signal) => {
          const done = () => {
            if (t.tex !== tex || t.generation !== gen) return;
            if (t.imgRemaining > 0 && --t.imgRemaining === 0) {
              this.dirty = true;
              if (t.oldTex) {
                t.oldTex.dispose();
                t.oldTex = null;
              }
              if (t.mesh) t.mesh.material.map = tex.texture;
            }
          };
          try {
            const bmp = await this.imagery.loadTile(zi, x, y, signal);
            if (t.tex !== tex || t.generation !== gen) return bmp.close();
            this.uploader.push(tex, bmp, i * TILE_PX, j * TILE_PX, done);
          } catch {
            if (signal.aborted || t.tex !== tex) return;
            // neutral for now (so the tile can be shown), retry later
            if (!t.failed.includes(idx)) {
              this.uploader.fillNeutral(tex, i * TILE_PX, j * TILE_PX, TILE_PX, TILE_PX, done);
              t.failed.push(idx);
            }
            t.imgRetryAt = performance.now() + 20000;
          }
        },
      };
      t.jobs.push(this.queue.add(job));
    }
  }

  /** Decide which tiles are drawn: a coarse tile in a finer level's hole is drawn until all 4 children are ready. */
  private resolve(): void {
    for (const t of this.tiles.values()) if (t.mesh) t.mesh.visible = false;
    const L = this.cfg.zooms.length;
    const coarse = L - 1;
    let vis = 0, tris = 0;
    const show = (t: FarTile) => {
      if (!t.mesh || !t.ready) return;
      t.mesh.visible = true;
      vis++;
    };
    const visit = (t: FarTile) => {
      const l = t.level;
      if (l > 0 && this.inBlock(l - 1, 2 * t.x, 2 * t.y)) {
        const fz = this.cfg.zooms[l - 1];
        const kids: FarTile[] = [];
        for (let j = 0; j < 2; j++)
          for (let i = 0; i < 2; i++) {
            const c = this.tiles.get(tileKey(fz, 2 * t.x + i, 2 * t.y + j));
            if (c) kids.push(c);
          }
        if (kids.length === 4 && kids.every((c) => c.ready)) {
          for (const c of kids) visit(c);
          return;
        }
      }
      show(t);
    };
    for (const t of this.tiles.values()) if (t.level === coarse) visit(t);
    // skirts only where the neighbour across an edge is not a drawn tile of the same level
    for (const t of this.tiles.values()) {
      if (!t.mesh || !t.mesh.visible) continue;
      let m = 0;
      const nb = [
        [0, -1],
        [0, 1],
        [-1, 0],
        [1, 0],
      ];
      for (let e = 0; e < 4; e++) {
        const o = this.tiles.get(tileKey(t.z, t.x + nb[e][0], t.y + nb[e][1]));
        if (!o || !o.mesh || !o.mesh.visible) m |= 1 << e;
      }
      t.wantEdges = m;
      this.applyIndex(t);
      tris += (t.mesh.geometry.drawRange.count / 3) | 0;
    }
    let ready = 0, bytes = 0;
    for (const t of this.tiles.values()) {
      if (t.ready) ready++;
      bytes += t.tex?.bytes ?? 0;
    }
    this.stats = { tiles: this.tiles.size, visible: vis, triangles: tris, textureBytes: bytes, ready };
  }

  /** Imagery source changed: reload all textures (old ones stay on screen until replaced). */
  resetImagery(): void {
    this.generation++;
    for (const t of this.tiles.values()) {
      for (const j of t.jobs) this.queue.cancel(j);
      t.jobs.length = 0;
      if (!t.tex) {
        t.imgStarted = false;
        continue;
      }
      this.uploader.drop(t.tex);
      if (t.oldTex) t.tex.dispose();
      else t.oldTex = t.tex;
      const px = this.cfg.texPx[t.level];
      t.tex = new StorageTexture(px, this.anisotropy);
      t.imgRemaining = (px / TILE_PX) ** 2;
      t.failed.length = 0;
      t.generation = this.generation;
      this.queueImagery(t, Array.from({ length: t.imgRemaining }, (_, i) => i));
    }
  }

  private disposeTile(t: FarTile): void {
    for (const j of t.jobs) this.queue.cancel(j);
    t.jobs.length = 0;
    if (t.tex) {
      this.uploader.drop(t.tex);
      t.tex.dispose();
      t.tex = null;
    }
    t.oldTex?.dispose();
    t.oldTex = null;
    if (t.mesh) {
      t.mesh.removeFromParent();
      disposeGridGeometry(t.mesh.geometry); // frees a private culled index, keeps shared ones
      t.mesh.material.dispose();
      t.mesh = null;
      t.culledIndex = null;
    }
  }

  dispose(): void {
    for (const t of this.tiles.values()) this.disposeTile(t);
    this.tiles.clear();
  }
}
