/** Small 2D geometry helpers for the airport module (build time only). */

/** Clip a convex polygon [x,z,...] (n vertices in src) to coord(axis) ≥ v (keepGreater) or ≤ v, into dst; returns the vertex count. */
function clipAxis(src: Float64Array, n: number, axis: 0 | 1, v: number, keepGreater: boolean, dst: Float64Array): number {
  let m = 0;
  for (let i = 0; i < n; i++) {
    const j = i + 1 === n ? 0 : i + 1;
    const ax = src[2 * i], az = src[2 * i + 1], bx = src[2 * j], bz = src[2 * j + 1];
    const ca = (axis === 0 ? ax : az) - v, cb = (axis === 0 ? bx : bz) - v;
    const ina = keepGreater ? ca >= 0 : ca <= 0;
    const inb = keepGreater ? cb >= 0 : cb <= 0;
    if (ina) { dst[2 * m] = ax; dst[2 * m + 1] = az; m++; }
    if (ina !== inb) {
      const t = ca / (ca - cb);
      if (axis === 0) { dst[2 * m] = v; dst[2 * m + 1] = az + (bz - az) * t; }
      else { dst[2 * m] = ax + (bx - ax) * t; dst[2 * m + 1] = v; }
      m++;
    }
  }
  return m;
}
const SCR = [0, 1, 2, 3, 4].map(() => new Float64Array(512));
const OUT: number[] = [];

export interface Box {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

/**
 * Cut a convex polygon along a world-aligned grid of cell size S, restricted to `box`; calls
 * `emit` with each non-empty convex piece (≥ 3 vertices). Pieces share the grid lines, so a
 * surface following a smooth height function is sampled at consistent positions.
 */
export function tessellate(poly: number[], S: number, box: Box, emit: (piece: number[]) => void): void {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  const np = poly.length >> 1;
  if (np > 200) {
    // (never for the module's own pieces; keep the scratch buffers small)
    for (let i = 0; i + 2 < np; i++) tessellate([poly[0], poly[1], poly[2 * i + 2], poly[2 * i + 3], poly[2 * i + 4], poly[2 * i + 5]], S, box, emit);
    return;
  }
  const P = SCR[0], A = SCR[1], B = SCR[2], C = SCR[3], D = SCR[4];
  for (let i = 0; i < poly.length; i += 2) {
    const x = poly[i], z = poly[i + 1];
    P[i] = x; P[i + 1] = z;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (maxX <= box.minX || minX >= box.maxX || maxZ <= box.minZ || minZ >= box.maxZ) return;
  const z0 = Math.max(minZ, box.minZ), z1 = Math.min(maxZ, box.maxZ);
  for (let r = Math.floor(z0 / S); r * S < z1; r++) {
    const za = Math.max(r * S, box.minZ), zb = Math.min((r + 1) * S, box.maxZ);
    if (zb - za < 1e-6) continue;
    let n = clipAxis(P, np, 1, za, true, A);
    n = clipAxis(A, n, 1, zb, false, B);
    if (n < 3) continue;
    let sx0 = Infinity, sx1 = -Infinity;
    for (let i = 0; i < n; i++) {
      if (B[2 * i] < sx0) sx0 = B[2 * i];
      if (B[2 * i] > sx1) sx1 = B[2 * i];
    }
    sx0 = Math.max(sx0, box.minX);
    sx1 = Math.min(sx1, box.maxX);
    for (let c = Math.floor(sx0 / S); c * S < sx1; c++) {
      const xa = Math.max(c * S, box.minX), xb = Math.min((c + 1) * S, box.maxX);
      if (xb - xa < 1e-6) continue;
      let m = clipAxis(B, n, 0, xa, true, C);
      m = clipAxis(C, m, 0, xb, false, D);
      if (m < 3) continue;
      // drop near-duplicate consecutive vertices
      const q = OUT;
      q.length = 0;
      for (let i = 0; i < m; i++) {
        const x = D[2 * i], z = D[2 * i + 1];
        const k = q.length;
        if (k && Math.abs(q[k - 2] - x) < 1e-4 && Math.abs(q[k - 1] - z) < 1e-4) continue;
        q.push(x, z);
      }
      while (q.length >= 4 && Math.abs(q[0] - q[q.length - 2]) < 1e-4 && Math.abs(q[1] - q[q.length - 1]) < 1e-4) q.length -= 2;
      // the piece array is reused: consumers must copy what they keep
      if (q.length >= 6 && Math.abs(polyArea(q)) > 1e-4) emit(q);
    }
  }
}

/** Signed area (positive = counter-clockwise in x/z with +z down, i.e. the shoelace sum). */
export function polyArea(p: number[] | Float32Array): number {
  let a = 0;
  const n = p.length >> 1;
  for (let i = 0, j = n - 1; i < n; j = i++) a += p[2 * j] * p[2 * i + 1] - p[2 * i] * p[2 * j + 1];
  return a * 0.5;
}

/** Point in polygon (even-odd over all rings). */
export function pointInRings(rings: Float32Array[], x: number, z: number): boolean {
  let inside = false;
  for (const r of rings) {
    const n = r.length >> 1;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = r[2 * i], zi = r[2 * i + 1], xj = r[2 * j], zj = r[2 * j + 1];
      if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Distance from (x,z) to segment (ax,az)-(bx,bz). */
export function segDist(x: number, z: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 0 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = ax + dx * t - x, ez = az + dz * t - z;
  return Math.sqrt(ex * ex + ez * ez);
}

/** Split a convex polygon by the line nx·x + nz·z = c into the parts with value > c (`pos`) and ≤ c (`neg`). */
export function splitConvex(src: number[], nx: number, nz: number, c: number, pos: number[], neg: number[]): void {
  pos.length = 0;
  neg.length = 0;
  const n = src.length >> 1;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = src[2 * i], az = src[2 * i + 1], bx = src[2 * j], bz = src[2 * j + 1];
    const va = ax * nx + az * nz - c, vb = bx * nx + bz * nz - c;
    if (va > 0) pos.push(ax, az);
    else neg.push(ax, az);
    if (va > 0 !== vb > 0) {
      const t = va / (va - vb);
      const x = ax + (bx - ax) * t, z = az + (bz - az) * t;
      pos.push(x, z);
      neg.push(x, z);
    }
  }
}
