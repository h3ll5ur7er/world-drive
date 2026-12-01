/**
 * Synthetic worlds for the flight tests and the dev harness: flat runway at any elevation,
 * rough grass, a hill, a lake, and "not loaded" far away.
 */
import type { GroundHit, GroundSampler } from '../core/types';
import { Surface } from '../core/types';

export interface SyntheticWorldOpts {
  /** field elevation, m */
  elevation?: number;
  /** runway along the Z axis (heading 0 / 180), centred on x = 0, from z = +runwayHalf to −runwayHalf */
  runwayHalfLength?: number;
  runwayHalfWidth?: number;
  /** a lake (Surface.Water) covering this x range */
  lakeX?: [number, number];
  /** a hill: centre x, z, radius, height */
  hill?: [number, number, number, number];
  /** bumpy grass amplitude, m */
  rough?: number;
  /** the world is only loaded within this distance of the origin */
  loadedRadius?: number;
}

export function syntheticWorld(o: SyntheticWorldOpts = {}): GroundSampler & { height(x: number, z: number): number } {
  const elev = o.elevation ?? 0;
  const rl = o.runwayHalfLength ?? 1500;
  const rw = o.runwayHalfWidth ?? 22;
  const rough = o.rough ?? 0;
  const loaded = o.loadedRadius ?? 1e9;
  const height = (x: number, z: number): number => {
    let h = elev;
    const onRwy = Math.abs(x) < rw && Math.abs(z) < rl;
    if (!onRwy && rough > 0) h += rough * (Math.sin(x * 0.9) * Math.sin(z * 0.7) + 0.5 * Math.sin(x * 2.3 + z * 1.7));
    if (o.hill) {
      const [cx, cz, r, hh] = o.hill;
      const d = Math.hypot(x - cx, z - cz) / r;
      if (d < 1) h += hh * 0.5 * (1 + Math.cos(Math.PI * d));
    }
    return h;
  };
  const surf = (x: number, z: number): Surface => {
    if (o.lakeX && x > o.lakeX[0] && x < o.lakeX[1]) return Surface.Water;
    return Math.abs(x) < rw && Math.abs(z) < rl ? Surface.Asphalt : Surface.Grass;
  };
  return {
    height,
    sample(x: number, z: number, out: GroundHit): boolean {
      if (x * x + z * z > loaded * loaded) {
        out.height = 0;
        out.nx = 0;
        out.ny = 1;
        out.nz = 0;
        out.surface = Surface.Grass;
        out.onRoad = false;
        return false;
      }
      const s = surf(x, z);
      const e = 0.25;
      let h = height(x, z);
      let dx = (height(x + e, z) - height(x - e, z)) / (2 * e);
      let dz = (height(x, z + e) - height(x, z - e)) / (2 * e);
      if (s === Surface.Water) {
        h = elev;
        dx = dz = 0;
      }
      const l = Math.hypot(dx, 1, dz);
      out.height = h;
      out.nx = -dx / l;
      out.ny = 1 / l;
      out.nz = -dz / l;
      out.surface = s;
      out.onRoad = s === Surface.Asphalt;
      return true;
    },
    heightAt(x: number, z: number): number {
      return height(x, z);
    },
  };
}
