/**
 * Shoulders: verge strips that connect the edge of every at-grade car-road ribbon to the terrain
 * beside it, so a wheel leaving the carriageway rolls onto a continuous surface instead of
 * dropping off (or into) a ledge.
 *
 * For a point P on the ribbon edge (outward unit u) the strip runs from the physical ribbon height
 * at P (sample(), C0 with the ribbon) out to P + w·u, where it ends ON the terrain surface the
 * terrain module builds from deform() (RoadQueries.groundAt: same lattice, same triangle split).
 * The outer edge is split where it crosses terrain lattice lines (x / z = const and the cell
 * diagonals), so between split points the terrain is linear along it and the strip meets the
 * ground exactly. w is the smallest width ≥ 0.6 m whose mean slope stays ≤ 25 % (≤ 60 % for an
 * upward cut), at most 4 m; where even 4 m is too steep downward, the edge gets a guard rail.
 *
 * Handled: junction mouths and ribbons right beside the edge (point covered → the strip tapers to
 * nothing), other ribbons within the strip (it ends on them), dead ends (strip wraps around the
 * round cap), kerb-return fillets, chunk borders (computed from the shared network + lattice and
 * clipped to the chunk bounds, so both chunks produce the same strip).
 */
import { makeGroundHit } from '../../core/types';
import type { FilletPoly } from './mesh';
import type { Edge, RoadNet } from './network';
import type { RoadQueries } from './spatial';
import { drain, type Work } from './slice';

/** max mean slope of a shoulder falling away from the road */
export const SH_SLOPE = 0.25;
/** … and of one rising to a cut slope */
const SH_SLOPE_UP = 0.6;
const W_MIN = 0.6;
const W_MAX = 4;
const W_STEP = 0.2;
/** edge mismatch (road − terrain just outside) up to which no strip is needed */
const FLUSH = 0.04;
/** a drop this much beyond what a 4 m / 25 % shoulder absorbs gets a guard rail */
const RAIL_EXCESS = 0.4;
/** the strip's inner edge reaches this far under the ribbon */
const INSET = 0.05;
/** slits up to this wide between a bridge deck and a neighbouring deck at the same level are closed (mesh.ts parapet rule uses the same band) */
export const DECK_GAP = 0.3;
/** max row spacing along the edge (rows are subdivided to this, then decimated where straight, up to MAX_STEP) */
const ROW_STEP = 2.5;
const MAX_STEP = 5;
/** decimated rows keep the inner edge within this of the drawn ribbon edge (< INSET) */
const DECIM = 0.03;
/** … and its height within this of the ribbon edge height */
const DECIM_H = 0.012;
/** drawn strips (not the physical ones) drop outer-edge split points where the ground along the edge bends less than this */
const VIS_TOL = 0.01;

/** the surface the strip ends on: the terrain, or the lid over a covered tunnel cutting */
function groundOrLid(q: RoadQueries, x: number, z: number): number {
  const g = q.groundAt(x, z);
  const l = q.lidHeight(x, z);
  return l === l && !(l < g) ? l : g;
}

export interface ShoulderRow {
  x: number;
  z: number;
  /** mitred lateral (left of the point order) */
  lx: number;
  lz: number;
  seg: number;
  /** distance along the edge (rows of mesh.ts); undefined = unknown */
  s?: number;
  /** ribbon sunk under a more important one here */
  sink?: boolean;
}

/** One guard-rail run: per point x, z (ribbon edge), h (edge height), ux, uz (outward), g (ground at the rail) */
export interface RailRun {
  pts: number[];
  /** the edge the rail runs along */
  edge: number;
}

export interface ShoulderResult {
  /** triangles x,z,h × 3, clipped to the chunk bounds (the physical surface) */
  tris: Float32Array;
  n: number;
  /** the same strips for drawing, with nearly collinear outer split points merged (within VIS_TOL of `tris`) */
  vis: Float32Array;
  nVis: number;
  rails: RailRun[];
  ms: number;
  /** ms in probe() / number of probes (diagnostics) */
  msProbe: number;
  probes: number;
}

interface EP {
  px: number; pz: number; ux: number; uz: number; h: number;
  cov: boolean; meet: boolean; need: boolean; rail: boolean;
  w: number; oh: number;
}

export interface ShoulderOpts { cell: number; discSteps: number; rowsOf: (e: Edge) => ShoulderRow[]; fillets: FilletPoly[] }

export function buildShoulders(net: RoadNet, q: RoadQueries, opts: ShoulderOpts): ShoulderResult {
  return drain(buildShouldersSteps(net, q, opts));
}

/** buildShoulders() as a generator (slice.ts): yields at cheap checkpoints, same result */
export function* buildShouldersSteps(net: RoadNet, q: RoadQueries, opts: ShoulderOpts): Work<ShoulderResult> {
  const t0 = performance.now();
  const b = net.bounds;
  const cell = opts.cell;
  const M = W_MAX + 3;
  const out: number[] = [];
  const vis: number[] = [];
  const rails: RailRun[] = [];
  const hit = makeGroundHit();
  const near = (x: number, z: number, r: number) => x > b.minX - r && x < b.maxX + r && z > b.minZ - r && z < b.maxZ + r;

  let msProbe = 0, probes = 0;
  const probe = (px: number, pz: number, ux: number, uz: number, hGuess: number, exact = false): EP => {
    const tp = performance.now();
    probes++;
    const r = probe0(px, pz, ux, uz, hGuess, exact);
    msProbe += performance.now() - tp;
    return r;
  };
  const probe0 = (px: number, pz: number, ux: number, uz: number, hGuess: number, exact = false): EP => {
    // physical ribbon surface just inside the edge (on a plain stretch it is the segment's own plane)
    let h = hGuess;
    if (!exact && q.sample(px - ux * 0.03, pz - uz * 0.03, hit, hGuess - 0.3) && Math.abs(hit.height - hGuess) < 0.4) h = hit.height;
    const ep: EP = { px, pz, ux, uz, h, cov: false, meet: false, need: false, rail: false, w: W_MIN, oh: h };
    // another surface right outside (junction mouth, adjacent ribbon, lid): no shoulder here
    if (q.sample(px + ux * 0.15, pz + uz * 0.15, hit, h - 0.3) && Math.abs(hit.height - h) < 1.0) {
      // a gap of more than a few cm before that ribbon: bridge it (else the terrain shows through)
      let lo = 0, hi = 0.15, hh = hit.height;
      for (let it = 0; it < 4; it++) {
        const m = (lo + hi) / 2;
        if (q.sample(px + ux * m, pz + uz * m, hit, h - 0.3) && Math.abs(hit.height - h) < 1.0) { hi = m; hh = hit.height; }
        else lo = m;
      }
      if (hi < 0.04) { ep.cov = true; return ep; }
      ep.meet = true; ep.need = true; ep.w = hi; ep.oh = hh;
      ep.rail = h - hh > RAIL_EXCESS;
      return ep;
    }
    const G = (s: number) => groundOrLid(q, px + ux * s, pz + uz * s);
    const g0 = G(0.1);
    if (g0 !== g0) { ep.cov = true; return ep; }
    const gm = G(W_MIN);
    ep.need = Math.abs(h - g0) > FLUSH || h - gm > 2 * SH_SLOPE * W_MIN;
    if (!ep.need) {
      // flush: a neighbour that needs a strip tapers into the terrain here
      ep.oh = gm === gm ? gm : h;
      return ep;
    }
    let w = W_MAX, gw = NaN;
    for (let s = W_MIN; s <= W_MAX + 1e-6; s += W_STEP) {
      const g = G(s);
      if (g !== g) { w = Math.max(W_MIN, s - W_STEP); gw = G(w); break; }
      const dh = h - g;
      if ((dh >= 0 && dh <= SH_SLOPE * s) || (dh < 0 && -dh <= SH_SLOPE_UP * s)) { w = s; gw = g; break; }
      if (s + W_STEP > W_MAX + 1e-6) { w = s; gw = g; }
    }
    // another ribbon within the strip: end on it
    for (let si = 0; si < 3; si++) {
      const sx = si === 0 ? Math.min(0.3, w) : si === 1 ? w * 0.5 : w;
      if (si === 1 && w < 1) continue;
      if (q.sample(px + ux * sx, pz + uz * sx, hit, h - 0.3) && Math.abs(hit.height - h) < 2.5) {
        let lo = si === 0 ? 0.15 : si === 1 ? 0.3 : w * 0.5, hi = sx, hh = hit.height;
        for (let it = 0; it < (si === 0 ? 4 : 6); it++) {
          const m = (lo + hi) / 2;
          if (q.sample(px + ux * m, pz + uz * m, hit, h - 0.3) && Math.abs(hit.height - h) < 2.5) { hi = m; hh = hit.height; }
          else lo = m;
        }
        ep.meet = true;
        ep.w = Math.max(0.1, lo);
        ep.oh = hh;
        ep.need = true;
        // a lower ribbon right beside (retaining wall between two roads): rail on the upper one
        ep.rail = h - hh - SH_SLOPE * ep.w > RAIL_EXCESS;
        return ep;
      }
    }
    ep.w = w;
    ep.oh = gw === gw ? gw : h;
    ep.rail = h - ep.oh - SH_SLOPE * w > RAIL_EXCESS;
    return ep;
  };

  // ── emit
  const X0 = b.minX, Z0 = b.minZ;
  const ts: number[] = [];
  const poly = new Float64Array(3 * 12), poly2 = new Float64Array(3 * 12);
  const emitTri = (out: number[], ax: number, az: number, ah: number, bx: number, bz: number, bh: number, cx: number, cz: number, ch: number) => {
    const inside = (x: number, z: number) => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
    if (inside(ax, az) && inside(bx, bz) && inside(cx, cz)) { out.push(ax, az, ah, bx, bz, bh, cx, cz, ch); return; }
    // Sutherland–Hodgman against the bounds (heights interpolate linearly: the triangle is planar)
    let P = poly, Q = poly2;
    P[0] = ax; P[1] = az; P[2] = ah; P[3] = bx; P[4] = bz; P[5] = bh; P[6] = cx; P[7] = cz; P[8] = ch;
    let n = 3;
    for (let pl = 0; pl < 4 && n > 0; pl++) {
      const val = (k: number) => pl === 0 ? P[k * 3] - b.minX : pl === 1 ? b.maxX - P[k * 3] : pl === 2 ? P[k * 3 + 1] - b.minZ : b.maxZ - P[k * 3 + 1];
      let m = 0;
      for (let k = 0; k < n; k++) {
        const k2 = (k + 1) % n;
        const v1 = val(k), v2 = val(k2);
        if (v1 >= 0) { Q[m * 3] = P[k * 3]; Q[m * 3 + 1] = P[k * 3 + 1]; Q[m * 3 + 2] = P[k * 3 + 2]; m++; }
        if ((v1 >= 0) !== (v2 >= 0)) {
          const t = v1 / (v1 - v2);
          for (let c = 0; c < 3; c++) Q[m * 3 + c] = P[k * 3 + c] + (P[k2 * 3 + c] - P[k * 3 + c]) * t;
          m++;
        }
      }
      const T = P; P = Q; Q = T;
      n = m;
    }
    for (let k = 1; k + 1 < n; k++)
      out.push(P[0], P[1], P[2], P[k * 3], P[k * 3 + 1], P[k * 3 + 2], P[k * 3 + 3], P[k * 3 + 4], P[k * 3 + 5]);
  };

  const quad = (a: EP, c: EP) => {
    const wa = a.cov ? 0 : a.w, wc = c.cov ? 0 : c.w;
    const oax = a.px + a.ux * wa, oaz = a.pz + a.uz * wa, oah = a.cov ? a.h : a.oh;
    const ocx = c.px + c.ux * wc, ocz = c.pz + c.uz * wc, och = c.cov ? c.h : c.oh;
    if (!near(a.px, a.pz, 5) && !near(c.px, c.pz, 5) && !near(oax, oaz, 5) && !near(ocx, ocz, 5)) return;
    const onGround = !a.cov && !c.cov && !a.meet && !c.meet;
    // inner edge tucked INSET under the ribbon (the ribbon wins there in sample() and in depth): no
    // sliver between the ribbon's exact edge and the (Float32) strip
    const iax = a.px - a.ux * INSET, iaz = a.pz - a.uz * INSET, icx = c.px - c.ux * INSET, icz = c.pz - c.uz * INSET;
    ts.length = 0;
    ts.push(0, 1);
    if (onGround) {
      // split where the outer edge crosses terrain lattice lines
      const fa = (oax - X0) / cell, fb = (ocx - X0) / cell, ga = (oaz - Z0) / cell, gb = (ocz - Z0) / cell;
      if (Math.abs(fb - fa) > 1e-9) for (let i = Math.ceil(Math.min(fa, fb)); i <= Math.max(fa, fb); i++) ts.push((i - fa) / (fb - fa));
      if (Math.abs(gb - ga) > 1e-9) for (let j = Math.ceil(Math.min(ga, gb)); j <= Math.max(ga, gb); j++) ts.push((j - ga) / (gb - ga));
      const ha = fa - ga, hb = fb - gb;
      if (Math.abs(hb - ha) > 1e-9) for (let k = Math.ceil(Math.min(ha, hb)); k <= Math.max(ha, hb); k++) ts.push((k - ha) / (hb - ha));
      ts.sort((x, y) => x - y);
    }
    // outer points (t, x, z, h)
    op.length = 0;
    op.push(0, oax, oaz, oah);
    let pt = 0;
    for (let k = 1; k < ts.length; k++) {
      const t = ts[k];
      if (t - pt < 1e-4 && k < ts.length - 1) continue;
      const ox = oax + (ocx - oax) * t, oz = oaz + (ocz - oaz) * t;
      let oh = oah + (och - oah) * t;
      if (onGround && t > 0 && t < 1) {
        const g = groundOrLid(q, ox, oz);
        if (g === g) oh = g;
      }
      op.push(t, ox, oz, oh);
      pt = t;
    }
    // fan: outer points before the middle hang on the inner point a, after it on c (the inner
    // edge stays the straight drawn ribbon edge a–c, the outer edge follows the ground exactly)
    const fan = (dst: number[], keep: Uint8Array | null) => {
      let p = 0, switched = false;
      for (let k = 4; k < op.length; k += 4) {
        if (keep && !keep[k >> 2]) continue;
        const t = op[k];
        if (!switched && t > 0.5) {
          // the triangle a, c, previous outer point
          emitTri(dst, iax, iaz, a.h, icx, icz, c.h, op[p + 1], op[p + 2], op[p + 3]);
          switched = true;
        }
        if (switched) emitTri(dst, icx, icz, c.h, op[k + 1], op[k + 2], op[k + 3], op[p + 1], op[p + 2], op[p + 3]);
        else emitTri(dst, iax, iaz, a.h, op[k + 1], op[k + 2], op[k + 3], op[p + 1], op[p + 2], op[p + 3]);
        p = k;
      }
      if (!switched) emitTri(dst, iax, iaz, a.h, icx, icz, c.h, op[p + 1], op[p + 2], op[p + 3]);
    };
    fan(out, null);
    const n = op.length >> 2;
    if (n <= 2) { fan(vis, null); return; }
    // drawn strip: the outer edge is straight in plan, keep the points where its height bends
    const keep = new Uint8Array(n);
    keep[0] = keep[n - 1] = 1;
    for (let k = 0; k < n - 1;) {
      let j = k + 1;
      while (j + 1 < n) {
        const t0 = op[k * 4], h0 = op[k * 4 + 3], t1 = op[(j + 1) * 4], h1 = op[(j + 1) * 4 + 3];
        let ok = true;
        for (let r = k + 1; r <= j && ok; r++) {
          const u = t1 > t0 ? (op[r * 4] - t0) / (t1 - t0) : 0;
          if (Math.abs(h0 + (h1 - h0) * u - op[r * 4 + 3]) > VIS_TOL) ok = false;
        }
        if (!ok) break;
        j++;
      }
      keep[j] = 1;
      k = j;
    }
    fan(vis, keep);
  };
  const op: number[] = [];

  let curEdge = -1;
  const chain = (pts: EP[], railsToo: boolean) => {
    const n = pts.length;
    for (let i = 0; i + 1 < n; i++) {
      const a = pts[i], c = pts[i + 1];
      if (a.cov && c.cov) continue;
      const need = a.need || c.need || (i > 0 && pts[i - 1].need) || (i + 2 < n && pts[i + 2].need);
      if (!need) continue;
      quad(a, c);
    }
    if (!railsToo) return;
    // guard rails: flagged points, dilated by two, never across a covered point
    const fl = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (pts[i].rail) for (let d = -2; d <= 2; d++) if (i + d >= 0 && i + d < n && !pts[i + d].cov) fl[i + d] = 1;
    let i = 0;
    while (i < n) {
      if (!fl[i]) { i++; continue; }
      let j = i;
      while (j + 1 < n && fl[j + 1]) j++;
      if (j > i) {
        const run: number[] = [];
        for (let k = i; k <= j; k++) {
          const p = pts[k];
          const g = p.h + (p.oh - p.h) * Math.min(1, 0.5 / Math.max(p.w, 0.5));
          run.push(p.px, p.pz, p.h, p.ux, p.uz, g);
        }
        rails.push({ pts: run, edge: curEdge });
      }
      i = j + 1;
    }
  };

  const isCar = (e: Edge) => e.style.kind === 'road' && e.style.drivable && !e.hidden;
  let ne = 0;
  for (const e of net.edges) {
    if (++ne % 4 === 0) yield 'shoulders';
    if (!isCar(e) || e.n < 2 || e.chain === 'pier' || e.tilt !== null) continue;
    const tunnel = e.chain === 'tunnel';
    // bridge decks: no shoulder (parapets), only the slit to a neighbouring deck at the same level is closed
    const deck = e.chain === 'bridge';
    curEdge = e.id;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < e.n; i++) { x0 = Math.min(x0, e.x[i]); x1 = Math.max(x1, e.x[i]); z0 = Math.min(z0, e.z[i]); z1 = Math.max(z1, e.z[i]); }
    const hw = e.style.hw;
    if (x1 < b.minX - M - hw || x0 > b.maxX + M + hw || z1 < b.minZ - M - hw || z0 > b.maxZ + M + hw) continue;
    const rows0 = opts.rowsOf(e);
    // subdivide (exact: the drawn edge is linear between rows)
    const rows: ShoulderRow[] = [];
    for (let r = 0; r < rows0.length; r++) {
      const a = rows0[r];
      rows.push(a);
      if (r + 1 >= rows0.length) break;
      const c = rows0[r + 1];
      const L = Math.hypot(c.x - a.x, c.z - a.z);
      const m = Math.ceil(L / ROW_STEP);
      for (let k = 1; k < m; k++) {
        const t = k / m;
        rows.push({
          x: a.x + (c.x - a.x) * t, z: a.z + (c.z - a.z) * t, lx: a.lx + (c.lx - a.lx) * t, lz: a.lz + (c.lz - a.lz) * t, seg: a.seg,
          s: a.s !== undefined && c.s !== undefined ? a.s + (c.s - a.s) * t : undefined, sink: a.sink || c.sink,
        });
      }
    }
    for (const side of [-1, 1]) {
      let pts: EP[] = [];
      // keep only the rows needed for the inner edge to stay within DECIM of the drawn edge (in plan
      // and height; the INSET overlap covers that) and at most MAX_STEP apart
      const keep = new Uint8Array(rows.length);
      keep[0] = keep[rows.length - 1] = 1;
      const ex = (r: ShoulderRow) => r.x + r.lx * hw * side, ez = (r: ShoulderRow) => r.z + r.lz * hw * side;
      const eh = (r: ShoulderRow) => net.heightOnSeg(r.seg, ex(r), ez(r));
      for (let k = 0; k < rows.length - 1;) {
        let j = k + 1;
        const ax = ex(rows[k]), az = ez(rows[k]), ah = eh(rows[k]);
        while (j + 1 < rows.length) {
          const c = rows[j + 1], cx = ex(c), cz = ez(c), ch = eh(c);
          const L = Math.hypot(cx - ax, cz - az);
          if (L > MAX_STEP) break;
          let ok = true;
          for (let m = k + 1; m <= j && ok; m++) {
            const r = rows[m], mx = ex(r), mz = ez(r);
            const t = L > 1e-9 ? ((mx - ax) * (cx - ax) + (mz - az) * (cz - az)) / (L * L) : 0;
            const dx = ax + (cx - ax) * t - mx, dz = az + (cz - az) * t - mz;
            if (dx * dx + dz * dz > DECIM * DECIM || Math.abs(ah + (ch - ah) * t - eh(r)) > DECIM_H) ok = false;
          }
          if (!ok) break;
          j++;
        }
        keep[j] = 1;
        k = j;
      }
      for (let ri = 0; ri < rows.length; ri++) {
        if (!keep[ri]) continue;
        const r = rows[ri];
        const px = r.x + r.lx * hw * side, pz = r.z + r.lz * hw * side;
        if (!near(px, pz, M)) { if (pts.length > 1) chain(pts, true); pts = []; continue; }
        const ll = Math.hypot(r.lx, r.lz) || 1;
        const ux = (r.lx / ll) * side, uz = (r.lz / ll) * side;
        if (deck) {
          const h = net.heightOnSeg(r.seg, px, pz);
          const ep: EP = { px, pz, ux, uz, h, cov: true, meet: false, need: false, rail: false, w: 0, oh: h };
          if (q.sample(px + ux * DECK_GAP, pz + uz * DECK_GAP, hit, h - 0.3) && Math.abs(hit.height - h) < 0.6) {
            let lo = 0, hi = DECK_GAP, hh = hit.height;
            for (let it = 0; it < 5; it++) {
              const m = (lo + hi) / 2;
              if (q.sample(px + ux * m, pz + uz * m, hit, h - 0.3) && Math.abs(hit.height - h) < 0.6) { hi = m; hh = hit.height; }
              else lo = m;
            }
            if (hi > 0.03) { ep.cov = false; ep.meet = true; ep.need = true; ep.w = hi; ep.oh = hh; }
          }
          pts.push(ep);
          continue;
        }
        if (tunnel) {
          // inside the tube: the flat kerb strip up to the wall (mesh.ts tube(): wall at hw + 1)
          const h = net.heightOnSeg(r.seg, px, pz);
          pts.push({ px, pz, ux, uz, h, cov: false, meet: true, need: true, rail: false, w: 0.98, oh: h });
          continue;
        }
        const plain = r.s !== undefined && !r.sink && (!e.b0 || r.s > e.b0.reach + 3) && (!e.b1 || r.s < e.len - e.b1.reach - 3) && r.s > 3 && r.s < e.len - 3;
        pts.push(probe(px, pz, ux, uz, net.heightOnSeg(r.seg, px, pz), plain));
      }
      if (pts.length > 1) chain(pts, true);
    }
    // round caps at edge ends (dead ends): wrap the shoulder around the half disc
    for (const end of tunnel || deck ? [] : [0, 1]) {
      const nd = net.nodes[end ? e.n1 : e.n0];
      if (nd.clip || (end ? e.b1 : e.b0) || !near(nd.x, nd.z, M)) continue;
      const pr = end ? e.p1 : e.p0;
      if (pr >= 0 && !net.edges[pr >> 1].hidden) continue;
      const seg = end ? e.seg0 + e.n - 2 : e.seg0;
      const ox2 = end ? net.sdx[seg] : -net.sdx[seg], oz2 = end ? net.sdz[seg] : -net.sdz[seg];
      const a0 = Math.atan2(oz2, ox2) - Math.PI / 2;
      const hs = opts.discSteps >> 1;
      const pts: EP[] = [];
      for (let k = 0; k <= hs; k++) {
        const a = a0 + (k / hs) * Math.PI;
        const ca = Math.cos(a), sa = Math.sin(a);
        const px = nd.x + ca * hw, pz = nd.z + sa * hw;
        pts.push(probe(px, pz, ca, sa, net.heightOnSeg(seg, px, pz)));
      }
      chain(pts, false);
    }
  }
  // kerb-return fillets of car roads: along the arc
  let nf = 0;
  for (const p of opts.fillets) {
    if (++nf % 16 === 0) yield 'shoulders:fillets';
    const e = net.edges[p.edge];
    if (!isCar(e) || e.chain) continue;
    const P = p.pts;
    const cx = P[0], cz = P[1];
    if (!near(cx, cz, M + 20)) continue;
    const pts: EP[] = [];
    for (let k = p.arc0; k <= p.arc1; k++) {
      const x = P[k * 6], z = P[k * 6 + 1], h = P[k * 6 + 2];
      let ux = x - cx, uz = z - cz;
      const l = Math.hypot(ux, uz) || 1;
      ux /= l; uz /= l;
      pts.push(probe(x, z, ux, uz, h));
    }
    chain(pts, false);
  }
  const tris = Float32Array.from(out);
  const vt = Float32Array.from(vis);
  return { tris, n: tris.length / 9, vis: vt, nVis: vt.length / 9, rails, ms: performance.now() - t0, msProbe, probes };
}
