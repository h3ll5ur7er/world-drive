/**
 * Near terrain chunk: one CHUNK_ZOOM tile as an N×N regular grid with exact
 * height queries, plus its draped imagery texture (progressively upgraded).
 */
import * as THREE from 'three';
import { CHUNK_ZOOM, type Bounds2, type GeoFrame } from '../../core/geo';
import { Surface, type GroundHit } from '../../core/types';
import type { ElevationSource } from '../../data/elevation';
import { buildGridGeometry, disposeGridGeometry } from './grid';
import { TIER, TILE_PX, type ImageryService, type QueuedJob, type TileQueue } from './imagery';
import { StorageTexture, type Uploader } from './texture';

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
    const t0 = performance.now();
    let busy = 0;
    const N = this.N, B = N + 3;
    const { minX, minZ, maxX, maxZ } = this.bounds;
    const cell = this.cell;
    const hb = new Float32Array(B * B);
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
        hb[row + i] = deform ? deform(x, z, h) : h;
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
    const geo = buildGridGeometry(N, maxX - minX, hb, Math.max(30, cell * 4));
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.visible = false; // shown on first imagery paint
    mesh.name = `terrain-chunk-${this.tx}-${this.ty}`;
    mesh.updateMatrixWorld(true);
    mesh.matrixAutoUpdate = false;
    this.mesh = mesh;
    busy += performance.now() - tSlice;
    this.buildMs = busy;
    void t0;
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
    disposeGridGeometry(this.mesh.geometry);
    this.mesh.material.dispose();
  }
}
