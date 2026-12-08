import { describe, expect, it } from 'vitest';
import type { BuildingFeature, VectorChunk } from '../core/types';
import { builtUpRaster } from './builtUp';

const bounds = { minX: 1000, minZ: -2000, maxX: 1640, maxZ: -1360 }; // 640 m: 16 cells of 40 m
const rect = (id: number, x0: number, z0: number, x1: number, z1: number, height: number): BuildingFeature => ({
  id, height, minHeight: 0, colour: '', inCore: true,
  rings: [Float32Array.from([bounds.minX + x0, bounds.minZ + z0, bounds.minX + x1, bounds.minZ + z0, bounds.minX + x1, bounds.minZ + z1, bounds.minX + x0, bounds.minZ + z1])],
});
const chunk = (buildings: BuildingFeature[]): VectorChunk =>
  ({ z: 14, tx: 0, ty: 0, bounds, roads: [], buildings, landcover: [], landuse: [], water: [], waterways: [], places: [] });

describe('builtUpRaster', () => {
  const ras = builtUpRaster(
    chunk([
      rect(0, 80, 120, 240, 280, 120), // a tower block over cells 2…5 × 3…6
      rect(1, 400, 400, 560, 560, 9), // low houses
      rect(2, 400, 40, 560, 200, 0), // no height in the map
      rect(3, 0, 480, 80, 560, 21), // mid-rise: counts half
      rect(4, 240, 280, 260, 300, 60), // a slim tower: half of one cell
    ]),
    16,
  );
  const at = (i: number, j: number): number => ras[j * 16 + i];

  it('marks the cells under towers, and only those', () => {
    for (let j = 3; j <= 6; j++) for (let i = 2; i <= 5; i++) expect(at(i, j)).toBe(1);
    expect(at(1, 3)).toBe(0);
    expect(at(2, 2)).toBe(0);
    expect(at(6, 7)).toBeCloseTo(0.25, 5); // the slim tower: a quarter of its cell
  });

  it('does not count low or unknown buildings, and a mid-rise only in part', () => {
    expect(at(11, 11)).toBe(0);
    expect(at(11, 2)).toBe(0);
    expect(at(0, 12)).toBeCloseTo(0.5, 5);
    expect(at(1, 13)).toBeCloseTo(0.5, 5);
  });
});
