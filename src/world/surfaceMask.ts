/**
 * What the ground is made of away from roads, rasterised per chunk from the
 * map's land-use / land-cover polygons. Without it everything off the road
 * would be "grass" — but in a town most unmapped ground is hardstanding
 * (squares, car parks, driveways, yards).
 */
import { Surface, type VectorChunk } from '../core/types';

const SIZE = 256;

/** land-use classes that are mostly paved / built-up */
const URBAN = new Set([
  'residential',
  'commercial',
  'industrial',
  'retail',
  'railway',
  'garages',
  'military',
  'school',
  'university',
  'college',
  'kindergarten',
  'hospital',
  'bus_station',
  'neighbourhood',
  'suburb',
  'quarter',
  'dam',
  'quarry',
]);
/** land-use classes that are green */
const GREEN = new Set(['cemetery', 'pitch', 'playground', 'stadium', 'track', 'theme_park', 'zoo', 'park', 'garden']);

// pixel values, far enough apart to survive anti-aliasing when rounded
const V_URBAN = 50;
const V_GREEN = 100;
const V_SAND = 150;
const V_ROCK = 200;
const V_ICE = 250;

const SURFACE_OF: Surface[] = [Surface.Grass, Surface.Asphalt, Surface.Grass, Surface.Sand, Surface.Rock, Surface.Snow];

export class SurfaceMask {
  private data: Uint8Array;
  private minX: number;
  private minZ: number;
  private inv: number;

  constructor(vc: VectorChunk) {
    const b = vc.bounds;
    this.minX = b.minX;
    this.minZ = b.minZ;
    this.inv = SIZE / (b.maxX - b.minX);
    this.data = new Uint8Array(SIZE * SIZE);

    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(SIZE, SIZE)
        : Object.assign(document.createElement('canvas'), { width: SIZE, height: SIZE });
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
      | OffscreenCanvasRenderingContext2D
      | CanvasRenderingContext2D
      | null;
    if (!ctx) return;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, SIZE, SIZE);
    const fill = (polygons: Float32Array[][], v: number) => {
      ctx.fillStyle = `rgb(${v},0,0)`;
      for (const rings of polygons) {
        ctx.beginPath();
        for (const r of rings) {
          for (let i = 0; i < r.length; i += 2) {
            const px = (r[i] - this.minX) * this.inv;
            const py = (r[i + 1] - this.minZ) * this.inv;
            if (i) ctx.lineTo(px, py);
            else ctx.moveTo(px, py);
          }
          ctx.closePath();
        }
        ctx.fill('evenodd');
      }
    };
    // built-up areas first, then everything green / natural on top of them
    for (const a of vc.landuse) if (URBAN.has(a.cls)) fill(a.polygons, V_URBAN);
    for (const a of vc.landuse) if (GREEN.has(a.cls)) fill(a.polygons, V_GREEN);
    for (const a of vc.landcover) {
      const v =
        a.cls === 'sand' ? V_SAND : a.cls === 'rock' ? V_ROCK : a.cls === 'ice' ? V_ICE : V_GREEN; // grass, wood, farmland, wetland
      fill(a.polygons, v);
    }
    const img = ctx.getImageData(0, 0, SIZE, SIZE).data;
    for (let i = 0; i < SIZE * SIZE; i++) this.data[i] = Math.round(img[i * 4] / 50);
  }

  /** True where the land use marks a built-up area (residential, commercial, industrial, …). */
  builtUp(x: number, z: number): boolean {
    let i = Math.floor((x - this.minX) * this.inv);
    let j = Math.floor((z - this.minZ) * this.inv);
    if (i < 0) i = 0;
    else if (i >= SIZE) i = SIZE - 1;
    if (j < 0) j = 0;
    else if (j >= SIZE) j = SIZE - 1;
    return this.data[j * SIZE + i] === 1;
  }

  /** Surface type of the ground at a world position inside this chunk. */
  at(x: number, z: number): Surface {
    let i = Math.floor((x - this.minX) * this.inv);
    let j = Math.floor((z - this.minZ) * this.inv);
    if (i < 0) i = 0;
    else if (i >= SIZE) i = SIZE - 1;
    if (j < 0) j = 0;
    else if (j >= SIZE) j = SIZE - 1;
    return SURFACE_OF[this.data[j * SIZE + i]] ?? Surface.Grass;
  }
}
