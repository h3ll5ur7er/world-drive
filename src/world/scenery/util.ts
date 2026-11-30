/**
 * Small shared helpers for the scenery module: deterministic hashing, time
 * slicing, growable typed buffers and a scanline polygon rasteriser that
 * works on world-aligned grids (so adjacent chunks produce identical cells
 * at their shared border).
 */

// ───────────────────────────── hashing ─────────────────────────────

/** 32-bit integer hash (lowbias32). */
export function hashU32(x: number): number {
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x;
}

/** Deterministic value in [0,1) from two integers + a salt. */
export function hash2(i: number, j: number, salt = 0): number {
  const h = hashU32((Math.imul(i | 0, 0x27d4eb2d) ^ hashU32((j | 0) + Math.imul(salt, 0x165667b1))) >>> 0);
  return h / 4294967296;
}

/** Deterministic value in [0,1) from a world position (quantised to 10 cm). */
export function hashPos(x: number, z: number, salt = 0): number {
  return hash2(Math.round(x * 10), Math.round(z * 10), salt);
}

/** Smooth 2D value noise in [0,1] (bilinear-smoothstep of lattice hashes). */
export function valueNoise(x: number, z: number, scale: number, salt = 0): number {
  const fx = x / scale;
  const fz = z / scale;
  const i = Math.floor(fx);
  const j = Math.floor(fz);
  let u = fx - i;
  let v = fz - j;
  u = u * u * (3 - 2 * u);
  v = v * v * (3 - 2 * v);
  const a = hash2(i, j, salt);
  const b = hash2(i + 1, j, salt);
  const c = hash2(i, j + 1, salt);
  const d = hash2(i + 1, j + 1, salt);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

// ───────────────────────────── time slicing ─────────────────────────────

const yieldChannel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
const yieldQueue: (() => void)[] = [];
if (yieldChannel) {
  yieldChannel.port1.onmessage = () => {
    const r = yieldQueue.shift();
    if (r) r();
  };
}

/** Yield to the event loop (macrotask, no 4 ms setTimeout clamping). */
export function yieldNow(): Promise<void> {
  return new Promise((resolve) => {
    if (yieldChannel) {
      yieldQueue.push(resolve);
      yieldChannel.port2.postMessage(0);
    } else setTimeout(resolve, 0);
  });
}

/** Cooperative time slicer: `if (s.due()) await s.yield();` inside long loops. */
export class Slicer {
  private start = performance.now();
  /** accumulated busy time (ms), excluding time spent yielded */
  busy = 0;
  slices = 1;
  maxSlice = 0;
  /** label of the step that ended the longest slice */
  maxLabel = '';
  constructor(readonly budgetMs = 12) {}
  due(): boolean {
    return performance.now() - this.start > this.budgetMs;
  }
  async yield(label = ''): Promise<void> {
    const t = performance.now() - this.start;
    this.busy += t;
    if (t > this.maxSlice) {
      this.maxSlice = t;
      this.maxLabel = label;
    }
    await yieldNow();
    this.slices++;
    this.start = performance.now();
  }
  /** call once at the end to account the last slice */
  finish(label = 'finish'): void {
    const t = performance.now() - this.start;
    this.busy += t;
    if (t > this.maxSlice) {
      this.maxSlice = t;
      this.maxLabel = label;
    }
    this.start = performance.now();
  }
}

// ───────────────────────────── growable buffers ─────────────────────────────

export class FloatBuf {
  data: Float32Array;
  length = 0;
  constructor(cap = 1024) {
    this.data = new Float32Array(cap);
  }
  private grow(n: number) {
    let cap = this.data.length;
    while (cap < this.length + n) cap *= 2;
    const d = new Float32Array(cap);
    d.set(this.data.subarray(0, this.length));
    this.data = d;
  }
  push2(a: number, b: number) {
    if (this.length + 2 > this.data.length) this.grow(2);
    this.data[this.length++] = a;
    this.data[this.length++] = b;
  }
  push3(a: number, b: number, c: number) {
    if (this.length + 3 > this.data.length) this.grow(3);
    const d = this.data;
    d[this.length++] = a;
    d[this.length++] = b;
    d[this.length++] = c;
  }
  push4(a: number, b: number, c: number, e: number) {
    if (this.length + 4 > this.data.length) this.grow(4);
    const d = this.data;
    d[this.length++] = a;
    d[this.length++] = b;
    d[this.length++] = c;
    d[this.length++] = e;
  }
  /** trimmed copy */
  array(): Float32Array {
    return this.data.slice(0, this.length);
  }
}

export class IndexBuf {
  data: Uint32Array;
  length = 0;
  constructor(cap = 1024) {
    this.data = new Uint32Array(cap);
  }
  push3(a: number, b: number, c: number) {
    if (this.length + 3 > this.data.length) {
      const d = new Uint32Array(this.data.length * 2);
      d.set(this.data);
      this.data = d;
    }
    const d = this.data;
    d[this.length++] = a;
    d[this.length++] = b;
    d[this.length++] = c;
  }
  array(): Uint32Array {
    return this.data.slice(0, this.length);
  }
}

// ───────────────────────────── polygons ─────────────────────────────

/** Signed area of a flat [x,z,...] ring (shoelace; >0 = counter-clockwise in the x/z math frame). */
export function ringArea(r: ArrayLike<number>): number {
  let a = 0;
  const n = r.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) a += r[j] * r[i + 1] - r[i] * r[j + 1];
  return a / 2;
}

export function pointInRing(r: ArrayLike<number>, x: number, z: number): boolean {
  let inside = false;
  const n = r.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = r[i];
    const zi = r[i + 1];
    const xj = r[j];
    const zj = r[j + 1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * A world-aligned raster grid: cell (i,j) covers
 * [x0 + i*cell, x0 + (i+1)*cell) × [z0 + j*cell, z0 + (j+1)*cell), with
 * x0 / z0 multiples of `cell`. Cell centres therefore sit at the same world
 * positions in every chunk.
 */
export class GridSpec {
  readonly x0: number;
  readonly z0: number;
  readonly nx: number;
  readonly nz: number;
  constructor(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    readonly cell: number,
  ) {
    this.x0 = Math.floor(minX / cell) * cell;
    this.z0 = Math.floor(minZ / cell) * cell;
    this.nx = Math.ceil((maxX - this.x0) / cell);
    this.nz = Math.ceil((maxZ - this.z0) / cell);
  }
  /** cell index containing (x,z), or -1 if outside */
  index(x: number, z: number): number {
    const i = Math.floor((x - this.x0) / this.cell);
    const j = Math.floor((z - this.z0) / this.cell);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return -1;
    return j * this.nx + i;
  }
}

/**
 * Even-odd scanline fill of one polygon (outer + holes) into `mask` (cells
 * whose centre is inside get `value`). Rows outside the grid are skipped.
 */
export function rasterizePolygon(grid: GridSpec, mask: Uint8Array, rings: Float32Array[], value = 1): void {
  let minZ = Infinity;
  let maxZ = -Infinity;
  let edgeCount = 0;
  for (const r of rings) {
    for (let i = 1; i < r.length; i += 2) {
      if (r[i] < minZ) minZ = r[i];
      if (r[i] > maxZ) maxZ = r[i];
    }
    edgeCount += r.length >> 1;
  }
  const { x0, z0, cell, nx, nz } = grid;
  const j0 = Math.max(0, Math.floor((minZ - z0) / cell - 0.5));
  const j1 = Math.min(nz - 1, Math.ceil((maxZ - z0) / cell - 0.5));
  if (j1 < j0) return;
  // edge table: [zLow, zHigh, xAtLow, dxdz]; bucket edges by start row
  const ez0 = new Float64Array(edgeCount);
  const ez1 = new Float64Array(edgeCount);
  const ex = new Float64Array(edgeCount);
  const ek = new Float64Array(edgeCount);
  let ne = 0;
  for (const r of rings) {
    const n = r.length;
    for (let i = 0, k = n - 2; i < n; k = i, i += 2) {
      let ax = r[k];
      let az = r[k + 1];
      let bx = r[i];
      let bz = r[i + 1];
      if (az === bz) continue;
      if (az > bz) {
        const tx = ax;
        ax = bx;
        bx = tx;
        const tz = az;
        az = bz;
        bz = tz;
      }
      ez0[ne] = az;
      ez1[ne] = bz;
      ex[ne] = ax;
      ek[ne] = (bx - ax) / (bz - az);
      ne++;
    }
  }
  // sort edge ids by zLow for an active-edge sweep
  const order = new Int32Array(ne);
  for (let i = 0; i < ne; i++) order[i] = i;
  order.sort((a, b) => ez0[a] - ez0[b]);
  const active: number[] = [];
  const xs: number[] = [];
  let next = 0;
  for (let j = j0; j <= j1; j++) {
    const zc = z0 + (j + 0.5) * cell;
    while (next < ne && ez0[order[next]] <= zc) active.push(order[next++]);
    xs.length = 0;
    for (let a = active.length - 1; a >= 0; a--) {
      const e = active[a];
      if (ez1[e] <= zc) {
        active[a] = active[active.length - 1];
        active.pop();
        continue;
      }
      xs.push(ex[e] + (zc - ez0[e]) * ek[e]);
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const row = j * nx;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      // cells whose centre x0+(i+0.5)*cell lies in [xa, xb)
      const ia = Math.max(0, Math.ceil((xs[k] - x0) / cell - 0.5));
      const ib = Math.min(nx - 1, Math.ceil((xs[k + 1] - x0) / cell - 0.5) - 1);
      for (let i = ia; i <= ib; i++) mask[row + i] = value;
    }
  }
}

/**
 * Rasterise a polyline of half-width `hw` (metres) into the mask: marks every
 * cell whose centre is within hw of a segment.
 */
export function rasterizePolyline(grid: GridSpec, mask: Uint8Array, pts: Float32Array, hw: number, value = 1): void {
  const { x0, z0, cell, nx, nz } = grid;
  const hw2 = hw * hw;
  for (let s = 0; s + 3 < pts.length; s += 2) {
    const ax = pts[s];
    const az = pts[s + 1];
    const bx = pts[s + 2];
    const bz = pts[s + 3];
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz || 1e-9;
    const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - hw - x0) / cell));
    const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx) + hw - x0) / cell));
    const j0 = Math.max(0, Math.floor((Math.min(az, bz) - hw - z0) / cell));
    const j1 = Math.min(nz - 1, Math.floor((Math.max(az, bz) + hw - z0) / cell));
    for (let j = j0; j <= j1; j++) {
      const pz = z0 + (j + 0.5) * cell;
      for (let i = i0; i <= i1; i++) {
        const px = x0 + (i + 0.5) * cell;
        let t = ((px - ax) * dx + (pz - az) * dz) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const qx = ax + dx * t - px;
        const qz = az + dz * t - pz;
        if (qx * qx + qz * qz <= hw2) mask[j * nx + i] = value;
      }
    }
  }
}

/**
 * Chamfer (3-4) distance transform: distance in metres from each cell to the
 * nearest cell where `isSource` is true, capped at `cap`.
 */
export function distanceField(grid: GridSpec, isSource: ((k: number) => boolean) | { mask: Uint8Array; value: number }, cap: number): Float32Array {
  const { nx, nz, cell } = grid;
  const n = nx * nz;
  const d = new Float32Array(n);
  if (typeof isSource === 'function') for (let k = 0; k < n; k++) d[k] = isSource(k) ? 0 : cap;
  else {
    const { mask, value } = isSource;
    for (let k = 0; k < n; k++) d[k] = mask[k] === value ? 0 : cap;
  }
  const a = cell;
  const b = cell * Math.SQRT2;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      let v = d[k];
      if (v === 0) continue;
      if (i > 0 && d[k - 1] + a < v) v = d[k - 1] + a;
      if (j > 0) {
        const u = k - nx;
        if (d[u] + a < v) v = d[u] + a;
        if (i > 0 && d[u - 1] + b < v) v = d[u - 1] + b;
        if (i < nx - 1 && d[u + 1] + b < v) v = d[u + 1] + b;
      }
      d[k] = v;
    }
  }
  for (let j = nz - 1; j >= 0; j--) {
    for (let i = nx - 1; i >= 0; i--) {
      const k = j * nx + i;
      let v = d[k];
      if (v === 0) continue;
      if (i < nx - 1 && d[k + 1] + a < v) v = d[k + 1] + a;
      if (j < nz - 1) {
        const u = k + nx;
        if (d[u] + a < v) v = d[u] + a;
        if (i > 0 && d[u - 1] + b < v) v = d[u - 1] + b;
        if (i < nx - 1 && d[u + 1] + b < v) v = d[u + 1] + b;
      }
      d[k] = v > cap ? cap : v;
    }
  }
  return d;
}

/** Sutherland–Hodgman clip of a flat ring by the half-plane a*x + b*z + c >= 0. */
export function clipRingHalfPlane(r: ArrayLike<number>, a: number, b: number, c: number): number[] {
  const out: number[] = [];
  const n = r.length;
  if (n < 6) return out;
  let px = r[n - 2];
  let pz = r[n - 1];
  let pd = a * px + b * pz + c;
  for (let i = 0; i < n; i += 2) {
    const x = r[i];
    const z = r[i + 1];
    const d = a * x + b * z + c;
    if (d >= 0) {
      if (pd < 0) {
        const t = pd / (pd - d);
        out.push(px + (x - px) * t, pz + (z - pz) * t);
      }
      out.push(x, z);
    } else if (pd >= 0) {
      const t = pd / (pd - d);
      out.push(px + (x - px) * t, pz + (z - pz) * t);
    }
    px = x;
    pz = z;
    pd = d;
  }
  return out;
}

/** Clip a ring to an axis-aligned rectangle. */
export function clipRingRect(r: ArrayLike<number>, minX: number, minZ: number, maxX: number, maxZ: number): number[] {
  let p: ArrayLike<number> = r;
  p = clipRingHalfPlane(p, 1, 0, -minX);
  p = clipRingHalfPlane(p, -1, 0, maxX);
  p = clipRingHalfPlane(p, 0, 1, -minZ);
  p = clipRingHalfPlane(p, 0, -1, maxZ);
  return p as number[];
}
