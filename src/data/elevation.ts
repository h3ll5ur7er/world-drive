/**
 * Elevation (DEM) tiles: fetch, decode (Terrarium encoding), cache and sample.
 *
 * `ElevationSource` holds tiles of ONE zoom level (the near-field DEM, zoom 14
 * by default → ~3.3 m/px at 47°N with 512 px tiles) and answers point
 * queries in world coordinates. `fetchDemTile` is the low-level loader and can
 * be used directly for other zoom levels (far terrain).
 */
import { SOURCES, fillUrl } from '../core/config';
import { GeoFrame, tileKey } from '../core/geo';
import { decodeWebpLossless } from './webpLossless';

export interface DemTile {
  z: number;
  x: number;
  y: number;
  /** pixels per side */
  size: number;
  /** row-major heights in metres, size*size; pixel (i,j) covers the area [i,i+1]×[j,j+1]/size of the tile */
  data: Float32Array;
  min: number;
  max: number;
}

let scratchCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
let scratchCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;

function getScratch(size: number) {
  if (!scratchCanvas || scratchCanvas.width !== size) {
    scratchCanvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(size, size)
        : Object.assign(document.createElement('canvas'), { width: size, height: size });
    scratchCtx = (scratchCanvas as OffscreenCanvas).getContext('2d', {
      willReadFrequently: true,
    }) as OffscreenCanvasRenderingContext2D;
  }
  return scratchCtx!;
}

/** Decode Terrarium RGB (height = R*256 + G + B/256 - 32768) from RGBA bytes. */
export function decodeTerrarium(rgba: Uint8ClampedArray | Uint8Array, out?: Float32Array): Float32Array {
  const n = rgba.length >> 2;
  const h = out ?? new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    h[i] = rgba[p] * 256 + rgba[p + 1] + rgba[p + 2] / 256 - 32768;
  }
  return h;
}

/** Fetch + decode one DEM tile. Rejects on network / HTTP errors. */
export async function fetchDemTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<DemTile> {
  const n = 2 ** z;
  const xx = ((x % n) + n) % n;
  const res = await fetch(fillUrl(SOURCES.elevation.url, z, xx, y), { signal });
  if (!res.ok) throw new Error(`DEM ${z}/${x}/${y}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const { size, data } = decodeDemBytes(bytes) ?? (await decodeDemViaCanvas(bytes));
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { z, x, y, size, data, min, max };
}

/**
 * Exact decode of a lossless-WebP Terrarium tile without touching a canvas.
 * This matters: browsers with fingerprinting protection (Brave, Safari, Firefox)
 * add ±1 noise to canvas read-backs, which turns into ±256 m spikes in a
 * height tile. Returns null if the bytes are not a lossless WebP.
 */
export function decodeDemBytes(bytes: Uint8Array): { size: number; data: Float32Array } | null {
  const img = decodeWebpLossless(bytes);
  if (!img || img.width !== img.height) return null;
  const argb = img.argb;
  const data = new Float32Array(argb.length);
  for (let i = 0; i < argb.length; i++) {
    const p = argb[i];
    data[i] = ((p >>> 16) & 255) * 256 + ((p >>> 8) & 255) + (p & 255) / 256 - 32768;
  }
  return { size: img.width, data };
}

/**
 * Fallback for tile formats we cannot decode ourselves (lossy WebP, PNG):
 * browser decode + canvas read-back, followed by a repair pass for the
 * read-back noise some browsers inject.
 */
async function decodeDemViaCanvas(bytes: Uint8Array): Promise<{ size: number; data: Float32Array }> {
  const bmp = await createImageBitmap(new Blob([bytes as BlobPart]), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const size = bmp.width;
  const ctx = getScratch(size);
  ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const data = decodeTerrarium(ctx.getImageData(0, 0, size, size).data);
  despike(data, size);
  return { size, data };
}

/**
 * Replace isolated outliers (a pixel far from the median of its neighbours)
 * by that median. Read-back noise of ±1 in the high byte shows up as ±256 m.
 */
function despike(h: Float32Array, size: number): void {
  const nb = new Float64Array(8);
  for (let j = 0; j < size; j++)
    for (let i = 0; i < size; i++) {
      let k = 0;
      for (let dj = -1; dj <= 1; dj++)
        for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue;
          const ii = i + di;
          const jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= size || jj >= size) continue;
          nb[k++] = h[jj * size + ii];
        }
      const sorted = nb.subarray(0, k).sort();
      const med = sorted[k >> 1];
      if (Math.abs(h[j * size + i] - med) > 120) h[j * size + i] = med;
    }
}

/** Offsets (unit disc) for the smooth-height kernel: centre + two rings. */
const SMOOTH_TAPS: [number, number, number][] = (() => {
  const taps: [number, number, number][] = [[0, 0, 2]];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    taps.push([Math.cos(a) * 0.5, Math.sin(a) * 0.5, 1.5]);
  }
  for (let i = 0; i < 8; i++) {
    const a = ((i + 0.5) / 8) * Math.PI * 2;
    taps.push([Math.cos(a), Math.sin(a), 0.75]);
  }
  const sum = taps.reduce((s, t) => s + t[2], 0);
  for (const t of taps) t[2] /= sum;
  return taps;
})();

export class ElevationSource {
  readonly frame: GeoFrame;
  readonly zoom: number;
  readonly tileSize: number;
  /** world metres per DEM pixel */
  readonly pixelSize: number;
  private tiles = new Map<string, DemTile>();
  private pending = new Map<string, Promise<DemTile | null>>();
  /** global pixel → world: x = gx * pixelSize + originX (for pixel index gx in global pixel space) */
  private pxPerMerc: number;
  // last-tile cache for fast sampling
  private lastTx = -1;
  private lastTy = -1;
  private lastTile: DemTile | null = null;

  constructor(frame: GeoFrame, zoom: number = SOURCES.elevation.maxZoom) {
    this.frame = frame;
    this.zoom = zoom;
    this.tileSize = SOURCES.elevation.tileSize;
    this.pxPerMerc = 2 ** zoom * this.tileSize;
    this.pixelSize = frame.scale / this.pxPerMerc;
  }

  /** Load (or return cached) DEM tile. Resolves null if the tile could not be loaded. */
  ensureTile(tx: number, ty: number): Promise<DemTile | null> {
    const key = tileKey(this.zoom, tx, ty);
    const have = this.tiles.get(key);
    if (have) return Promise.resolve(have);
    let p = this.pending.get(key);
    if (!p) {
      p = fetchDemTile(this.zoom, tx, ty)
        .then((t) => {
          this.tiles.set(key, t);
          this.pending.delete(key);
          this.lastTile = null;
          this.lastTx = -1;
          return t;
        })
        .catch((err) => {
          console.warn('[elevation]', err);
          this.pending.delete(key);
          return null;
        });
      this.pending.set(key, p);
    }
    return p;
  }

  /** Load every tile intersecting the world-space rectangle. */
  async ensureArea(minX: number, minZ: number, maxX: number, maxZ: number): Promise<void> {
    const a = this.frame.tileAt(minX, minZ, this.zoom);
    const b = this.frame.tileAt(maxX, maxZ, this.zoom);
    const jobs: Promise<unknown>[] = [];
    for (let ty = a.y; ty <= b.y; ty++) for (let tx = a.x; tx <= b.x; tx++) jobs.push(this.ensureTile(tx, ty));
    await Promise.all(jobs);
  }

  getTile(tx: number, ty: number): DemTile | undefined {
    return this.tiles.get(tileKey(this.zoom, tx, ty));
  }

  hasTile(tx: number, ty: number): boolean {
    return this.tiles.has(tileKey(this.zoom, tx, ty));
  }

  /** Drop tiles farther than `keep` tiles (Chebyshev) from the given tile. */
  prune(centerTx: number, centerTy: number, keep: number): void {
    for (const [key, t] of this.tiles) {
      if (Math.abs(t.x - centerTx) > keep || Math.abs(t.y - centerTy) > keep) this.tiles.delete(key);
    }
    this.lastTile = null;
    this.lastTx = -1;
  }

  /** Height of global DEM pixel (gi, gj); NaN if its tile is not loaded. */
  private pixel(gi: number, gj: number): number {
    const ts = this.tileSize;
    const tx = Math.floor(gi / ts);
    const ty = Math.floor(gj / ts);
    let tile: DemTile | null | undefined;
    if (tx === this.lastTx && ty === this.lastTy) tile = this.lastTile;
    else {
      tile = this.tiles.get(tileKey(this.zoom, tx, ty));
      if (tile) {
        this.lastTx = tx;
        this.lastTy = ty;
        this.lastTile = tile;
      }
    }
    if (!tile) return NaN;
    return tile.data[(gj - ty * ts) * ts + (gi - tx * ts)];
  }

  /**
   * Bilinear height at a world position from the raw DEM. Returns NaN if the
   * containing tile is not loaded. At tile borders where the neighbour is
   * missing the edge value is extended.
   */
  sampleRaw(x: number, z: number): number {
    const fx = this.frame.xToMerc(x) * this.pxPerMerc - 0.5;
    const fz = this.frame.zToMerc(z) * this.pxPerMerc - 0.5;
    const i0 = Math.floor(fx);
    const j0 = Math.floor(fz);
    const u = fx - i0;
    const v = fz - j0;
    let h00 = this.pixel(i0, j0);
    let h10 = this.pixel(i0 + 1, j0);
    let h01 = this.pixel(i0, j0 + 1);
    let h11 = this.pixel(i0 + 1, j0 + 1);
    if (h00 !== h00 || h10 !== h10 || h01 !== h01 || h11 !== h11) {
      // some corner missing: fall back to whichever is the pixel containing the point
      const c = this.pixel(Math.round(fx), Math.round(fz));
      if (c !== c) return NaN;
      if (h00 !== h00) h00 = c;
      if (h10 !== h10) h10 = c;
      if (h01 !== h01) h01 = c;
      if (h11 !== h11) h11 = c;
    }
    return (h00 * (1 - u) + h10 * u) * (1 - v) + (h01 * (1 - u) + h11 * u) * v;
  }

  /**
   * Low-pass filtered height: weighted average over a disc of `radius` metres.
   * Depends only on position (not on which tile asks), so it is seamless
   * across chunk borders as long as the neighbouring DEM tiles are loaded.
   * Used for road profiles. Returns NaN if the centre is not loaded.
   */
  sampleSmooth(x: number, z: number, radius = 9): number {
    const c = this.sampleRaw(x, z);
    if (c !== c) return NaN;
    let sum = 0;
    for (let i = 0; i < SMOOTH_TAPS.length; i++) {
      const t = SMOOTH_TAPS[i];
      const h = this.sampleRaw(x + t[0] * radius, z + t[1] * radius);
      sum += (h === h ? h : c) * t[2];
    }
    return sum;
  }
}
