/**
 * OSM vector tiles (OpenMapTiles schema, served by OpenFreeMap): fetch, decode
 * and convert to world-space features (see core/types.ts → VectorChunk).
 */
import { VectorTile, type VectorTileFeature, type VectorTileLayer } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { SOURCES, fillUrl } from '../core/config';
import { GeoFrame, tileKey } from '../core/geo';
import type {
  AerodromeFeature,
  AreaFeature,
  Brunnel,
  BuildingFeature,
  LineFeature,
  PlaceFeature,
  RoadClass,
  RoadFeature,
  VectorChunk,
} from '../core/types';

const ROAD_CLASSES = new Set<string>([
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'minor',
  'service',
  'track',
  'path',
  'busway',
  'raceway',
  'rail',
  'transit',
  'ferry',
  'pier',
]);

let templatePromise: Promise<string> | null = null;

/** Resolve the (versioned) tile URL template from the TileJSON once. */
export function vectorTileTemplate(): Promise<string> {
  if (!templatePromise) {
    templatePromise = fetch(SOURCES.vector.tileJson)
      .then((r) => {
        if (!r.ok) throw new Error(`TileJSON HTTP ${r.status}`);
        return r.json();
      })
      .then((j) => j.tiles[0] as string)
      .catch((err) => {
        templatePromise = null;
        throw err;
      });
  }
  return templatePromise;
}

function ringArea(ring: { x: number; y: number }[]): number {
  let a = 0;
  for (let i = 0, n = ring.length, j = n - 1; i < n; j = i++) {
    a += (ring[j].x - ring[i].x) * (ring[i].y + ring[j].y);
  }
  return a;
}

export function decodeVectorTile(
  buf: ArrayBuffer | Uint8Array,
  frame: GeoFrame,
  z: number,
  tx: number,
  ty: number,
): VectorChunk {
  const vt = new VectorTile(new PbfReader(buf instanceof Uint8Array ? buf : new Uint8Array(buf)));
  const bounds = frame.tileBounds(z, tx, ty);
  const size = bounds.maxX - bounds.minX;

  const toLine = (pts: { x: number; y: number }[], extent: number, dropClosing: boolean): Float32Array => {
    let n = pts.length;
    if (dropClosing && n > 1 && pts[0].x === pts[n - 1].x && pts[0].y === pts[n - 1].y) n--;
    const out = new Float32Array(n * 2);
    const s = size / extent;
    for (let i = 0; i < n; i++) {
      out[i * 2] = bounds.minX + pts[i].x * s;
      out[i * 2 + 1] = bounds.minZ + pts[i].y * s;
    }
    return out;
  };

  /** Group MVT rings into polygons (outer + holes) by winding order. */
  const toPolygons = (f: VectorTileFeature, extent: number): Float32Array[][] => {
    const rings = f.loadGeometry();
    const polys: Float32Array[][] = [];
    let cur: Float32Array[] | null = null;
    let outerSign = 0;
    for (const ring of rings) {
      if (ring.length < 4) continue; // closed ring needs ≥3 distinct points + closing
      const a = ringArea(ring);
      if (a === 0) continue;
      if (outerSign === 0) outerSign = a > 0 ? 1 : -1;
      const isOuter = a > 0 === outerSign > 0;
      const line = toLine(ring, extent, true);
      if (isOuter) {
        cur = [line];
        polys.push(cur);
      } else if (cur) {
        cur.push(line);
      }
    }
    return polys;
  };

  const each = (layer: VectorTileLayer | undefined, fn: (f: VectorTileFeature, i: number, extent: number) => void) => {
    if (!layer) return;
    for (let i = 0; i < layer.length; i++) fn(layer.feature(i), i, layer.extent);
  };

  // ── roads ──
  // Street names live in a separate layer with (mostly) identical geometry; index by first vertex for lookup.
  const names = new Map<string, string>();
  each(vt.layers.transportation_name, (f) => {
    const name = (f.properties['name'] as string) || (f.properties['ref'] as string) || '';
    if (!name || f.type !== 2) return;
    for (const line of f.loadGeometry()) {
      for (const p of line) names.set(`${p.x},${p.y}`, name);
    }
  });

  const roads: RoadFeature[] = [];
  each(vt.layers.transportation, (f, _i, extent) => {
    if (f.type !== 2) return; // areas (pedestrian squares, piers) are skipped for now
    const p = f.properties;
    const clsRaw = String(p['class'] ?? 'other');
    const cls = (ROAD_CLASSES.has(clsRaw) ? clsRaw : clsRaw.endsWith('_construction') ? 'other' : 'other') as RoadClass;
    const ow = Number(p['oneway'] ?? 0);
    for (const line of f.loadGeometry()) {
      if (line.length < 2) continue;
      let name = '';
      const mid = line[line.length >> 1];
      name = names.get(`${mid.x},${mid.y}`) ?? names.get(`${line[0].x},${line[0].y}`) ?? '';
      roads.push({
        id: roads.length,
        cls,
        subclass: String(p['subclass'] ?? ''),
        brunnel: (p['brunnel'] as Brunnel) ?? 'none',
        oneway: ow > 0 ? 1 : ow < 0 ? -1 : 0,
        ramp: Number(p['ramp'] ?? 0) === 1,
        layer: Number(p['layer'] ?? 0),
        surface: (p['surface'] as 'paved' | 'unpaved') ?? '',
        name,
        points: toLine(line, extent, false),
      });
    }
  });

  // ── buildings ──
  const buildings: BuildingFeature[] = [];
  each(vt.layers.building, (f, _i, extent) => {
    if (f.type !== 3) return;
    const p = f.properties;
    if (p['hide_3d']) return;
    const h = Number(p['render_height'] ?? NaN);
    const mh = Number(p['render_min_height'] ?? 0);
    for (const rings of toPolygons(f, extent)) {
      const outer = rings[0];
      let cx = 0;
      let cz = 0;
      for (let i = 0; i < outer.length; i += 2) {
        cx += outer[i];
        cz += outer[i + 1];
      }
      cx /= outer.length / 2;
      cz /= outer.length / 2;
      buildings.push({
        id: buildings.length,
        rings,
        height: h === h && h > 0 ? h : 0,
        minHeight: mh === mh ? mh : 0,
        colour: String(p['colour'] ?? ''),
        inCore: cx >= bounds.minX && cx < bounds.maxX && cz >= bounds.minZ && cz < bounds.maxZ,
      });
    }
  });

  // ── areas ──
  const areas = (layer: VectorTileLayer | undefined): AreaFeature[] => {
    const out: AreaFeature[] = [];
    each(layer, (f, _i, extent) => {
      if (f.type !== 3) return;
      const polygons = toPolygons(f, extent);
      if (!polygons.length) return;
      out.push({
        id: out.length,
        cls: String(f.properties['class'] ?? ''),
        subclass: String(f.properties['subclass'] ?? ''),
        polygons,
      });
    });
    return out;
  };

  const waterways: LineFeature[] = [];
  each(vt.layers.waterway, (f, _i, extent) => {
    if (f.type !== 2) return;
    for (const line of f.loadGeometry()) {
      if (line.length < 2) continue;
      waterways.push({
        id: waterways.length,
        cls: String(f.properties['class'] ?? ''),
        name: String(f.properties['name'] ?? ''),
        points: toLine(line, extent, false),
      });
    }
  });

  const places: PlaceFeature[] = [];
  each(vt.layers.place, (f, _i, extent) => {
    if (f.type !== 1) return;
    const pt = f.loadGeometry()[0]?.[0];
    if (!pt) return;
    const s = size / extent;
    places.push({
      name: String(f.properties['name'] ?? ''),
      cls: String(f.properties['class'] ?? ''),
      rank: Number(f.properties['rank'] ?? 99),
      x: bounds.minX + pt.x * s,
      z: bounds.minZ + pt.y * s,
    });
  });

  // ── airports ──
  const aerowayLines: LineFeature[] = [];
  each(vt.layers.aeroway, (f, _i, extent) => {
    if (f.type !== 2) return;
    for (const line of f.loadGeometry()) {
      if (line.length < 2) continue;
      aerowayLines.push({
        id: aerowayLines.length,
        cls: String(f.properties['class'] ?? ''),
        name: String(f.properties['ref'] ?? ''),
        points: toLine(line, extent, false),
      });
    }
  });
  const aerodromes: AerodromeFeature[] = [];
  each(vt.layers.aerodrome_label, (f, _i, extent) => {
    if (f.type !== 1) return;
    const pt = f.loadGeometry()[0]?.[0];
    if (!pt) return;
    const s = size / extent;
    aerodromes.push({
      name: String(f.properties['name:en'] ?? f.properties['name'] ?? ''),
      iata: String(f.properties['iata'] ?? ''),
      icao: String(f.properties['icao'] ?? ''),
      cls: String(f.properties['class'] ?? ''),
      x: bounds.minX + pt.x * s,
      z: bounds.minZ + pt.y * s,
    });
  });

  return {
    z,
    tx,
    ty,
    bounds,
    roads,
    buildings,
    landcover: areas(vt.layers.landcover),
    landuse: areas(vt.layers.landuse),
    water: areas(vt.layers.water),
    waterways,
    places,
    aeroways: areas(vt.layers.aeroway),
    aerowayLines,
    aerodromes,
  };
}

export class VectorTileSource {
  readonly frame: GeoFrame;
  readonly zoom: number;
  private cache = new Map<string, VectorChunk>();
  private pending = new Map<string, Promise<VectorChunk | null>>();

  constructor(frame: GeoFrame, zoom: number = SOURCES.vector.maxZoom) {
    this.frame = frame;
    this.zoom = zoom;
  }

  /** Load + decode a tile. Resolves an empty chunk for 404/204 (ocean), null on network failure. */
  load(tx: number, ty: number): Promise<VectorChunk | null> {
    const key = tileKey(this.zoom, tx, ty);
    const have = this.cache.get(key);
    if (have) return Promise.resolve(have);
    let p = this.pending.get(key);
    if (!p) {
      p = (async () => {
        try {
          const template = await vectorTileTemplate();
          const n = 2 ** this.zoom;
          const res = await fetch(fillUrl(template, this.zoom, ((tx % n) + n) % n, ty));
          let chunk: VectorChunk;
          if (res.status === 404 || res.status === 204) {
            chunk = decodeEmpty(this.frame, this.zoom, tx, ty);
          } else if (!res.ok) {
            throw new Error(`vector tile ${key}: HTTP ${res.status}`);
          } else {
            const buf = await res.arrayBuffer();
            chunk = buf.byteLength
              ? decodeVectorTile(buf, this.frame, this.zoom, tx, ty)
              : decodeEmpty(this.frame, this.zoom, tx, ty);
          }
          this.cache.set(key, chunk);
          return chunk;
        } catch (err) {
          console.warn('[vector]', err);
          return null;
        } finally {
          this.pending.delete(key);
        }
      })();
      this.pending.set(key, p);
    }
    return p;
  }

  get(tx: number, ty: number): VectorChunk | undefined {
    return this.cache.get(tileKey(this.zoom, tx, ty));
  }

  prune(centerTx: number, centerTy: number, keep: number): void {
    for (const [key, c] of this.cache) {
      if (Math.abs(c.tx - centerTx) > keep || Math.abs(c.ty - centerTy) > keep) this.cache.delete(key);
    }
  }
}

function decodeEmpty(frame: GeoFrame, z: number, tx: number, ty: number): VectorChunk {
  return {
    z,
    tx,
    ty,
    bounds: frame.tileBounds(z, tx, ty),
    roads: [],
    buildings: [],
    landcover: [],
    landuse: [],
    water: [],
    waterways: [],
    places: [],
  };
}
