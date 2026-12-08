/**
 * Geometry generation: road ribbons per render layer (+ skirts), junction
 * fills (round caps + kerb-return fillets), bridge decks / parapets /
 * pillars, piers, rails. Everything is merged into one mesh per non-empty
 * layer plus one structure mesh per chunk. Only geometry inside the chunk
 * core is emitted (ribbons are cut at the exact core-border crossings).
 *
 * Layers (see material.ts): 0 = junction fills + skirts (no polygon
 * offset), 1 = paths / tracks / rail beds / piers, then for priorities 2..5
 * a pair [junction pieces of non-master branches, normal ribbons], each
 * pulled further towards the camera with polygonOffset. So at overlaps the
 * more important road always wins, and minor-road markings never show on
 * top of a major road.
 */
import * as THREE from 'three';
import { makeGroundHit, type PrismCollider, type Quality } from '../../core/types';
import { Surface } from '../../core/types';
import { CONCRETE_COLOR, deckThickness, RAIL_COLOR, RAILING_COLOR } from './classes';
import { N_LAYERS, roadLayerMaterials, structureMaterial, tunnelLightMaterial, tunnelMaterial } from './material';
import { TUBE_H } from './spatial';
import type { Edge, RoadNet } from './network';
import type { FillTris, RoadQueries } from './spatial';
import { buildShouldersSteps, DECK_GAP } from './shoulders';
import { drain, type Work } from './slice';
import { LOD0_ONLY, LOD1_ONLY, LOD_BOTH, RoadLod, type LodBuckets } from './lod';

const MARK_ROAD = 64;
/** lower-priority ribbons overlapping a dominant one are pushed this far below it */
const SINK = 0.01;
/** depth of the (near-vertical) edge skirts */
const SKIRT_D = 0.35;
/** a skirt is drawn where the terrain beside the edge lies more than this below it */
const SKIRT_FLUSH = 0.04;
/** shoulder (verge strip) colour: muted gravel / dry-grass tone */
const VERGE_COLOR = 0x7a7562;
/** guard rail (galvanised steel) */
const GUARD_COLOR = 0xa9adb0;
/** barrier prisms are cut into pieces of at most this length (one y0 / y1 per piece) */
const PRISM_LEN = 6;

// ───────────── distance LOD (see lod.ts) ─────────────
/** LOD cells per chunk side (~104 m cells on a z14 tile) */
const LOD_GRID = 16;
/** near (full detail) radius around the camera, with hysteresis */
const LOD_RADII: Record<Quality, { rIn: number; rOut: number }> = {
  low: { rIn: 170, rOut: 210 },
  medium: { rIn: 230, rOut: 270 },
  high: { rIn: 300, rOut: 340 },
};
/** decimation tolerance of rows: height, plan, max span length, min cos between normals (−1: unchecked) */
interface Tol { h: number; l: number; max: number; cos: number }
/** LOD0 (full detail): the drawn surface stays within ~1 cm of the exact one (what sample() returns) */
const T0: Tol = { h: 0.01, l: 0.03, max: 40, cos: Math.cos(0.03) };
/** LOD1 (distant cells; the LOD1 version of a piece is never closer than rIn − max) */
const T1: Tol = { h: 0.15, l: 0.2, max: 55, cos: -1 };
/** paths narrower than this (full width) are not drawn at LOD1 */
const LOD1_MIN_PATH_W = 2.5;

/**
 * Greedy row decimation. P holds m points (x, y, z) per row, N (optional) unit normals. Returns keep
 * flags: from each kept row, the next kept row is the farthest candidate (`cand`, all rows if null)
 * such that every row in between lies within `tol` of the chord (all m columns; plan distance and
 * height, normals within tol.cos) and the chord is at most tol.max long. First / last / pinned rows
 * are always kept.
 */
export function keepRows(n: number, m: number, P: Float64Array, N: Float64Array | null, tol: Tol, cand: Uint8Array | null, pin: Uint8Array | null): Uint8Array {
  const keep = new Uint8Array(n);
  if (n === 0) return keep;
  if ((globalThis as { __roadsNoDecim?: boolean }).__roadsNoDecim) { keep.fill(1); return keep; } // (diagnostics: full detail)
  keep[0] = keep[n - 1] = 1;
  const next = (r: number) => { r++; if (cand) while (r < n - 1 && !cand[r]) r++; return r; };
  const fits = (k: number, j: number): boolean => {
    const o0 = k * m * 3, o1 = j * m * 3;
    if (Math.hypot(P[o1] - P[o0], P[o1 + 2] - P[o0 + 2]) > tol.max) return false;
    for (let c = 0; c < m; c++) {
      const a = o0 + c * 3, b = o1 + c * 3;
      const ax = P[a], ay = P[a + 1], az = P[a + 2];
      const dx = P[b] - ax, dy = P[b + 1] - ay, dz = P[b + 2] - az;
      const L2 = dx * dx + dz * dz;
      for (let r = k + 1; r < j; r++) {
        const o = r * m * 3 + c * 3;
        let t = L2 > 1e-12 ? ((P[o] - ax) * dx + (P[o + 2] - az) * dz) / L2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = ax + dx * t - P[o], ez = az + dz * t - P[o + 2];
        if (ex * ex + ez * ez > tol.l * tol.l || Math.abs(ay + dy * t - P[o + 1]) > tol.h) return false;
        if (N && tol.cos > -1) {
          const nx = N[a] + (N[b] - N[a]) * t, ny = N[a + 1] + (N[b + 1] - N[a + 1]) * t, nz = N[a + 2] + (N[b + 2] - N[a + 2]) * t;
          const d = (nx * N[o] + ny * N[o + 1] + nz * N[o + 2]) / (Math.hypot(nx, ny, nz) || 1);
          if (d < tol.cos) return false;
        }
      }
    }
    return true;
  };
  let k = 0;
  while (k < n - 1) {
    let best = next(k);
    while (best < n - 1 && !(pin && pin[best]) && best - k < 256) {
      const nx = next(best);
      if (!fits(k, nx)) break;
      best = nx;
    }
    keep[best] = 1;
    k = best;
  }
  return keep;
}

/** triangle categories (build statistics / LOD reports) */
export const CATS = [
  'ribbon', 'path', 'skirt', 'cap', 'fillet', 'shoulder', 'guardBeam', 'guardPost', 'deck', 'parapet',
  'railing', 'pillar', 'pier', 'tube', 'portal', 'rails', 'trench', 'light',
] as const;
export type Cat = (typeof CATS)[number];
const CAT: Record<Cat, number> = Object.fromEntries(CATS.map((c, i) => [c, i])) as Record<Cat, number>;

/** Growable typed-array mesh builder; triangles are tagged with a LOD mode, a LOD cell and a category. */
class MB {
  p: Float32Array;
  n: Float32Array;
  c: Float32Array;
  m: Float32Array;
  t: Float32Array;
  i: Uint32Array;
  /** per triangle: mode (LOD0_ONLY / LOD1_ONLY / LOD_BOTH) << 5 | category */
  tm: Uint8Array;
  /** per triangle LOD cell */
  tc: Uint16Array;
  nv = 0;
  ni = 0;
  /** current emission state */
  mode = LOD_BOTH;
  cat = 0;
  /** ≥ 0: all triangles go to this LOD cell (pieces whose LOD0 and LOD1 versions must switch together) */
  cell = -1;
  constructor(readonly ox: number, readonly oz: number, readonly marks: boolean, readonly grid: RoadLod, cap = 1024) {
    this.p = new Float32Array(3 * cap);
    this.n = new Float32Array(3 * cap);
    this.c = new Float32Array(3 * cap);
    this.i = new Uint32Array(3 * cap);
    this.tm = new Uint8Array(cap);
    this.tc = new Uint16Array(cap);
    this.m = new Float32Array(marks ? 4 * cap : 0);
    this.t = new Float32Array(marks ? 2 * cap : 0);
  }
  /** set the emission state; returns the previous one (for restore()) */
  set(mode: number, cat: Cat, cell = -1): number {
    const prev = this.mode | (this.cat << 2) | ((this.cell + 1) << 8);
    this.mode = mode;
    this.cat = CAT[cat];
    this.cell = cell;
    return prev;
  }
  restore(st: number): void {
    this.mode = st & 3;
    this.cat = (st >> 2) & 63;
    this.cell = (st >> 8) - 1;
  }
  cellAt(x: number, z: number): number {
    return this.grid.cellOf(x, z);
  }
  private growV(): void {
    const cap = (this.p.length / 3) * 2;
    const g = (a: Float32Array, k: number) => { const b = new Float32Array(cap * k); b.set(a); return b; };
    this.p = g(this.p, 3);
    this.n = g(this.n, 3);
    this.c = g(this.c, 3);
    if (this.marks) { this.m = g(this.m, 4); this.t = g(this.t, 2); }
  }
  v(x: number, y: number, z: number, nx: number, ny: number, nz: number, col: THREE.Color, lat = 0, along = 0, hw = 0, code = 0, t0 = 0, t1 = 0): number {
    if (this.nv * 3 >= this.p.length) this.growV();
    const k = this.nv;
    let o = k * 3;
    this.p[o] = x - this.ox; this.p[o + 1] = y; this.p[o + 2] = z - this.oz;
    this.n[o] = nx; this.n[o + 1] = ny; this.n[o + 2] = nz;
    this.c[o] = col.r; this.c[o + 1] = col.g; this.c[o + 2] = col.b;
    if (this.marks) {
      o = k * 4;
      this.m[o] = lat; this.m[o + 1] = along; this.m[o + 2] = hw; this.m[o + 3] = code;
      this.t[k * 2] = t0; this.t[k * 2 + 1] = t1;
    }
    return this.nv++;
  }
  private push3(a: number, b: number, c: number): void {
    if (this.ni + 3 > this.i.length) {
      const b2 = new Uint32Array(this.i.length * 2); b2.set(this.i); this.i = b2;
      const m2 = new Uint8Array(this.i.length / 3); m2.set(this.tm); this.tm = m2;
      const c2 = new Uint16Array(this.i.length / 3); c2.set(this.tc); this.tc = c2;
    }
    const t = this.ni / 3;
    this.tm[t] = (this.mode << 5) | this.cat;
    if (this.cell >= 0) this.tc[t] = this.cell;
    else {
      const p = this.p;
      this.tc[t] = this.grid.cellOf(
        (p[a * 3] + p[b * 3] + p[c * 3]) / 3 + this.ox,
        (p[a * 3 + 2] + p[b * 3 + 2] + p[c * 3 + 2]) / 3 + this.oz,
      );
    }
    this.i[this.ni++] = a; this.i[this.ni++] = b; this.i[this.ni++] = c;
  }
  /** triangle oriented so its normal faces (fx,fy,fz) */
  tri(a: number, b: number, c: number, fx: number, fy: number, fz: number): void {
    const p = this.p;
    const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
    const ux = p[b * 3] - ax, uy = p[b * 3 + 1] - ay, uz = p[b * 3 + 2] - az;
    const vx = p[c * 3] - ax, vy = p[c * 3 + 1] - ay, vz = p[c * 3 + 2] - az;
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (cx * fx + cy * fy + cz * fz >= 0) this.push3(a, b, c);
    else this.push3(a, c, b);
  }
  /** a-b on the first row, c-d on the next row (a↔c, b↔d) */
  quad(a: number, b: number, c: number, d: number, fx: number, fy: number, fz: number): void {
    this.tri(a, b, d, fx, fy, fz);
    this.tri(a, d, c, fx, fy, fz);
  }
  /** triangles per category and LOD: [cat][0] = LOD0 total, [cat][1] = LOD1 total */
  catStats(out: Record<string, [number, number]>): void {
    for (let t = 0; t < this.ni / 3; t++) {
      const mode = this.tm[t] >> 5, cat = CATS[this.tm[t] & 31];
      const r = (out[cat] ??= [0, 0]);
      if (mode !== LOD1_ONLY) r[0]++;
      if (mode !== LOD0_ONLY) r[1]++;
    }
  }
  /** geometry + LOD buckets (null if empty) */
  geometry(): { g: THREE.BufferGeometry; buckets: LodBuckets } | null {
    if (!this.ni) return null;
    const g = new THREE.BufferGeometry();
    const nv = this.nv;
    g.setAttribute('position', new THREE.BufferAttribute(this.p.slice(0, nv * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.n.slice(0, nv * 3), 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.c.slice(0, nv * 3), 3));
    if (this.marks) {
      g.setAttribute('aMark', new THREE.BufferAttribute(this.m.slice(0, nv * 4), 4));
      g.setAttribute('aTrim', new THREE.BufferAttribute(this.t.slice(0, nv * 2), 2));
    }
    // bucket the triangles: per cell [LOD0-only | shared | LOD1-only]
    const nt = this.ni / 3;
    const nc = this.grid.n * this.grid.n;
    const cnt = new Uint32Array(nc * 3 + 1);
    const slot = (t: number) => {
      const mode = this.tm[t] >> 5;
      return this.tc[t] * 3 + (mode === LOD0_ONLY ? 0 : mode === LOD_BOTH ? 1 : 2);
    };
    for (let t = 0; t < nt; t++) cnt[slot(t) + 1] += 3;
    for (let k = 1; k <= nc * 3; k++) cnt[k] += cnt[k - 1];
    const off = cnt.slice();
    const big = nv > 65535;
    const master = big ? new Uint32Array(this.ni) : new Uint16Array(this.ni);
    const fill = cnt; // running write positions
    for (let t = 0; t < nt; t++) {
      const k = slot(t);
      const o = fill[k];
      master[o] = this.i[t * 3]; master[o + 1] = this.i[t * 3 + 1]; master[o + 2] = this.i[t * 3 + 2];
      fill[k] = o + 3;
    }
    // the index buffer holds one composition: at most the larger of near / far per cell
    let cap = 0;
    for (let c = 0; c < nc; c++) cap += Math.max(off[3 * c + 2] - off[3 * c], off[3 * c + 3] - off[3 * c + 1]);
    const idx = big ? new Uint32Array(cap) : new Uint16Array(cap);
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return { g, buckets: { master, off } };
  }
}

const colCache = new Map<number, THREE.Color>();
function srgb(hex: number, mul = 1): THREE.Color {
  const key = hex * 1000 + Math.round(mul * 997);
  let c = colCache.get(key);
  if (!c) {
    c = new THREE.Color().setHex(hex, THREE.SRGBColorSpace).multiplyScalar(mul);
    colCache.set(key, c);
  }
  return c;
}

export interface FilletPoly {
  /** x,z,h,nx,ny,nz per vertex: [N, Ea, Ta, arc..., Tb, Eb] fan around index 0 */
  pts: number[];
  /** index range of the outer arc (Ta..Tb) for the skirt */
  arc0: number;
  arc1: number;
  edge: number;
  inside: boolean;
}

/** Compute kerb-return fillet polygons (fans) and the sample() triangles. */
export function buildFillets(net: RoadNet): { polys: FilletPoly[]; tris: FillTris } {
  const polys: FilletPoly[] = [];
  const edges = net.edges;
  const b = net.bounds;
  const hNear = (endRef: number, x: number, z: number, out: number[]) => {
    const e = edges[endRef >> 1];
    const atEnd = (endRef & 1) === 1;
    const k = atEnd ? net.nearestSegOfEdge(e, x, z, e.n - 14, e.n - 1) : net.nearestSegOfEdge(e, x, z, 0, 13);
    const L = net.slen[k];
    let t = L > 0 ? ((x - net.sx0[k]) * net.sdx[k] + (z - net.sz0[k]) * net.sdz[k]) / L : 0;
    t = Math.max(0, Math.min(1, t));
    const px = net.sx0[k] + (net.sx1[k] - net.sx0[k]) * t, pz = net.sz0[k] + (net.sz1[k] - net.sz0[k]) * t;
    out[0] = net.heightOnSeg(k, x, z);
    out[1] = Math.hypot(x - px, z - pz);
    out[2] = k;
  };
  const A1 = [0, 0, 0], A2 = [0, 0, 0];
  for (const f of net.fillets) {
    const nd = net.nodes[f.node];
    const A = net.branchDir(f.ea), B = net.branchDir(f.eb);
    const ea = edges[f.ea >> 1], eb = edges[f.eb >> 1];
    const ha = ea.style.hw, hb = eb.style.hw;
    const nax = -A.dz, naz = A.dx; // rotate +90° (towards B)
    const nbx = B.dz, nbz = -B.dx; // rotate -90° (towards A)
    const det = nax * nbz - naz * nbx;
    if (Math.abs(det) < 0.05) continue;
    let r = f.r;
    let ok = false;
    let cx = 0, cz = 0;
    const limA = Math.min(ea.len * 0.9, 30), limB = Math.min(eb.len * 0.9, 30);
    for (let it = 0; it < 4; it++) {
      const ra = ha + r, rb = hb + r;
      cx = (ra * nbz - rb * naz) / det;
      cz = (nax * rb - nbx * ra) / det;
      const ta = cx * A.dx + cz * A.dz, tb = cx * B.dx + cz * B.dz;
      if (ta >= 0 && tb >= 0 && ta <= limA && tb <= limB && ta < 2.5 * r + ha + hb && tb < 2.5 * r + ha + hb) { ok = true; break; }
      r *= 0.55;
    }
    if (!ok || r < 0.3) continue;
    const X = nd.x, Z = nd.z;
    const Cx = X + cx, Cz = Z + cz;
    const Tax = Cx - nax * r, Taz = Cz - naz * r;
    const Tbx = Cx - nbx * r, Tbz = Cz - nbz * r;
    const pts: number[] = [];
    const hAt = (x: number, z: number) => {
      hNear(f.ea, x, z, A1);
      hNear(f.eb, x, z, A2);
      const d1 = A1[1], d2 = A2[1];
      return d1 + d2 > 1e-6 ? (A1[0] * d2 + A2[0] * d1) / (d1 + d2) : A1[0];
    };
    const add = (x: number, z: number) => {
      const h = hAt(x, z);
      const e = 0.3;
      let nx = -(hAt(x + e, z) - h) / e, nz = -(hAt(x, z + e) - h) / e;
      const inv = 1 / Math.sqrt(nx * nx + 1 + nz * nz);
      pts.push(x, z, h, nx * inv, inv, nz * inv);
    };
    add(X, Z);
    add(X + nax * ha, Z + naz * ha);
    const arc0 = pts.length / 6;
    const a0 = Math.atan2(Taz - Cz, Tax - Cx);
    const a1 = Math.atan2(Tbz - Cz, Tbx - Cx);
    let da = a1 - a0;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    const steps = Math.max(2, Math.ceil(Math.abs(da) / 0.28));
    for (let k = 0; k <= steps; k++) {
      const a = a0 + (da * k) / steps;
      add(Cx + Math.cos(a) * r, Cz + Math.sin(a) * r);
    }
    const arc1 = pts.length / 6 - 1;
    add(X + nbx * hb, Z + nbz * hb);
    const rk = (e: typeof ea) => e.style.prio * 10 - e.style.surface;
    const lower = rk(ea) >= rk(eb) ? ea : eb;
    const inside = X >= b.minX && X <= b.maxX && Z >= b.minZ && Z <= b.maxZ;
    polys.push({ pts, arc0, arc1, edge: lower.id, inside });
  }
  let nt = 0;
  for (const p of polys) nt += p.pts.length / 6 - 2;
  const v = new Float64Array(nt * 9);
  const edge = new Int32Array(nt);
  let t = 0;
  for (const p of polys) {
    const m = p.pts.length / 6;
    for (let k = 1; k < m - 1; k++, t++) {
      for (let j = 0; j < 3; j++) {
        const s = j === 0 ? 0 : j === 1 ? k : k + 1;
        v[t * 9 + j * 3] = p.pts[s * 6];
        v[t * 9 + j * 3 + 1] = p.pts[s * 6 + 1];
        v[t * 9 + j * 3 + 2] = p.pts[s * 6 + 2];
      }
      edge[t] = p.edge;
    }
  }
  return { polys, tris: { v, n: nt, edge } };
}

interface Row {
  x: number;
  z: number;
  /** lateral vector (miter-scaled unit normal) */
  lx: number;
  lz: number;
  h: number;
  s: number;
  seg: number;
  sink: boolean;
}

export interface MeshOpts {
  quality: Quality;
  /** terrain cell size: the terrain can sit up to ~grade × cell below a sloped ribbon edge */
  cell: number;
}

function layerOf(prio: number, junction: boolean): number {
  return prio <= 1 ? 1 : prio * 2 - (junction ? 2 : 1);
}

export function buildMeshes(net: RoadNet, q: RoadQueries, fil: { polys: FilletPoly[] }, opts: MeshOpts): MeshResultT {
  return drain(buildMeshesSteps(net, q, fil, opts));
}

interface MeshResultT {
  group: THREE.Group;
  stats: {
    vertices: number;
    /** triangles drawn at LOD0 / LOD1 (all cells), and per category [LOD0, LOD1] */
    triangles: number;
    trianglesLod1: number;
    cats: Record<string, [number, number]>;
    shoulderTris: number;
    railRuns: number;
    msShoulders: number;
  };
  barriers: PrismCollider[];
  lod: RoadLod;
}

/** buildMeshes() as a generator (slice.ts): yields at cheap checkpoints, same result */
export function* buildMeshesSteps(net: RoadNet, q: RoadQueries, fil: { polys: FilletPoly[] }, opts: MeshOpts): Work<MeshResultT> {
  const b = net.bounds;
  const ox = (b.minX + b.maxX) / 2, oz = (b.minZ + b.maxZ) / 2;
  const layers: MB[] = [];
  const size = b.maxX - b.minX;
  const lod = new RoadLod(b.minX, b.minZ, size / LOD_GRID, LOD_GRID, LOD_RADII[opts.quality]);
  // capacity estimate from the per-layer sample counts (avoids regrowth)
  const est = new Array(N_LAYERS).fill(256);
  for (const e of net.edges) {
    est[layerOf(e.style.prio, false)] += e.n * 3 + 12;
    if (e.style.prio > 1) est[layerOf(e.style.prio, true)] += 40;
  }
  for (const e of net.edges) est[0] += e.n * 4 + 40;
  for (let l = 0; l < N_LAYERS; l++) layers.push(new MB(ox, oz, true, lod, est[l]));
  const L0 = layers[0];
  const st = new MB(ox, oz, false, lod, 4096);
  const tb = new MB(ox, oz, false, lod, 1024); // tunnel tubes + portals
  const tl = new MB(ox, oz, false, lod, 256); // tunnel lights
  tl.set(LOD0_ONLY, 'light');
  const white = new THREE.Color(1, 1, 1);
  const concrete = srgb(CONCRETE_COLOR);
  const railCol = srgb(RAIL_COLOR);
  const railingCol = srgb(RAILING_COLOR);
  const edges = net.edges;
  const discSteps = opts.quality === 'low' ? 8 : opts.quality === 'medium' ? 12 : 16;
  const barriers: PrismCollider[] = [];
  /**
   * Barrier prisms along rows: the band lat0..lat1 (× the mitred lateral, like loft) in pieces of
   * ≤ PRISM_LEN m; y0 = lowest row height + dy0, y1 = highest + dy1.
   */
  function rowPrisms(rows: { x: number; z: number; lx: number; lz: number; h: number }[], lat0: number, lat1: number, dy0: number, dy1: number, kind: string, edge: number) {
    let k = 0;
    while (k + 1 < rows.length) {
      // rows k..j1: as many as fit in PRISM_LEN (at least one step)
      let j1 = k + 1, len = Math.hypot(rows[k + 1].x - rows[k].x, rows[k + 1].z - rows[k].z);
      while (j1 + 1 < rows.length) {
        const l2 = len + Math.hypot(rows[j1 + 1].x - rows[j1].x, rows[j1 + 1].z - rows[j1].z);
        if (l2 > PRISM_LEN) break;
        len = l2;
        j1++;
      }
      const ring = new Float32Array((j1 - k + 1) * 4);
      let lo = Infinity, hi = -Infinity, o = 0;
      for (let r = k; r <= j1; r++) {
        const w = rows[r];
        ring[o++] = w.x + w.lx * lat0; ring[o++] = w.z + w.lz * lat0;
        lo = Math.min(lo, w.h); hi = Math.max(hi, w.h);
      }
      for (let r = j1; r >= k; r--) { const w = rows[r]; ring[o++] = w.x + w.lx * lat1; ring[o++] = w.z + w.lz * lat1; }
      barriers.push({ ring, y0: lo + dy0, y1: hi + dy1, kind, edge });
      k = j1;
    }
  }
  /** box() that is also solid */
  function solidBox(mb: MB, x: number, z: number, ux: number, uz: number, wl: number, wa: number, y0: number, y1: number, col: THREE.Color, edge: number) {
    box(mb, x, z, ux, uz, wl, wa, y0, y1, col);
    const ax = -uz, az = ux, hl = wl / 2, ha = wa / 2;
    barriers.push({
      ring: Float32Array.from([
        x - ux * hl - ax * ha, z - uz * hl - az * ha, x + ux * hl - ax * ha, z + uz * hl - az * ha,
        x + ux * hl + ax * ha, z + uz * hl + az * ha, x - ux * hl + ax * ha, z - uz * hl + az * ha,
      ]),
      y0, y1, kind: 'portal', edge,
    });
  }

  // ───────────── LOD helpers ─────────────
  /** cross-section points (x, row.h, z) at the given lats (× the mitred lateral) per row */
  function rowPts(rows: Row[], lats: number[]): Float64Array {
    const P = new Float64Array(rows.length * lats.length * 3);
    let o = 0;
    for (const r of rows) for (const l of lats) { P[o++] = r.x + r.lx * l; P[o++] = r.h; P[o++] = r.z + r.lz * l; }
    return P;
  }
  /**
   * Loft with two levels of detail: prof0 along the rows decimated to T0 (LOD0), prof1 (null: nothing)
   * along the rows decimated to T1 (LOD1). Spans between consecutive LOD1 rows are grouped by LOD cell
   * (both versions of a span switch together); spans that are identical in both levels are shared.
   */
  function lodLoft(mb: MB, rows: Row[], lats: number[], prof0: number[][], prof1: number[][] | null, col: THREE.Color, cat: Cat, smooth = false) {
    if (rows.length < 2) return;
    const emit = smooth ? loftSmooth : loft;
    const P = rowPts(rows, lats);
    const k0 = keepRows(rows.length, lats.length, P, null, T0, null, null);
    const pick = (a: number, c: number, k: Uint8Array) => { const out: Row[] = []; for (let r = a; r <= c; r++) if (k[r]) out.push(rows[r]); return out; };
    const st0 = mb.set(LOD0_ONLY, cat);
    if (!prof1) { emit(mb, pick(0, rows.length - 1, k0), prof0, col); mb.restore(st0); return; }
    const k1 = keepRows(rows.length, lats.length, P, null, T1, k0, null);
    const idx1: number[] = [];
    for (let r = 0; r < rows.length; r++) if (k1[r]) idx1.push(r);
    const keyOf = (sp: number) => {
      const A = idx1[sp], B = idx1[sp + 1];
      if (prof1 === prof0) {
        let inner = false;
        for (let r = A + 1; r < B && !inner; r++) if (k0[r]) inner = true;
        if (!inner) return -1;
      }
      return mb.cellAt(rows[A].x, rows[A].z);
    };
    let g0 = 0, key = keyOf(0);
    for (let sp = 1; sp < idx1.length; sp++) {
      const kk = sp < idx1.length - 1 ? keyOf(sp) : NaN;
      if (kk === key) continue;
      const A = idx1[g0], B = idx1[sp];
      if (key < 0) { mb.set(LOD_BOTH, cat); emit(mb, pick(A, B, k0), prof0, col); }
      else {
        mb.set(LOD0_ONLY, cat, key); emit(mb, pick(A, B, k0), prof0, col);
        mb.set(LOD1_ONLY, cat, key); emit(mb, pick(A, B, k1), prof1, col);
      }
      g0 = sp; key = kk;
    }
    mb.restore(st0);
  }

  /**
   * Skirts (short near-vertical strips below ribbon / cap / fillet edges, x,z,h,ux,uz per point) are
   * emitted after the shoulders exist: only where they can show, i.e. where the edge is neither
   * covered (shoulder, fill, other ribbon at about its level) nor flush with the terrain.
   */
  const skirtJobs: { pts: number[]; col: THREE.Color }[] = [];

  // tunnel segments (for decks of roads crossing over trenches)
  const tunnelSegs: number[] = [];
  const tunnelBox: number[] = []; // x0,z0,x1,z1 per tunnel edge (expanded)
  for (const e of edges) {
    if (e.chain !== 'tunnel' || e.hidden) continue;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < e.n; i++) {
      x0 = Math.min(x0, e.x[i]); x1 = Math.max(x1, e.x[i]); z0 = Math.min(z0, e.z[i]); z1 = Math.max(z1, e.z[i]);
      if (i < e.n - 1) tunnelSegs.push(e.seg0 + i);
    }
    tunnelBox.push(x0 - 15, z0 - 15, x1 + 15, z1 + 15);
  }
  const nearTunnel = (x: number, z: number) => {
    for (let k = 0; k < tunnelBox.length; k += 4)
      if (x >= tunnelBox[k] && x <= tunnelBox[k + 2] && z >= tunnelBox[k + 1] && z <= tunnelBox[k + 3]) return true;
    return false;
  };

  /**
   * Barrier placement rule: a barrier (parapet, railing, guard rail, tube wall, portal / cutting wall)
   * only exists where it cannot stand in the way of someone on another road surface:
   *  - the outer side of the ribbon edge is NOT another drivable surface at about the same level
   *    (another edge's ribbon or any junction fill within 0.6 m vertically of `h` that a wheel gets), and
   *  - no other road surface lies in the height range a vehicle on it would share with the barrier:
   *    with the barrier spanning h+y0 … h+y1, that is a surface between h+y0−CAR_H and h+y1 (a slip
   *    road rising beside a deck, a lane over a shallow underpass, a street beside a tunnel mouth).
   */
  const CAR_H = 1.7;
  function blocked(e: Edge, x: number, z: number, h: number, y0 = 0, y1 = 0): boolean {
    const c = q.sg.cellOf(x, z);
    if (c < 0) return false;
    let other = false;
    const lo = h + y0 - CAR_H, hi = h + y1;
    for (const [key, eid, hh] of q.debugAt(x, z)) {
      if (eid === e.id && !key.endsWith(':fill')) continue;
      if (Math.abs(hh - h) < 0.6) other = true;
      else if (y1 > y0 && hh > lo && hh < hi) return true;
    }
    // … and that surface is what a wheel actually gets there (sample(), same level)
    return other && q.sample(x, z, bHit, h - 0.3) && Math.abs(bHit.height - h) < 0.6;
  }
  const bHit = makeGroundHit();
  /** the band beyond the edge on `side` is free at row r: no other surface at the probe lats (× the mitred lateral) */
  function bandFree(e: Edge, r: Row, side: number, probes: number[], y0: number, y1: number): boolean {
    for (const l of probes) if (blocked(e, r.x + r.lx * l * side, r.z + r.lz * l * side, r.h, y0, y1)) return false;
    return true;
  }
  /**
   * Runs of rows along which a barrier spanning y0 … y1 above the row may stand on `side` (see
   * blocked()); a run ends exactly where the band becomes blocked (bisection between rows), so
   * barriers stop at the neighbouring deck's edge and that deck's own outer barrier takes over (no
   * gap, nothing across a carriageway).
   */
  function freeRuns(e: Edge, rows: Row[], side: number, probes: number[], y0: number, y1: number): Row[][] {
    const lerp = (a: Row, c: Row, t: number): Row => ({
      x: a.x + (c.x - a.x) * t, z: a.z + (c.z - a.z) * t, lx: a.lx + (c.lx - a.lx) * t, lz: a.lz + (c.lz - a.lz) * t,
      h: a.h + (c.h - a.h) * t, s: a.s + (c.s - a.s) * t, seg: a.seg, sink: a.sink,
    });
    const cut = (fr: Row, bl: Row): Row => {
      let lo = 0, hi = 1;
      for (let it = 0; it < 6; it++) { const m = (lo + hi) / 2; if (bandFree(e, lerp(fr, bl, m), side, probes, y0, y1)) lo = m; else hi = m; }
      return lerp(fr, bl, lo);
    };
    // probed at least every 2 m: a slip road joining between two rows still interrupts the barrier
    // (only the original rows and the exact ends go into the runs)
    const pts: Row[] = [];
    const orig: boolean[] = [];
    for (let k = 0; k < rows.length; k++) {
      if (k > 0) {
        const a = rows[k - 1], c = rows[k];
        const m = Math.min(16, Math.ceil(Math.hypot(c.x - a.x, c.z - a.z) / 2));
        for (let j = 1; j < m; j++) { pts.push(lerp(a, c, j / m)); orig.push(false); }
      }
      pts.push(rows[k]);
      orig.push(true);
    }
    const runs: Row[][] = [];
    let cur: Row[] | null = null;
    for (let k = 0; k < pts.length; k++) {
      if (bandFree(e, pts[k], side, probes, y0, y1)) {
        if (!cur) { cur = []; if (k > 0) cur.push(cut(pts[k], pts[k - 1])); }
        if (orig[k]) cur.push(pts[k]);
      } else if (cur) { cur.push(cut(pts[k - 1], pts[k])); runs.push(cur); cur = null; }
    }
    if (cur) runs.push(cur);
    return runs.filter((r) => r.length >= 2 && Math.hypot(r[r.length - 1].x - r[0].x, r[r.length - 1].z - r[0].z) > 0.05);
  }
  /**
   * Lowest other road surface a box standing on `ylo` would be in the way of, over its footprint
   * (Infinity if none): a road passing over it, or one whose vehicles would share its height.
   */
  function ceilingOver(e: Edge, x: number, z: number, ux: number, uz: number, wl: number, wa: number, ylo: number): number {
    const ax = -uz, az = ux;
    let c = Infinity;
    for (const [l, a] of [[0, 0], [-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]])
      for (const [key, eid, hh] of q.debugAt(x + ux * wl * l + ax * wa * a, z + uz * wl * l + az * wa * a))
        if ((eid !== e.id || key.endsWith(':fill')) && hh > ylo - CAR_H && hh < c) c = hh;
    return c;
  }
  /** tunnel portal / cutting wall: solid box kept below any road that passes over it */
  function wallBox(e: Edge, mb: MB, x: number, z: number, ux: number, uz: number, wl: number, wa: number, y0: number, y1: number, col: THREE.Color, solid: boolean) {
    if (wl > 1.5) {
      // a wide wall is judged piece by piece: it only gives way where a road really is
      const m = Math.ceil(wl / 1.5), w = wl / m;
      for (let k = 0; k < m; k++) {
        const o = -wl / 2 + (k + 0.5) * w;
        wallBox(e, mb, x + ux * o, z + uz * o, ux, uz, w, wa, y0, y1, col, solid);
      }
      return;
    }
    const c = ceilingOver(e, x, z, ux, uz, wl, wa, y0);
    if (c - 0.05 < y1) y1 = c - 0.05;
    if (y1 < y0 + 0.3) return;
    const st0 = mb.set(LOD_BOTH, 'portal');
    if (solid) solidBox(mb, x, z, ux, uz, wl, wa, y0, y1, col, e.id);
    else box(mb, x, z, ux, uz, wl, wa, y0, y1, col);
    mb.restore(st0);
  }
  /** solid concrete parapet on one side (visible + prism), only where free */
  function parapet(e: Edge, rows: Row[], side: number, th: number) {
    const hw = e.style.hw, pw = 0.3, ph = 0.95, sd = side;
    for (const run of freeRuns(e, rows, side, [hw + 0.05, hw + DECK_GAP], -0.4, ph)) {
      // LOD1: inner face, top, and the outer face down to the deck bottom (the deck slab has no sides there)
      lodLoft(st, run, [sd * hw, sd * (hw + pw)], [
        [sd * hw, 0, sd * hw, ph, -sd, 0],
        [sd * hw, ph, sd * (hw + pw), ph, 0, 1],
        [sd * (hw + pw), ph, sd * (hw + pw), -th, sd, 0],
        [sd * (hw + pw), -th, sd * hw, -th, 0, -1],
      ], [
        [sd * hw, 0, sd * hw, ph, -sd, 0],
        [sd * hw, ph, sd * (hw + pw), ph, 0, 1],
        [sd * (hw + pw), ph, sd * (hw + pw), -th, sd, 0],
      ], concrete, 'parapet');
      rowPrisms(run, sd * hw, sd * (hw + pw), -0.4, ph, 'parapet', e.id);
    }
  }
  const H = (seg: number, x: number, z: number) => net.heightOnSeg(seg, x, z);
  const nrm = [0, 1, 0];
  const normalAt = (seg: number, x: number, z: number, h: number, exact: boolean) => {
    if (!exact) {
      const sl = (net.sh1[seg] - net.sh0[seg]) / (net.slen[seg] || 1);
      const nx = -sl * net.sdx[seg], nz = -sl * net.sdz[seg];
      const inv = 1 / Math.sqrt(nx * nx + 1 + nz * nz);
      nrm[0] = nx * inv; nrm[1] = inv; nrm[2] = nz * inv;
      return;
    }
    const e = 0.3;
    const nx = -(H(seg, x + e, z) - h) / e, nz = -(H(seg, x, z + e) - h) / e;
    const inv = 1 / Math.sqrt(nx * nx + 1 + nz * nz);
    nrm[0] = nx * inv; nrm[1] = inv; nrm[2] = nz * inv;
  };
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: Surface.Asphalt, onRoad: false };

  // ───────────── ribbons ─────────────
  let nWork = 0;
  for (const e of edges) {
    if (++nWork % 2 === 0) yield 'mesh:ribbons';
    if (e.n < 2 || e.hidden) continue;
    let i = 0;
    while (i < e.n) {
      if (!e.inside[i]) { i++; continue; }
      let j = i;
      while (j + 1 < e.n && e.inside[j + 1]) j++;
      if (j > i) yield* emitRun(e, i, j);
      i = j + 1;
    }
  }

  function makeRows(e: Edge, i0: number, i1: number): Row[] {
    const rows: Row[] = [];
    for (let i = i0; i <= i1; i++) {
      let tx = 0, tz = 0;
      const usePrev = i > 0 && !(i === i0 && e.border[i]);
      const useNext = i < e.n - 1 && !(i === i1 && e.border[i]);
      let qx = 0, qz = 0;
      if (usePrev) {
        let px = e.x[i] - e.x[i - 1], pz = e.z[i] - e.z[i - 1];
        const l = Math.hypot(px, pz) || 1; px /= l; pz /= l;
        tx += px; tz += pz;
      }
      if (useNext) {
        qx = e.x[i + 1] - e.x[i]; qz = e.z[i + 1] - e.z[i];
        const l = Math.hypot(qx, qz) || 1; qx /= l; qz /= l;
        tx += qx; tz += qz;
      }
      // straight-through joins: share the mitred tangent with the continuing edge (seamless)
      const pr = i === 0 ? e.p0 : i === e.n - 1 ? e.p1 : -1;
      let joinCos = 1;
      if (pr >= 0) {
        const f = edges[pr >> 1];
        const fs = pr & 1 ? f.seg0 + f.n - 2 : f.seg0;
        const vx = pr & 1 ? -net.sdx[fs] : net.sdx[fs], vz = pr & 1 ? -net.sdz[fs] : net.sdz[fs]; // out of the node
        const own = i === 0 ? 1 : -1; // own direction pointing out of the node is ±(segment dir)
        const sg = i === 0 ? e.seg0 : e.seg0 + e.n - 2;
        const ux = net.sdx[sg] * own, uz = net.sdz[sg] * own;
        // travel tangent along this edge at the node
        tx = (ux - vx) * own; tz = (uz - vz) * own;
        const tl2 = Math.hypot(tx, tz) || 1;
        tx /= tl2; tz /= tl2;
        joinCos = Math.max(0.65, Math.abs(tx * net.sdx[sg] + tz * net.sdz[sg]));
      }
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl; tz /= tl;
      let miter = 1;
      if (usePrev && useNext) miter = 1 / Math.max(0.65, tx * qx + tz * qz);
      else if (pr >= 0) miter = 1 / joinCos;
      rows.push({
        x: e.x[i], z: e.z[i], lx: -tz * miter, lz: tx * miter, h: e.h[i], s: e.s[i],
        seg: e.seg0 + Math.min(i, e.n - 2), sink: !!e.sink && e.sink[i] === 1,
      });
    }
    // split rows at the junction-piece boundaries
    const cuts = [e.trim0, e.len - e.trim1];
    for (const cs of cuts) {
      if (cs <= rows[0].s + 0.05 || cs >= rows[rows.length - 1].s - 0.05) continue;
      let k = 0;
      while (k + 1 < rows.length && rows[k + 1].s < cs) k++;
      const a = rows[k], c = rows[k + 1];
      if (Math.abs(a.s - cs) < 0.05 || Math.abs(c.s - cs) < 0.05) continue;
      const t = (cs - a.s) / (c.s - a.s);
      rows.splice(k + 1, 0, {
        x: a.x + (c.x - a.x) * t, z: a.z + (c.z - a.z) * t, lx: c.lx, lz: c.lz, h: a.h + (c.h - a.h) * t, s: cs,
        seg: a.seg, sink: a.sink || c.sink,
      });
    }
    return rows;
  }

  /**
   * Where a street changes width at a plain 2-way node (a widened piece, corridor.ts, next to one at
   * its class width) both ribbons meet at the mean half width and taper to their own over a few
   * metres instead of a step: factor on the half width at along-distance s, or null.
   */
  function widthTaper(e: Edge): ((s: number) => number) | null {
    if (e.chain) return null;
    const hw = e.style.hw;
    let d0 = 0, d1 = 0, L0 = 1, L1 = 1;
    for (const end of [0, 1]) {
      const nd = net.nodes[end ? e.n1 : e.n0];
      if (nd.ends.length !== 2) continue;
      const pe = nd.ends[0] === e.id * 2 + end ? nd.ends[1] : nd.ends[0];
      const o = net.edges[pe >> 1];
      if (o === e || o.hidden || o.chain || o.style.kind !== 'road') continue;
      const dh = (o.style.hw - hw) / 2;
      if (Math.abs(dh) < 0.05) continue;
      const L = Math.min(e.len / 2, Math.max(6, 6 * Math.abs(dh)));
      if (end) { d1 = dh; L1 = L; } else { d0 = dh; L0 = L; }
    }
    if (!d0 && !d1) return null;
    const sm = (t: number) => t * t * (3 - 2 * t);
    return (s: number) => {
      let h = hw;
      if (d0 && s < L0) h += d0 * sm(1 - s / L0);
      if (d1 && e.len - s < L1) h += d1 * sm(1 - (e.len - s) / L1);
      return h / hw;
    };
  }

  function* emitRun(e: Edge, i0: number, i1: number): Work {
    const s = e.style;
    const isRoad = s.kind === 'road';
    const col = srgb(s.color, e.tint);
    const code = s.mark | (isRoad && s.surface === Surface.Asphalt ? MARK_ROAD : 0);
    const lats = isRoad && s.hw > 2 ? [-s.hw, 0, s.hw] : [-s.hw, s.hw];
    const trimA = e.trim0, trimB = e.len - e.trim1;
    const r0 = e.b0 ? e.b0.reach + 1 : -1, r1 = e.b1 ? e.len - e.b1.reach - 1 : Infinity;
    const rows = makeRows(e, i0, i1);
    const tw = isRoad ? widthTaper(e) : null;
    const isJ = (sm: number) => sm < trimA || sm > trimB;
    const cat: Cat = isRoad ? 'ribbon' : 'path';
    /** not drawn at LOD1 at all */
    const drop1 = s.kind === 'path' && 2 * s.hw < LOD1_MIN_PATH_W;
    /** rows drawn at LOD0 (for the skirts) */
    const keepAll = new Uint8Array(rows.length);
    const m = lats.length;
    // ── surface, in pieces of constant layer
    let k = 0;
    while (k + 1 < rows.length) {
      const j0 = isJ((rows[k].s + rows[k + 1].s) / 2);
      let k2 = k + 1;
      while (k2 + 1 < rows.length && isJ((rows[k2].s + rows[k2 + 1].s) / 2) === j0) k2++;
      const L = layers[layerOf(s.prio, j0)];
      const nR = k2 - k + 1;
      const P = new Float64Array(nR * m * 3), N = new Float64Array(nR * m * 3);
      const pin = new Uint8Array(nR);
      for (let r = 0; r < nR; r++) {
        const row = rows[k + r];
        if (row.sink) pin[r] = 1; // (sunk under a dominant ribbon: no decimation there)
        const twr = tw ? tw(row.s) : 1;
        for (let c = 0; c < m; c++) {
          const lat = lats[c] * twr;
          const vx = row.x + row.lx * lat, vz = row.z + row.lz * lat;
          let h = H(row.seg, vx, vz);
          if (row.sink) {
            const hd = q.dominantHeight(vx, vz, s.prio, h);
            if (hd === hd && hd - SINK < h) h = hd - SINK;
          }
          normalAt(row.seg, vx, vz, h, row.sink || row.s < r0 || row.s > r1 || e.tilt !== null);
          const o = (r * m + c) * 3;
          P[o] = vx; P[o + 1] = h; P[o + 2] = vz;
          N[o] = nrm[0]; N[o + 1] = nrm[1]; N[o + 2] = nrm[2];
        }
      }
      const k0 = keepRows(nR, m, P, N, T0, null, pin);
      const ids: number[][] = new Array(nR);
      for (let r = 0; r < nR; r++) {
        if (!k0[r]) continue;
        keepAll[k + r] = 1;
        const row = rows[k + r];
        const id: number[] = [];
        const twr = tw ? tw(row.s) : 1;
        for (let c = 0; c < m; c++) {
          const o = (r * m + c) * 3;
          id.push(L.v(P[o], P[o + 1], P[o + 2], N[o], N[o + 1], N[o + 2], col, lats[c] * twr, row.s, s.hw * twr, code, trimA, trimB));
        }
        ids[r] = id;
      }
      const all = lats.map((_, c) => c);
      const strip = (a: number, c: number, keep: Uint8Array, cols: number[]) => {
        let prev = -1;
        for (let r = a; r <= c; r++) {
          if (!keep[r]) continue;
          if (prev >= 0) for (let q2 = 0; q2 + 1 < cols.length; q2++) {
            const c0 = cols[q2], c1 = cols[q2 + 1];
            L.quad(ids[prev][c0], ids[prev][c1], ids[r][c0], ids[r][c1], 0, 1, 0);
          }
          prev = r;
        }
      };
      const st0 = L.set(LOD0_ONLY, cat);
      if (drop1) strip(0, nR - 1, k0, all);
      else {
        const k1 = keepRows(nR, m, P, null, T1, k0, null);
        // LOD1 across the edges only, where the centre lies on the line between them (no crown / kink)
        let cols1 = all;
        if (m === 3) {
          let flat = true;
          for (let r = 0; r < nR && flat; r++) {
            const o = r * 9;
            if (Math.abs(P[o + 4] - (P[o + 1] + P[o + 7]) / 2) > 0.03) flat = false;
          }
          if (flat) cols1 = [0, 2];
        }
        let A = 0;
        for (let B = 1; B < nR; B++) {
          if (!k1[B]) continue;
          let inner = cols1 !== all;
          for (let r = A + 1; r < B && !inner; r++) if (k0[r]) inner = true;
          if (!inner) { L.set(LOD_BOTH, cat); strip(A, B, k1, all); }
          else {
            const cell = L.cellAt(rows[k + A].x, rows[k + A].z);
            L.set(LOD0_ONLY, cat, cell); strip(A, B, k0, all);
            L.set(LOD1_ONLY, cat, cell); strip(A, B, k1, cols1);
          }
          A = B;
        }
      }
      L.restore(st0);
      k = k2;
    }
    // ── sides
    if (e.chain === 'bridge' || e.chain === 'pier') {
      yield 'mesh:surface';
      bridgeStructure(e, rows, drop1);
      return;
    }
    // skirts: short, near-vertical strips in a darkened road tone. The terrain meets the ribbon
    // edge within a few cm (see RoadQueries.deform), so they only show where a neighbouring,
    // lower road pulled the terrain down.
    if (isRoad) {
      const ecol = srgb(s.color, e.tint * 0.6);
      for (const side of [-1, 1]) {
        const pts: number[] = [];
        for (let k = 0; k < rows.length; k++) {
          if (!keepAll[k]) continue;
          const r = rows[k];
          const ex = r.x + r.lx * s.hw * side, ez = r.z + r.lz * s.hw * side;
          const h = H(r.seg, ex, ez) - (r.sink ? SINK : 0);
          const ll = Math.hypot(r.lx, r.lz) || 1;
          pts.push(ex, ez, h, (r.lx / ll) * side, (r.lz / ll) * side);
        }
        skirtJobs.push({ pts, col: ecol });
      }
    }
    if (e.chain === 'tunnel') yield* tube(e, rows);
    yield 'mesh:sides';
    if (tunnelSegs.length) overTrench(e, rows);
    if (s.kind === 'rail') rails(rows);
  }

  function overTrench(e: Edge, rows: Row[]) {
    const s = e.style;
    const th = 0.7;
    const prof = [[-s.hw, 0, -s.hw, -th, -1, 0], [-s.hw, -th, s.hw, -th, 0, -1], [s.hw, -th, s.hw, 0, 1, 0]];
    // the deck slab is lofted along runs of consecutive spans over the trench
    let run: Row[] = [];
    const flush = () => { if (run.length >= 2) lodLoft(st, run, [-s.hw, s.hw], prof, prof, concrete, 'trench'); run = []; };
    for (let k = 0; k + 1 < rows.length; k++) {
      const a = rows[k], c = rows[k + 1];
      const mx = (a.x + c.x) / 2, mz = (a.z + c.z) / 2, mh = (a.h + c.h) / 2;
      if (!nearTunnel(mx, mz)) { flush(); continue; }
      let over = false;
      for (const ts of tunnelSegs) {
        const te = edges[net.sEdge[ts]];
        const dx = (net.sx0[ts] + net.sx1[ts]) / 2 - mx, dz = (net.sz0[ts] + net.sz1[ts]) / 2 - mz;
        const lim = s.hw + te.style.hw + net.slen[ts] / 2 + 3;
        if (dx * dx + dz * dz > lim * lim) continue;
        if ((net.sh0[ts] + net.sh1[ts]) / 2 < mh - 2) { over = true; break; }
      }
      if (!over) { flush(); continue; }
      if (!run.length) run.push(a);
      run.push(c);
      // a car deck over the open trench gets parapets (where nothing drivable continues beside it)
      if (s.kind === 'road' && s.drivable) for (const side of [-1, 1]) parapet(e, [a, c], side, th);
    }
    flush();
  }

  /**
   * Covered tunnel: concrete tube (walls + flat roof, ~5 m clear, carriageway + 1 m each side),
   * kerb strips, a row of ceiling lights, portal frames at the ends and — where the lid ends near a
   * portal — a portal wall closing the cutting above / beside the tube.
   */
  function* tube(e: Edge, rows: Row[]): Work {
    const W = e.style.hw + 1, T = 0.4, CH = TUBE_H - T;
    const hw = e.style.hw;
    // LOD1: only the top of the lid (visible from above where the tube is not covered)
    lodLoft(tb, rows, [-W - T, W + T], [
      [-W, CH, W, CH, 0, -1],
      [W + T, CH + T, -W - T, CH + T, 0, 1],
    ], [[W + T, CH + T, -W - T, CH + T, 0, 1]], white, 'tube');
    // kerb strip + walls per side, only where no other road (twin tube, slip road) shares the space;
    // the walls are solid (the car cannot leave the tube sideways into the cutting)
    for (const sd of [-1, 1]) {
      for (const run of freeRuns(e, rows, sd, [hw + 0.05, W, W + T + 0.3], -0.5, TUBE_H)) {
        lodLoft(tb, run, [sd * hw, sd * (W + T)], [
          [sd * hw, 0, sd * W, 0, 0, 1],
          [sd * W, 0, sd * W, CH, -sd, 0],
          [sd * (W + T), 0, sd * (W + T), CH + T, sd, 0],
        ], null, white, 'tube');
        rowPrisms(run, sd * W, sd * (W + T), -0.5, TUBE_H, 'tube', e.id);
      }
    }
    // lights every 8 m along the centre of the roof
    let next = Math.ceil(rows[0].s / 8) * 8;
    for (let k = 0; k + 1 < rows.length; k++) {
      const a = rows[k], c = rows[k + 1];
      while (next <= c.s) {
        const t = c.s > a.s ? (next - a.s) / (c.s - a.s) : 0;
        const x = a.x + (c.x - a.x) * t, z = a.z + (c.z - a.z) * t, h = a.h + (c.h - a.h) * t - 0.02;
        const ll = Math.hypot(a.lx, a.lz) || 1, ux = a.lx / ll, uz = a.lz / ll, ax = -uz, az = ux;
        const p = [[-0.15, -0.6], [0.15, -0.6], [0.15, 0.6], [-0.15, 0.6]].map(([l, al]) =>
          tl.v(x + ux * l + ax * al, h + CH, z + uz * l + az * al, 0, -1, 0, white));
        tl.quad(p[0], p[1], p[3], p[2], 0, -1, 0);
        next += 8;
      }
    }
    // portal frames at real tunnel ends inside the core, and walls where the lid starts
    yield* q.latticeSteps(); // chunks with tunnels need the lid now (portal walls)
    yield 'mesh:tube';
    const cov = q.covered.get(e.id);
    for (const end of [0, 1]) {
      const nid = end ? e.n1 : e.n0;
      const nd = net.nodes[nid];
      if (nd.clip) continue;
      // an inner joint of a tunnel made of several ways (or a split way joined inside the tube) is no portal
      if (net.joined.has(nid) || (nd.ends.length > 1 && nd.ends.every((q) => { const f = net.edges[q >> 1]; return f.hidden || f.chain === 'tunnel'; }))) continue;
      const r = end ? rows[rows.length - 1] : rows[0];
      if (Math.abs(r.s - (end ? e.len : 0)) > 0.5) continue;
      const ll = Math.hypot(r.lx, r.lz) || 1, ux = r.lx / ll, uz = r.lz / ll;
      for (const sd of [-1, 1]) {
        const fx = r.x + ux * (W + T + 0.3) * sd, fz = r.z + uz * (W + T + 0.3) * sd;
        if (!blocked(e, fx, fz, r.h) && !blocked(e, r.x + ux * (hw + 0.05) * sd, r.z + uz * (hw + 0.05) * sd, r.h))
          wallBox(e, tb, fx, fz, ux, uz, 0.6, 0.8, r.h - 0.2, r.h + CH + T + 0.8, white, true);
      }
      wallBox(e, tb, r.x, r.z, ux, uz, 2 * (W + T + 0.6), 0.8, r.h + CH + T, r.h + CH + T + 0.8, white, false);
    }
    if (!cov) return;
    // first / last covered sample (lid present): close the cutting there
    let i0 = -1, i1 = -1;
    for (let i = 0; i < e.n; i++) if (cov[i]) { if (i0 < 0) i0 = i; i1 = i; }
    if (i0 < 0) return;
    for (const i of i0 === i1 ? [i0] : [i0, i1]) {
      const r = rows.find((rr) => Math.abs(rr.s - e.s[i]) < 1e-6);
      if (!r) continue;
      const ll = Math.hypot(r.lx, r.lz) || 1, ux = r.lx / ll, uz = r.lz / ll;
      // height of the ground (lid) around this cross-section
      let top = r.h + CH + T;
      const Wc = W + T + opts.cell * 1.6;
      for (const l of [-Wc, -Wc / 2, 0, Wc / 2, Wc]) {
        const hh = q.lidHeight(r.x + ux * l, r.z + uz * l);
        if (hh === hh) top = Math.max(top, hh + 0.4);
      }
      const side = (W + T + Wc) / 2;
      for (const sd of [-1, 1]) {
        // a cutting wall never stands on another road beside the tube
        let free = true;
        for (const l of [W + T + 0.3, side, Wc]) if (blocked(e, r.x + ux * l * sd, r.z + uz * l * sd, r.h)) free = false;
        if (free) wallBox(e, tb, r.x + ux * side * sd, r.z + uz * side * sd, ux, uz, Wc - W - T, 0.6, r.h - 0.5, top, white, true);
      }
      wallBox(e, tb, r.x, r.z, ux, uz, 2 * (W + T), 0.6, r.h + CH + T, top, white, false);
    }
  }

  /** profile segments [lat0, dy0, lat1, dy1, faceLat, faceY] lofted along rows (flat cross-section at row.h) */
  function loft(mb: MB, rows: Row[], prof: number[][], col: THREE.Color) {
    for (const [l0, y0, l1, y1, fl, fy] of prof) {
      let pa = -1, pb = -1;
      for (const r of rows) {
        const ll = Math.hypot(r.lx, r.lz) || 1;
        const fx = (r.lx / ll) * fl, fz = (r.lz / ll) * fl;
        const a = mb.v(r.x + r.lx * l0, r.h + y0, r.z + r.lz * l0, fx, fy, fz, col);
        const c = mb.v(r.x + r.lx * l1, r.h + y1, r.z + r.lz * l1, fx, fy, fz, col);
        if (pa >= 0) mb.quad(pa, a, pb, c, fx, fy, fz);
        pa = a; pb = c;
      }
    }
  }

  function bridgeStructure(e: Edge, rows: Row[], drop1: boolean) {
    const hw = e.style.hw;
    if (e.chain === 'pier') {
      const th = 0.35;
      const prof = [[-hw, 0, -hw, -th, -1, 0], [-hw, -th, hw, -th, 0, -1], [hw, -th, hw, 0, 1, 0]];
      lodLoft(st, rows, [-hw, hw], prof, prof, srgb(0x6a5038), 'pier');
      const st0 = st.set(LOD0_ONLY, 'pier');
      posts(e, rows, 3, 0.2, srgb(0x5a4430), true);
      st.restore(st0);
      return;
    }
    const th = deckThickness(e.style);
    if (e.style.kind !== 'path') {
      // deck slab (always) + a parapet per side where the deck edge is not joined by another deck;
      // LOD1: the slab's bottom only (the LOD1 parapet reaches down to the deck bottom)
      lodLoft(st, rows, [-hw, hw], [[-hw, 0, -hw, -th, -1, 0], [-hw, -th, hw, -th, 0, -1], [hw, -th, hw, 0, 1, 0]], [[-hw, -th, hw, -th, 0, -1]], concrete, 'deck');
      for (const side of [-1, 1]) parapet(e, rows, side, th);
    } else {
      const t2 = th;
      const prof = [
        [-hw, 0, -hw, -t2, -1, 0],
        [-hw, -t2, hw, -t2, 0, -1],
        [hw, -t2, hw, 0, 1, 0],
      ];
      lodLoft(st, rows, [-hw, hw], prof, drop1 ? null : prof, railingCol, 'deck');
      for (const sd of [-1, 1]) {
        for (const run of freeRuns(e, rows, sd, [hw + 0.05, hw + 0.2], -0.3, 1.05)) {
          lodLoft(st, run, [sd * (hw - 0.03), sd * (hw + 0.03)], [
            [sd * (hw - 0.03), 1.05, sd * (hw + 0.03), 1.05, 0, 1],
            [sd * (hw + 0.03), 1.05, sd * (hw + 0.03), 0.97, sd, 0],
            [sd * (hw - 0.03), 0.97, sd * (hw - 0.03), 1.05, -sd, 0],
          ], null, railingCol, 'railing');
          const st0 = st.set(LOD0_ONLY, 'railing');
          posts(e, run, 2, 0.05, railingCol, false, [sd]);
          st.restore(st0);
          rowPrisms(run, sd * (hw - 0.04), sd * (hw + 0.1), -0.3, 1.05, 'railing', e.id);
        }
      }
    }
    const st0 = st.set(drop1 ? LOD0_ONLY : LOD_BOTH, 'pillar');
    pillars(e, rows, th);
    st.restore(st0);
  }

  /** small square posts at both edges every `step` m (railings / pier piles) */
  function posts(e: Edge, rows: Row[], step: number, w: number, col: THREE.Color, down: boolean, sides = [-1, 1]) {
    const hw = e.style.hw;
    let next = Math.ceil(rows[0].s / step) * step;
    for (let k = 0; k + 1 < rows.length; k++) {
      const a = rows[k], c = rows[k + 1];
      while (next <= c.s) {
        const t = c.s > a.s ? (next - a.s) / (c.s - a.s) : 0;
        const x = a.x + (c.x - a.x) * t, z = a.z + (c.z - a.z) * t, h = a.h + (c.h - a.h) * t;
        const ll = Math.hypot(a.lx, a.lz) || 1;
        const ux = a.lx / ll, uz = a.lz / ll;
        for (const side of sides) {
          const px = x + ux * (hw - w / 2) * side, pz = z + uz * (hw - w / 2) * side;
          let y0 = h, y1 = h + 1.0;
          if (down) {
            const g = net.es.sampleRaw(px, pz);
            y0 = (g === g ? Math.min(g, h - 0.5) : h - 2) - 0.5;
            y1 = h - 0.05;
          }
          box(st, px, pz, ux, uz, w, w, y0, y1, col, false);
        }
        next += step;
      }
    }
  }

  function pillars(e: Edge, rows: Row[], th: number) {
    const hw = e.style.hw;
    const step = 24;
    let next = Math.ceil(rows[0].s / step) * step;
    for (let k = 0; k + 1 < rows.length; k++) {
      const a = rows[k], c = rows[k + 1];
      while (next <= c.s) {
        if (next > 6 && next < e.len - 6) {
          const t = c.s > a.s ? (next - a.s) / (c.s - a.s) : 0;
          const x = a.x + (c.x - a.x) * t, z = a.z + (c.z - a.z) * t, h = a.h + (c.h - a.h) * t;
          const g = net.es.sampleRaw(x, z);
          const bottom = h - th;
          if (g === g && bottom - g > 1.5) {
            const ll = Math.hypot(a.lx, a.lz) || 1;
            box(st, x, z, a.lx / ll, a.lz / ll, Math.min(hw * 1.2, 5), 1.0, g - 1.5, bottom, concrete, false);
          }
        }
        next += step;
      }
    }
  }

  /** vertical box centred at (x,z): `wl` along lateral (ux,uz), `wa` along the road; 4 sides + top (unless hidden under a deck / beam) */
  function box(mb: MB, x: number, z: number, ux: number, uz: number, wl: number, wa: number, y0: number, y1: number, col: THREE.Color, top = true) {
    const ax = -uz, az = ux;
    const hl = wl / 2, ha = wa / 2;
    const cx = [x - ux * hl - ax * ha, x + ux * hl - ax * ha, x + ux * hl + ax * ha, x - ux * hl + ax * ha];
    const cz = [z - uz * hl - az * ha, z + uz * hl - az * ha, z + uz * hl + az * ha, z - uz * hl + az * ha];
    for (let k = 0; k < 4; k++) {
      const k2 = (k + 1) % 4;
      const mx = (cx[k] + cx[k2]) / 2 - x, mz = (cz[k] + cz[k2]) / 2 - z;
      const l = Math.hypot(mx, mz) || 1;
      const fx = mx / l, fz = mz / l;
      const a = mb.v(cx[k], y0, cz[k], fx, 0, fz, col);
      const b2 = mb.v(cx[k2], y0, cz[k2], fx, 0, fz, col);
      const c = mb.v(cx[k], y1, cz[k], fx, 0, fz, col);
      const d = mb.v(cx[k2], y1, cz[k2], fx, 0, fz, col);
      mb.quad(a, b2, c, d, fx, 0, fz);
    }
    if (!top) return;
    const t0 = mb.v(cx[0], y1, cz[0], 0, 1, 0, col), t1 = mb.v(cx[1], y1, cz[1], 0, 1, 0, col);
    const t2 = mb.v(cx[2], y1, cz[2], 0, 1, 0, col), t3 = mb.v(cx[3], y1, cz[3], 0, 1, 0, col);
    mb.quad(t0, t1, t3, t2, 0, 1, 0);
  }

  /** shared-vertex loft of an open profile polyline [lat, dy, nLat, nY]* (smooth normals) */
  function loftSmooth(mb: MB, rows: Row[], prof: number[][], col: THREE.Color) {
    let prev: number[] | null = null;
    for (const r of rows) {
      const ll = Math.hypot(r.lx, r.lz) || 1;
      const ux = r.lx / ll, uz = r.lz / ll;
      const ids = prof.map(([l, y, nl, ny]) => mb.v(r.x + r.lx * l, r.h + y, r.z + r.lz * l, ux * nl, ny, uz * nl, col));
      if (prev) for (let k = 0; k + 1 < ids.length; k++) {
        const nl = prof[k][2] + prof[k + 1][2], ny = prof[k][3] + prof[k + 1][3];
        mb.quad(prev[k], prev[k + 1], ids[k], ids[k + 1], ux * nl, ny, uz * nl);
      }
      prev = ids;
    }
  }

  function rails(rows: Row[]) {
    // break rails at level crossings (rows lying on a road surface)
    let run: Row[] = [];
    const flush = () => {
      if (run.length >= 2)
        for (const g of [-0.7175, 0.7175])
          lodLoft(st, run, [g], [[g - 0.036, 0.02, -1, 0.2], [g - 0.036, 0.17, -0.6, 0.8], [g + 0.036, 0.17, 0.6, 0.8], [g + 0.036, 0.02, 1, 0.2]], null, railCol, 'rails', true);
      run = [];
    };
    for (const r of rows) {
      const onRoad = q.sample(r.x, r.z, hit, r.h + 0.5) && hit.onRoad && Math.abs(hit.height - r.h) < 1.2;
      if (onRoad) flush();
      else run.push(r);
    }
    flush();
  }

  // ───────────── round caps at non-clip edge ends inside the core ─────────────
  for (const e of edges) {
    if (++nWork % 32 === 0) yield 'mesh:caps';
    if (e.n < 2 || e.style.kind === 'rail' || e.hidden) continue;
    for (const end of [0, 1]) {
      const nid = end ? e.n1 : e.n0;
      const nd = net.nodes[nid];
      if (nd.clip || (end ? e.b1 : e.b0)) continue; // blended branch ends lie inside the master road
      if (nd.x < b.minX || nd.x > b.maxX || nd.z < b.minZ || nd.z > b.maxZ) continue;
      const seg = end ? e.seg0 + e.n - 2 : e.seg0;
      const hw = e.style.hw;
      // outward direction of the end (away from the ribbon)
      const ox2 = end ? net.sdx[seg] : -net.sdx[seg], oz2 = end ? net.sdz[seg] : -net.sdz[seg];
      // no cap where the ribbon continues seamlessly into a partner edge (shared mitred row)
      const pr = end ? e.p1 : e.p0;
      if (pr >= 0 && !edges[pr >> 1].hidden) continue;
      const col = srgb(e.style.color, e.tint);
      const sink = !!e.sink && e.sink[end ? e.n - 1 : 0] === 1;
      const hAt = (x: number, z: number) => {
        const h = H(seg, x, z);
        if (!sink) return h;
        const hd = q.dominantHeight(x, z, e.style.prio, h);
        return hd === hd && hd - SINK < h ? hd - SINK : h;
      };
      const hc = hAt(nd.x, nd.z);
      normalAt(seg, nd.x, nd.z, hc, true);
      const c0 = L0.v(nd.x, hc, nd.z, nrm[0], nrm[1], nrm[2], col);
      const deadEnd = nd.ends.length === 1 && !e.chain && e.style.kind === 'road';
      const ecol = srgb(e.style.color, e.tint * 0.6);
      const ring: number[] = [];
      const sk: number[] = [];
      // half disc beyond the end (the ribbon itself covers the other half)
      const a0 = Math.atan2(oz2, ox2) - Math.PI / 2;
      const hs = discSteps >> 1;
      for (let k = 0; k <= hs; k++) {
        const a = a0 + (k / hs) * Math.PI;
        const ca = Math.cos(a), sa = Math.sin(a);
        const x = nd.x + ca * hw, z = nd.z + sa * hw;
        const h = hAt(x, z);
        normalAt(seg, x, z, h, true);
        ring.push(L0.v(x, h, z, nrm[0], nrm[1], nrm[2], col));
        if (deadEnd) sk.push(x, z, h, ca, sa);
      }
      // LOD1: a 2-segment half disc (both versions in the node's LOD cell); paths too narrow for LOD1: none
      const drop1 = e.style.kind === 'path' && 2 * hw < LOD1_MIN_PATH_W;
      const cell = L0.cellAt(nd.x, nd.z);
      const st0 = L0.set(LOD0_ONLY, 'cap', drop1 ? -1 : cell);
      for (let k = 0; k < hs; k++) L0.tri(c0, ring[k], ring[k + 1], 0, 1, 0);
      if (!drop1) {
        L0.set(LOD1_ONLY, 'cap', cell);
        const h2 = hs >> 1;
        L0.tri(c0, ring[0], ring[h2], 0, 1, 0);
        L0.tri(c0, ring[h2], ring[hs], 0, 1, 0);
      }
      if (deadEnd) skirtJobs.push({ pts: sk, col: ecol });
      L0.restore(st0);
    }
  }

  // ───────────── kerb-return fillets ─────────────
  for (const p of fil.polys) {
    if (++nWork % 64 === 0) yield 'mesh:fillets';
    if (!p.inside) continue;
    const e = edges[p.edge];
    const col = srgb(e.style.color, e.tint);
    const fcol = srgb(e.style.color, e.tint * 0.6);
    const m = p.pts.length / 6;
    const P = p.pts;
    const ids: number[] = [];
    for (let k = 0; k < m; k++) ids.push(L0.v(P[k * 6], P[k * 6 + 2], P[k * 6 + 1], P[k * 6 + 3], P[k * 6 + 4], P[k * 6 + 5], col));
    // LOD1: every other arc point (both versions in the corner's LOD cell)
    const drop1 = e.style.kind === 'path' && 2 * e.style.hw < LOD1_MIN_PATH_W;
    const cell = L0.cellAt(P[0], P[1]);
    const st0 = L0.set(LOD0_ONLY, 'fillet', drop1 ? -1 : cell);
    for (let k = 1; k < m - 1; k++) L0.tri(ids[0], ids[k], ids[k + 1], 0, 1, 0);
    if (!drop1) {
      L0.set(LOD1_ONLY, 'fillet', cell);
      const sub: number[] = [ids[0], ids[1]];
      for (let k = p.arc0; k < p.arc1; k += 2) sub.push(ids[k]);
      sub.push(ids[p.arc1], ids[m - 1]);
      for (let k = 1; k < sub.length - 1; k++) if (sub[k] !== sub[k + 1]) L0.tri(sub[0], sub[k], sub[k + 1], 0, 1, 0);
    }
    L0.restore(st0);
    const cx = P[0], cz = P[1];
    const sk: number[] = [];
    for (let k = p.arc0; k <= p.arc1; k++) {
      const x = P[k * 6], z = P[k * 6 + 1], h = P[k * 6 + 2];
      const ux = x - cx, uz = z - cz;
      const l = Math.hypot(ux, uz) || 1;
      sk.push(x, z, h, ux / l, uz / l);
    }
    skirtJobs.push({ pts: sk, col: fcol });
  }

  // ───────────── shoulders (verge strips) + guard rails ─────────────
  // (the terrain lattice pass otherwise runs on the first deform(); shoulders end on its terrain)
  const tLat = performance.now();
  yield* q.latticeSteps();
  const msLattice = performance.now() - tLat;
  yield 'mesh:lattice';
  const sh = (globalThis as { __roadsNoShoulders?: boolean }).__roadsNoShoulders
    ? { tris: new Float32Array(0), n: 0, vis: new Float32Array(0), nVis: 0, rails: [], ms: 0, msProbe: 0, probes: 0 }
    : yield* buildShouldersSteps(net, q, { cell: opts.cell, discSteps, rowsOf: (e) => makeRows(e, 0, e.n - 1), fillets: fil.polys });
  yield 'mesh:shoulders';
  q.setShoulders(sh.tris, sh.n);
  yield* emitSkirts();
  yield 'mesh:skirts';
  {
    // shared vertices (exactly equal coordinates), smooth normals
    const vc = srgb(VERGE_COLOR);
    let k_y = 0;
    // (drawn strips: sh.vis; the physical ones, sh.tris, went to the queries above)
    const T = sh.vis;
    const nT = sh.nVis;
    const vid = new Int32Array(nT * 3);
    const map = new Map<number, number>();
    const vp: number[] = [];
    for (let k = 0; k < nT * 3; k++) {
      if ((k_y++ & 8191) === 8191) yield 'mesh:verges';
      const x = T[k * 3], z = T[k * 3 + 1], h = T[k * 3 + 2];
      const key = (Math.round(x * 512) * 73856093) ^ (Math.round(z * 512) * 19349663) ^ (Math.round(h * 512) * 83492791);
      const j = map.get(key);
      if (j !== undefined && vp[j * 3] === x && vp[j * 3 + 1] === z && vp[j * 3 + 2] === h) { vid[k] = j; continue; }
      const nj = vp.length / 3;
      vp.push(x, z, h);
      map.set(key, nj);
      vid[k] = nj;
    }
    const vn = new Float64Array(vp.length);
    const keep = new Uint8Array(nT);
    for (let t = 0; t < nT; t++) {
      if ((k_y++ & 8191) === 8191) yield 'mesh:verges';
      const o = t * 9;
      const ux = T[o + 3] - T[o], uy = T[o + 5] - T[o + 2], uz = T[o + 4] - T[o + 1];
      const wx = T[o + 6] - T[o], wy = T[o + 8] - T[o + 2], wz = T[o + 7] - T[o + 1];
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      if (Math.hypot(nx, ny, nz) < 1e-6) continue;
      if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
      keep[t] = 1;
      for (let c = 0; c < 3; c++) { const v = vid[t * 3 + c]; vn[v * 3] += nx; vn[v * 3 + 1] += ny; vn[v * 3 + 2] += nz; }
    }
    const base = L0.nv;
    for (let v = 0; v < vp.length / 3; v++) {
      if ((k_y++ & 8191) === 8191) yield 'mesh:verges';
      const nx = vn[v * 3], ny = vn[v * 3 + 1], nz = vn[v * 3 + 2];
      const l = Math.hypot(nx, ny, nz) || 1;
      L0.v(vp[v * 3], vp[v * 3 + 2], vp[v * 3 + 1], nx / l, l > 1e-9 ? ny / l : 1, nz / l, vc);
    }
    const st0 = L0.set(LOD0_ONLY, 'shoulder');
    yield 'mesh:verges';
    for (let t = 0; t < nT; t++) if (keep[t]) L0.tri(base + vid[t * 3], base + vid[t * 3 + 1], base + vid[t * 3 + 2], 0, 1, 0);
    L0.restore(st0);
    // guard rails: W-beam (a bent plate) on posts every 4 m, 0.35–0.5 m beside the edge
    const gc = srgb(GUARD_COLOR);
    const inB = (x: number, z: number) => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
    yield 'mesh:verges';
    for (const run of sh.rails) {
      if ((k_y++ & 15) === 15) yield 'mesh:rails';
      const P = run.pts, m = P.length / 6;
      // keep the part inside the chunk core
      const rr: (Row & { g: number })[] = [];
      const flush = () => {
        if (rr.length < 2) { rr.length = 0; return; }
        for (const fr of freeRuns(edges[run.edge], rr, 1, [0.3, 0.5], -1.0, 0.8)) railRun(fr as (Row & { g: number })[]);
        rr.length = 0;
      };
      const railRun = (rr: (Row & { g: number })[]) => {
        for (const r of rr) if (r.g === undefined) r.g = r.h - 0.3;
        rowPrisms(rr, 0.3, 0.5, -1.0, 0.8, 'guard', run.edge);
        // beam: front + back faces and a top lip (its underside is never seen); LOD1: the front face
        lodLoft(st, rr, [0.36, 0.42], [[0.36, 0.5, 0.36, 0.75, -1, 0], [0.36, 0.75, 0.42, 0.75, 0, 1], [0.42, 0.75, 0.42, 0.5, 1, 0]], [[0.36, 0.5, 0.36, 0.75, -1, 0]], gc, 'guardBeam');
        const st0 = st.set(LOD0_ONLY, 'guardPost');
        let acc = 0;
        for (let k = 0; k < rr.length; k++) {
          if (k > 0) acc += Math.hypot(rr[k].x - rr[k - 1].x, rr[k].z - rr[k - 1].z);
          if (k === 0 || k === rr.length - 1 || acc >= 4) {
            acc = 0;
            const r = rr[k];
            box(st, r.x + r.lx * 0.46, r.z + r.lz * 0.46, r.lx, r.lz, 0.1, 0.1, r.g - 0.3, r.h + 0.7, gc);
          }
        }
        st.restore(st0);
      };
      // (one point beyond the core on either side: the neighbour chunk continues the rail, no gap)
      const inK = (k: number) => k >= 0 && k < m && inB(P[k * 6], P[k * 6 + 1]);
      for (let k = 0; k < m; k++) {
        const x = P[k * 6], z = P[k * 6 + 1];
        if (!inK(k) && !inK(k - 1) && !inK(k + 1)) { flush(); continue; }
        rr.push({ x, z, h: P[k * 6 + 2], lx: P[k * 6 + 3], lz: P[k * 6 + 4], g: P[k * 6 + 5], s: 0, seg: 0, sink: false });
      }
      flush();
    }
  }

  function* emitSkirts(): Work {
    const st0 = L0.set(LOD0_ONLY, 'skirt');
    const sHit = makeGroundHit();
    const needed = (x: number, z: number, h: number, ux: number, uz: number) => {
      const px = x + ux * 0.1, pz = z + uz * 0.1;
      if (q.sample(px, pz, sHit, h - 0.3) && Math.abs(sHit.height - h) < 0.3) return false;
      const g = q.groundAt(px, pz);
      return !(g === g) || g < h - SKIRT_FLUSH;
    };
    let nj = 0;
    for (const { pts: S, col } of skirtJobs) {
      if (++nj % 64 === 0) yield 'mesh:skirts';
      const n = S.length / 5;
      if (n < 2) continue;
      const nv = new Uint8Array(n);
      for (let k = 0; k < n; k++) nv[k] = needed(S[k * 5], S[k * 5 + 1], S[k * 5 + 2], S[k * 5 + 3], S[k * 5 + 4]) ? 1 : 0;
      const sp = new Uint8Array(n - 1);
      for (let k = 0; k + 1 < n; k++) {
        const a = k * 5, c = a + 5;
        sp[k] = nv[k] || nv[k + 1] || needed((S[a] + S[c]) / 2, (S[a + 1] + S[c + 1]) / 2, (S[a + 2] + S[c + 2]) / 2, (S[a + 3] + S[c + 3]) / 2, (S[a + 4] + S[c + 4]) / 2) ? 1 : 0;
      }
      const top = new Int32Array(n).fill(-1), bot = new Int32Array(n);
      const vert = (k: number) => {
        if (top[k] < 0) {
          const o = k * 5, x = S[o], z = S[o + 1], h = S[o + 2], ux = S[o + 3], uz = S[o + 4];
          top[k] = L0.v(x, h, z, ux, 0.3, uz, col);
          bot[k] = L0.v(x + ux * 0.06, h - SKIRT_D, z + uz * 0.06, ux, 0.3, uz, col);
        }
      };
      for (let k = 0; k + 1 < n; k++) {
        if (!(sp[k] || (k > 0 && sp[k - 1]) || (k + 2 < n && sp[k + 1]))) continue;
        vert(k); vert(k + 1);
        const ux = S[k * 5 + 3] + S[k * 5 + 8], uz = S[k * 5 + 4] + S[k * 5 + 9];
        L0.quad(top[k], top[k + 1], bot[k], bot[k + 1], ux, 0, uz);
      }
    }
    L0.restore(st0);
  }

  // ───────────── assemble ─────────────
  const group = new THREE.Group();
  group.name = 'roads';
  const mats = roadLayerMaterials();
  let vertices = 0;
  const cats: Record<string, [number, number]> = {};
  const add = (mb: MB, mat: THREE.Material, name: string, setup: (m: THREE.Mesh) => void) => {
    const r = mb.geometry();
    if (!r) return;
    vertices += mb.nv;
    mb.catStats(cats);
    const mesh = new THREE.Mesh(r.g, mat);
    mesh.position.set(ox, 0, oz);
    mesh.name = name;
    setup(mesh);
    lod.attach(mesh, r.buckets);
    group.add(mesh);
  };
  for (let l = 0; l < N_LAYERS; l++) {
    add(layers[l], mats[l], `roads-L${l}`, (m) => { m.receiveShadow = true; m.renderOrder = l; });
    yield 'mesh:assemble';
  }
  add(tb, tunnelMaterial(), 'road-tunnels', (m) => { m.castShadow = true; m.receiveShadow = false; });
  add(tl, tunnelLightMaterial(), 'road-tunnel-lights', () => {});
  add(st, structureMaterial(), 'road-structures', (m) => { m.castShadow = true; m.receiveShadow = true; });
  let tri0 = 0, tri1 = 0;
  for (const c in cats) { tri0 += cats[c][0]; tri1 += cats[c][1]; }
  group.updateMatrixWorld(true);
  if ((globalThis as { __roadsShDbg?: boolean }).__roadsShDbg) console.log(`shoulders: ${sh.probes} probes ${sh.msProbe.toFixed(1)} ms of ${sh.ms.toFixed(1)} ms; lattice ${msLattice.toFixed(1)} ms`);
  return {
    group,
    stats: { vertices, triangles: tri0, trianglesLod1: tri1, cats, shoulderTris: sh.n, railRuns: sh.rails.length, msShoulders: sh.ms },
    barriers,
    lod,
  };
}
