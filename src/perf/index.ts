/**
 * Performance governor: picks sensible defaults for the device, keeps the
 * frame rate up by scaling the render resolution, and measures where the
 * frame time goes.
 */
import type * as THREE from 'three';
import type { Quality, Settings } from '../core/types';

/** What the stats overlay / diagnostics show. */
export interface PerfStats {
  fps: number;
  /** ms per frame (smoothed) and the worst frame of the last second */
  frameMs: number;
  worstMs: number;
  /** current render scale (device pixels per CSS pixel actually rendered) */
  pixelRatio: number;
  drawCalls: number;
  triangles: number;
  /** smoothed CPU ms per named section (see section()) */
  sections: Record<string, number>;
}

export class PerfGovernor {
  readonly stats: PerfStats = { fps: 60, frameMs: 16.7, worstMs: 16.7, pixelRatio: 1, drawCalls: 0, triangles: 0, sections: {} };

  constructor(_renderer: THREE.WebGLRenderer) {}

  /** Defaults for a first-time player on this device (phone → lower quality, fewer extras). */
  static deviceDefaults(): Partial<Settings> {
    return {};
  }
  /** Upper bound of the render scale for a quality level on this device. */
  setQuality(_q: Quality): void {}
  /** Call at the start / end of every rendered frame. `endFrame` may change the renderer's pixel ratio. */
  beginFrame(): void {}
  endFrame(): void {}
  /** Time a named section of the frame: const end = perf.section('traffic'); …; end(); */
  section(_name: string): () => void {
    return NOOP;
  }
  /** Show / hide the on-screen stats overlay. */
  setOverlay(_on: boolean): void {}
  dispose(): void {}
}

const NOOP = () => {};
