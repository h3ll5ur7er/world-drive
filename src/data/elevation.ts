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
  /** set when the tile was made from a coarser zoom level (the server has no data this deep): that zoom, or -1 for open sea */
  from?: number;
}

/** A tile the server does not have (HTTP 404): no data at this zoom level, or open sea. */
export class DemMissingError extends Error {}

/** tiles the server said it does not have, so nobody asks again */
const missing = new Set<string>();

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
  const key = tileKey(z, xx, y);
  if (missing.has(key)) throw new DemMissingError(`DEM ${z}/${x}/${y}: HTTP 404`);
  const res = await fetch(fillUrl(SOURCES.elevation.url, z, xx, y), { signal });
  if (res.status === 404) {
    missing.add(key);
    throw new DemMissingError(`DEM ${z}/${x}/${y}: HTTP 404`);
  }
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

// ───────────── tiles from a coarser zoom level ─────────────
//
// The server only has the deepest zoom levels where a detailed national elevation model exists (most of Europe,
// North America, Japan, Australia …). Everywhere else the data ends at zoom 12: the global 30 m surface model,
// which includes roofs and tree tops. A missing tile is therefore made from its ancestor: cut out, cleaned of
// buildings (where it is a surface model) and enlarged smoothly.

/** do not go further up than this for an ancestor: nothing there means open sea */
const FALLBACK_MIN_ZOOM = 9;
/** up to this zoom the data is the global surface model (roofs, tree tops) rather than bare ground */
const SURFACE_MODEL_ZOOM = 12;
/** ancestor pixels read around the cut-out, so that neighbouring tiles compute the same values at their common border */
const FALLBACK_MARGIN = 16;
/** half the width (m) of what counts as "a building, not a hill" in a surface model */
const OPEN_RADIUS_M = 70;
/** how much (m) of the height above the cleaned surface is kept: enough for embankments, causeways and quays */
const OPEN_KEEP = 2.5;
/**
 * Tower districts are too wide for that: in a surface model a quarter of high-rises reads as a plateau tens of
 * metres above its streets, because the sensor (30 m pixels) never saw a street between them. Where the map knows
 * that towers stand (BuiltUpProvider), everything narrower than twice this radius (m) that stands above its
 * surroundings is taken off as well. Slopes are kept as they are; a hill narrower than that under such a district
 * is lost, which is the lesser evil there. Everything else is not touched: packed low houses raise a surface model
 * evenly and leave it as good as the ground under them (cutting there would level real hills, e.g. Istanbul's).
 */
const BUILT_RADIUS_M = 280;
/** share of the surroundings under towers from which this starts / at which it has its full width */
const BUILT_D0 = 0.03;
const BUILT_D1 = 0.15;
/** "the surroundings": a window this far (m) each way, weighted towards its centre */
const BUILT_REACH_M = 210;
/** the surface model is flat at sea level over water: up to this height (m) a pixel is water */
const BUILT_WATER = 0.5;
/** smoothing passes over the wide cleaning (its square windows leave corners) */
const BUILT_SMOOTH = 6;
/** ancestor pixels read around the cut-out on top of twice the radius (smoothing, enlargement) */
const BUILT_MARGIN_EXTRA = 12;

/**
 * Share (0…1) of each cell of an n×n raster (row-major, north first) of tile (tx,ty) at the source's zoom that
 * stands under towers. null = not known (taken as none).
 * Must be a pure function of the place, so that neighbouring tiles agree.
 */
export type BuiltUpProvider = (tx: number, ty: number, n: number) => Promise<Float32Array | null>;

const ancestors = new Map<string, Promise<DemTile | null>>();

/** An ancestor tile (cached, a few are kept); null if the server has none. */
function ancestorTile(z: number, x: number, y: number): Promise<DemTile | null> {
  const n = 2 ** z;
  if (y < 0 || y >= n) return Promise.resolve(null);
  const xx = ((x % n) + n) % n;
  const key = tileKey(z, xx, y);
  let p = ancestors.get(key);
  if (p) {
    // most recently used last
    ancestors.delete(key);
    ancestors.set(key, p);
    return p;
  }
  p = fetchDemTile(z, xx, y).catch((err) => {
    if (err instanceof DemMissingError) return null;
    ancestors.delete(key);
    throw err;
  });
  ancestors.set(key, p);
  if (ancestors.size > 12) ancestors.delete(ancestors.keys().next().value!);
  return p;
}

function minMaxFilter(src: Float32Array, side: number, r: number, max: boolean): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let pass = 0; pass < 2; pass++) {
    const a = pass ? tmp : src;
    const b = pass ? out : tmp;
    const step = pass ? side : 1;
    for (let j = 0; j < side; j++)
      for (let i = 0; i < side; i++) {
        const k = pass ? i : j; // the fixed coordinate
        const t = pass ? j : i; // the one the window runs along
        const base = pass ? k : k * side;
        let v = a[base + t * step];
        const lo = t - r < 0 ? 0 : t - r;
        const hi = t + r >= side ? side - 1 : t + r;
        for (let q = lo; q <= hi; q++) {
          const w = a[base + q * step];
          if (max ? w > v : w < v) v = w;
        }
        b[base + t * step] = v;
      }
  }
  return out;
}

function blur121(h: Float32Array, side: number): void {
  const tmp = new Float32Array(h.length);
  for (let pass = 0; pass < 2; pass++) {
    const a = pass ? tmp : h;
    const b = pass ? h : tmp;
    const step = pass ? side : 1;
    for (let k = 0; k < side; k++) {
      const base = pass ? k : k * side;
      for (let t = 0; t < side; t++) {
        const c = a[base + t * step];
        const l = t > 0 ? a[base + (t - 1) * step] : c;
        const r = t < side - 1 ? a[base + (t + 1) * step] : c;
        b[base + t * step] = (l + 2 * c + r) * 0.25;
      }
    }
  }
}

/** Mean over a (2r+1)² window, twice (a smooth, compact kernel reaching 2r pixels). */
function boxBlur2(h: Float32Array, side: number, r: number): void {
  const tmp = new Float32Array(h.length);
  for (let rep = 0; rep < 2; rep++)
    for (let pass = 0; pass < 2; pass++) {
      const a = pass ? tmp : h;
      const b = pass ? h : tmp;
      const step = pass ? side : 1;
      for (let k = 0; k < side; k++) {
        const base = pass ? k : k * side;
        let sum = 0;
        let cnt = 0;
        for (let t = 0; t <= r && t < side; t++) { sum += a[base + t * step]; cnt++; }
        for (let t = 0; t < side; t++) {
          b[base + t * step] = sum / cnt;
          const add = t + r + 1;
          const sub = t - r;
          if (add < side) { sum += a[base + add * step]; cnt++; }
          if (sub >= 0) { sum -= a[base + sub * step]; cnt--; }
        }
      }
    }
}

/**
 * Tower districts (see BUILT_RADIUS_M): lowers `h` (the cut-out after the narrow cleaning, radius `r0` pixels) to
 * the lower envelope of the raw cut-out `region`, as wide as the surroundings are towers. `towers`: share of each
 * pixel under them; `maxR`, `reach`: BUILT_RADIUS_M and BUILT_REACH_M in pixels. Every value depends only on the
 * pixels within 2·maxR + BUILT_SMOOTH of it (and `reach` ≤ 2·maxR).
 */
function cleanBuiltUp(h: Float32Array, region: Float32Array, side: number, r0: number, towers: Float32Array, maxR: number, reach: number): void {
  const n = h.length;
  // the width of the cleaning at each pixel
  const rho = towers.slice();
  boxBlur2(rho, side, Math.max(1, Math.min(maxR, Math.round(reach / 2))));
  let any = false;
  for (let i = 0; i < n; i++) {
    let t = (rho[i] - BUILT_D0) / (BUILT_D1 - BUILT_D0);
    t = t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
    rho[i] = t * maxR;
    if (rho[i] > r0) any = true;
  }
  if (!any) return;
  // the cleaning at doubling widths; each pixel takes the width its surroundings ask for
  const radii: number[] = [];
  for (let r = r0 * 2; r < maxR; r *= 2) radii.push(r);
  radii.push(maxR);
  // (water is no ground to come down to: a pier, a small island or a headland keeps its own level)
  // (nor is the pixel on the shore, which is half water)
  const land = region.slice();
  for (let j = 0; j < side; j++)
    for (let i = 0; i < side; i++) {
      let wet = false;
      for (let dj = -1; dj <= 1 && !wet; dj++)
        for (let di = -1; di <= 1; di++) {
          const jj = j + dj, ii = i + di;
          if (jj >= 0 && jj < side && ii >= 0 && ii < side && region[jj * side + ii] <= BUILT_WATER) { wet = true; break; }
        }
      if (wet) land[j * side + i] = Infinity;
    }
  let prevR = r0;
  let prev: Float32Array = h.slice();
  const out = h.slice();
  for (const R of radii) {
    const lo = minMaxFilter(land, side, R, false);
    for (let i = 0; i < n; i++) if (lo[i] === Infinity) lo[i] = region[i];
    const o = minMaxFilter(lo, side, R, true);
    for (let k = 0; k < BUILT_SMOOTH; k++) blur121(o, side);
    for (let i = 0; i < n; i++) {
      // (never above the narrower cleaning: the surface model errs upwards)
      if (o[i] > prev[i]) o[i] = prev[i];
      if (rho[i] <= prevR) continue;
      const t = rho[i] >= R ? 1 : (rho[i] - prevR) / (R - prevR);
      out[i] = prev[i] + (o[i] - prev[i]) * t;
    }
    prev = o;
    prevR = R;
  }
  h.set(out);
}

/**
 * Enlarge a square cut-out of a coarser tile `factor` times.
 *
 * `region` is `side`×`side` pixels: the wanted area plus `margin` pixels all round. The result covers the wanted
 * area only, at (side − 2·margin)·factor pixels per side. With `openRadius` > 0 (pixels) the cut-out is first
 * cleaned of everything narrower than 2·openRadius+1 pixels that stands above its surroundings (buildings, trees:
 * a morphological opening, of which `OPEN_KEEP` metres are kept) and smoothed. The enlargement is a cubic B-spline:
 * smooth, without overshoot.
 *
 * `built` (where the map knows towers stand: their share per pixel of the cut-out, and BUILT_RADIUS_M /
 * BUILT_REACH_M in pixels) widens the cleaning in tower districts, see cleanBuiltUp().
 *
 * Every output value depends only on the pixels within 2·openRadius + 4 of it (2·built.radius + BUILT_MARGIN_EXTRA
 * with `built`), so two neighbouring cut-outs (with a margin at least that wide) agree exactly along their common
 * border.
 */
export function enlargeDem(
  region: Float32Array,
  side: number,
  margin: number,
  factor: number,
  openRadius = 0,
  built?: { towers: Float32Array; radius: number; reach: number },
): Float32Array {
  let h = region;
  if (openRadius > 0) {
    const opened = minMaxFilter(minMaxFilter(region, side, openRadius, false), side, openRadius, true);
    h = new Float32Array(region.length);
    for (let i = 0; i < h.length; i++) {
      const d = region[i] - opened[i];
      h[i] = opened[i] + OPEN_KEEP * (1 - Math.exp(-d / OPEN_KEEP));
    }
    if (built) cleanBuiltUp(h, region, side, openRadius, built.towers, built.radius, built.reach);
    blur121(h, side);
    blur121(h, side);
  }
  const inner = side - 2 * margin;
  const n = inner * factor;
  // per output index: first of the four source pixels, and their weights
  const idx = new Int32Array(n);
  const wt = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const u = (i + 0.5) / factor - 0.5 + margin;
    const i0 = Math.floor(u);
    const t = u - i0;
    idx[i] = i0 - 1;
    const t2 = t * t;
    const t3 = t2 * t;
    wt[i * 4] = (1 - 3 * t + 3 * t2 - t3) / 6;
    wt[i * 4 + 1] = (4 - 6 * t2 + 3 * t3) / 6;
    wt[i * 4 + 2] = (1 + 3 * t + 3 * t2 - 3 * t3) / 6;
    wt[i * 4 + 3] = t3 / 6;
  }
  // rows first (side × n), then columns
  const rows = new Float32Array(side * n);
  for (let j = 0; j < side; j++) {
    const o = j * side;
    for (let i = 0; i < n; i++) {
      const a = o + idx[i];
      rows[j * n + i] = h[a] * wt[i * 4] + h[a + 1] * wt[i * 4 + 1] + h[a + 2] * wt[i * 4 + 2] + h[a + 3] * wt[i * 4 + 3];
    }
  }
  const out = new Float32Array(n * n);
  for (let j = 0; j < n; j++) {
    const a = idx[j] * n;
    const w0 = wt[j * 4];
    const w1 = wt[j * 4 + 1];
    const w2 = wt[j * 4 + 2];
    const w3 = wt[j * 4 + 3];
    for (let i = 0; i < n; i++) out[j * n + i] = rows[a + i] * w0 + rows[a + n + i] * w1 + rows[a + 2 * n + i] * w2 + rows[a + 3 * n + i] * w3;
  }
  return out;
}

/**
 * A tile the server does not have, made from the nearest ancestor that exists. `pixelSize` is the size of one
 * pixel of the wanted tile in metres. Flat sea level if there is no ancestor either.
 */
async function fallbackDemTile(z: number, x: number, y: number, pixelSize: number, builtUp?: BuiltUpProvider | null): Promise<DemTile> {
  const ts = SOURCES.elevation.tileSize;
  for (let dz = 1; z - dz >= FALLBACK_MIN_ZOOM; dz++) {
    const pz = z - dz;
    const f = 2 ** dz;
    const inner = ts / f;
    const px = Math.floor(x / f);
    const py = Math.floor(y / f);
    const own = await ancestorTile(pz, px, py);
    if (!own) continue;
    const r = pz <= SURFACE_MODEL_ZOOM ? Math.max(2, Math.min(5, Math.round(OPEN_RADIUS_M / (pixelSize * f)))) : 0;
    // the wide cleaning of dense quarters (where the map is known)
    const wideR = r > 0 && builtUp ? Math.max(2 * r, Math.round(BUILT_RADIUS_M / (pixelSize * f))) : 0;
    const m = wideR ? Math.max(FALLBACK_MARGIN, 2 * wideR + BUILT_MARGIN_EXTRA) : FALLBACK_MARGIN;
    const side = inner + 2 * m;
    // top-left of the cut-out in the ancestor zoom's global pixel grid
    const g0x = x * inner - m;
    const g0y = y * inner - m;
    const tx0 = Math.floor(g0x / ts);
    const ty0 = Math.floor(g0y / ts);
    const tx1 = Math.floor((g0x + side - 1) / ts);
    const ty1 = Math.floor((g0y + side - 1) / ts);
    const around = new Map<string, DemTile | null>();
    const jobs: Promise<void>[] = [];
    for (let ty = ty0; ty <= ty1; ty++)
      for (let tx = tx0; tx <= tx1; tx++)
        jobs.push(
          ancestorTile(pz, tx, ty)
            .catch(() => null)
            .then((t) => void around.set(tx + '/' + ty, t)),
        );
    await Promise.all(jobs);
    const region = new Float32Array(side * side);
    for (let j = 0; j < side; j++) {
      const gy = g0y + j;
      const ty = Math.floor(gy / ts);
      for (let i = 0; i < side; i++) {
        const gx = g0x + i;
        const tx = Math.floor(gx / ts);
        const t = around.get(tx + '/' + ty);
        if (t) region[j * side + i] = t.data[(gy - ty * ts) * ts + (gx - tx * ts)];
        else {
          // a neighbour that is missing: repeat the edge of our own ancestor
          const cx = Math.min(ts - 1, Math.max(0, gx - px * ts));
          const cy = Math.min(ts - 1, Math.max(0, gy - py * ts));
          region[j * side + i] = own.data[cy * ts + cx];
        }
      }
    }
    let built: { towers: Float32Array; radius: number; reach: number } | undefined;
    if (wideR && builtUp) {
      // towers per ancestor pixel: one raster per tile of the wanted zoom the cut-out touches
      const c0x = Math.floor(g0x / inner), c1x = Math.floor((g0x + side - 1) / inner);
      const c0y = Math.floor(g0y / inner), c1y = Math.floor((g0y + side - 1) / inner);
      const towers = new Float32Array(side * side);
      let any = false;
      const tasks: Promise<void>[] = [];
      for (let cy = c0y; cy <= c1y; cy++)
        for (let cx = c0x; cx <= c1x; cx++)
          tasks.push(
            builtUp(cx, cy, inner)
              .catch(() => null)
              .then((ras) => {
                if (!ras) return;
                const i0 = Math.max(0, cx * inner - g0x), i1 = Math.min(side, (cx + 1) * inner - g0x);
                const j0 = Math.max(0, cy * inner - g0y), j1 = Math.min(side, (cy + 1) * inner - g0y);
                for (let j = j0; j < j1; j++)
                  for (let i = i0; i < i1; i++) {
                    const v = ras[(j + g0y - cy * inner) * inner + (i + g0x - cx * inner)];
                    if (v > 0) {
                      towers[j * side + i] = v;
                      any = true;
                    }
                  }
              }),
          );
      await Promise.all(tasks);
      if (any) built = { towers, radius: wideR, reach: Math.round(BUILT_REACH_M / (pixelSize * f)) };
    }
    const data = enlargeDem(region, side, m, f, r, built);
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { z, x, y, size: ts, data, min, max, from: pz };
  }
  return { z, x, y, size: ts, data: new Float32Array(ts * ts), min: 0, max: 0, from: -1 };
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
  /** coarsest zoom a loaded tile had to be made from (the own zoom if the server had them all; -1 = open sea) */
  coarsestZoom: number;
  /** where the map knows towers stand: lets the fallback take tower districts off a surface model (set before loading) */
  builtUp: BuiltUpProvider | null = null;

  constructor(frame: GeoFrame, zoom: number = SOURCES.elevation.maxZoom) {
    this.frame = frame;
    this.zoom = zoom;
    this.tileSize = SOURCES.elevation.tileSize;
    this.pxPerMerc = 2 ** zoom * this.tileSize;
    this.pixelSize = frame.scale / this.pxPerMerc;
    this.coarsestZoom = zoom;
  }

  /** The tile from the server, or made from a coarser zoom level where the server has none this deep. */
  private async load(tx: number, ty: number): Promise<DemTile> {
    try {
      return await fetchDemTile(this.zoom, tx, ty);
    } catch (err) {
      if (!(err instanceof DemMissingError) || this.zoom <= FALLBACK_MIN_ZOOM) throw err;
    }
    const t = await fallbackDemTile(this.zoom, tx, ty, this.pixelSize, this.builtUp);
    if (t.from !== undefined && t.from < this.coarsestZoom) this.coarsestZoom = t.from;
    return t;
  }

  /** Load (or return cached) DEM tile. Resolves null if the tile could not be loaded. */
  ensureTile(tx: number, ty: number): Promise<DemTile | null> {
    const key = tileKey(this.zoom, tx, ty);
    const have = this.tiles.get(key);
    if (have) return Promise.resolve(have);
    let p = this.pending.get(key);
    if (!p) {
      p = this.load(tx, ty)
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
