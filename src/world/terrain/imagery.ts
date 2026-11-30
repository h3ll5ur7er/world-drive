/**
 * Imagery (orthophoto / satellite) tile loading for the terrain.
 *
 *  - provider selection per tile (SWISSIMAGE inside Switzerland, Esri elsewhere),
 *  - blank / placeholder detection with fallback (other provider, then parent tile crop),
 *  - a small compressed-blob cache shared by all users (dedups parent fetches),
 *  - a prioritised request queue with a concurrency cap and cancellation.
 *
 * Every successful load resolves to a 256×256 ImageBitmap (row 0 = north).
 */
import { SOURCES, fillUrl, inBbox } from '../../core/config';
import { mercXToLon, mercYToLat, type GeoFrame } from '../../core/geo';
import type { ImageryChoice } from '../../core/types';

export const TILE_PX = 256;

export type ProviderId = 'swissimage' | 'esri' | 's2cloudless';

export interface Provider {
  id: ProviderId;
  url: string;
  maxZoom: number;
  attribution: string;
}

export const PROVIDERS: Record<ProviderId, Provider> = {
  swissimage: { id: 'swissimage', ...SOURCES.imagery.swissimage },
  esri: { id: 'esri', ...SOURCES.imagery.esri },
  s2cloudless: { id: 's2cloudless', ...SOURCES.imagery.s2cloudless },
};

/**
 * Very coarse outline of Switzerland + Liechtenstein (lon, lat), clockwise from
 * Basel. SWISSIMAGE serves upsampled low-resolution imagery outside this area,
 * so tiles at zoom ≥ 15 that do not touch it are taken from Esri instead.
 * Accuracy ~1–2 km, which is fine: SWISSIMAGE coverage extends a bit past the border.
 */
const CH_OUTLINE: number[] = [
  7.56, 47.58, 7.69, 47.61, 7.8, 47.56, 8.07, 47.56, 8.23, 47.61, 8.42, 47.57, 8.55, 47.64, 8.47, 47.76, 8.62, 47.81,
  8.73, 47.75, 8.87, 47.67, 9.18, 47.67, 9.53, 47.54, 9.68, 47.46, 9.65, 47.28, 9.62, 47.06, 9.88, 47.03, 10.12,
  46.84, 10.36, 46.93, 10.49, 47.0, 10.5, 46.86, 10.48, 46.62, 10.45, 46.53, 10.25, 46.62, 10.05, 46.55, 10.17, 46.4,
  10.16, 46.22, 9.98, 46.36, 9.7, 46.3, 9.52, 46.31, 9.45, 46.48, 9.28, 46.42, 9.19, 46.15, 9.08, 46.05, 9.03, 45.81,
  8.86, 45.95, 8.71, 46.1, 8.62, 46.15, 8.45, 46.3, 8.25, 46.38, 8.12, 46.2, 7.98, 45.98, 7.86, 45.91, 7.66, 45.96,
  7.45, 45.93, 7.17, 45.85, 7.03, 45.91, 6.94, 46.04, 6.82, 46.13, 6.79, 46.4, 6.55, 46.43, 6.24, 46.3, 6.31, 46.25,
  6.17, 46.15, 5.95, 46.13, 6.05, 46.25, 6.1, 46.32, 6.06, 46.45, 6.15, 46.59, 6.42, 46.75, 6.45, 46.87, 6.7, 47.05,
  6.85, 47.17, 6.95, 47.27, 6.93, 47.43, 7.01, 47.51, 7.2, 47.5, 7.25, 47.43, 7.42, 47.43, 7.52, 47.53,
];

function pointInOutline(lon: number, lat: number): boolean {
  const p = CH_OUTLINE;
  let inside = false;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
    const xi = p[i], yi = p[i + 1], xj = p[j], yj = p[j + 1];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** True if XYZ tile (z,x,y) plausibly touches Switzerland/Liechtenstein. */
export function tileTouchesSwitzerland(z: number, x: number, y: number): boolean {
  const n = 2 ** z;
  const lon0 = mercXToLon(x / n), lon1 = mercXToLon((x + 1) / n);
  const lat0 = mercYToLat((y + 1) / n), lat1 = mercYToLat(y / n);
  // ~1.5 km margin
  const mLat = 0.014, mLon = 0.02;
  for (let a = 0; a <= 2; a++)
    for (let b = 0; b <= 2; b++) {
      const lon = lon0 - mLon + ((lon1 - lon0 + 2 * mLon) * a) / 2;
      const lat = lat0 - mLat + ((lat1 - lat0 + 2 * mLat) * b) / 2;
      if (pointInOutline(lon, lat)) return true;
    }
  // tile larger than the country / containing an outline vertex
  const p = CH_OUTLINE;
  for (let i = 0; i < p.length; i += 2) if (p[i] >= lon0 && p[i] <= lon1 && p[i + 1] >= lat0 && p[i + 1] <= lat1) return true;
  return false;
}

export function primaryProvider(choice: ImageryChoice, frame: GeoFrame): ProviderId {
  if (choice === 'esri' || choice === 's2cloudless' || choice === 'swissimage') return choice;
  return inBbox(frame.lon0, frame.lat0, SOURCES.imagery.swissimage.bbox) ? 'swissimage' : 'esri';
}

// ───────────────────────────── blob cache ─────────────────────────────

class HttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`HTTP ${status} ${url}`);
  }
}

const BLOB_CACHE_MAX = 320;
const blobCache = new Map<string, Promise<Blob>>();

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), rej(new DOMException('aborted', 'AbortError'))), { once: true });
  });
}

async function fetchBlobRaw(url: string): Promise<Blob> {
  // Not tied to a caller's AbortSignal: the blob may be shared by several requests.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
      if (!res.ok) throw new HttpError(res.status, url);
      return await res.blob();
    } catch (e) {
      lastErr = e;
      if (e instanceof HttpError && e.status >= 400 && e.status < 500) break;
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  throw lastErr;
}

function fetchBlob(url: string, signal: AbortSignal): Promise<Blob> {
  let p = blobCache.get(url);
  if (p) {
    // refresh LRU position
    blobCache.delete(url);
    blobCache.set(url, p);
  } else {
    p = fetchBlobRaw(url);
    blobCache.set(url, p);
    p.catch(() => blobCache.delete(url));
    if (blobCache.size > BLOB_CACHE_MAX) blobCache.delete(blobCache.keys().next().value!);
  }
  if (signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  return new Promise((res, rej) => {
    const onAbort = () => rej(new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    p!.then(
      (b) => (signal.removeEventListener('abort', onAbort), res(b)),
      (e) => (signal.removeEventListener('abort', onAbort), rej(e)),
    );
  });
}

// ───────────────────────────── blank detection ─────────────────────────────

let probeCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
function getProbe() {
  if (!probeCtx) {
    const c: OffscreenCanvas | HTMLCanvasElement =
      typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : Object.assign(document.createElement('canvas'), { width: 8, height: 8 });
    probeCtx = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
  }
  return probeCtx;
}

/** 'white' = empty SWISSIMAGE-style tile, 'placeholder' = Esri "Map data not yet available" grey, 'ok' otherwise. */
function classify(bmp: ImageBitmap): 'ok' | 'white' | 'placeholder' {
  const ctx = getProbe();
  ctx.clearRect(0, 0, 8, 8);
  ctx.drawImage(bmp, 0, 0, 8, 8);
  const d = ctx.getImageData(0, 0, 8, 8).data;
  let white = 0, grey = 0, transparent = 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    if (d[i + 3] < 16) transparent++;
    else if (r > 246 && g > 246 && b > 246) white++;
    else if (Math.abs(r - 204) < 6 && Math.abs(g - 204) < 6 && Math.abs(b - 204) < 6) grey++;
  }
  if (white + transparent >= 58) return 'white';
  if (grey >= 54) return 'placeholder';
  return 'ok';
}

async function crop(src: ImageBitmap, sx: number, sy: number, sw: number, sh: number): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(src, sx, sy, sw, sh, { resizeWidth: TILE_PX, resizeHeight: TILE_PX, resizeQuality: 'medium' });
  } finally {
    src.close();
  }
}

// ───────────────────────────── service ─────────────────────────────

export class ImageryService {
  readonly frame: GeoFrame;
  primary: ProviderId;
  /** providers that delivered at least one tile since the last setChoice */
  readonly used = new Set<ProviderId>();
  stats = { loaded: 0, failed: 0, fallbacks: 0 };

  constructor(frame: GeoFrame, choice: ImageryChoice) {
    this.frame = frame;
    this.primary = primaryProvider(choice, frame);
  }

  setChoice(choice: ImageryChoice): void {
    this.primary = primaryProvider(choice, this.frame);
    this.used.clear();
  }

  /** Best zoom available from the primary provider (detail patch). */
  maxZoom(): number {
    return PROVIDERS[this.primary].maxZoom;
  }

  attribution(): string {
    const ids = this.used.size ? [...this.used] : [this.primary];
    return ids.map((id) => PROVIDERS[id].attribution).join(' · ');
  }

  /** Load one 256² tile at (z,x,y), with provider fallback. Rejects on failure or abort. */
  loadTile(z: number, x: number, y: number, signal: AbortSignal): Promise<ImageBitmap> {
    let prov = this.primary;
    if (prov === 'swissimage' && z >= 15 && !tileTouchesSwitzerland(z, x, y)) prov = 'esri';
    return this.loadFrom(prov, z, x, y, signal, 0);
  }

  private async loadFrom(prov: ProviderId, z: number, x: number, y: number, signal: AbortSignal, depth: number): Promise<ImageBitmap> {
    const P = PROVIDERS[prov];
    if (z > P.maxZoom) {
      const dz = z - P.maxZoom;
      const s = TILE_PX >> dz;
      const parent = await this.loadFrom(prov, P.maxZoom, x >> dz, y >> dz, signal, depth);
      return crop(parent, (x & ((1 << dz) - 1)) * s, (y & ((1 << dz) - 1)) * s, s, s);
    }
    let bmp: ImageBitmap;
    try {
      const blob = await fetchBlob(fillUrl(P.url, z, x, y), signal);
      bmp = await createImageBitmap(blob);
    } catch (e) {
      if (signal.aborted) throw e;
      // SWISSIMAGE / Sentinel-2 failing → Esri for this tile
      if (prov !== 'esri') {
        this.stats.fallbacks++;
        return this.loadFrom('esri', z, x, y, signal, depth);
      }
      // missing tile (no data at this zoom) → upsample the parent; network errors are retried later by the caller
      if (e instanceof HttpError && e.status === 404 && depth < 3 && z > 2) return this.parentCrop(prov, z, x, y, signal, depth);
      this.stats.failed++;
      throw e;
    }
    if (signal.aborted) {
      bmp.close();
      throw new DOMException('aborted', 'AbortError');
    }
    const kind = classify(bmp);
    if (kind !== 'ok') {
      bmp.close();
      this.stats.fallbacks++;
      if (prov === 'swissimage') return this.loadFrom('esri', z, x, y, signal, depth);
      if (depth < 4 && z > 2) return this.parentCrop(prov, z, x, y, signal, depth);
      throw new Error(`blank tile ${prov} ${z}/${x}/${y}`);
    }
    this.used.add(prov);
    this.stats.loaded++;
    return bmp;
  }

  private async parentCrop(prov: ProviderId, z: number, x: number, y: number, signal: AbortSignal, depth: number) {
    const parent = await this.loadFrom(prov, z - 1, x >> 1, y >> 1, signal, depth + 1);
    const h = TILE_PX / 2;
    return crop(parent, (x & 1) * h, (y & 1) * h, h, h);
  }
}

// ───────────────────────────── request queue ─────────────────────────────

export interface QueuedJob {
  /** world-space centre of what is requested, for nearest-first ordering */
  cx: number;
  cz: number;
  /** lower tiers go first; within a tier nearest first */
  tier: number;
  run(signal: AbortSignal): Promise<void>;
  /** set by the queue */
  ctrl?: AbortController;
  cancelled?: boolean;
  started?: boolean;
}

/** Tiers (lower = earlier). */
export const TIER = { firstPaint: 0, farCoarse: 1, nearBase: 2, detail: 3, farFine: 4, upgrade: 5 } as const;

export class TileQueue {
  focusX = 0;
  focusZ = 0;
  private pending: QueuedJob[] = [];
  private active = 0;
  constructor(readonly maxActive = 8) {}

  get size(): number {
    return this.pending.length + this.active;
  }

  add(job: QueuedJob): QueuedJob {
    job.cancelled = false;
    job.started = false;
    this.pending.push(job);
    this.pump();
    return job;
  }

  cancel(job: QueuedJob | null | undefined): void {
    if (!job || job.cancelled) return;
    job.cancelled = true;
    if (job.started) job.ctrl?.abort();
    else {
      const i = this.pending.indexOf(job);
      if (i >= 0) {
        this.pending[i] = this.pending[this.pending.length - 1];
        this.pending.pop();
      }
    }
  }

  private pump(): void {
    while (this.active < this.maxActive && this.pending.length) {
      let best = 0;
      let bestScore = Infinity;
      for (let i = 0; i < this.pending.length; i++) {
        const j = this.pending[i];
        const dx = j.cx - this.focusX, dz = j.cz - this.focusZ;
        const s = j.tier * 1e7 + Math.sqrt(dx * dx + dz * dz);
        if (s < bestScore) {
          bestScore = s;
          best = i;
        }
      }
      const job = this.pending[best];
      this.pending[best] = this.pending[this.pending.length - 1];
      this.pending.pop();
      job.started = true;
      job.ctrl = new AbortController();
      this.active++;
      job
        .run(job.ctrl.signal)
        .catch(() => {})
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }
}
