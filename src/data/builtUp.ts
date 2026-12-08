/**
 * Where a tile's towers stand, as a raster: the share of each cell under buildings the map knows to be tall.
 * A surface model (roofs included) is no ground there, which is what the elevation fallback needs to know
 * (elevation.ts, BuiltUpProvider). Buildings without a height in the map count as low: packed low houses raise
 * a surface model evenly and leave it as usable as the ground under them.
 */
import type { VectorChunk } from '../core/types';

/** sub-samples per cell side */
const SUB = 2;
/** building height (m) from which / at which a building counts (fully) as a tower */
const TALL_0 = 12;
const TALL_1 = 30;

/**
 * Share (0…1) of each cell of an n×n raster of the tile (row-major, north first) covered by towers.
 * A pure function of position and the tile's own buildings: every sub-sample is tested against the outer
 * rings of this tile's buildings only, so neighbouring rasters never count a border building twice.
 */
export function builtUpRaster(vc: VectorChunk, n: number): Float32Array {
  const b = vc.bounds;
  const m = n * SUB;
  const sx = (b.maxX - b.minX) / m;
  const sz = (b.maxZ - b.minZ) / m;
  const sub = new Float32Array(m * m);
  for (const f of vc.buildings) {
    const r = f.rings[0];
    if (!r || r.length < 6 || f.height <= TALL_0) continue;
    const w = f.height >= TALL_1 ? 1 : (f.height - TALL_0) / (TALL_1 - TALL_0);
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < r.length; k += 2) {
      if (r[k] < x0) x0 = r[k];
      if (r[k] > x1) x1 = r[k];
      if (r[k + 1] < z0) z0 = r[k + 1];
      if (r[k + 1] > z1) z1 = r[k + 1];
    }
    const i0 = Math.max(0, Math.ceil((x0 - b.minX) / sx - 0.5));
    const i1 = Math.min(m - 1, Math.floor((x1 - b.minX) / sx - 0.5));
    const j0 = Math.max(0, Math.ceil((z0 - b.minZ) / sz - 0.5));
    const j1 = Math.min(m - 1, Math.floor((z1 - b.minZ) / sz - 0.5));
    const cnt = r.length / 2;
    for (let j = j0; j <= j1; j++) {
      const z = b.minZ + (j + 0.5) * sz;
      for (let i = i0; i <= i1; i++) {
        if (sub[j * m + i] >= w) continue;
        const x = b.minX + (i + 0.5) * sx;
        let inside = false;
        for (let a = 0, c = cnt - 1; a < cnt; c = a++) {
          const az = r[a * 2 + 1], cz = r[c * 2 + 1];
          if (az > z !== cz > z && x < ((r[c * 2] - r[a * 2]) * (z - az)) / (cz - az) + r[a * 2]) inside = !inside;
        }
        if (inside) sub[j * m + i] = w;
      }
    }
  }
  const out = new Float32Array(n * n);
  const inv = 1 / (SUB * SUB);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let dj = 0; dj < SUB; dj++) for (let di = 0; di < SUB; di++) s += sub[(j * SUB + dj) * m + i * SUB + di];
      out[j * n + i] = s * inv;
    }
  return out;
}
