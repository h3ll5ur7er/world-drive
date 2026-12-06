/**
 * Road context beyond the tile: the tile's own road features plus those of its (up to 8)
 * neighbouring tiles, merged into one seamless set of polylines covering the tile + `margin`.
 *
 * Every tile owns exactly the part of a road inside its own bounds (tiles partition the plane), so
 * the merged set has no duplicates; polylines are cut at every tile border line (the cut points of
 * the two pieces meeting there are welded), which gives both neighbouring chunks the identical
 * vertex set for any road both of them see. Height processing (bridges, tunnels, dips, contacts,
 * node agreement) then runs on the same input near a shared border in both chunks, so roads and
 * terrain come out the same there.
 *
 * Pieces cut at the margin box, and the tile server's own clip ends where no neighbour data
 * exists, are flagged as clipped (not dead ends).
 */
import type { Bounds2 } from '../../core/geo';
import type { RoadFeature, VectorChunk } from '../../core/types';

export interface StitchedRoad extends RoadFeature {
  /** start / end of the polyline is a cut (continues beyond the known data), not a dead end */
  cut0: boolean;
  cut1: boolean;
}

const WELD = 0.05;
/**
 * Cut ends of the same road from two different tiles on their shared border line are welded up to
 * this far apart: the tiles carry independently quantized / simplified geometry, so the two cut
 * points of a road crossing the border can differ by a few decimetres (Sydney: every structure at
 * a tile border came out as two dangling ends).
 */
const PAIR = 1.0;

/** how far beyond the tile the neighbours' roads are taken into account (m) */
export const ROAD_CONTEXT = 100;

export function stitchRoads(own: VectorChunk, neighbours: VectorChunk[], margin: number): StitchedRoad[] {
  const tiles = [own, ...neighbours.filter((n) => n !== own)];
  // deterministic tile order (the same in every chunk): by position
  const order = tiles.slice().sort((a, b) => a.bounds.minZ - b.bounds.minZ || a.bounds.minX - b.bounds.minX);
  const ob = own.bounds;
  const size = ob.maxX - ob.minX;
  const keep: Bounds2 = { minX: ob.minX - margin, minZ: ob.minZ - margin, maxX: ob.maxX + margin, maxZ: ob.maxZ + margin };
  const inB = (b: Bounds2, x: number, z: number) => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
  const owner = (x: number, z: number): VectorChunk | null => {
    for (const t of order) if (inB(t.bounds, x, z)) return t;
    return null;
  };
  // tile-server clip threshold per tile (as RoadNet's own detection)
  const clipThr = new Map<VectorChunk, number>();
  for (const t of tiles) {
    const b = t.bounds;
    let mo = 0;
    for (const f of t.roads) {
      const p = f.points;
      for (let i = 0; i < p.length; i += 2) mo = Math.max(mo, b.minX - p[i], p[i] - b.maxX, b.minZ - p[i + 1], p[i + 1] - b.maxZ);
    }
    clipThr.set(t, mo > 3 ? mo - 1.5 : Infinity);
  }
  const over = (b: Bounds2, x: number, z: number) => Math.max(b.minX - x, x - b.maxX, b.minZ - z, z - b.maxZ);
  // split lines: tile grid lines and the keep box
  const gx0 = ob.minX, gz0 = ob.minZ;
  const out: StitchedRoad[] = [];
  const outTile: number[] = [];
  const ts: number[] = [];
  for (const t of tiles) {
    const thr = clipThr.get(t)!;
    for (const f of t.roads) {
      const p = f.points;
      const m = p.length / 2;
      if (m < 2) continue;
      let cur: number[] | null = null;
      let curCut0 = false;
      const flush = (cut1: boolean) => {
        if (cur && cur.length >= 4) {
          out.push({ ...f, points: Float32Array.from(cur), cut0: curCut0, cut1 });
          outTile.push(order.indexOf(t));
        }
        cur = null;
      };
      // a piece boundary inside the feature is a cut unless the road continues in a known tile
      // there (the neighbouring piece, welded below): i.e. at the keep box, or next to no tile
      const cutAt = (x: number, z: number, otherOwner: VectorChunk | null) => onKeep(keep, x, z) || otherOwner === null;
      let prevOwner: VectorChunk | null = null;
      for (let i = 0; i + 1 < m; i++) {
        const ax = p[2 * i], az = p[2 * i + 1], bx = p[2 * i + 2], bz = p[2 * i + 3];
        const dx = bx - ax, dz = bz - az;
        ts.length = 0;
        ts.push(0, 1);
        if (Math.abs(dx) > 1e-9) {
          for (let k = Math.ceil((Math.min(ax, bx) - gx0) / size); gx0 + k * size <= Math.max(ax, bx); k++) ts.push((gx0 + k * size - ax) / dx);
          for (const L of [keep.minX, keep.maxX]) ts.push((L - ax) / dx);
        }
        if (Math.abs(dz) > 1e-9) {
          for (let k = Math.ceil((Math.min(az, bz) - gz0) / size); gz0 + k * size <= Math.max(az, bz); k++) ts.push((gz0 + k * size - az) / dz);
          for (const L of [keep.minZ, keep.maxZ]) ts.push((L - az) / dz);
        }
        const tt = ts.filter((v) => v >= 0 && v <= 1).sort((u, v) => u - v);
        for (let q = 0; q + 1 < tt.length; q++) {
          const t0 = tt[q], t1 = tt[q + 1];
          if (t1 - t0 < 1e-9) continue;
          const mx = ax + dx * (t0 + t1) / 2, mz = az + dz * (t0 + t1) / 2;
          const inKeep = inB(keep, mx, mz);
          const ow = inKeep ? owner(mx, mz) : null;
          const mine = inKeep && (ow === t || (ow === null && t === own));
          const x0 = ax + dx * t0, z0 = az + dz * t0, x1 = ax + dx * t1, z1 = az + dz * t1;
          if (mine) {
            if (!cur) {
              cur = [x0, z0];
              curCut0 = i === 0 && t0 === 0 ? over(t.bounds, ax, az) >= thr : cutAt(x0, z0, inKeep && prevOwner !== t ? prevOwner : null);
            }
            cur.push(x1, z1);
          } else if (cur) {
            flush(cutAt(x0, z0, ow));
          }
          prevOwner = mine ? t : ow;
        }
      }
      if (cur) flush(over(t.bounds, p[2 * m - 2], p[2 * m - 1]) >= thr);
    }
  }
  // weld the cut points of pieces meeting at a tile border (float noise of the two tiles' geometry)
  const cellOf = (x: number, z: number) => Math.floor(x / WELD) + ',' + Math.floor(z / WELD);
  const pts = new Map<string, [number, number][]>();
  const canon = (x: number, z: number): [number, number] => {
    const cx = Math.floor(x / WELD), cz = Math.floor(z / WELD);
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        const l = pts.get(cx + i + ',' + (cz + j));
        if (l) for (const q of l) if (Math.abs(q[0] - x) <= WELD && Math.abs(q[1] - z) <= WELD) return q;
      }
    const q: [number, number] = [x, z];
    const k = cellOf(x, z);
    const l = pts.get(k);
    if (l) l.push(q); else pts.set(k, [q]);
    return q;
  };
  // canonical points: register in a deterministic order (sorted), so both chunks pick the same one
  const ends: { r: StitchedRoad; i: number }[] = [];
  const pend: { r: StitchedRoad; i: number; t: number; q: number }[] = [];
  out.forEach((r, ri) => {
    const n = r.points.length;
    for (const i of [0, n - 2]) {
      const x = r.points[i], z = r.points[i + 1];
      if (onGrid(x, gx0, size) || onGrid(z, gz0, size)) {
        ends.push({ r, i });
        // (a cut end that is not a cut of the data: the road continues in the neighbour tile)
        if (!(i === 0 ? r.cut0 : r.cut1)) pend.push({ r, i, t: outTile[ri], q: pend.length });
      }
    }
  });
  // pairs of the same road from two tiles: nearest first (ties by position), each end once; the end
  // of the tile first in `order` gives the point (the same choice in every chunk that sees both)
  const same = (a: StitchedRoad, b: StitchedRoad) =>
    a.cls === b.cls && a.brunnel === b.brunnel && a.layer === b.layer && a.subclass === b.subclass;
  const cand: [number, number, number][] = [];
  const pc = new Map<string, number[]>();
  for (const e of pend) {
    const k = Math.floor(e.r.points[e.i] / PAIR) + ',' + Math.floor(e.r.points[e.i + 1] / PAIR);
    const l = pc.get(k);
    if (l) l.push(e.q); else pc.set(k, [e.q]);
  }
  for (const a of pend) {
    const ax = a.r.points[a.i], az = a.r.points[a.i + 1];
    const cx = Math.floor(ax / PAIR), cz = Math.floor(az / PAIR);
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++)
        for (const qb of pc.get(cx + di + ',' + (cz + dj)) ?? []) {
          const b = pend[qb];
          if (b.q <= a.q || b.t === a.t || !same(a.r, b.r)) continue;
          const d = Math.hypot(b.r.points[b.i] - ax, b.r.points[b.i + 1] - az);
          if (d > 0 && d <= PAIR) cand.push([d, a.q, b.q]);
        }
  }
  const key = (e: { r: StitchedRoad; i: number }) => [e.r.points[e.i], e.r.points[e.i + 1]];
  cand.sort((p, q) => {
    if (p[0] !== q[0]) return p[0] - q[0];
    const [p1, p2] = [key(pend[p[1]]), key(pend[p[2]])], [q1, q2] = [key(pend[q[1]]), key(pend[q[2]])];
    return Math.min(p1[0], p2[0]) - Math.min(q1[0], q2[0]) || Math.min(p1[1], p2[1]) - Math.min(q1[1], q2[1]);
  });
  const used = new Uint8Array(pend.length);
  for (const [, qa, qb] of cand) {
    if (used[qa] || used[qb]) continue;
    used[qa] = used[qb] = 1;
    const a = pend[qa], b = pend[qb];
    const [src, dst] = a.t < b.t ? [a, b] : [b, a];
    dst.r.points[dst.i] = src.r.points[src.i];
    dst.r.points[dst.i + 1] = src.r.points[src.i + 1];
  }
  ends.sort((a, b) => a.r.points[a.i] - b.r.points[b.i] || a.r.points[a.i + 1] - b.r.points[b.i + 1]);
  for (const { r, i } of ends) {
    const q = canon(r.points[i], r.points[i + 1]);
    r.points[i] = q[0];
    r.points[i + 1] = q[1];
  }
  return out;
}

function onKeep(b: Bounds2, x: number, z: number): boolean {
  const e = 1e-3;
  return Math.abs(x - b.minX) < e || Math.abs(x - b.maxX) < e || Math.abs(z - b.minZ) < e || Math.abs(z - b.maxZ) < e;
}

function onGrid(v: number, g0: number, size: number): boolean {
  const k = Math.round((v - g0) / size);
  return Math.abs(g0 + k * size - v) < 1e-3;
}
