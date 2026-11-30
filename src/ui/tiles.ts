/**
 * In-memory OSM raster tile cache shared by the minimap, the big map and the
 * start-screen preview. Light-use by design (OSM tile usage policy): tiles are
 * only requested when drawn, at most MAX_CONCURRENT in flight, newest requests
 * first, stale queued requests dropped, LRU-capped and reused for the session.
 */
import { SOURCES, fillUrl } from '../core/config';

const MAX_CONCURRENT = 4;
const MAX_TILES = 320;
const STALE_MS = 1500;
const RETRY_MS = 15000;

interface Entry {
  key: string;
  z: number;
  x: number;
  y: number;
  img: HTMLImageElement | null;
  state: 0 | 1 | 2 | 3; // 0 queued, 1 loading, 2 ready, 3 failed
  lastWanted: number;
  failedAt: number;
}

export class TileCache {
  private map = new Map<string, Entry>();
  private queue: Entry[] = [];
  private inFlight = 0;
  private listeners = new Set<() => void>();
  readonly url: string;

  constructor(url: string = SOURCES.osmRaster.url) {
    this.url = url;
  }

  onLoad(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Returns the image if loaded, else schedules it (when `request`) and returns null. */
  get(z: number, x: number, y: number, request = true): HTMLImageElement | null {
    const n = 1 << z;
    if (y < 0 || y >= n) return null;
    x = ((x % n) + n) % n;
    const key = z + '/' + x + '/' + y;
    let e = this.map.get(key);
    const now = performance.now();
    if (e) {
      e.lastWanted = now;
      // refresh LRU position
      this.map.delete(key);
      this.map.set(key, e);
      if (e.state === 2) return e.img;
      if (e.state === 3 && request && now - e.failedAt > RETRY_MS) {
        e.state = 0;
        this.queue.push(e);
        this.pump();
      }
      return null;
    }
    if (!request) return null;
    e = { key, z, x, y, img: null, state: 0, lastWanted: now, failedAt: 0 };
    this.map.set(key, e);
    this.queue.push(e);
    this.evict();
    this.pump();
    return null;
  }

  private pump(): void {
    const now = performance.now();
    while (this.inFlight < MAX_CONCURRENT && this.queue.length) {
      const e = this.queue.pop()!; // LIFO: most recently wanted first
      if (e.state !== 0) continue;
      if (now - e.lastWanted > STALE_MS) {
        // nobody looked at it recently: forget it, it will be re-requested if needed
        this.map.delete(e.key);
        continue;
      }
      this.start(e);
    }
  }

  private start(e: Entry): void {
    e.state = 1;
    this.inFlight++;
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      e.img = img;
      e.state = 2;
      this.inFlight--;
      this.listeners.forEach((f) => f());
      this.pump();
    };
    img.onerror = () => {
      e.state = 3;
      e.failedAt = performance.now();
      this.inFlight--;
      this.pump();
    };
    img.src = fillUrl(this.url, e.z, e.x, e.y);
  }

  private evict(): void {
    if (this.map.size <= MAX_TILES) return;
    for (const [k, e] of this.map) {
      if (this.map.size <= MAX_TILES) break;
      if (e.state === 1) continue;
      this.map.delete(k);
    }
  }
}

let shared: TileCache | null = null;
export function osmTiles(): TileCache {
  return (shared ??= new TileCache());
}
