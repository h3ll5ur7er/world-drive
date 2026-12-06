/**
 * Building extrusion: merged walls + merged roofs per chunk (2 draw calls).
 *
 * Roofs are the lower envelope of a few planes (1 = flat, 2 = gabled,
 * 4 = hipped/pyramid), fitted to the footprint's oriented bounding rectangle.
 * The footprint is clipped into the region where each plane is lowest, so the
 * roof surface is exact for any footprint shape, and wall tops follow the
 * same envelope (gable ends rise to the ridge). Nothing can produce open or
 * inverted faces: every triangle's winding is checked against its intended
 * normal.
 */
import * as THREE from 'three';
import earcut from 'earcut';
import type { BuildingFeature, GroundSampler, PrismCollider, Quality } from '../../core/types';
import { SKY_UNIFORMS } from '../environment/skyState';
import { SHADOW_CASTER_LAYER } from './lodState';
import { FACADE_STYLES, FacadeStyle, getFacadeTexture, getRoofTexture } from './textures';
import { FloatBuf, IndexBuf, Slicer, clipRingHalfPlane, hashPos, ringArea } from './util';

interface Plane {
  a: number;
  b: number;
  c: number;
}

const WALL_PALETTE = [
  '#f3f0e8', '#efe9dc', '#ece3cf', '#e9dfc6', '#f4efe4', '#e7dcc4', '#efe4cf', '#f1ece2',
  '#e6cf9e', '#dcc08f', '#e8d3a8', '#e2c9a0', // ochres
  '#e6d3c5', '#dfe2d3', '#d4d8da', '#e9e0d0', // pastels
  '#bfae96', '#a9a08f', '#9b968e', '#c9c3b8', // darker / concrete
];
const CHALET_PALETTE = ['#6e4a30', '#5e3f28', '#7a5536', '#664630'];
const ROOF_PITCHED = ['#a5543a', '#b4613f', '#94492f', '#ad5b3c', '#7a4a38', '#6a4232', '#5f6063', '#47494d', '#9b5a40'];
const ROOF_FLAT = ['#8d8a84', '#9a958c', '#7f7d79', '#a19c92', '#6f7a58', '#86837d'];

/**
 * How ordinary buildings look in a part of the world: the game was tuned on Swiss towns (pitched red roofs,
 * shutters, timber chalets), which looks wrong in Tokyo, Sydney or Dubai. Coarse boxes, like the driving side.
 */
export interface BuildingRegion {
  /** chance that a small rectangular house gets a pitched roof */
  pitch: number;
  /** share of the "windows with shutters" facade that is kept (the rest become plain modern facades) */
  shutters: number;
  /** timber chalets */
  chalets: boolean;
  walls: readonly string[];
  roofs: readonly string[];
}

const ROOF_DARK = ['#4a4c50', '#5a5b5e', '#3f4246', '#55504b', '#6a5a4e', '#4b4540', '#5f6063'];
const ROOF_TERRACOTTA = ['#b5673f', '#c07347', '#a85a38', '#b9744e', '#9c5a3c', '#c4835a'];
const ROOF_ASIA = ['#4a5058', '#3d4650', '#5a5f66', '#44484e', '#6b4a3c', '#39536a', '#56595e'];
const WALLS_ANGLO = ['#f1ede4', '#e8e2d5', '#dcd3c2', '#cfc6b6', '#e9dcc6', '#d9cdb8', '#c9b9a2', '#b9a48c', '#a8765e', '#9a6a55', '#b98a70', '#dfe5e6', '#cfd9dc', '#e6dccd', '#c5cfc6', '#efe6c8'];
const WALLS_NORDIC = ['#9c3b2e', '#a3402f', '#8f3528', '#d9b25a', '#e0c070', '#f1eee6', '#e8e4da', '#5e7d94', '#6f8f86', '#3f4a52', '#b7c2c4'];
const WALLS_WARM = ['#f4f0e6', '#efe8d8', '#e9dfc8', '#e2d4b6', '#dccba8', '#f6f2ea', '#e8dcc4', '#d9c9a8', '#cdbb98', '#e5cfb0', '#d8d2c6', '#c9c3b8', '#bdb6a8'];
const WALLS_ASIA = ['#eceae4', '#e2e0da', '#d8d6d0', '#cfcbc2', '#e6e0d2', '#dcd4c2', '#c8c4bc', '#b9b6b0', '#e9e4d8', '#d3cdbf', '#c2bdb2', '#f0eeea'];

const REGION_ALPINE: BuildingRegion = { pitch: 0.88, shutters: 1, chalets: true, walls: [], roofs: [] };
const REGION_EUROPE: BuildingRegion = { pitch: 0.86, shutters: 0.35, chalets: false, walls: [], roofs: [] };
const REGION_MED: BuildingRegion = { pitch: 0.6, shutters: 0.5, chalets: false, walls: WALLS_WARM, roofs: ROOF_TERRACOTTA };
const REGION_ANGLO: BuildingRegion = { pitch: 0.85, shutters: 0, chalets: false, walls: WALLS_ANGLO, roofs: ROOF_DARK };
const REGION_NORDIC: BuildingRegion = { pitch: 0.9, shutters: 0, chalets: false, walls: WALLS_NORDIC, roofs: ROOF_DARK };
const REGION_EAST_ASIA: BuildingRegion = { pitch: 0.5, shutters: 0, chalets: false, walls: WALLS_ASIA, roofs: ROOF_ASIA };
const REGION_WARM: BuildingRegion = { pitch: 0.18, shutters: 0, chalets: false, walls: WALLS_WARM, roofs: ROOF_TERRACOTTA };

/** The building style of a place (degrees). */
export function buildingRegion(lat: number, lon: number): BuildingRegion {
  const inBox = (w: number, s: number, e: number, n: number): boolean => lon >= w && lon <= e && lat >= s && lat <= n;
  if (inBox(5.5, 45.6, 17, 48.2)) return REGION_ALPINE;
  // the far north: Scandinavia, Iceland, Greenland, northern Canada, Alaska
  if (lat > 57 && (inBox(-75, 57, 42, 85) || inBox(-170, 58, -75, 85))) return REGION_NORDIC;
  if (inBox(-11, 49.8, 2, 61) || inBox(-170, 24, -50, 72) || inBox(112, -48, 180, -9)) return REGION_ANGLO;
  if (inBox(-10, 34, 45, 44.5)) return REGION_MED;
  if (inBox(-11, 44.5, 45, 72)) return REGION_EUROPE;
  if (inBox(100, 18, 150, 54)) return REGION_EAST_ASIA;
  return REGION_WARM;
}

const tmpColor = new THREE.Color();
const paletteCache = new Map<string, THREE.Color>();
function pal(hex: string): THREE.Color {
  let c = paletteCache.get(hex);
  if (!c) {
    c = new THREE.Color(hex);
    paletteCache.set(hex, c);
  }
  return c;
}

export interface BuildingStats {
  buildings: number;
  pitched: number;
  wallTris: number;
  roofTris: number;
  ms: number;
}

/** Remove near-duplicate consecutive points; returns plain array or null if degenerate. */
function cleanRing(r: Float32Array): number[] | null {
  const out: number[] = [];
  const n = r.length;
  for (let i = 0; i < n; i += 2) {
    const x = r[i];
    const z = r[i + 1];
    const m = out.length;
    if (m >= 2 && Math.abs(out[m - 2] - x) < 0.05 && Math.abs(out[m - 1] - z) < 0.05) continue;
    out.push(x, z);
  }
  while (out.length >= 4 && Math.abs(out[0] - out[out.length - 2]) < 0.05 && Math.abs(out[1] - out[out.length - 1]) < 0.05) out.length -= 2;
  return out.length >= 6 ? out : null;
}

function reverseRing(r: number[]): number[] {
  const o: number[] = new Array(r.length);
  const n = r.length / 2;
  for (let i = 0; i < n; i++) {
    o[i * 2] = r[(n - 1 - i) * 2];
    o[i * 2 + 1] = r[(n - 1 - i) * 2 + 1];
  }
  return o;
}

/** Oriented bounding rectangle via edge directions (O(n²), fine for small rings). */
function obb(r: number[]): { ux: number; uz: number; ox: number; oz: number; hl: number; hw: number } {
  let best = Infinity;
  let res = { ux: 1, uz: 0, ox: 0, oz: 0, hl: 0, hw: 0 };
  const n = r.length;
  for (let e = 0; e < n; e += 2) {
    const f = (e + 2) % n;
    let dx = r[f] - r[e];
    let dz = r[f + 1] - r[e + 1];
    const len = Math.hypot(dx, dz);
    if (len < 0.3) continue;
    dx /= len;
    dz /= len;
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (let i = 0; i < n; i += 2) {
      const a = r[i] * dx + r[i + 1] * dz;
      const b = -r[i] * dz + r[i + 1] * dx;
      if (a < a0) a0 = a;
      if (a > a1) a1 = a;
      if (b < b0) b0 = b;
      if (b > b1) b1 = b;
    }
    const area = (a1 - a0) * (b1 - b0);
    if (area < best) {
      best = area;
      const ca = (a0 + a1) / 2;
      const cb = (b0 + b1) / 2;
      // centre back to world: p = ca*u + cb*w, with w = (-dz, dx)
      let ux = dx, uz = dz, hl = (a1 - a0) / 2, hw = (b1 - b0) / 2;
      const ox = ca * dx - cb * dz;
      const oz = ca * dz + cb * dx;
      if (hw > hl) {
        // make u the long axis
        const t = hl;
        hl = hw;
        hw = t;
        ux = -dz;
        uz = dx;
      }
      res = { ux, uz, ox, oz, hl, hw };
    }
  }
  return res;
}

const evalH = (planes: Plane[], x: number, z: number): number => {
  let h = Infinity;
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i];
    const v = p.a * x + p.b * z + p.c;
    if (v < h) h = v;
  }
  return h;
};

/** a road deck is this thick (m): a building under it ends this far below the road surface */
const DECK_DEPTH = 1.6;
/** clear height (m) above a road deck: raised building parts starting lower than this are left out */
const DECK_HEADROOM = 4.5;

export class BuildingBuilder {
  // walls
  wp = new FloatBuf(1 << 16);
  wn = new FloatBuf(1 << 16);
  wc = new FloatBuf(1 << 16);
  wf = new FloatBuf(1 << 16);
  wi = new IndexBuf(1 << 16);
  wv = 0;
  // roofs
  rp = new FloatBuf(1 << 15);
  rn = new FloatBuf(1 << 15);
  rc = new FloatBuf(1 << 15);
  ru = new FloatBuf(1 << 15);
  ri = new IndexBuf(1 << 15);
  rv = 0;

  prisms: PrismCollider[] = [];
  stats = { buildings: 0, pitched: 0 };

  constructor(
    readonly ground: GroundSampler,
    readonly cx: number,
    readonly cz: number,
    readonly quality: Quality,
    /** height of a raised road deck (bridge, flyover) over (x,z), NaN where there is none */
    readonly deckAt?: (x: number, z: number) => number,
    readonly region: BuildingRegion = REGION_ALPINE,
  ) {}

  private wallQuad(
    ax: number, az: number, bx: number, bz: number,
    yab: number, ybb: number, ybt: number, yat: number,
    ua: number, ub: number, vRef: number, storeyH: number,
    style: number, seed: number, col: THREE.Color,
  ) {
    if (ybt - ybb < 0.005 && yat - yab < 0.005) return;
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz);
    if (len < 1e-3) return;
    const nx = dz / len;
    const nz = -dx / len;
    const { cx, cz } = this;
    const v0 = this.wv;
    const P = this.wp, N = this.wn, C = this.wc, F = this.wf;
    P.push3(ax - cx, yab, az - cz);
    P.push3(bx - cx, ybb, bz - cz);
    P.push3(bx - cx, ybt, bz - cz);
    P.push3(ax - cx, yat, az - cz);
    for (let k = 0; k < 4; k++) {
      N.push3(nx, 0, nz);
      C.push3(col.r, col.g, col.b);
    }
    F.push4(ua, (yab - vRef) / storeyH, style, seed);
    F.push4(ub, (ybb - vRef) / storeyH, style, seed);
    F.push4(ub, (ybt - vRef) / storeyH, style, seed);
    F.push4(ua, (yat - vRef) / storeyH, style, seed);
    this.wi.push3(v0, v0 + 2, v0 + 1);
    this.wi.push3(v0, v0 + 3, v0 + 2);
    this.wv += 4;
  }

  /** Triangulate `flat` (with optional holes) and lift onto a plane (up-facing, or down-facing when `down`). */
  private roofPoly(flat: number[], holes: number[] | null, pl: Plane, col: THREE.Color, uvMode: 0 | 1, down = false, ux = 1, uz = 0) {
    if (flat.length < 6) return;
    const tri = earcut(flat, holes, 2);
    if (!tri.length) return;
    const { cx, cz } = this;
    // plane normal (-a, 1, -b)
    let nx = -pl.a, ny = 1, nz = -pl.b;
    const l = Math.hypot(nx, ny, nz);
    nx /= l;
    ny /= l;
    nz /= l;
    if (down) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    // slope direction (down-slope in plan) for uv v axis
    const sl = Math.hypot(pl.a, pl.b);
    const v0 = this.rv;
    const m = flat.length >> 1;
    for (let i = 0; i < m; i++) {
      const x = flat[i * 2];
      const z = flat[i * 2 + 1];
      const y = pl.a * x + pl.b * z + pl.c;
      this.rp.push3(x - cx, y, z - cz);
      this.rn.push3(nx, ny, nz);
      this.rc.push3(col.r, col.g, col.b);
      if (uvMode === 0 || sl < 1e-4) this.ru.push2(0.07, 0.945);
      else {
        // u along the eaves (perpendicular to the slope), v up the slope, 1 uv = 2.8 m
        const gx = pl.a / sl, gz = pl.b / sl; // up-slope direction in plan
        const along = x * -gz + z * gx;
        const up = (x * gx + z * gz) * Math.sqrt(1 + sl * sl);
        this.ru.push2(along / 2.8, up / 2.8);
      }
    }
    void ux;
    void uz;
    for (let t = 0; t < tri.length; t += 3) {
      const a = tri[t], b = tri[t + 1], c = tri[t + 2];
      const cr = (flat[b * 2] - flat[a * 2]) * (flat[c * 2 + 1] - flat[a * 2 + 1]) - (flat[b * 2 + 1] - flat[a * 2 + 1]) * (flat[c * 2] - flat[a * 2]);
      // normal.y = -cr for (a,b,c); want +y (or -y when down)
      if (cr < 0 !== down) this.ri.push3(v0 + a, v0 + b, v0 + c);
      else this.ri.push3(v0 + a, v0 + c, v0 + b);
    }
    this.rv += m;
  }

  add(bf: BuildingFeature): void {
    const outer0 = cleanRing(bf.rings[0]);
    if (!outer0) return;
    let outer = outer0;
    let area = ringArea(outer);
    if (Math.abs(area) < 3) return;
    if (area < 0) {
      outer = reverseRing(outer);
      area = -area;
    }
    const holes: number[][] = [];
    for (let r = 1; r < bf.rings.length; r++) {
      let h = cleanRing(bf.rings[r]);
      if (!h) continue;
      const a = ringArea(h);
      if (Math.abs(a) < 1) continue;
      if (a > 0) h = reverseRing(h);
      holes.push(h);
    }
    const n = outer.length >> 1;

    // centroid (vertex average is fine for hashing / sampling)
    let mx = 0, mz = 0;
    for (let i = 0; i < outer.length; i += 2) {
      mx += outer[i];
      mz += outer[i + 1];
    }
    mx /= n;
    mz /= n;
    const seed = hashPos(mx, mz, 17);
    const rnd = (k: number) => hashPos(mx, mz, 100 + k);

    // ── ground under the footprint ──
    let gMin = Infinity, gMax = -Infinity, gSum = 0, gCnt = 0;
    // lowest road deck crossing the footprint (a building must not stand through a bridge)
    let deck = Infinity;
    const deckAt = this.deckAt;
    const sample = (x: number, z: number) => {
      const h = this.ground.heightAt(x, z);
      if (h < gMin) gMin = h;
      if (h > gMax) gMax = h;
      gSum += h;
      gCnt++;
      if (deckAt) {
        const d = deckAt(x, z);
        if (d < deck) deck = d;
      }
    };
    sample(mx, mz);
    for (let i = 0; i < outer.length; i += 2) {
      const j = (i + 2) % outer.length;
      sample(outer[i], outer[i + 1]);
      const len = Math.hypot(outer[j] - outer[i], outer[j + 1] - outer[i + 1]);
      const steps = Math.min(8, Math.floor(len / 8));
      for (let s = 1; s <= steps; s++) {
        const t = s / (steps + 1);
        sample(outer[i] + (outer[j] - outer[i]) * t, outer[i + 1] + (outer[j + 1] - outer[i + 1]) * t);
      }
    }
    const gMean = gSum / gCnt;

    // ── heights ──
    let H = bf.height;
    if (!(H > 0)) {
      const r0 = rnd(1);
      if (area < 25) H = 2.6 + r0 * 0.9;
      else if (area < 70) H = 4.5 + r0 * 2.5;
      else if (area < 220) H = 7 + r0 * 3.5;
      else if (area < 700) H = 9 + r0 * 5;
      else if (area < 2500) H = 10 + r0 * 6;
      else H = 9 + r0 * 6;
    }
    const minH = Math.max(0, Math.min(bf.minHeight || 0, H - 0.5));
    const groundRef = gMean;
    let top = groundRef + H;
    if (minH < 0.5 && top < gMax + 2.3) top = gMax + 2.3; // never bury the uphill side
    if (deck < Infinity) {
      // a road deck crosses the footprint: the building stays below it (its real counterpart is the bridge
      // itself, a station roof, or stands under the viaduct), or is left out if nothing sensible remains
      const clear = deck - DECK_DEPTH;
      if (minH >= 0.5) {
        if (groundRef + minH < deck + DECK_HEADROOM && top > clear) return;
      } else if (top > clear) {
        if (clear < gMax + 2.3) return;
        top = clear;
        H = top - groundRef;
      }
    }
    const base = minH >= 0.5 ? groundRef + minH : gMin - 1;
    const vRef = groundRef + minH;

    // ── roof type ──
    let planes: Plane[];
    let eave = top;
    let pitched = false;
    let oriented: ReturnType<typeof obb> | null = null;
    if (holes.length === 0 && minH < 0.5 && n <= 16 && area >= 18 && area <= 700 && H <= 20) {
      const o = obb(outer);
      const rect = area / (4 * o.hl * o.hw);
      if (rect >= 0.72 && o.hw >= 2.2 && o.hw <= 9.5 && rnd(2) < this.region.pitch) {
        const pitch = ((28 + rnd(3) * 14) * Math.PI) / 180;
        let rise = o.hw * Math.tan(pitch);
        const wallAbove = top - vRef;
        rise = Math.min(rise, wallAbove - 2.3, wallAbove * 0.55);
        if (rise > 0.9) {
          pitched = true;
          oriented = o;
          eave = top - rise;
          const k = rise / o.hw;
          const wx = -o.uz, wz = o.ux;
          const ow = o.ox * wx + o.oz * wz;
          planes = [
            { a: -k * wx, b: -k * wz, c: top + k * ow },
            { a: k * wx, b: k * wz, c: top - k * ow },
          ];
          const aspect = o.hl / o.hw;
          const hipped = aspect < 1.3 ? rnd(4) < 0.65 : rnd(4) < 0.3;
          if (hipped) {
            const d = o.hl - o.hw;
            const ou = o.ox * o.ux + o.oz * o.uz;
            planes.push({ a: -k * o.ux, b: -k * o.uz, c: top + k * ou + k * d });
            planes.push({ a: k * o.ux, b: k * o.uz, c: top - k * ou + k * d });
          }
        }
      }
    }
    if (!pitched) planes = [{ a: 0, b: 0, c: top }];
    planes = planes!;

    // ── style + colours ──
    let style: number;
    const r5 = rnd(5);
    if (area < 40 && H < 4.2) style = FacadeStyle.Shed;
    else if (area > 1200 && H < 13) style = r5 < 0.75 ? FacadeStyle.Industrial : FacadeStyle.Office;
    // slim and tall: a church or gate tower, a chimney, a bridge pylon — plain masonry, not a windowed office block
    else if (H >= 14 && area < 180 && H > 1.5 * Math.sqrt(area)) style = FacadeStyle.Plain;
    else if (H >= 16 || area > 1500) style = r5 < 0.6 ? FacadeStyle.Office : FacadeStyle.Modern;
    else if (pitched && area < 260) style = r5 < 0.55 ? FacadeStyle.Swiss : r5 < 0.7 ? FacadeStyle.Chalet : FacadeStyle.Modern;
    else if (H >= 9) style = r5 < 0.4 ? FacadeStyle.OldTown : r5 < 0.75 ? FacadeStyle.Swiss : FacadeStyle.Modern;
    else style = r5 < 0.5 ? FacadeStyle.Swiss : r5 < 0.8 ? FacadeStyle.Modern : FacadeStyle.OldTown;
    const reg = this.region;
    if (style === FacadeStyle.Chalet && !reg.chalets) style = FacadeStyle.Modern;
    if (style === FacadeStyle.Swiss && rnd(8) >= reg.shutters) style = FacadeStyle.Modern;
    const walls = reg.walls.length ? reg.walls : WALL_PALETTE;
    const roofs = reg.roofs.length ? reg.roofs : ROOF_PITCHED;

    let wallCol: THREE.Color;
    if (bf.colour) {
      try {
        tmpColor.setStyle(bf.colour);
        wallCol = tmpColor.clone();
      } catch {
        wallCol = pal(walls[Math.floor(rnd(6) * walls.length)]);
      }
    } else if (style === FacadeStyle.Chalet) wallCol = pal(CHALET_PALETTE[Math.floor(rnd(6) * CHALET_PALETTE.length)]);
    else wallCol = pal(walls[Math.floor(rnd(6) * walls.length)]);
    const roofCol = pitched
      ? pal(roofs[Math.floor(rnd(7) * roofs.length)])
      : pal(ROOF_FLAT[Math.floor(rnd(7) * ROOF_FLAT.length)]);

    const eaveAbove = Math.max(1, eave - vRef);
    const nSt = Math.max(1, Math.round(eaveAbove / 3.0));
    const storeyH = eaveAbove / nSt;
    const groundFlag = minH >= 0.5 ? 16 : 0;
    const bayW = style === FacadeStyle.Office || style === FacadeStyle.Industrial ? 3.2 : style === FacadeStyle.OldTown ? 2.6 : 3.0;

    // ── walls ──
    const rings = [outer, ...holes];
    for (const ring of rings) {
      const m = ring.length;
      for (let i = 0; i < m; i += 2) {
        const j = (i + 2) % m;
        const ax = ring[i], az = ring[i + 1], bx = ring[j], bz = ring[j + 1];
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 0.02) continue;
        const bays = Math.max(1, Math.round(len / bayW));
        const edgeStyle = (len < 1.6 ? FacadeStyle.Plain : style) + groundFlag;
        // breakpoints where the active roof plane changes along this edge
        const ts: number[] = [0, 1];
        if (planes.length > 1) {
          for (let p = 0; p < planes.length; p++)
            for (let q = p + 1; q < planes.length; q++) {
              const P = planes[p], Q = planes[q];
              const da = (P.a - Q.a) * ax + (P.b - Q.b) * az + (P.c - Q.c);
              const db = (P.a - Q.a) * bx + (P.b - Q.b) * bz + (P.c - Q.c);
              if ((da > 0 && db < 0) || (da < 0 && db > 0)) {
                const t = da / (da - db);
                if (t > 1e-3 && t < 1 - 1e-3) ts.push(t);
              }
            }
          ts.sort((x, y) => x - y);
        }
        for (let s = 0; s + 1 < ts.length; s++) {
          const t0 = ts[s], t1 = ts[s + 1];
          if (t1 - t0 < 1e-4) continue;
          const px = ax + (bx - ax) * t0, pz = az + (bz - az) * t0;
          const qx = ax + (bx - ax) * t1, qz = az + (bz - az) * t1;
          const hp = evalH(planes, px, pz);
          const hq = evalH(planes, qx, qz);
          const mp = Math.min(hp, eave), mq = Math.min(hq, eave);
          this.wallQuad(px, pz, qx, qz, base, base, mq, mp, t0 * bays, t1 * bays, vRef, storeyH, edgeStyle, seed, wallCol);
          if (hp > eave + 0.01 || hq > eave + 0.01) {
            this.wallQuad(px, pz, qx, qz, mp, mq, hq, hp, t0 * bays, t1 * bays, vRef, storeyH, FacadeStyle.Plain + 16, seed, wallCol);
          }
        }
      }
    }

    // ── roof ──
    if (planes.length === 1) {
      const flat: number[] = outer.slice();
      const hIdx: number[] = [];
      for (const h of holes) {
        hIdx.push(flat.length >> 1);
        for (let i = 0; i < h.length; i++) flat.push(h[i]);
      }
      this.roofPoly(flat, hIdx.length ? hIdx : null, planes[0], roofCol, 0);
    } else {
      for (let p = 0; p < planes.length; p++) {
        let poly: number[] = outer;
        for (let q = 0; q < planes.length && poly.length >= 6; q++) {
          if (q === p) continue;
          const P = planes[p], Q = planes[q];
          // keep where P <= Q  ⇔  (Q-P)·(x,z,1) >= 0
          poly = clipRingHalfPlane(poly, Q.a - P.a, Q.b - P.b, Q.c - P.c);
        }
        if (poly.length >= 6 && Math.abs(ringArea(poly)) > 0.05) this.roofPoly(poly, null, planes[p], roofCol, 1, false, oriented!.ux, oriented!.uz);
      }
    }
    // underside for raised parts
    if (minH >= 0.5) {
      const flat: number[] = outer.slice();
      const hIdx: number[] = [];
      for (const h of holes) {
        hIdx.push(flat.length >> 1);
        for (let i = 0; i < h.length; i++) flat.push(h[i]);
      }
      this.roofPoly(flat, hIdx.length ? hIdx : null, { a: 0, b: 0, c: base }, wallCol, 0, true);
    }

    this.prisms.push({ ring: new Float32Array(outer), y0: base, y1: top });
    this.stats.buildings++;
    if (pitched) this.stats.pitched++;
  }

  build(): { walls: THREE.Mesh | null; roofs: THREE.Mesh | null } {
    let walls: THREE.Mesh | null = null;
    let roofs: THREE.Mesh | null = null;
    if (this.wv > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(this.wp.array(), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(this.wn.array(), 3));
      g.setAttribute('color', new THREE.BufferAttribute(this.wc.array(), 3));
      g.setAttribute('facade', new THREE.BufferAttribute(this.wf.array(), 4));
      g.setIndex(new THREE.BufferAttribute(this.wv < 65536 ? Uint16Array.from(this.wi.array()) : this.wi.array(), 1));
      g.computeBoundingSphere();
      g.computeBoundingBox();
      walls = new THREE.Mesh(g, getWallMaterial());
      walls.name = 'building-walls';
    }
    if (this.rv > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(this.rp.array(), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(this.rn.array(), 3));
      g.setAttribute('color', new THREE.BufferAttribute(this.rc.array(), 3));
      g.setAttribute('uv', new THREE.BufferAttribute(this.ru.array(), 2));
      g.setIndex(new THREE.BufferAttribute(this.rv < 65536 ? Uint16Array.from(this.ri.array()) : this.ri.array(), 1));
      g.computeBoundingSphere();
      g.computeBoundingBox();
      roofs = new THREE.Mesh(g, getRoofMaterial());
      roofs.name = 'building-roofs';
    }
    for (const m of [walls, roofs]) {
      if (!m) continue;
      m.position.set(this.cx, 0, this.cz);
      // the visible meshes never cast: per-chunk proxies near the shadow box do (BuildingCasters)
      m.castShadow = false;
      m.receiveShadow = true;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
    }
    return { walls, roofs };
  }
}

export async function buildBuildings(
  features: BuildingFeature[],
  ground: GroundSampler,
  cx: number,
  cz: number,
  quality: Quality,
  slicer: Slicer,
  deckAt?: (x: number, z: number) => number,
  region?: BuildingRegion,
): Promise<{ meshes: THREE.Mesh[]; casters: BuildingCasters; prisms: PrismCollider[]; stats: BuildingStats }> {
  const t0 = performance.now();
  const bb = new BuildingBuilder(ground, cx, cz, quality, deckAt, region);
  // per building: wall index range, roof index range, centre x/z (local), radius
  const ranges: number[] = [];
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f.inCore === false) continue;
    const w0 = bb.wi.length, r0 = bb.ri.length, p0 = bb.prisms.length;
    try {
      bb.add(f);
    } catch (e) {
      console.warn('[scenery] building failed', f.id, e);
    }
    if (bb.prisms.length > p0 && (bb.wi.length > w0 || bb.ri.length > r0)) {
      const ring = bb.prisms[bb.prisms.length - 1].ring;
      let mx = 0, mz = 0;
      for (let k = 0; k < ring.length; k += 2) (mx += ring[k]), (mz += ring[k + 1]);
      mx /= ring.length / 2;
      mz /= ring.length / 2;
      let rad = 0;
      for (let k = 0; k < ring.length; k += 2) rad = Math.max(rad, Math.hypot(ring[k] - mx, ring[k + 1] - mz));
      ranges.push(w0, bb.wi.length, r0, bb.ri.length, mx - cx, mz - cz, rad);
    }
    if ((i & 7) === 7 && slicer.due()) await slicer.yield('buildings');
  }
  const { walls, roofs } = bb.build();
  const meshes = [walls, roofs].filter((m): m is THREE.Mesh => !!m);
  const casters = new BuildingCasters(walls, roofs, new Float32Array(ranges), cx, cz);
  return {
    meshes,
    casters,
    prisms: bb.prisms,
    stats: {
      buildings: bb.stats.buildings,
      pitched: bb.stats.pitched,
      wallTris: bb.wi.length / 3,
      roofTris: bb.ri.length / 3,
      ms: performance.now() - t0,
    },
  };
}

// ───────────────────────────── shadow casters ─────────────────────────────

/**
 * Shadow-only proxies of a chunk's walls and roofs: they share the visible
 * meshes' vertex buffers but have their own index buffer, refilled with only
 * the buildings near the shadow box. They live on SHADOW_CASTER_LAYER, which
 * only the sun's shadow camera renders, so the shadow pass never draws a
 * whole 1.7 km chunk of buildings.
 */
export class BuildingCasters {
  readonly group = new THREE.Group();
  private meshes: { mesh: THREE.Mesh; src: Uint16Array | Uint32Array; dst: Uint16Array | Uint32Array; slot: number }[] = [];
  private lastX = Infinity;
  private lastZ = Infinity;
  private lastR = -1;
  /** triangles currently in the shadow proxies */
  triangles = 0;

  constructor(
    walls: THREE.Mesh | null,
    roofs: THREE.Mesh | null,
    private ranges: Float32Array,
    private cx: number,
    private cz: number,
  ) {
    const mk = (src: THREE.Mesh | null, slot: number) => {
      if (!src) return;
      const sg = src.geometry;
      const sIdx = sg.index!.array as Uint16Array | Uint32Array;
      const dst = sIdx instanceof Uint16Array ? new Uint16Array(sIdx.length) : new Uint32Array(sIdx.length);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', sg.getAttribute('position'));
      const ia = new THREE.BufferAttribute(dst, 1);
      ia.setUsage(THREE.DynamicDrawUsage);
      g.setIndex(ia);
      g.setDrawRange(0, 0);
      const m = new THREE.Mesh(g, getCasterMaterial());
      m.name = src.name + '-shadow';
      m.layers.set(SHADOW_CASTER_LAYER);
      m.castShadow = true;
      m.receiveShadow = false;
      m.frustumCulled = false;
      m.visible = false;
      m.position.copy(src.position);
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      this.group.add(m);
      this.meshes.push({ mesh: m, src: sIdx, dst, slot });
    };
    mk(walls, 0);
    mk(roofs, 2);
  }

  /** Keep only buildings within `r` (+ their radius) of (x, z) world. */
  update(x: number, z: number, r: number): void {
    const lx = x - this.cx, lz = z - this.cz;
    const dx = lx - this.lastX, dz = lz - this.lastZ;
    if (dx * dx + dz * dz < 64 && Math.abs(r - this.lastR) < 1) return;
    this.lastX = lx;
    this.lastZ = lz;
    this.lastR = r;
    const R = this.ranges;
    this.triangles = 0;
    for (const e of this.meshes) {
      let n = 0;
      for (let k = 0; k < R.length; k += 7) {
        const ex = R[k + 4] - lx, ez = R[k + 5] - lz, rr = r + R[k + 6];
        if (ex * ex + ez * ez > rr * rr) continue;
        const a = R[k + e.slot], b = R[k + e.slot + 1];
        if (b > a) {
          e.dst.set(e.src.subarray(a, b), n);
          n += b - a;
        }
      }
      const g = e.mesh.geometry;
      g.setDrawRange(0, n);
      e.mesh.visible = n > 0;
      if (n > 0) {
        const ia = g.index!;
        ia.clearUpdateRanges();
        ia.addUpdateRange(0, n);
        ia.needsUpdate = true;
      }
      this.triangles += n / 3;
    }
  }

  dispose(): void {
    // positions are shared with (and disposed by) the visible meshes; only the index is ours
    for (const e of this.meshes) {
      e.mesh.geometry.deleteAttribute('position');
      e.mesh.geometry.dispose();
    }
    this.group.clear();
  }
}

let casterMat: THREE.MeshBasicMaterial | null = null;
function getCasterMaterial(): THREE.MeshBasicMaterial {
  if (!casterMat) {
    casterMat = new THREE.MeshBasicMaterial({ colorWrite: false });
    casterMat.name = 'building-shadow-proxy';
  }
  return casterMat;
}

// ───────────────────────────── materials ─────────────────────────────

let wallMat: THREE.MeshStandardMaterial | null = null;
let roofMat: THREE.MeshStandardMaterial | null = null;

/** 0..1: fraction of windows lit at night (shared uniform; Environment drives uNight). */
export const BUILDING_UNIFORMS = {
  uLitFraction: { value: 0.32 },
};

export function getWallMaterial(): THREE.MeshStandardMaterial {
  if (wallMat) return wallMat;
  const tex = getFacadeTexture();
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, metalness: 0, vertexColors: true });
  m.name = 'building-walls';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uFacade = { value: tex };
    sh.uniforms.uNight = SKY_UNIFORMS.uNight;
    sh.uniforms.uLitFraction = BUILDING_UNIFORMS.uLitFraction;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 facade;\nvarying vec4 vFacade;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvFacade = facade;');
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec4 vFacade;
uniform sampler2D uFacade;
uniform float uNight;
uniform float uLitFraction;
float wdHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }`,
      )
      .replace(
        '#include <map_fragment>',
        `
float fStyleCode = floor(vFacade.z + 0.5);
float fNoGround = step(15.5, fStyleCode);
float fStyle = fStyleCode - 16.0 * fNoGround;
vec2 fCell = vFacade.xy;
float fStorey = floor(fCell.y);
vec2 fFrac = fract(fCell);
float fRow = (fStorey < 0.5 && fNoGround < 0.5) ? 0.0 : 0.5;
float fBelow = step(fStorey, -0.5);
if (fBelow > 0.5) { fStyle = 4.0; fRow = 0.0; fFrac.y = 0.5; }
vec2 fAuv = vec2((fStyle + fFrac.x) / ${FACADE_STYLES.toFixed(1)}, fRow + fFrac.y * 0.5);
vec2 fG = fCell / vec2(${FACADE_STYLES.toFixed(1)}, 2.0);
vec4 fTx = textureGrad(uFacade, fAuv, dFdx(fG), dFdy(fG));
float facadeGlass = fTx.r * (1.0 - fBelow);
float fSeed = vFacade.w;
vec3 fWall = vColor.rgb * mix(1.0, 0.72, fBelow);
float fs = fract(fSeed * 7.31);
vec3 fAccent = fs < 0.38 ? vec3(0.06, 0.13, 0.06) : fs < 0.62 ? vec3(0.16, 0.08, 0.035) : fs < 0.9 ? vec3(0.4, 0.4, 0.38) : vec3(0.4, 0.09, 0.06);
vec3 fAlb = fWall * fTx.g;
fAlb = mix(fAlb, fAccent * (0.6 + 0.5 * fTx.g), fTx.b);
vec3 fGlassCol = vec3(0.035, 0.045, 0.06) + vec3(0.10, 0.12, 0.14) * fTx.g;
fAlb = mix(fAlb, fGlassCol, facadeGlass);
diffuseColor.rgb *= fAlb;
`,
      )
      .replace('#include <color_fragment>', '')
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = mix(roughness, 0.18, facadeGlass);')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
if (uNight > 0.001 && facadeGlass > 0.01) {
  // lit windows only at night (uniform branch: free by day)
  vec2 fWin = floor(fCell) + vec2(floor(fSeed * 997.0), 0.0);
  float fLit = step(wdHash(fWin), uLitFraction * (fStorey < 0.5 ? 1.4 : 1.0)) * step(-0.5, fStorey) * (1.0 - fNoGround * step(3.5, fStyle) * step(fStyle, 4.5));
  float fLitTint = wdHash(fWin + 31.7);
  totalEmissiveRadiance += mix(vec3(1.0, 0.55, 0.22), vec3(0.95, 0.78, 0.55), fLitTint) * (facadeGlass * fLit * uNight * 0.9);
}`,
      );
  };
  m.customProgramCacheKey = () => 'wd-building-walls-v2';
  wallMat = m;
  return m;
}

export function getRoofMaterial(): THREE.MeshStandardMaterial {
  if (roofMat) return roofMat;
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0, vertexColors: true, map: getRoofTexture() });
  m.name = 'building-roofs';
  roofMat = m;
  return m;
}

export function disposeBuildingMaterials(): void {
  wallMat?.dispose();
  roofMat?.dispose();
  casterMat?.dispose();
  wallMat = roofMat = null;
  casterMat = null;
}
