/**
 * OpenStreetMap traffic-control data from the Overpass API, one request per
 * zoom-14 chunk: signal / stop / give-way / crossing / mini-roundabout nodes
 * and ways with a maxspeed. Parsed into a compact form in world coordinates.
 *
 * Endpoints are tried in order (the first one that answers is remembered),
 * at most 2 requests run at once, 429/504 put an endpoint on cool-down and
 * a failed chunk is retried at most twice with back-off. Results are cached in
 * memory and (compact, lat/lon) in sessionStorage.
 */
import type { GeoFrame } from '../core/geo';
import { parseMaxspeed } from './region';

export type CtlKind = 'signals' | 'stop' | 'giveway' | 'crossing' | 'mini_roundabout';
/** crossing type: zebra = marked, uncontrolled (incl. Swiss "uncontrolled" zebras); signals = signalised; none = unmarked */
export type CrossingKind = 'none' | 'zebra' | 'signals';

export interface OsmCtl {
  id: number;
  x: number;
  z: number;
  kind: CtlKind;
  crossing: CrossingKind;
  /** direction tag relative to the OSM way: 1 forward, -1 backward, 0 untagged / both */
  dir: 1 | -1 | 0;
}

export interface OsmWay {
  id: number;
  /** flat x,z */
  xz: Float32Array;
  /** OSM node ids in order */
  ids: number[];
  /** limit in m/s along / against the way (0 = unknown) */
  fwd: number;
  back: number;
  name: string;
  highway: string;
}

export interface TileData {
  nodes: OsmCtl[];
  ways: OsmWay[];
}

const KIND: Record<string, CtlKind> = {
  traffic_signals: 'signals',
  stop: 'stop',
  give_way: 'giveway',
  crossing: 'crossing',
  mini_roundabout: 'mini_roundabout',
};

/** Compact cacheable form (lat/lon based so it survives a change of world frame). */
interface Compact {
  /** [id, lat, lon, kindCode, crossingCode, dir] */
  n: [number, number, number, number, number, number][];
  /** [id, fwd, back, name, highway, ids, latlon flat] */
  w: [number, number, number, string, string, number[], number[]][];
}
const KINDS: CtlKind[] = ['signals', 'stop', 'giveway', 'crossing', 'mini_roundabout'];
const CROSS: CrossingKind[] = ['none', 'zebra', 'signals'];

interface RawEl {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  tags?: Record<string, string>;
  nodes?: number[];
  geometry?: ({ lat: number; lon: number } | null)[];
}

function crossingOf(t: Record<string, string>): CrossingKind {
  const c = t.crossing ?? '';
  const mk = t['crossing:markings'];
  const sig = t['crossing:signals'];
  if (c === 'traffic_signals' || sig === 'yes') return 'signals';
  if (c === 'unmarked' || c === 'no' || mk === 'no') return 'none';
  if (c === 'zebra' || c === 'marked' || c === 'uncontrolled' || c === 'pelican' || c === 'toucan') return c === 'pelican' || c === 'toucan' ? 'signals' : 'zebra';
  if (t.crossing_ref === 'zebra' || (mk && mk !== 'no')) return 'zebra';
  return 'none';
}

function dirOf(t: Record<string, string>): 1 | -1 | 0 {
  const d = t.direction ?? t['traffic_signals:direction'] ?? t['stop:direction'] ?? t['give_way:direction'];
  return d === 'forward' ? 1 : d === 'backward' ? -1 : 0;
}

/** Overpass JSON → compact form. */
export function compactOverpass(json: { elements?: RawEl[] }): Compact {
  const out: Compact = { n: [], w: [] };
  for (const el of json.elements ?? []) {
    const t = el.tags ?? {};
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      let kind = KIND[t.highway ?? ''];
      if (!kind && (t.crossing === 'traffic_signals' || t.railway === 'crossing')) kind = 'crossing';
      if (!kind) continue;
      const cr = kind === 'crossing' || kind === 'signals' ? crossingOf(t) : 'none';
      out.n.push([el.id, el.lat, el.lon, KINDS.indexOf(kind), CROSS.indexOf(cr), dirOf(t)]);
    } else if (el.type === 'way' && el.geometry && el.nodes) {
      const base = parseMaxspeed(t.maxspeed) || parseMaxspeed(t['zone:maxspeed']);
      const fwd = parseMaxspeed(t['maxspeed:forward']) || base;
      const back = parseMaxspeed(t['maxspeed:backward']) || base;
      if (!fwd && !back) continue;
      const ll: number[] = [];
      const ids: number[] = [];
      for (let i = 0; i < el.geometry.length; i++) {
        const g = el.geometry[i];
        if (!g) continue;
        ll.push(Math.round(g.lat * 1e7) / 1e7, Math.round(g.lon * 1e7) / 1e7);
        ids.push(el.nodes[i] ?? 0);
      }
      if (ids.length < 2) continue;
      out.w.push([el.id, Math.round(fwd * 1000) / 1000, Math.round(back * 1000) / 1000, t.name ?? '', t.highway ?? '', ids, ll]);
    }
  }
  return out;
}

export function expandCompact(c: Compact, frame: GeoFrame): TileData {
  const nodes: OsmCtl[] = c.n.map(([id, lat, lon, k, cr, dir]) => {
    const p = frame.toLocal(lat, lon);
    return { id, x: p.x, z: p.z, kind: KINDS[k] ?? 'crossing', crossing: CROSS[cr] ?? 'none', dir: (dir === 1 ? 1 : dir === -1 ? -1 : 0) as 1 | -1 | 0 };
  });
  const ways: OsmWay[] = c.w.map(([id, fwd, back, name, highway, ids, ll]) => {
    const xz = new Float32Array(ids.length * 2);
    for (let i = 0; i < ids.length; i++) {
      const p = frame.toLocal(ll[i * 2], ll[i * 2 + 1]);
      xz[i * 2] = p.x;
      xz[i * 2 + 1] = p.z;
    }
    return { id, xz, ids, fwd, back, name, highway };
  });
  return { nodes, ways };
}

/** Overpass JSON → TileData in world coordinates. */
export function parseOverpass(json: { elements?: RawEl[] }, frame: GeoFrame): TileData {
  return expandCompact(compactOverpass(json), frame);
}

export function overpassQuery(s: number, w: number, n: number, e: number): string {
  const bb = `(${s.toFixed(6)},${w.toFixed(6)},${n.toFixed(6)},${e.toFixed(6)})`;
  return (
    `[out:json][timeout:25];(` +
    `node[highway~"^(traffic_signals|stop|give_way|crossing|mini_roundabout)$"]${bb};` +
    `node[crossing=traffic_signals]${bb};` +
    `way[highway][~"^(maxspeed|maxspeed:forward|maxspeed:backward|zone:maxspeed)$"~"."]${bb};` +
    `);out body geom qt;`
  );
}

export const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  // Switzerland only
  'https://overpass.osm.ch/api/interpreter',
];
const CH_BOX = [5.9, 45.8, 10.5, 47.85];

interface Job {
  key: string;
  s: number;
  w: number;
  n: number;
  e: number;
  resolve: (d: Compact | null) => void;
  round: number;
  /** earliest start (ms, performance.now) */
  notBefore: number;
}

export interface OverpassStats {
  requests: number;
  ok: number;
  failed: number;
  cached: number;
  endpoint: string;
}

/** Request queue for chunk data. `fetchFn` is injectable for tests. */
export class OverpassClient {
  readonly stats: OverpassStats = { requests: 0, ok: 0, failed: 0, cached: 0, endpoint: '' };
  private queue: Job[] = [];
  private running = 0;
  private aborts = new Set<AbortController>();
  private preferred = -1;
  private cooldown = new Float64Array(ENDPOINTS.length);
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private fetchFn: typeof fetch = (...a) => fetch(...a),
    private maxConcurrent = 2,
    private now: () => number = () => performance.now(),
  ) {}

  /** Bounding box in degrees; resolves with compact data, or null after the retries failed. */
  request(key: string, s: number, w: number, n: number, e: number): Promise<Compact | null> {
    const cached = readCache(key);
    if (cached) {
      this.stats.cached++;
      return Promise.resolve(cached);
    }
    return new Promise((resolve) => {
      this.queue.push({ key, s, w, n, e, resolve, round: 0, notBefore: 0 });
      this.pump();
    });
  }

  /** Move the job for `key` to the front (closest chunk first). */
  prioritise(keys: readonly string[]): void {
    const rank = (k: string) => {
      const i = keys.indexOf(k);
      return i < 0 ? 1e9 : i;
    };
    this.queue.sort((a, b) => rank(a.key) - rank(b.key));
  }

  get pending(): number {
    return this.queue.length + this.running;
  }

  private pump(): void {
    if (this.disposed) return;
    const t = this.now();
    let wait = Infinity;
    while (this.running < this.maxConcurrent) {
      const i = this.queue.findIndex((j) => j.notBefore <= t);
      if (i < 0) {
        for (const j of this.queue) wait = Math.min(wait, j.notBefore - t);
        break;
      }
      const job = this.queue.splice(i, 1)[0];
      this.running++;
      void this.run(job).then((res) => {
        this.running--;
        if (res === 'retry') {
          job.round++;
          if (job.round > 2) {
            this.stats.failed++;
            job.resolve(null);
          } else {
            job.notBefore = this.now() + (job.round === 1 ? 4000 : 15000);
            this.queue.push(job);
          }
        } else {
          this.stats.ok++;
          writeCache(job.key, res);
          job.resolve(res);
        }
        this.pump();
      });
    }
    if (wait < Infinity && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.pump();
      }, Math.max(50, wait));
    }
  }

  private order(job: Job): number[] {
    const ch = job.w >= CH_BOX[0] && job.e <= CH_BOX[2] && job.s >= CH_BOX[1] && job.n <= CH_BOX[3];
    const idx: number[] = [];
    if (this.preferred >= 0) idx.push(this.preferred);
    for (let i = 0; i < ENDPOINTS.length; i++) {
      if (i === this.preferred) continue;
      if (i === 3 && !ch) continue;
      idx.push(i);
    }
    return idx;
  }

  private async run(job: Job): Promise<Compact | 'retry'> {
    const q = overpassQuery(job.s, job.w, job.n, job.e);
    const body = 'data=' + encodeURIComponent(q);
    for (const i of this.order(job)) {
      if (this.disposed) return 'retry';
      if (this.cooldown[i] > this.now()) continue;
      const ac = new AbortController();
      this.aborts.add(ac);
      // endpoints that never answered get a short leash; the known-good one more time for the query itself
      const to = setTimeout(() => ac.abort(), i === this.preferred ? 30000 : 15000);
      this.stats.requests++;
      try {
        const r = await this.fetchFn(ENDPOINTS[i], {
          method: 'POST',
          body,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: ac.signal,
        });
        if (r.status === 429 || r.status === 504 || r.status === 503) {
          this.cooldown[i] = this.now() + 30000;
          continue;
        }
        if (!r.ok) continue;
        const json = (await r.json()) as { elements?: RawEl[]; remark?: string };
        if (!json || !Array.isArray(json.elements)) continue;
        // a runtime error/timeout on the server returns 200 with a remark and partial data
        if (json.remark && /runtime error|timed out/i.test(json.remark)) {
          this.cooldown[i] = this.now() + 10000;
          continue;
        }
        this.preferred = i;
        this.stats.endpoint = ENDPOINTS[i];
        return compactOverpass(json);
      } catch {
        // network error / CORS / abort: try the next endpoint
      } finally {
        clearTimeout(to);
        this.aborts.delete(ac);
      }
    }
    return 'retry';
  }

  dispose(): void {
    this.disposed = true;
    for (const ac of this.aborts) ac.abort();
    this.aborts.clear();
    if (this.timer) clearTimeout(this.timer);
    for (const j of this.queue) j.resolve(null);
    this.queue.length = 0;
  }
}

const CACHE_PREFIX = 'wd-signs-v1:';

function readCache(key: string): Compact | null {
  try {
    const s = globalThis.sessionStorage?.getItem(CACHE_PREFIX + key);
    return s ? (JSON.parse(s) as Compact) : null;
  } catch {
    return null;
  }
}

function writeCache(key: string, c: Compact): void {
  try {
    globalThis.sessionStorage?.setItem(CACHE_PREFIX + key, JSON.stringify(c));
  } catch {
    // quota: drop older entries and give up silently
    try {
      const ss = globalThis.sessionStorage;
      if (!ss) return;
      for (let i = ss.length - 1; i >= 0; i--) {
        const k = ss.key(i);
        if (k && k.startsWith(CACHE_PREFIX)) ss.removeItem(k);
      }
    } catch {
      /* ignore */
    }
  }
}

export type { Compact as OverpassCompact };
