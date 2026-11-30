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
    const counts = new Int32Array(nx * nz + 1);
    const range = (i: number, out: Int32Array) => {
      out[0] = Math.max(0, Math.floor((boxes[i * 4] - minX) / cell));
      out[1] = Math.max(0, Math.floor((boxes[i * 4 + 1] - minZ) / cell));
      out[2] = Math.min(nx - 1, Math.floor((boxes[i * 4 + 2] - minX) / cell));
      out[3] = Math.min(nz - 1, Math.floor((boxes[i * 4 + 3] - minZ) / cell));
    };
    const r = new Int32Array(4);
    let total = 0;
    for (let i = 0; i < n; i++) {
      if (boxes[i * 4] !== boxes[i * 4]) continue;
      range(i, r);
      for (let cz = r[1]; cz <= r[3]; cz++)
        for (let cx = r[0]; cx <= r[2]; cx++) {
          counts[cz * nx + cx + 1]++;
          total++;
        }
    }
    for (let c = 1; c <= nx * nz; c++) counts[c] += counts[c - 1];
    const start = (this.start = counts);
    const fill = start.slice(0, nx * nz);
    const items = (this.items = new Int32Array(total));
    for (let i = 0; i < n; i++) {
      if (boxes[i * 4] !== boxes[i * 4]) continue;
      range(i, r);
      for (let cz = r[1]; cz <= r[3]; cz++)
        for (let cx = r[0]; cx <= r[2]; cx++) items[fill[cz * nx + cx]++] = i;
    }
  }

  /** cell index of a point, -1 if outside */
  cellOf(x: number, z: number): number {
    const cx = Math.floor((x - this.minX) / this.cell);
    const cz = Math.floor((z - this.minZ) / this.cell);
    if (cx < 0 || cz < 0 || cx >= this.nx || cz >= this.nz) return -1;
    return cz * this.nx + cx;
  }
}
