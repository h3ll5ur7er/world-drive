/**
 * Distance LOD for the road meshes of one chunk, without extra draw calls.
 *
 * Every road mesh keeps ONE vertex buffer. Its triangles are tagged at build time as LOD0-only,
 * LOD1-only or shared, and bucketed into a grid of cells over the chunk (all triangles of a piece
 * that differs between the LODs go to the same cell, so a cell switch never leaves a hole or a
 * double surface). The master index is laid out per cell as [LOD0-only | shared | LOD1-only], so
 * a near cell contributes the contiguous range LOD0-only + shared and a far cell shared + LOD1-only.
 * When the set of near cells changes, each mesh rewrites its (fixed-size) index buffer from the
 * master and sets its draw range; the GPU sees one draw per mesh as before.
 *
 * The near set follows the camera automatically (onBeforeRender of every mesh, i.e. only for
 * meshes that are drawn), with hysteresis: a cell becomes near when its closest point is within
 * R_IN of the camera and far again beyond R_OUT.
 */
import * as THREE from 'three';

/** triangle modes */
export const LOD0_ONLY = 0;
export const LOD1_ONLY = 1;
export const LOD_BOTH = 2;

export interface LodBuckets {
  /** master index, per cell [LOD0-only | shared | LOD1-only] */
  master: Uint16Array | Uint32Array;
  /** per cell c: off[3c] LOD0-only start, off[3c+1] shared start, off[3c+2] LOD1-only start; off[3c+3] = end */
  off: Uint32Array;
}

export interface LodRadii {
  /** a cell whose nearest point is closer than this becomes near (full detail) */
  rIn: number;
  /** … and far again beyond this */
  rOut: number;
}

export class RoadLod {
  /** per cell: 1 = near (LOD0) */
  readonly near: Uint8Array;
  version = 0;
  private lastX = NaN;
  private lastZ = NaN;
  /** forced level for all cells (null = by distance) */
  private forced: 0 | 1 | null = null;
  private readonly tmp = new THREE.Vector3();

  constructor(
    /** world-space origin (min corner) of the cell grid */
    readonly x0: number,
    readonly z0: number,
    readonly cellSize: number,
    readonly n: number,
    readonly radii: LodRadii,
  ) {
    this.near = new Uint8Array(n * n);
  }

  cellOf(x: number, z: number): number {
    const n = this.n;
    let i = Math.floor((x - this.x0) / this.cellSize);
    let j = Math.floor((z - this.z0) / this.cellSize);
    i = i < 0 ? 0 : i >= n ? n - 1 : i;
    j = j < 0 ? 0 : j >= n ? n - 1 : j;
    return j * n + i;
  }

  /** force all cells to one level (null: back to distance-based) */
  setForced(level: 0 | 1 | null): void {
    if (this.forced === level) return;
    this.forced = level;
    if (level !== null) {
      this.near.fill(level === 0 ? 1 : 0);
      this.version++;
    } else {
      this.lastX = NaN;
    }
  }

  get forcedLevel(): 0 | 1 | null {
    return this.forced;
  }

  /** update the near set for a camera at world (x, z); returns true if it changed */
  update(x: number, z: number): boolean {
    if (this.forced !== null) return false;
    if (Math.abs(x - this.lastX) < 4 && Math.abs(z - this.lastZ) < 4) return false;
    this.lastX = x;
    this.lastZ = z;
    const { n, cellSize: cs, x0, z0 } = this;
    const rIn2 = this.radii.rIn * this.radii.rIn, rOut2 = this.radii.rOut * this.radii.rOut;
    let changed = false;
    for (let j = 0; j < n; j++) {
      const cz0 = z0 + j * cs;
      const dz = z < cz0 ? cz0 - z : z > cz0 + cs ? z - cz0 - cs : 0;
      for (let i = 0; i < n; i++) {
        const cx0 = x0 + i * cs;
        const dx = x < cx0 ? cx0 - x : x > cx0 + cs ? x - cx0 - cs : 0;
        const d2 = dx * dx + dz * dz;
        const c = j * n + i;
        const was = this.near[c];
        const now = was ? (d2 <= rOut2 ? 1 : 0) : d2 < rIn2 ? 1 : 0;
        if (now !== was) { this.near[c] = now; changed = true; }
      }
    }
    if (changed) this.version++;
    return changed;
  }

  /** onBeforeRender hook for a mesh built with bucketed indices */
  attach(mesh: THREE.Mesh, buckets: LodBuckets): void {
    const g = mesh.geometry;
    const index = g.index!;
    index.setUsage(THREE.DynamicDrawUsage);
    let composed = -1;
    const compose = () => {
      composed = this.version;
      const dst = index.array as Uint16Array | Uint32Array;
      const { master, off } = buckets;
      const nc = this.n * this.n;
      let o = 0;
      for (let c = 0; c < nc; c++) {
        const a = this.near[c] ? off[3 * c] : off[3 * c + 1];
        const b = this.near[c] ? off[3 * c + 2] : off[3 * c + 3];
        if (b > a) { dst.set(master.subarray(a, b), o); o += b - a; }
      }
      g.setDrawRange(0, o);
      index.needsUpdate = true;
    };
    compose();
    const self = this;
    mesh.onBeforeRender = function (_r, _s, camera) {
      camera.getWorldPosition(self.tmp);
      self.update(self.tmp.x, self.tmp.z);
      if (composed !== self.version) compose();
    };
    // explicit refresh (harness / tests: after setForced without rendering)
    mesh.userData.lodCompose = () => { if (composed !== self.version) compose(); };
  }
}
