/** Uniform grid spatial index in CSR layout. */
export class Grid {
  readonly minX: number;
  readonly minZ: number;
  readonly cell: number;
  readonly nx: number;
  readonly nz: number;
  start!: Int32Array;
  items!: Int32Array;

  constructor(minX: number, minZ: number, maxX: number, maxZ: number, cell: number) {
    this.minX = minX;
    this.minZ = minZ;
    this.cell = cell;
    this.nx = Math.max(1, Math.ceil((maxX - minX) / cell));
    this.nz = Math.max(1, Math.ceil((maxZ - minZ) / cell));
  }

  /** CSR build from per-item boxes [x0,z0,x1,z1] (flat). Items with NaN boxes are skipped. */
  build(boxes: Float64Array, n: number): void {
    const { nx, nz, cell, minX, minZ } = this;
    const inv = 1 / cell;
    const counts = new Int32Array(nx * nz + 1);
    const rr = new Int32Array(n * 4);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const bx0 = boxes[o];
      if (bx0 !== bx0) { rr[o] = 1; rr[o + 2] = 0; continue; }
      const cx0 = Math.max(0, Math.floor((bx0 - minX) * inv));
      const cz0 = Math.max(0, Math.floor((boxes[o + 1] - minZ) * inv));
      const cx1 = Math.min(nx - 1, Math.floor((boxes[o + 2] - minX) * inv));
      const cz1 = Math.min(nz - 1, Math.floor((boxes[o + 3] - minZ) * inv));
      rr[o] = cx0; rr[o + 1] = cz0; rr[o + 2] = cx1; rr[o + 3] = cz1;
      for (let cz = cz0; cz <= cz1; cz++)
        for (let cx = cx0; cx <= cx1; cx++) {
          counts[cz * nx + cx + 1]++;
          total++;
        }
    }
    for (let c = 1; c <= nx * nz; c++) counts[c] += counts[c - 1];
    this.start = counts;
    const fill = counts.slice(0, nx * nz);
    const items = (this.items = new Int32Array(total));
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      for (let cz = rr[o + 1]; cz <= rr[o + 3]; cz++)
        for (let cx = rr[o]; cx <= rr[o + 2]; cx++) items[fill[cz * nx + cx]++] = i;
    }
  }

  /** cell index of a point, -1 if outside */
  cellOf(x: number, z: number): number {
    const cx = Math.floor((x - this.minX) / this.cell);
    const cz = Math.floor((z - this.minZ) / this.cell);
    if (cx < 0 || cz < 0 || cx >= this.nx || cz >= this.nz) return -1;
    return cz * this.nx + cx;
  }

  /** Visit every item in the cells overlapping a box (items may repeat across cells). */
  forBox(x0: number, z0: number, x1: number, z1: number, fn: (item: number) => void): void {
    const inv = 1 / this.cell;
    const cx0 = Math.max(0, Math.floor((x0 - this.minX) * inv)), cz0 = Math.max(0, Math.floor((z0 - this.minZ) * inv));
    const cx1 = Math.min(this.nx - 1, Math.floor((x1 - this.minX) * inv)), cz1 = Math.min(this.nz - 1, Math.floor((z1 - this.minZ) * inv));
    for (let cz = cz0; cz <= cz1; cz++)
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = cz * this.nx + cx;
        for (let q = this.start[c]; q < this.start[c + 1]; q++) fn(this.items[q]);
      }
  }
}
