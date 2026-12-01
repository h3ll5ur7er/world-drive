/**
 * Airport surfaces: runways, taxiways and aprons — drawn, flattened into the
 * terrain and drivable / landable.
 *
 * Sources: runways from the airport dataset (src/flight/airports.ts — authoritative, identical in
 * every chunk and in airportLayout), plus OSM `aeroway` polygons (aprons, taxiway areas, helipads,
 * runway polygons no dataset runway covers) and taxiway centrelines from the chunk's vector tile.
 * Heights: one position-based function for all pavement (see field.ts). Meshes are cut along a
 * world-aligned 20 m grid and clipped exactly to the chunk, so neighbouring chunks meet seamlessly.
 */
import earcut from 'earcut';
import * as THREE from 'three';
import type { GeoFrame } from '../../core/geo';
import { Surface, type AreaFeature, type GroundHit, type Quality, type VectorChunk } from '../../core/types';
import type { ElevationSource } from '../../data/elevation';
import type { Airport } from '../../flight/airports';
import { AirportField, FIELD_DEM_REACH, RUNWAY_BLEND } from './field';
import { pointInRings, polyArea, splitConvex, tessellate, type Box } from './geom';
import { lightMaterial, pavementMaterial, taxiLineMaterial } from './material';
import { rectCorners, rectDistance, runwayGeo, runwaysTouching, type RunwayGeo } from './runways';

export { runwayGeo, type RunwayGeo } from './runways';

export interface AirportChunk {
  readonly group: THREE.Group;
  /** If (x,z) is on a runway / taxiway / apron: fill `out` (height, normal, surface = Asphalt, onRoad = true) and return true. */
  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean;
  /** Terrain deformation: flatten the ground under and around airport surfaces. Position-based, seamless across chunks. */
  deform(x: number, z: number, rawH: number): number;
  dispose(): void;
  /** Optional extra: show the runway edge / threshold / end lights (night). Off by default. */
  setNight?(on: boolean): void;
  /** Optional extra: pavement height at (x,z) whether or not the point is on pavement (NaN far outside this chunk). */
  heightAt?(x: number, z: number): number;
  /** dataset runways near this chunk (world geometry) */
  readonly runways?: readonly RunwayGeo[];
  /** build diagnostics */
  readonly stats?: Record<string, number>;
}

/** terrain sits this far below the pavement under and at its edges */
const TERRAIN_EPS = 0.03;
/** fall-off widths (beyond the flush zone) back to the raw DEM: runways / everything else */
const FALL_RUNWAY = 50;
const FALL_OTHER = 20;
/** spatial index cell */
const CELL = 32;
/** mesh tessellation grid */
const TESS = 20;
const AREA_CLASSES = new Set(['apron', 'taxiway', 'taxilane', 'helipad', 'runway']);
const LINE_CLASSES = new Set(['taxiway', 'taxilane']);

interface AreaPoly {
  rings: Float32Array[];
  kind: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

function smooth01(t: number): number {
  return t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
}

/** Build the airport surfaces of one chunk; null if the chunk has none. */
export function buildAirportChunk(
  vc: VectorChunk,
  elevation: ElevationSource,
  frame: GeoFrame,
  opts: { terrainCellSize: number; quality: Quality },
): AirportChunk | null {
  const t0 = performance.now();
  const bd = vc.bounds;
  const cell = opts.terrainCellSize;
  const d0 = cell * Math.SQRT2 + 0.3;
  /** queries (terrain lattice incl. border vertices) reach this far beyond the tile */
  const M = 2 * cell + 4;
  const reachRw = d0 + FALL_RUNWAY + 2;
  const reachOt = d0 + FALL_OTHER + 2;

  // ── OSM features (cheap reject first) ──
  const osmAreas: AreaFeature[] = [];
  for (const a of vc.aeroways ?? []) if (AREA_CLASSES.has(a.cls)) osmAreas.push(a);
  const osmLines = (vc.aerowayLines ?? []).filter((l) => LINE_CLASSES.has(l.cls) && l.points.length >= 4);

  // ── dataset runways: the wide set feeds the height field (DEM weights + runway planes) ──
  const fieldGrow = M + 160;
  const wide = runwaysTouching(frame, bd.minX - fieldGrow - FIELD_DEM_REACH, bd.minZ - fieldGrow - FIELD_DEM_REACH, bd.maxX + fieldGrow + FIELD_DEM_REACH, bd.maxZ + fieldGrow + FIELD_DEM_REACH, 120);
  const near = wide.runways.filter((g) => rectDistanceToBox(g, bd, M) < reachRw + RUNWAY_BLEND);
  if (!near.length && !osmAreas.length && !osmLines.length) return null;

  // taxiway half width from the airport's main runway width (nearest dataset airport)
  const ap = nearestAirport(frame, wide.airports, bd);
  const mainW = ap ? Math.max(...ap.runways.map((r) => r.width || 30)) : 25;
  const taxiHW = Math.min(11.5, Math.max(5, mainW * 0.25));

  // ── areas (OSM runway polygons only where no dataset runway covers them) ──
  const areas: AreaPoly[] = [];
  for (const a of osmAreas) {
    for (const rings of a.polygons) {
      if (!rings.length || rings[0].length < 6) continue;
      const r0 = rings[0];
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, cx = 0, cz = 0;
      for (let i = 0; i < r0.length; i += 2) {
        const x = r0[i], z = r0[i + 1];
        cx += x; cz += z;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      cx /= r0.length / 2;
      cz /= r0.length / 2;
      let kind = a.cls === 'apron' || a.cls === 'helipad' ? 0 : 1;
      if (a.cls === 'runway') {
        let covered = false;
        for (const g of wide.runways) {
          const px = cx - g.cx, pz = cz - g.cz;
          if (Math.abs(px * g.ux + pz * g.uz) <= g.hl + 150 && Math.abs(px * g.rx + pz * g.rz) <= g.half + 25) covered = true;
        }
        // the dataset lists paved runways: an OSM runway at a dataset airport that no dataset runway
        // covers is grass / gravel → not paved here. Elsewhere (airfields missing from the dataset) it is.
        if (covered || ap) continue;
        kind = 2;
      }
      areas.push({ rings, kind, minX, minZ, maxX, maxZ });
    }
  }

  // taxiway segments (capsules), skipping zero-length ones
  const sx0: number[] = [], sz0: number[] = [], sx1: number[] = [], sz1: number[] = [];
  const lineStarts: number[] = [];
  for (const l of osmLines) {
    const p = l.points;
    lineStarts.push(sx0.length);
    for (let i = 0; i + 3 < p.length; i += 2) {
      if (Math.hypot(p[i + 2] - p[i], p[i + 3] - p[i + 1]) < 0.05) continue;
      sx0.push(p[i]); sz0.push(p[i + 1]); sx1.push(p[i + 2]); sz1.push(p[i + 3]);
    }
  }
  lineStarts.push(sx0.length);
  const nSeg = sx0.length;

  // ── height field over the region the chunk's queries and meshes need ──
  let fMinX = Infinity, fMinZ = Infinity, fMaxX = -Infinity, fMaxZ = -Infinity;
  const growF = (x0: number, z0: number, x1: number, z1: number) => {
    if (x0 < fMinX) fMinX = x0;
    if (z0 < fMinZ) fMinZ = z0;
    if (x1 > fMaxX) fMaxX = x1;
    if (z1 > fMaxZ) fMaxZ = z1;
  };
  for (const g of near) {
    const c = rectCorners(g, reachRw + RUNWAY_BLEND);
    growF(Math.min(c[0], c[2], c[4], c[6]), Math.min(c[1], c[3], c[5], c[7]), Math.max(c[0], c[2], c[4], c[6]), Math.max(c[1], c[3], c[5], c[7]));
  }
  for (const a of areas) growF(a.minX - reachOt, a.minZ - reachOt, a.maxX + reachOt, a.maxZ + reachOt);
  for (let s = 0; s < nSeg; s++) {
    const r = taxiHW + reachOt;
    growF(Math.min(sx0[s], sx1[s]) - r, Math.min(sz0[s], sz1[s]) - r, Math.max(sx0[s], sx1[s]) + r, Math.max(sz0[s], sz1[s]) + r);
  }
  // runway planes are evaluated at the centreline projection (≤ half width + blend away)
  const PROJ = 110;
  fMinX = Math.max(fMinX, bd.minX - M) - PROJ;
  fMinZ = Math.max(fMinZ, bd.minZ - M) - PROJ;
  fMaxX = Math.min(fMaxX, bd.maxX + M) + PROJ;
  fMaxZ = Math.min(fMaxZ, bd.maxZ + M) + PROJ;
  if (!(fMaxX > fMinX && fMaxZ > fMinZ)) return null;
  const fallback = ap ? ap.elevation : 0;
  const field = new AirportField(elevation, wide.runways, fMinX, fMinZ, fMaxX, fMaxZ, fallback);
  const tField = performance.now();

  // ── spatial index ──
  const gx0 = bd.minX - M - 1, gz0 = bd.minZ - M - 1;
  const gnx = Math.ceil((bd.maxX + M + 1 - gx0) / CELL), gnz = Math.ceil((bd.maxZ + M + 1 - gz0) / CELL);
  const nCells = gnx * gnz;
  const cRw: number[][] = [], cSeg: number[][] = [], cEdge: number[][] = [], cPoly: number[][] = [];
  for (let i = 0; i < nCells; i++) { cRw.push([]); cSeg.push([]); cEdge.push([]); cPoly.push([]); }
  const forCells = (x0: number, z0: number, x1: number, z1: number, f: (c: number) => void) => {
    const i0 = Math.max(0, Math.floor((x0 - gx0) / CELL)), i1 = Math.min(gnx - 1, Math.floor((x1 - gx0) / CELL));
    const j0 = Math.max(0, Math.floor((z0 - gz0) / CELL)), j1 = Math.min(gnz - 1, Math.floor((z1 - gz0) / CELL));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) f(j * gnx + i);
  };
  const runways = near.slice().sort((a, b) => a.L - b.L || (a.key < b.key ? -1 : 1));
  runways.forEach((g, ri) => {
    const c = rectCorners(g, reachRw);
    forCells(Math.min(c[0], c[2], c[4], c[6]), Math.min(c[1], c[3], c[5], c[7]), Math.max(c[0], c[2], c[4], c[6]), Math.max(c[1], c[3], c[5], c[7]), (k) => {
      const cx = gx0 + (k % gnx + 0.5) * CELL, cz = gz0 + (Math.floor(k / gnx) + 0.5) * CELL;
      if (rectDistance(g, cx, cz) <= reachRw + CELL * 0.75) cRw[k].push(ri);
    });
  });
  for (let s = 0; s < nSeg; s++) {
    const r = taxiHW + reachOt;
    forCells(Math.min(sx0[s], sx1[s]) - r, Math.min(sz0[s], sz1[s]) - r, Math.max(sx0[s], sx1[s]) + r, Math.max(sz0[s], sz1[s]) + r, (k) => cSeg[k].push(s));
  }
  // area edges + per-cell centre parity per polygon
  const ex0: number[] = [], ez0: number[] = [], ex1: number[] = [], ez1: number[] = [], ePoly: number[] = [];
  areas.forEach((a, pi) => {
    for (const r of a.rings) {
      const n = r.length >> 1;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const e = ex0.length;
        ex0.push(r[2 * i]); ez0.push(r[2 * i + 1]); ex1.push(r[2 * j]); ez1.push(r[2 * j + 1]); ePoly.push(pi);
        forCells(Math.min(r[2 * i], r[2 * j]) - reachOt, Math.min(r[2 * i + 1], r[2 * j + 1]) - reachOt, Math.max(r[2 * i], r[2 * j]) + reachOt, Math.max(r[2 * i + 1], r[2 * j + 1]) + reachOt, (k) => cEdge[k].push(e));
      }
    }
    forCells(a.minX - reachOt, a.minZ - reachOt, a.maxX + reachOt, a.maxZ + reachOt, (k) => {
      const cx = gx0 + (k % gnx + 0.5) * CELL, cz = gz0 + (Math.floor(k / gnx) + 0.5) * CELL;
      cPoly[k].push(pi * 2 + (pointInRings(a.rings, cx, cz) ? 1 : 0));
    });
  });
  const csr = (lists: number[][]) => {
    const start = new Int32Array(nCells + 1);
    let n = 0;
    for (let i = 0; i < nCells; i++) { start[i] = n; n += lists[i].length; }
    start[nCells] = n;
    const items = new Int32Array(n);
    for (let i = 0; i < nCells; i++) items.set(lists[i], start[i]);
    return { start, items };
  };
  const RW = csr(cRw), SG = csr(cSeg), ED = csr(cEdge), PL = csr(cPoly);
  const segX0 = Float64Array.from(sx0), segZ0 = Float64Array.from(sz0), segX1 = Float64Array.from(sx1), segZ1 = Float64Array.from(sz1);
  const EX0 = Float64Array.from(ex0), EZ0 = Float64Array.from(ez0), EX1 = Float64Array.from(ex1), EZ1 = Float64Array.from(ez1);
  const EP = Int32Array.from(ePoly);
  const hw2 = taxiHW * taxiHW;
  const tIndex = performance.now();

  const cellOf = (x: number, z: number): number => {
    const i = Math.floor((x - gx0) / CELL), j = Math.floor((z - gz0) / CELL);
    if (i < 0 || j < 0 || i >= gnx || j >= gnz) return -1;
    return j * gnx + i;
  };
  const segD2 = (s: number, x: number, z: number): number => {
    const ax = segX0[s], az = segZ0[s], dx = segX1[s] - ax, dz = segZ1[s] - az;
    const l2 = dx * dx + dz * dz;
    let t = ((x - ax) * dx + (z - az) * dz) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = ax + dx * t - x, ez = az + dz * t - z;
    return ex * ex + ez * ez;
  };
  /** inside test for polygon pi using the cell's centre parity and the cell's edges */
  const inPoly = (k: number, entry: number, x: number, z: number): boolean => {
    const pi = entry >> 1;
    let inside = (entry & 1) === 1;
    const cx = gx0 + (k % gnx + 0.5) * CELL, cz = gz0 + (Math.floor(k / gnx) + 0.5) * CELL;
    for (let e = ED.start[k], e1 = ED.start[k + 1]; e < e1; e++) {
      const id = ED.items[e];
      if (EP[id] !== pi) continue;
      const ax = EX0[id], az = EZ0[id], bx = EX1[id], bz = EZ1[id];
      const o1 = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
      const o2 = (bx - ax) * (z - az) - (bz - az) * (x - ax);
      if (o1 > 0 === o2 > 0) continue;
      const o3 = (x - cx) * (az - cz) - (z - cz) * (ax - cx);
      const o4 = (x - cx) * (bz - cz) - (z - cz) * (bx - cx);
      if (o3 > 0 !== o4 > 0) inside = !inside;
    }
    return inside;
  };
  const onPavement = (x: number, z: number): boolean => {
    const k = cellOf(x, z);
    if (k < 0) return false;
    for (let i = RW.start[k], i1 = RW.start[k + 1]; i < i1; i++) {
      const g = runways[RW.items[i]];
      const px = x - g.cx, pz = z - g.cz;
      if (Math.abs(px * g.ux + pz * g.uz) <= g.hl && Math.abs(px * g.rx + pz * g.rz) <= g.half) return true;
    }
    for (let i = SG.start[k], i1 = SG.start[k + 1]; i < i1; i++) if (segD2(SG.items[i], x, z) <= hw2) return true;
    for (let i = PL.start[k], i1 = PL.start[k + 1]; i < i1; i++) if (inPoly(k, PL.items[i], x, z)) return true;
    return false;
  };

  const sample = (x: number, z: number, out: GroundHit): boolean => {
    if (!onPavement(x, z)) return false;
    field.eval(x, z);
    const gx = field.gx, gz = field.gz;
    const inv = 1 / Math.sqrt(gx * gx + gz * gz + 1);
    out.height = field.h;
    out.nx = -gx * inv;
    out.ny = inv;
    out.nz = -gz * inv;
    out.surface = Surface.Asphalt;
    out.onRoad = true;
    return true;
  };

  const deform = (x: number, z: number, raw: number): number => {
    const k = cellOf(x, z);
    if (k < 0) return raw;
    let dR = Infinity, dO = Infinity;
    for (let i = RW.start[k], i1 = RW.start[k + 1]; i < i1; i++) {
      const d = rectDistance(runways[RW.items[i]], x, z);
      if (d < dR) dR = d;
    }
    if (SG.start[k + 1] > SG.start[k] || PL.start[k + 1] > PL.start[k]) {
      for (let i = SG.start[k], i1 = SG.start[k + 1]; i < i1; i++) {
        const d = Math.sqrt(segD2(SG.items[i], x, z)) - taxiHW;
        if (d < dO) dO = d < 0 ? 0 : d;
      }
      if (dO > 0) {
        let inside = false;
        for (let i = PL.start[k], i1 = PL.start[k + 1]; i < i1 && !inside; i++) inside = inPoly(k, PL.items[i], x, z);
        if (inside) dO = 0;
        else
          for (let e = ED.start[k], e1 = ED.start[k + 1]; e < e1; e++) {
            const id = ED.items[e];
            const ax = EX0[id], az = EZ0[id], dx = EX1[id] - ax, dz = EZ1[id] - az;
            const l2 = dx * dx + dz * dz;
            let t = l2 > 0 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const qx = ax + dx * t - x, qz = az + dz * t - z;
            const d = Math.sqrt(qx * qx + qz * qz);
            if (d < dO) dO = d;
          }
      }
    }
    const wR = dR <= d0 ? 1 : 1 - smooth01((dR - d0) / FALL_RUNWAY);
    const wO = dO <= d0 ? 1 : 1 - smooth01((dO - d0) / FALL_OTHER);
    const w = wR > wO ? wR : wO;
    if (w <= 0) return raw;
    const h = field.height(x, z) - TERRAIN_EPS;
    if (raw !== raw) return h;
    return raw + (h - raw) * w;
  };

  // ── meshes ──
  const core: Box = { minX: bd.minX, minZ: bd.minZ, maxX: bd.maxX, maxZ: bd.maxZ };
  const pos: number[] = [], nor: number[] = [], aPave: number[] = [], aRw: number[] = [], idx: number[] = [];
  let curKind = 0;
  let curRw: RunwayGeo | null = null;
  /** pieces of lower layers are cut out of the rectangles of runways above them (no coplanar overlap) */
  let cutFrom = 0;
  const emitPave = (piece: number[]) => {
    let rest: number[] | null = piece;
    for (let r = cutFrom; r < runways.length && rest; r++) {
      const g = runways[r];
      // quick reject: piece entirely outside the rectangle?
      let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
      for (let i = 0; i < rest.length; i += 2) {
        const px = rest[i] - g.cx, pz = rest[i + 1] - g.cz;
        const a = px * g.ux + pz * g.uz, b = px * g.rx + pz * g.rz;
        if (a < minA) minA = a;
        if (a > maxA) maxA = a;
        if (b < minB) minB = b;
        if (b > maxB) maxB = b;
      }
      if (minA >= g.hl || maxA <= -g.hl || minB >= g.half || maxB <= -g.half) continue;
      // peel off the parts beyond each of the four sides; what is left lies inside → dropped
      const cuts: [number, number, number][] = [
        [g.ux, g.uz, g.hl + g.cx * g.ux + g.cz * g.uz],
        [-g.ux, -g.uz, g.hl - g.cx * g.ux - g.cz * g.uz],
        [g.rx, g.rz, g.half + g.cx * g.rx + g.cz * g.rz],
        [-g.rx, -g.rz, g.half - g.cx * g.rx - g.cz * g.rz],
      ];
      let cur: number[] = rest;
      for (const [nx, nz, c] of cuts) {
        const outP: number[] = [], inP: number[] = [];
        splitConvex(cur, nx, nz, c, outP, inP);
        if (outP.length >= 6 && Math.abs(polyArea(outP)) > 1e-3) emitPave2(outP, r + 1);
        cur = inP;
        if (cur.length < 6) break;
      }
      rest = null;
    }
    if (rest) emitRaw(rest);
  };
  const emitPave2 = (piece: number[], from: number) => {
    const save = cutFrom;
    cutFrom = from;
    emitPave(piece);
    cutFrom = save;
  };
  /** taxiway pieces lying entirely on an apron are not drawn (the apron is) */
  const onApron = (x: number, z: number): boolean => {
    const k = cellOf(x, z);
    if (k < 0) return false;
    for (let i = PL.start[k], i1 = PL.start[k + 1]; i < i1; i++) {
      const e = PL.items[i];
      if (areas[e >> 1].kind === 0 && inPoly(k, e, x, z)) return true;
    }
    return false;
  };
  const emitRaw = (piece: number[]) => {
    if (curKind === 1) {
      let all = true;
      for (let i = 0; i < piece.length && all; i += 2) if (!onApron(piece[i], piece[i + 1])) all = false;
      if (all) return;
    }
    const base = pos.length / 3;
    const n = piece.length >> 1;
    for (let i = 0; i < n; i++) {
      const x = piece[2 * i], z = piece[2 * i + 1];
      field.eval(x, z);
      const gx = field.gx, gz = field.gz;
      const inv = 1 / Math.sqrt(gx * gx + gz * gz + 1);
      pos.push(x, field.h, z);
      nor.push(-gx * inv, inv, -gz * inv);
      const g = curRw;
      if (g) {
        const px = x - g.cx, pz = z - g.cz;
        aPave.push(curKind, px * g.rx + pz * g.rz, (x - g.ax) * g.ux + (z - g.az) * g.uz, g.hw);
        aRw.push(g.L, g.codeA, g.codeB, 0);
      } else {
        aPave.push(curKind, 0, 0, 0);
        aRw.push(0, 0, 0, 0);
      }
    }
    // front faces up (+Y): clockwise in x/z (negative shoelace area)
    if (polyArea(piece) < 0) for (let i = 1; i + 1 < n; i++) idx.push(base, base + i, base + i + 1);
    else for (let i = 1; i + 1 < n; i++) idx.push(base, base + i + 1, base + i);
  };
  // aprons / taxiway areas / OSM-only runways
  curRw = null;
  for (const a of areas) {
    if (a.maxX < core.minX || a.minX > core.maxX || a.maxZ < core.minZ || a.minZ > core.maxZ) continue;
    curKind = a.kind;
    const flat: number[] = [];
    const holes: number[] = [];
    for (let r = 0; r < a.rings.length; r++) {
      if (r) holes.push(flat.length / 2);
      for (const v of a.rings[r]) flat.push(v);
    }
    const tri = earcut(flat, holes, 2);
    for (let t = 0; t < tri.length; t += 3) {
      const A = tri[t], B = tri[t + 1], C = tri[t + 2];
      tessellate([flat[2 * A], flat[2 * A + 1], flat[2 * B], flat[2 * B + 1], flat[2 * C], flat[2 * C + 1]], TESS, core, emitPave);
    }
  }
  // taxiways: per-segment rectangles + octagon joints where the line bends / ends
  curKind = 1;
  const oct: number[] = [];
  const joint = (x: number, z: number) => {
    oct.length = 0;
    for (let i = 0; i < 8; i++) oct.push(x + Math.cos((i * Math.PI) / 4 + Math.PI / 8) * taxiHW, z + Math.sin((i * Math.PI) / 4 + Math.PI / 8) * taxiHW);
    tessellate(oct, TESS, core, emitPave);
  };
  for (let li = 0; li + 1 < lineStarts.length; li++) {
    const s0 = lineStarts[li], s1 = lineStarts[li + 1];
    for (let s = s0; s < s1; s++) {
      const dx = segX1[s] - segX0[s], dz = segZ1[s] - segZ0[s];
      const l = Math.hypot(dx, dz);
      const nx = (-dz / l) * taxiHW, nz = (dx / l) * taxiHW;
      tessellate([segX0[s] + nx, segZ0[s] + nz, segX1[s] + nx, segZ1[s] + nz, segX1[s] - nx, segZ1[s] - nz, segX0[s] - nx, segZ0[s] - nz], TESS, core, emitPave);
      if (s === s0) joint(segX0[s], segZ0[s]);
      if (s + 1 < s1) {
        const ex = segX1[s + 1] - segX0[s + 1], ez = segZ1[s + 1] - segZ0[s + 1];
        const cos = (dx * ex + dz * ez) / (l * Math.hypot(ex, ez));
        if (cos < 0.985 || Math.hypot(segX0[s + 1] - segX1[s], segZ0[s + 1] - segZ1[s]) > 0.1) joint(segX1[s], segZ1[s]);
      } else joint(segX1[s], segZ1[s]);
    }
  }
  // runways (longest last = highest depth layer)
  runways.forEach((g, ri) => {
    curKind = 3 + ri;
    curRw = g;
    cutFrom = ri + 1;
    tessellate(rectCorners(g), TESS, core, emitPave);
  });
  cutFrom = 0;
  curRw = null;

  const group = new THREE.Group();
  group.name = 'airport';
  const geoms: THREE.BufferGeometry[] = [];
  const mats: THREE.Material[] = [];
  if (idx.length) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute('aPave', new THREE.Float32BufferAttribute(aPave, 4));
    geo.setAttribute('aRw', new THREE.Float32BufferAttribute(aRw, 4));
    geo.setIndex(pos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
    const mesh = new THREE.Mesh(geo, pavementMaterial());
    mesh.name = 'airport-pavement';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    geoms.push(geo);
  }

  // taxiway centre lines (outside runways)
  const lpos: number[] = [], lnor: number[] = [], lat: number[] = [], lidx: number[] = [];
  let lsx = 0, lsz = 0, lnx = 0, lnz = 0;
  const emitLine = (piece: number[]) => {
    const base = lpos.length / 3;
    const n = piece.length >> 1;
    for (let i = 0; i < n; i++) {
      const x = piece[2 * i], z = piece[2 * i + 1];
      field.eval(x, z);
      const gx = field.gx, gz = field.gz;
      const inv = 1 / Math.sqrt(gx * gx + gz * gz + 1);
      lpos.push(x, field.h, z);
      lnor.push(-gx * inv, inv, -gz * inv);
      lat.push((x - lsx) * lnx + (z - lsz) * lnz);
    }
    if (polyArea(piece) < 0) for (let i = 1; i + 1 < n; i++) lidx.push(base, base + i, base + i + 1);
    else for (let i = 1; i + 1 < n; i++) lidx.push(base, base + i + 1, base + i);
  };
  const LHW = 0.5;
  for (let s = 0; s < nSeg; s++) {
    const ax = segX0[s], az = segZ0[s], bx = segX1[s], bz = segZ1[s];
    if (Math.max(ax, bx) < core.minX || Math.min(ax, bx) > core.maxX || Math.max(az, bz) < core.minZ || Math.min(az, bz) > core.maxZ) continue;
    // parameter intervals outside every runway rectangle
    let iv: [number, number][] = [[0, 1]];
    for (const g of runways) {
      const pa = (ax - g.cx) * g.ux + (az - g.cz) * g.uz, pb = (bx - g.cx) * g.ux + (bz - g.cz) * g.uz;
      const qa = (ax - g.cx) * g.rx + (az - g.cz) * g.rz, qb = (bx - g.cx) * g.rx + (bz - g.cz) * g.rz;
      let t0 = 0, t1 = 1;
      const clip = (p0: number, p1: number, lim: number) => {
        // keep |p0 + (p1−p0) t| ≤ lim
        const d = p1 - p0;
        if (Math.abs(d) < 1e-9) { if (Math.abs(p0) > lim) { t0 = 1; t1 = 0; } return; }
        let ta = (-lim - p0) / d, tb = (lim - p0) / d;
        if (ta > tb) { const tt = ta; ta = tb; tb = tt; }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
      };
      clip(pa, pb, g.hl);
      clip(qa, qb, g.half + 1);
      if (t1 <= t0) continue;
      const nxt: [number, number][] = [];
      for (const [u0, u1] of iv) {
        if (t1 <= u0 || t0 >= u1) { nxt.push([u0, u1]); continue; }
        if (t0 > u0) nxt.push([u0, t0]);
        if (t1 < u1) nxt.push([t1, u1]);
      }
      iv = nxt;
    }
    const dx = bx - ax, dz = bz - az, l = Math.hypot(dx, dz);
    lnx = -dz / l; lnz = dx / l; lsx = ax; lsz = az;
    for (const [u0, u1] of iv) {
      if ((u1 - u0) * l < 0.2) continue;
      const px = ax + dx * u0, pz = az + dz * u0, qx = ax + dx * u1, qz = az + dz * u1;
      tessellate([px + lnx * LHW, pz + lnz * LHW, qx + lnx * LHW, qz + lnz * LHW, qx - lnx * LHW, qz - lnz * LHW, px - lnx * LHW, pz - lnz * LHW], TESS, core, emitLine);
    }
  }
  if (lidx.length) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(lpos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(lnor, 3));
    geo.setAttribute('aLine', new THREE.Float32BufferAttribute(lat, 1));
    geo.setIndex(lpos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(lidx, 1) : new THREE.Uint16BufferAttribute(lidx, 1));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, taxiLineMaterial());
    mesh.name = 'airport-taxilines';
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 1;
    group.add(mesh);
    geoms.push(geo);
  }

  // runway lights (shown at night only)
  const lights = buildLights(runways, field, core);
  if (lights) {
    lights.visible = false;
    group.add(lights);
    geoms.push(lights.geometry);
  }
  const tEnd = performance.now();

  const stats = {
    ms: tEnd - t0,
    msField: tField - t0,
    msIndex: tIndex - tField,
    msMesh: tEnd - tIndex,
    runways: runways.length,
    areas: areas.length,
    taxiSegments: nSeg,
    vertices: pos.length / 3 + lpos.length / 3,
    triangles: (idx.length + lidx.length) / 3,
    fieldNodes: field.stats.nodes,
    fieldSamples: field.stats.samples,
    taxiHalfWidth: taxiHW,
  };

  return {
    group,
    runways,
    stats,
    sample: (x, z, out) => sample(x, z, out),
    deform,
    heightAt: (x, z) => (x < fMinX + PROJ || x > fMaxX - PROJ || z < fMinZ + PROJ || z > fMaxZ - PROJ ? NaN : field.height(x, z)),
    setNight(on: boolean) {
      if (lights) lights.visible = on;
    },
    dispose() {
      for (const g of geoms) g.dispose();
      group.clear();
    },
  };
}

/** distance from the runway rectangle to the box grown by m (0 if they touch) — conservative via corners/centre */
function rectDistanceToBox(g: RunwayGeo, b: Box, m: number): number {
  const minX = b.minX - m, minZ = b.minZ - m, maxX = b.maxX + m, maxZ = b.maxZ + m;
  // closest point of the box to the rectangle: sample box clamp of rectangle corners & centre, and rectangle distance of box corners
  let best = Infinity;
  const c = rectCorners(g);
  for (let i = 0; i < 8; i += 2) {
    const x = Math.min(maxX, Math.max(minX, c[i])), z = Math.min(maxZ, Math.max(minZ, c[i + 1]));
    best = Math.min(best, Math.hypot(x - c[i], z - c[i + 1]));
  }
  for (const [x, z] of [[minX, minZ], [maxX, minZ], [maxX, maxZ], [minX, maxZ]]) best = Math.min(best, rectDistance(g, x, z));
  // the centreline crossing the box
  const cx = Math.min(maxX, Math.max(minX, g.cx)), cz = Math.min(maxZ, Math.max(minZ, g.cz));
  best = Math.min(best, rectDistance(g, cx, cz));
  return best;
}

function nearestAirport(frame: GeoFrame, airports: Airport[], b: Box): Airport | null {
  let best: Airport | null = null, bd = Infinity;
  const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
  for (const a of airports) {
    const p = frame.toLocal(a.lat, a.lon);
    const d = Math.hypot(p.x - cx, p.z - cz);
    if (d < bd) { bd = d; best = a; }
  }
  return best;
}

/** Instanced edge (white), threshold (green) and end (red) lights for the chunk's runway parts. */
function buildLights(runways: RunwayGeo[], field: AirportField, core: Box): THREE.InstancedMesh | null {
  const pts: number[] = [];
  const cols: number[] = [];
  const inCore = (x: number, z: number) => x >= core.minX && x < core.maxX && z >= core.minZ && z < core.maxZ;
  const add = (x: number, z: number, r: number, g: number, b: number) => {
    if (!inCore(x, z)) return;
    pts.push(x, field.height(x, z) + 0.35, z);
    cols.push(r, g, b);
  };
  for (const g of runways) {
    const off = g.hw + 1.5;
    const n = Math.max(1, Math.round(g.L / 60));
    for (let i = 0; i <= n; i++) {
      const s = (g.L * i) / n;
      const x = g.ax + g.ux * s, z = g.az + g.uz * s;
      add(x + g.rx * off, z + g.rz * off, 4, 3.6, 2.6);
      add(x - g.rx * off, z - g.rz * off, 4, 3.6, 2.6);
    }
    const m = Math.max(4, Math.round((g.hw * 2) / 3));
    for (let i = 0; i <= m; i++) {
      const b = -g.hw + (2 * g.hw * i) / m;
      add(g.ax + g.rx * b - g.ux * 0.5, g.az + g.rz * b - g.uz * 0.5, 0.4, 4, 0.8);
      add(g.bx + g.rx * b + g.ux * 0.5, g.bz + g.rz * b + g.uz * 0.5, 0.4, 4, 0.8);
      add(g.ax + g.rx * b + g.ux * 1.5, g.az + g.rz * b + g.uz * 1.5, 4, 0.3, 0.2);
      add(g.bx + g.rx * b - g.ux * 1.5, g.bz + g.rz * b - g.uz * 1.5, 4, 0.3, 0.2);
    }
  }
  if (!pts.length) return null;
  const geo = new THREE.SphereGeometry(0.35, 6, 4);
  const mesh = new THREE.InstancedMesh(geo, lightMaterial(), pts.length / 3);
  const mtx = new THREE.Matrix4();
  const col = new THREE.Color();
  for (let i = 0; i < pts.length / 3; i++) {
    mtx.makeTranslation(pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]);
    mesh.setMatrixAt(i, mtx);
    col.setRGB(cols[3 * i], cols[3 * i + 1], cols[3 * i + 2]);
    mesh.setColorAt(i, col);
  }
  mesh.name = 'airport-lights';
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

// ───────────────────────────── layout (dataset only) ─────────────────────────────

/** A runway end in world coordinates. */
export interface RunwayEnd {
  ident: string;
  /** threshold position (on the centreline) and the far end */
  x: number;
  z: number;
  endX: number;
  endZ: number;
  /** compass radians of the take-off / landing direction from this end */
  heading: number;
  length: number;
  width: number;
}

/** Where things are at an airport, from the airport dataset alone (no map tiles needed). */
export interface AirportLayout {
  airport: Airport;
  /** both ends of every runway, longest runway first */
  runwayEnds: RunwayEnd[];
  /** a parking position for the player's aircraft beside the longest runway (clear of the runway strip), and its heading */
  stand: { x: number; z: number; heading: number };
}

export function airportLayout(airport: Airport, frame: GeoFrame): AirportLayout | null {
  if (!airport.runways.length) return null;
  const geos = airport.runways.map((_, i) => runwayGeo(airport, i, frame)).sort((a, b) => b.L - a.L);
  const runwayEnds: RunwayEnd[] = [];
  for (const g of geos) {
    const back = g.heading + Math.PI;
    runwayEnds.push(
      { ident: g.identA, x: g.ax, z: g.az, endX: g.bx, endZ: g.bz, heading: g.heading, length: g.L, width: g.hw * 2 },
      { ident: g.identB, x: g.bx, z: g.bz, endX: g.ax, endZ: g.az, heading: back >= Math.PI * 2 ? back - Math.PI * 2 : back, length: g.L, width: g.hw * 2 },
    );
  }
  const main = geos[0];
  const off = Math.min(120, Math.max(85, main.half + 70));
  // prefer the side of the airport reference point (terminal side, usually), then whichever side is clear
  const arp = frame.toLocal(airport.lat, airport.lon);
  const arpSide = (arp.x - main.cx) * main.rx + (arp.z - main.cz) * main.rz;
  const sides = Math.abs(arpSide) > 30 ? [Math.sign(arpSide), -Math.sign(arpSide)] : [1, -1];
  let stand = { x: 0, z: 0, heading: main.heading };
  let bestClear = -Infinity;
  for (const side of sides) {
    for (const frac of [1 / 3, 0.25, 0.42, 0.18, 0.5]) {
      const s = main.L * frac;
      const x = main.ax + main.ux * s + main.rx * off * side, z = main.az + main.uz * s + main.rz * off * side;
      let clear = Infinity;
      for (const g of geos) if (g !== main) clear = Math.min(clear, rectDistance(g, x, z));
      if (clear > 60) return { airport, runwayEnds, stand: { x, z, heading: main.heading } };
      if (clear > bestClear) { bestClear = clear; stand = { x, z, heading: main.heading }; }
    }
  }
  return { airport, runwayEnds, stand };
}

/**
 * Optional refinement of the stand with map data: the point of an OSM apron polygon in `vc`
 * nearest to the layout's stand that leaves ≥ 25 m of apron around it and stays ≥ 60 m clear of
 * every runway. Returns the layout unchanged if the chunk has no suitable apron.
 */
export function refineStand(layout: AirportLayout, vc: VectorChunk, frame?: GeoFrame): AirportLayout {
  const aprons = (vc.aeroways ?? []).filter((a) => a.cls === 'apron');
  if (!aprons.length) return layout;
  const rws: RunwayGeo[] = frame ? layout.airport.runways.map((_, i) => runwayGeo(layout.airport, i, frame)) : [];
  const ends = layout.runwayEnds;
  const st = layout.stand;
  let best: { x: number; z: number; d: number } | null = null;
  const STEP = 10, CLEAR = 25;
  for (const a of aprons)
    for (const rings of a.polygons) {
      const r0 = rings[0];
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < r0.length; i += 2) {
        minX = Math.min(minX, r0[i]); maxX = Math.max(maxX, r0[i]);
        minZ = Math.min(minZ, r0[i + 1]); maxZ = Math.max(maxZ, r0[i + 1]);
      }
      if ((maxX - minX) * (maxZ - minZ) > 4e6 * 4) continue;
      for (let z = Math.ceil(minZ / STEP) * STEP; z <= maxZ; z += STEP)
        for (let x = Math.ceil(minX / STEP) * STEP; x <= maxX; x += STEP) {
          const d = Math.hypot(x - st.x, z - st.z);
          if (best && d >= best.d) continue;
          if (d > 2500) continue;
          if (!pointInRings(rings, x, z)) continue;
          let ok = true;
          for (let k = 0; k < 8 && ok; k++) {
            const ang = (k * Math.PI) / 4;
            if (!pointInRings(rings, x + Math.cos(ang) * CLEAR, z + Math.sin(ang) * CLEAR)) ok = false;
          }
          if (!ok) continue;
          if (rws.length) {
            for (const g of rws) if (rectDistance(g, x, z) < 60) ok = false;
          } else {
            for (let e = 0; e < ends.length; e += 2) {
              const E = ends[e];
              const dx = E.endX - E.x, dz = E.endZ - E.z, l2 = dx * dx + dz * dz;
              const t = Math.max(0, Math.min(1, ((x - E.x) * dx + (z - E.z) * dz) / l2));
              if (Math.hypot(E.x + dx * t - x, E.z + dz * t - z) < E.width / 2 + 60) ok = false;
            }
          }
          if (ok) best = { x, z, d };
        }
    }
  if (!best) return layout;
  return { ...layout, stand: { x: best.x, z: best.z, heading: st.heading } };
}
