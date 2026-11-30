/**
 * Geometry generation: road ribbons per render layer (+ skirts), junction
 * fills (round caps + kerb-return fillets), bridge decks / parapets /
 * pillars, piers, rails. Everything is merged into one mesh per layer plus
 * one structure mesh per chunk. Only geometry inside the chunk core is
 * emitted (ribbons are cut at the exact core-border crossing samples).
 */
import * as THREE from 'three';
import type { Quality } from '../../core/types';
import { CONCRETE_COLOR, RAIL_COLOR, RAILING_COLOR, SKIRT_COLOR, type RoadStyle } from './classes';
import { N_LAYERS, roadLayerMaterials, structureMaterial } from './material';
import type { Edge, RoadNet } from './network';
import type { FillTris, RoadQueries } from './spatial';
import { Surface } from '../../core/types';

const MARK_ROAD = 64;

class MB {
  p: number[] = [];
  n: number[] = [];
  c: number[] = [];
  m: number[] = [];
  t: number[] = [];
  i: number[] = [];
  constructor(readonly ox: number, readonly oz: number, readonly marks: boolean) {}
  get count(): number {
    return this.p.length / 3;
  }
  v(x: number, y: number, z: number, nx: number, ny: number, nz: number, col: THREE.Color, lat = 0, along = 0, hw = 0, code = 0, t0 = 0, t1 = 0): number {
    this.p.push(x - this.ox, y, z - this.oz);
    this.n.push(nx, ny, nz);
    this.c.push(col.r, col.g, col.b);
    if (this.marks) {
      this.m.push(lat, along, hw, code);
      this.t.push(t0, t1);
    }
    return this.p.length / 3 - 1;
  }
  /** triangle oriented so its normal faces (fx,fy,fz) */
  tri(a: number, b: number, c: number, fx: number, fy: number, fz: number): void {
    const p = this.p;
    const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
    const ux = p[b * 3] - ax, uy = p[b * 3 + 1] - ay, uz = p[b * 3 + 2] - az;
    const vx = p[c * 3] - ax, vy = p[c * 3 + 1] - ay, vz = p[c * 3 + 2] - az;
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (cx * fx + cy * fy + cz * fz >= 0) this.i.push(a, b, c);
    else this.i.push(a, c, b);
  }
  quad(a: number, b: number, c: number, d: number, fx: number, fy: number, fz: number): void {
    // a-b along first row, c-d along second row (a↔c, b↔d)
    this.tri(a, b, d, fx, fy, fz);
    this.tri(a, d, c, fx, fy, fz);
  }
  geometry(): THREE.BufferGeometry | null {
    if (!this.i.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    if (this.marks) {
      g.setAttribute('aMark', new THREE.Float32BufferAttribute(this.m, 4));
      g.setAttribute('aTrim', new THREE.Float32BufferAttribute(this.t, 2));
    }
    const nv = this.count;
    g.setIndex(nv > 65535 ? new THREE.Uint32BufferAttribute(this.i, 1) : new THREE.Uint16BufferAttribute(this.i, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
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
  /** x,z,h triples: [N, Ea, Ta, arc..., Tb, Eb] fan around index 0 */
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
  const hNear = (endRef: number, x: number, z: number): [number, number] => {
    const e = edges[endRef >> 1];
    const atEnd = (endRef & 1) === 1;
    const k = atEnd ? net.nearestSegOfEdge(e, x, z, e.n - 14, e.n - 1) : net.nearestSegOfEdge(e, x, z, 0, 13);
    const L = net.slen[k];
    let t = L > 0 ? ((x - net.sx0[k]) * net.sdx[k] + (z - net.sz0[k]) * net.sdz[k]) / L : 0;
    t = Math.max(0, Math.min(1, t));
    const px = net.sx0[k] + (net.sx1[k] - net.sx0[k]) * t, pz = net.sz0[k] + (net.sz1[k] - net.sz0[k]) * t;
    return [net.heightOnSeg(k, x, z), Math.hypot(x - px, z - pz)];
  };
  for (const f of net.fillets) {
    const nd = net.nodes[f.node];
    const A = net.branchDir(f.ea), B = net.branchDir(f.eb);
    const ea = edges[f.ea >> 1], eb = edges[f.eb >> 1];
    const ha = ea.style.hw, hb = eb.style.hw;
    // normals facing the other branch
    const nax = -A.dz, naz = A.dx; // rotate +90° (towards increasing angle)
    const nbx = B.dz, nbz = -B.dx; // rotate -90°
    const det = nax * nbz - naz * nbx;
    if (Math.abs(det) < 0.05) continue;
    let r = f.r;
    let ok = false;
    let cx = 0, cz = 0, ta = 0, tb = 0;
    const limA = Math.min(ea.len * 0.9, 30), limB = Math.min(eb.len * 0.9, 30);
    for (let it = 0; it < 4; it++) {
      const ra = ha + r, rb = hb + r;
      cx = (ra * nbz - rb * naz) / det;
      cz = (nax * rb - nbx * ra) / det;
      ta = cx * A.dx + cz * A.dz;
      tb = cx * B.dx + cz * B.dz;
      if (ta >= 0 && tb >= 0 && ta <= limA && tb <= limB) { ok = true; break; }
      r *= 0.55;
    }
    if (!ok || r < 0.3) continue;
    const X = nd.x, Z = nd.z;
    const Cx = X + cx, Cz = Z + cz;
    const Tax = Cx - nax * r, Taz = Cz - naz * r;
    const Tbx = Cx - nbx * r, Tbz = Cz - nbz * r;
    const pts: number[] = [];
    const add = (x: number, z: number) => {
      const [h1, d1] = hNear(f.ea, x, z);
      const [h2, d2] = hNear(f.eb, x, z);
      const h = d1 + d2 > 1e-6 ? (h1 * d2 + h2 * d1) / (d1 + d2) : h1;
      pts.push(x, z, h);
    };
    add(X, Z);
    add(X + nax * ha, Z + naz * ha);
    const arc0 = pts.length / 3;
    // arc from Ta to Tb around C, the short way
    const a0 = Math.atan2(Taz - Cz, Tax - Cx);
    let a1 = Math.atan2(Tbz - Cz, Tbx - Cx);
    let da = a1 - a0;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    a1 = a0 + da;
    const steps = Math.max(2, Math.ceil(Math.abs(da) / 0.2));
    for (let k = 0; k <= steps; k++) {
      const a = a0 + (da * k) / steps;
      add(Cx + Math.cos(a) * r, Cz + Math.sin(a) * r);
    }
    const arc1 = pts.length / 3 - 1;
    add(X + nbx * hb, Z + nbz * hb);
    const lower = ea.style.prio <= eb.style.prio ? ea : eb;
    const inside = X >= b.minX && X <= b.maxX && Z >= b.minZ && Z <= b.maxZ;
    polys.push({ pts, arc0, arc1, edge: lower.id, inside });
  }
  // sample triangles (fan)
  let nt = 0;
  for (const p of polys) nt += p.pts.length / 3 - 2;
  const v = new Float64Array(nt * 9);
  const edge = new Int32Array(nt);
  let t = 0;
  for (const p of polys) {
    const m = p.pts.length / 3;
    for (let k = 1; k < m - 1; k++, t++) {
      for (let j = 0; j < 3; j++) {
        const s = j === 0 ? 0 : j === 1 ? k : k + 1;
        v[t * 9 + j * 3] = p.pts[s * 3];
        v[t * 9 + j * 3 + 1] = p.pts[s * 3 + 1];
        v[t * 9 + j * 3 + 2] = p.pts[s * 3 + 2];
      }
      edge[t] = p.edge;
    }
  }
  return { polys, tris: { v, n: nt, edge } };
}

interface Row {
  x: number;
  z: number;
  /** lateral unit vector (miter-scaled) */
  lx: number;
  lz: number;
  h: number;
  s: number;
  seg: number;
}

export interface MeshOpts {
  quality: Quality;
}

export function buildMeshes(
  net: RoadNet,
  q: RoadQueries,
  fil: { polys: FilletPoly[] },
  opts: MeshOpts,
): { group: THREE.Group; stats: { vertices: number; triangles: number } } {
  const b = net.bounds;
  const ox = (b.minX + b.maxX) / 2, oz = (b.minZ + b.maxZ) / 2;
  const layers: MB[] = [];
  for (let l = 0; l < N_LAYERS; l++) layers.push(new MB(ox, oz, true));
  const st = new MB(ox, oz, false);
  const skirtCol = srgb(SKIRT_COLOR);
  const concrete = srgb(CONCRETE_COLOR);
  const railCol = srgb(RAIL_COLOR);
  const railingCol = srgb(RAILING_COLOR);
  const edges = net.edges;
  const discSteps = opts.quality === 'low' ? 8 : opts.quality === 'medium' ? 12 : 16;

  // tunnel segments (for decks of roads crossing over trenches)
  const tunnelSegs: number[] = [];
  for (const e of edges) if (e.chain === 'tunnel') for (let i = 0; i < e.n - 1; i++) tunnelSegs.push(e.seg0 + i);

  const H = (seg: number, x: number, z: number) => net.heightOnSeg(seg, x, z);
  const normalAt = (seg: number, x: number, z: number, h: number, out: number[]) => {
    const e = 0.3;
    const hx = H(seg, x + e, z) - h, hz = H(seg, x, z + e) - h;
    let nx = -hx / e, nz = -hz / e;
    const inv = 1 / Math.sqrt(nx * nx + 1 + nz * nz);
    out[0] = nx * inv; out[1] = inv; out[2] = nz * inv;
  };
  const nrm = [0, 1, 0];
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: Surface.Asphalt, onRoad: false };

  for (const e of edges) {
    const s = e.style;
    if (e.n < 2) continue;
    const isRoad = s.kind === 'road';
    const col = srgb(s.color, e.tint);
    const code = s.mark | (isRoad && s.surface === Surface.Asphalt ? MARK_ROAD : 0);
    const lats = isRoad && s.hw > 2 ? [-s.hw, 0, s.hw] : [-s.hw, s.hw];
    const L = layers[s.prio];
    const trimA = e.trim0, trimB = e.len - e.trim1;
    // runs of inside samples
    let i = 0;
    while (i < e.n) {
      if (!e.inside[i]) { i++; continue; }
      let j = i;
      while (j + 1 < e.n && e.inside[j + 1]) j++;
      if (j > i) emitRun(e, i, j);
      i = j + 1;
    }

    function emitRun(e: Edge, i0: number, i1: number) {
      const rows: Row[] = [];
      for (let i = i0; i <= i1; i++) {
        let tx = 0, tz = 0;
        const usePrev = i > 0 && !(i === i0 && e.border[i]);
        const useNext = i < e.n - 1 && !(i === i1 && e.border[i]);
        let px = 0, pz = 0, qx = 0, qz = 0;
        if (usePrev) {
          px = e.x[i] - e.x[i - 1]; pz = e.z[i] - e.z[i - 1];
          const l = Math.hypot(px, pz) || 1; px /= l; pz /= l;
          tx += px; tz += pz;
        }
        if (useNext) {
          qx = e.x[i + 1] - e.x[i]; qz = e.z[i + 1] - e.z[i];
          const l = Math.hypot(qx, qz) || 1; qx /= l; qz /= l;
          tx += qx; tz += qz;
        }
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl; tz /= tl;
        let miter = 1;
        if (usePrev && useNext) miter = 1 / Math.max(0.65, tx * qx + tz * qz);
        rows.push({ x: e.x[i], z: e.z[i], lx: -tz * miter, lz: tx * miter, h: e.h[i], s: e.s[i], seg: e.seg0 + Math.min(i, e.n - 2) });
      }
      // ── surface
      let prev: number[] | null = null;
      for (const r of rows) {
        const ids: number[] = [];
        for (const lat of lats) {
          const vx = r.x + r.lx * lat, vz = r.z + r.lz * lat;
          const h = H(r.seg, vx, vz);
          normalAt(r.seg, vx, vz, h, nrm);
          ids.push(L.v(vx, h, vz, nrm[0], nrm[1], nrm[2], col, lat, r.s, s.hw, code, trimA, trimB));
        }
        if (prev) for (let k = 0; k + 1 < ids.length; k++) L.quad(prev[k], prev[k + 1], ids[k], ids[k + 1], 0, 1, 0);
        prev = ids;
      }
      // ── sides
      if (e.chain === 'bridge' || e.chain === 'pier') {
        bridgeStructure(e, rows);
        return;
      }
      // skirts (and deck fascia where the road crosses a tunnel trench)
      for (const side of [-1, 1]) {
        let pt = -1, pb = -1;
        for (let k = 0; k < rows.length; k++) {
          const r = rows[k];
          const ex = r.x + r.lx * s.hw * side, ez = r.z + r.lz * s.hw * side;
          const h = H(r.seg, ex, ez);
          const ll = Math.hypot(r.lx, r.lz) || 1;
          const ux = (r.lx / ll) * side, uz = (r.lz / ll) * side;
          const t = L.v(ex, h, ez, ux * 0.8, 0.6, uz * 0.8, skirtCol);
          const bt = L.v(ex + ux * 0.6, h - 1.3, ez + uz * 0.6, ux * 0.8, 0.6, uz * 0.8, skirtCol);
          if (pt >= 0) L.quad(pt, t, pb, bt, ux, 0, uz);
          pt = t; pb = bt;
        }
      }
      if (tunnelSegs.length) overTrench(e, rows);
      if (s.kind === 'rail') rails(e, rows);
    }
  }

  function overTrench(e: Edge, rows: Row[]) {
    const s = e.style;
    for (let k = 0; k + 1 < rows.length; k++) {
      const a = rows[k], c = rows[k + 1];
      const mx = (a.x + c.x) / 2, mz = (a.z + c.z) / 2, mh = (a.h + c.h) / 2;
      let over = false;
      for (const ts of tunnelSegs) {
        const te = edges[net.sEdge[ts]];
        const dx = (net.sx0[ts] + net.sx1[ts]) / 2 - mx, dz = (net.sz0[ts] + net.sz1[ts]) / 2 - mz;
        const lim = s.hw + te.style.hw + net.slen[ts] / 2 + 3;
        if (dx * dx + dz * dz > lim * lim) continue;
        if ((net.sh0[ts] + net.sh1[ts]) / 2 < mh - 2) { over = true; break; }
      }
      if (!over) continue;
      const th = 0.7;
      loft(st, [a, c], [[-s.hw, 0, -s.hw, -th, -1, 0], [-s.hw, -th, s.hw, -th, 0, -1], [s.hw, -th, s.hw, 0, 1, 0]], concrete);
    }
  }

  /** profile segments [lat0, dy0, lat1, dy1, faceLat, faceY] lofted along rows */
  function loft(mb: MB, rows: Row[], prof: number[][], col: THREE.Color) {
    for (const [l0, y0, l1, y1, fl, fy] of prof) {
      let pa = -1, pb = -1;
      for (const r of rows) {
        const ll = Math.hypot(r.lx, r.lz) || 1;
        const ux = r.lx / ll, uz = r.lz / ll;
        const fx = ux * fl, fz = uz * fl;
        const a = mb.v(r.x + r.lx * l0, r.h + y0, r.z + r.lz * l0, fx, fy, fz, col);
        const c = mb.v(r.x + r.lx * l1, r.h + y1, r.z + r.lz * l1, fx, fy, fz, col);
        if (pa >= 0) mb.quad(pa, a, pc(pb), c, fx, fy, fz);
        pa = a; pb = c;
      }
    }
    function pc(x: number) { return x; }
  }

  function bridgeStructure(e: Edge, rows: Row[]) {
    const s = e.style;
    const hw = s.hw;
    // deck heights along rows use the centreline height (flat cross-section on bridges)
    if (e.chain === 'pier') {
      const th = 0.35;
      loft(st, rows, [[-hw, 0, -hw, -th, -1, 0], [-hw, -th, hw, -th, 0, -1], [hw, -th, hw, 0, 1, 0]], srgb(0x6a5038));
      posts(e, rows, 3, 0.18, srgb(0x5a4430), true);
      return;
    }
    const th = Math.min(1.4, Math.max(0.7, 0.55 + hw * 0.12));
    if (s.kind === 'road') {
      const pw = 0.3, ph = 0.95;
      loft(st, rows, [
        [-hw, 0, -hw, ph, 1, 0],
        [-hw, ph, -hw - pw, ph, 0, 1],
        [-hw - pw, ph, -hw - pw, -th, -1, 0],
        [-hw - pw, -th, hw + pw, -th, 0, -1],
        [hw + pw, -th, hw + pw, ph, 1, 0],
        [hw + pw, ph, hw, ph, 0, 1],
        [hw, ph, hw, 0, -1, 0],
      ], concrete);
    } else {
      loft(st, rows, [
        [-hw, 0, -hw, -th * 0.6, -1, 0],
        [-hw, -th * 0.6, hw, -th * 0.6, 0, -1],
        [hw, -th * 0.6, hw, 0, 1, 0],
        // railing top bars
        [-hw + 0.03, 1.05, -hw - 0.03, 1.05, 0, 1],
        [-hw - 0.03, 1.05, -hw - 0.03, 0.97, -1, 0],
        [hw - 0.03, 1.05, hw + 0.03, 1.05, 0, 1],
        [hw + 0.03, 1.05, hw + 0.03, 0.97, 1, 0],
      ], concrete);
      posts(e, rows, 2, 0.05, railingCol, false);
    }
    pillars(e, rows, th);
  }

  /** small square posts at both edges every `step` m (railings / pier piles) */
  function posts(e: Edge, rows: Row[], step: number, w: number, col: THREE.Color, down: boolean) {
    const hw = e.style.hw;
    let next = Math.ceil(rows[0].s / step) * step;
    for (let k = 0; k + 1 < rows.length; k++) {
      const a = rows[k], c = rows[k + 1];
      while (next <= c.s) {
        const t = c.s > a.s ? (next - a.s) / (c.s - a.s) : 0;
        const x = a.x + (c.x - a.x) * t, z = a.z + (c.z - a.z) * t, h = a.h + (c.h - a.h) * t;
        const ll = Math.hypot(a.lx, a.lz) || 1;
        const ux = a.lx / ll, uz = a.lz / ll;
        for (const side of [-1, 1]) {
          const px = x + ux * hw * side, pz = z + uz * hw * side;
          let y0 = h, y1 = h + 1.0;
          if (down) {
            const g = net.es.sampleRaw(px, pz);
            y0 = (g === g ? Math.min(g, h - 0.5) : h - 2) - 0.5;
            y1 = h - 0.05;
          }
          box(st, px, pz, ux, uz, w, w, y0, y1, col);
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
            box(st, x, z, a.lx / ll, a.lz / ll, Math.min(hw * 1.2, 5), 1.0, g - 1.5, bottom, concrete);
          }
        }
        next += step;
      }
    }
  }

  /** vertical box centred at (x,z): `wl` along lateral (ux,uz), `wa` along the road; sides only (+top) */
  function box(mb: MB, x: number, z: number, ux: number, uz: number, wl: number, wa: number, y0: number, y1: number, col: THREE.Color) {
    const ax = -uz, az = ux; // along
    const hl = wl / 2, ha = wa / 2;
    const cx = [x - ux * hl - ax * ha, x + ux * hl - ax * ha, x + ux * hl + ax * ha, x - ux * hl + ax * ha];
    const cz = [z - uz * hl - az * ha, z + uz * hl - az * ha, z + uz * hl + az * ha, z - uz * hl + az * ha];
    for (let k = 0; k < 4; k++) {
      const k2 = (k + 1) % 4;
      const mx = (cx[k] + cx[k2]) / 2 - x, mz = (cz[k] + cz[k2]) / 2 - z;
      const l = Math.hypot(mx, mz) || 1;
      const fx = mx / l, fz = mz / l;
      const a = mb.v(cx[k], y0, cz[k], fx, 0, fz, col);
      const b = mb.v(cx[k2], y0, cz[k2], fx, 0, fz, col);
      const c = mb.v(cx[k], y1, cz[k], fx, 0, fz, col);
      const d = mb.v(cx[k2], y1, cz[k2], fx, 0, fz, col);
      mb.quad(a, b, c, d, fx, 0, fz);
    }
    const t = [0, 1, 2, 3].map((k) => mb.v(cx[k], y1, cz[k], 0, 1, 0, col));
    mb.quad(t[0], t[1], t[3], t[2], 0, 1, 0);
  }

  function rails(e: Edge, rows: Row[]) {
    // break rails at level crossings (rows lying on a road surface)
    let run: Row[] = [];
    const flush = () => {
      if (run.length >= 2) {
        const prof: number[][] = [];
        for (const g of [-0.7175, 0.7175]) {
          prof.push([g - 0.036, 0.02, g - 0.036, 0.17, -1, 0], [g - 0.036, 0.17, g + 0.036, 0.17, 0, 1], [g + 0.036, 0.17, g + 0.036, 0.02, 1, 0]);
        }
        loft(st, run, prof, railCol);
      }
      run = [];
    };
    for (const r of rows) {
      const onRoad = q.sample(r.x, r.z, hit, r.h + 0.5) && hit.onRoad && Math.abs(hit.height - r.h) < 1.2;
      if (onRoad) flush();
      else run.push(r);
    }
    flush();
  }

  // ── round caps at every non-clip edge end inside the core
  for (const e of edges) {
    if (e.n < 2 || e.style.kind === 'rail') continue;
    for (const end of [0, 1]) {
      const nid = end ? e.n1 : e.n0;
      const nd = net.nodes[nid];
      if (nd.clip) continue;
      if (nd.x < b.minX || nd.x > b.maxX || nd.z < b.minZ || nd.z > b.maxZ) continue;
      const seg = end ? e.seg0 + e.n - 2 : e.seg0;
      const col = srgb(e.style.color, e.tint);
      const hw = e.style.hw;
      const L0 = layers[0];
      const hc = H(seg, nd.x, nd.z);
      normalAt(seg, nd.x, nd.z, hc, nrm);
      const c0 = L0.v(nd.x, hc, nd.z, nrm[0], nrm[1], nrm[2], col);
      const ring: number[] = [];
      const skirtT: number[] = [], skirtB: number[] = [];
      for (let k = 0; k <= discSteps; k++) {
        const a = (k / discSteps) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const x = nd.x + ca * hw, z = nd.z + sa * hw;
        const h = H(seg, x, z);
        normalAt(seg, x, z, h, nrm);
        ring.push(L0.v(x, h, z, nrm[0], nrm[1], nrm[2], col));
        if (!e.chain || e.chain === 'tunnel') {
          skirtT.push(L0.v(x, h, z, ca * 0.8, 0.6, sa * 0.8, skirtCol));
          skirtB.push(L0.v(x + ca * 0.6, h - 1.3, z + sa * 0.6, ca * 0.8, 0.6, sa * 0.8, skirtCol));
        }
      }
      for (let k = 0; k < discSteps; k++) {
        L0.tri(c0, ring[k], ring[k + 1], 0, 1, 0);
        if (skirtT.length) {
          const a = ((k + 0.5) / discSteps) * Math.PI * 2;
          L0.quad(skirtT[k], skirtT[k + 1], skirtB[k], skirtB[k + 1], Math.cos(a), 0, Math.sin(a));
        }
      }
    }
  }

  // ── kerb-return fillets
  for (const p of fil.polys) {
    if (!p.inside) continue;
    const e = edges[p.edge];
    const col = srgb(e.style.color, e.tint);
    const L0 = layers[0];
    const m = p.pts.length / 3;
    const ids: number[] = [];
    for (let k = 0; k < m; k++) ids.push(L0.v(p.pts[k * 3], p.pts[k * 3 + 2], p.pts[k * 3 + 1], 0, 1, 0, col));
    for (let k = 1; k < m - 1; k++) L0.tri(ids[0], ids[k], ids[k + 1], 0, 1, 0);
    // skirt along the arc
    const cx = p.pts[0], cz = p.pts[1];
    let pt = -1, pb = -1;
    for (let k = p.arc0; k <= p.arc1; k++) {
      const x = p.pts[k * 3], z = p.pts[k * 3 + 1], h = p.pts[k * 3 + 2];
      let ux = x - cx, uz = z - cz;
      const l = Math.hypot(ux, uz) || 1;
      ux /= l; uz /= l;
      const t = L0.v(x, h, z, ux * 0.8, 0.6, uz * 0.8, skirtCol);
      const bt = L0.v(x + ux * 0.5, h - 1.3, z + uz * 0.5, ux * 0.8, 0.6, uz * 0.8, skirtCol);
      if (pt >= 0) L0.quad(pt, t, pb, bt, ux, 0, uz);
      pt = t; pb = bt;
    }
  }
  // fillet normals: flat-ish; recompute from triangles would merge; keep up.

  const group = new THREE.Group();
  group.name = 'roads';
  const mats = roadLayerMaterials();
  let vertices = 0, triangles = 0;
  for (let l = 0; l < N_LAYERS; l++) {
    const g = layers[l].geometry();
    if (!g) continue;
    vertices += layers[l].count;
    triangles += layers[l].i.length / 3;
    const mesh = new THREE.Mesh(g, mats[l]);
    mesh.position.set(ox, 0, oz);
    mesh.receiveShadow = true;
    mesh.name = `roads-L${l}`;
    mesh.renderOrder = l;
    group.add(mesh);
  }
  const sg = st.geometry();
  if (sg) {
    vertices += st.count;
    triangles += st.i.length / 3;
    const mesh = new THREE.Mesh(sg, structureMaterial());
    mesh.position.set(ox, 0, oz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.name = 'road-structures';
    group.add(mesh);
  }
  group.updateMatrixWorld(true);
  return { group, stats: { vertices, triangles } };
}

export type { RoadStyle };
