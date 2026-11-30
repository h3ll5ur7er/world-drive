/**
 * Camera-following high-resolution imagery "detail patch".
 *
 * One DETAIL_N×DETAIL_N-tile texture (2048² at 256 px tiles) used as a toroidal
 * cache: imagery tile (tx,ty) always lives in slot (tx mod N, ty mod N), so
 * recentring by one tile only streams one new row/column of tiles and the
 * shader samples with RepeatWrapping at uv = (tileCoord + originMod) / N.
 * A tiny N×N validity texture tells the shader which slots hold the right tile.
 */
import * as THREE from 'three';
import type { GeoFrame } from '../../core/geo';
import { DETAIL_N, type TerrainUniforms } from './material';
import { TIER, TILE_PX, type ImageryService, type QueuedJob, type TileQueue } from './imagery';
import { StorageTexture, type Uploader } from './texture';

export class DetailPatch {
  readonly zoom: number;
  readonly tex: StorageTexture;
  private valid: THREE.DataTexture;
  private validData: Uint8Array;
  private slotTx = new Int32Array(DETAIL_N * DETAIL_N).fill(-1);
  private slotTy = new Int32Array(DETAIL_N * DETAIL_N).fill(-1);
  private slotOk = new Uint8Array(DETAIL_N * DETAIL_N);
  private slotJob: (QueuedJob | null)[] = new Array(DETAIL_N * DETAIL_N).fill(null);
  private slotRetryAt = new Float64Array(DETAIL_N * DETAIL_N);
  private ox = Number.NaN;
  private oy = Number.NaN;
  private tileWorld: number;
  private validDirty = false;
  private generation = 0;

  constructor(
    private frame: GeoFrame,
    zoom: number,
    private imagery: ImageryService,
    private queue: TileQueue,
    private uploader: Uploader,
    private u: TerrainUniforms,
    anisotropy: number,
  ) {
    this.zoom = zoom;
    this.tex = new StorageTexture(DETAIL_N * TILE_PX, anisotropy, true);
    this.validData = new Uint8Array(DETAIL_N * DETAIL_N);
    this.valid = new THREE.DataTexture(this.validData, DETAIL_N, DETAIL_N, THREE.RedFormat, THREE.UnsignedByteType);
    this.valid.unpackAlignment = 1;
    this.valid.needsUpdate = true;
    this.tileWorld = frame.tileSize(zoom);
    u.uDetailMap.value = this.tex.texture;
    u.uDetailValid.value = this.valid;
    u.uDetailTile.value = this.tileWorld;
    u.uDetailOn.value = 1;
  }

  get bytes(): number {
    return this.tex.bytes;
  }

  /** Forget all content (imagery source changed). */
  reset(): void {
    this.generation++;
    for (let s = 0; s < this.slotJob.length; s++) {
      this.queue.cancel(this.slotJob[s]);
      this.slotJob[s] = null;
      this.slotTx[s] = this.slotTy[s] = -1;
      this.slotOk[s] = 0;
      this.slotRetryAt[s] = 0;
    }
    this.uploader.drop(this.tex);
    this.ox = Number.NaN;
  }

  update(fx: number, fz: number, now: number): void {
    const n = 2 ** this.zoom;
    const tfx = this.frame.xToMerc(fx) * n;
    const tfy = this.frame.zToMerc(fz) * n;
    const half = DETAIL_N / 2;
    // recentre with hysteresis: focus stays within [2.5, 5.5] tiles of the window
    let ox = this.ox, oy = this.oy;
    if (!(tfx - ox >= half - 1.5 && tfx - ox <= half + 1.5)) ox = Math.round(tfx) - half;
    if (!(tfy - oy >= half - 1.5 && tfy - oy <= half + 1.5)) oy = Math.round(tfy) - half;
    const moved = ox !== this.ox || oy !== this.oy;
    this.ox = ox;
    this.oy = oy;
    if (moved) {
      const b = this.frame.tileBounds(this.zoom, ox, oy);
      this.u.uDetailOrigin.value.set(b.minX, b.minZ);
      this.u.uDetailMod.value.set(((ox % DETAIL_N) + DETAIL_N) % DETAIL_N, ((oy % DETAIL_N) + DETAIL_N) % DETAIL_N);
    }
    for (let j = 0; j < DETAIL_N; j++)
      for (let i = 0; i < DETAIL_N; i++) {
        const tx = ox + i, ty = oy + j;
        const sx = ((tx % DETAIL_N) + DETAIL_N) % DETAIL_N, sy = ((ty % DETAIL_N) + DETAIL_N) % DETAIL_N;
        const s = sy * DETAIL_N + sx;
        if (this.slotTx[s] === tx && this.slotTy[s] === ty) {
          if (!this.slotOk[s] && !this.slotJob[s] && now >= this.slotRetryAt[s]) this.request(s, tx, ty);
          continue;
        }
        // slot holds a stale tile: re-target it
        this.queue.cancel(this.slotJob[s]);
        this.slotJob[s] = null;
        this.slotTx[s] = tx;
        this.slotTy[s] = ty;
        this.slotOk[s] = 0;
        this.slotRetryAt[s] = 0;
        this.validDirty = true;
        this.request(s, tx, ty);
      }
    if (this.validDirty) {
      for (let s = 0; s < this.validData.length; s++) this.validData[s] = this.slotOk[s] ? 255 : 0;
      this.valid.needsUpdate = true;
      this.validDirty = false;
    }
  }

  private request(s: number, tx: number, ty: number): void {
    const b = this.frame.tileBounds(this.zoom, tx, ty);
    const gen = this.generation;
    const job: QueuedJob = {
      cx: (b.minX + b.maxX) / 2,
      cz: (b.minZ + b.maxZ) / 2,
      tier: TIER.detail,
      run: async (signal) => {
        try {
          const bmp = await this.imagery.loadTile(this.zoom, tx, ty, signal);
          if (signal.aborted || gen !== this.generation || this.slotTx[s] !== tx || this.slotTy[s] !== ty) {
            bmp.close();
            return;
          }
          this.uploader.push(this.tex, bmp, (s % DETAIL_N) * TILE_PX, Math.floor(s / DETAIL_N) * TILE_PX, () => {
            if (gen !== this.generation || this.slotTx[s] !== tx || this.slotTy[s] !== ty) return;
            this.slotOk[s] = 1;
            this.validDirty = true;
          });
        } catch {
          if (!signal.aborted) this.slotRetryAt[s] = performance.now() + 15000;
        } finally {
          if (this.slotJob[s] === job) this.slotJob[s] = null;
        }
      },
    };
    this.slotJob[s] = job;
    this.queue.add(job);
  }

  dispose(): void {
    this.reset();
    this.tex.dispose();
    this.valid.dispose();
    this.u.uDetailOn.value = 0;
    this.u.uDetailMap.value = null;
    this.u.uDetailValid.value = null;
  }
}
