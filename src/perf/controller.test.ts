import { describe, expect, it } from 'vitest';
import { RefreshEstimator, ResolutionController } from './controller';

const VSYNC = 1000 / 60;

/** frame time model: CPU part + GPU part ∝ pixels (scale²), optionally quantised to vsync */
function model(cpuMs: number, gpuAtScale1: number, vsync = true) {
  return (scale: number) => {
    const t = Math.max(cpuMs, gpuAtScale1 * scale * scale);
    return vsync ? Math.max(1, Math.ceil(t / VSYNC - 1e-9)) * VSYNC : t;
  };
}

interface RunResult {
  trace: { t: number; scale: number }[];
  changeTimes: number[];
}

/** drive the controller for `seconds` with frame times from `frameMs(scale, t)` */
function run(c: ResolutionController, seconds: number, frameMs: (scale: number, t: number) => number, t0 = 0): RunResult {
  let t = t0;
  const trace: { t: number; scale: number }[] = [];
  const changeTimes: number[] = [];
  while (t < t0 + seconds * 1000) {
    const dt = frameMs(c.scale, t);
    t += dt;
    if (c.sample(dt, t)) changeTimes.push(t);
    trace.push({ t, scale: c.scale });
  }
  return { trace, changeTimes };
}

describe('ResolutionController', () => {
  it('steady slow device: falls to a stable scale without oscillating', () => {
    // 1.5 → 40 ms of GPU work per frame; ~0.9 fits in one vsync interval
    const gpu1 = 40 / 2.25;
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5 });
    const r = run(c, 120, model(6, gpu1));
    expect(c.scale).toBeLessThan(1.0);
    expect(c.scale).toBeGreaterThan(0.6);
    // after settling, only rare back-off probes (each = one up + one revert): ≤ 2 probes in the last 60 s
    const late = r.changeTimes.filter((t) => t > 60000);
    expect(late.length).toBeLessThanOrEqual(4);
    const lateScales = r.trace.filter((p) => p.t > 60000).map((p) => p.scale);
    expect(Math.max(...lateScales) / Math.min(...lateScales)).toBeLessThan(1.12);
    // reached the target most of the time
    const atTarget = r.trace.filter((p) => p.t > 60000 && model(6, gpu1)(p.scale) <= VSYNC + 0.01).length;
    expect(atTarget / lateScales.length).toBeGreaterThan(0.9);
  });

  it('steady slow device without vsync quantisation also settles', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5 });
    const r = run(c, 120, model(5, 30 / 2.25, false));
    expect(c.scale).toBeLessThan(1.25);
    expect(r.changeTimes.filter((t) => t > 60000).length).toBeLessThanOrEqual(3);
  });

  it('hopelessly slow device ends at the floor', () => {
    const c = new ResolutionController({ minScale: 0.84, maxScale: 1.5 });
    run(c, 30, model(5, 250 / 2.25, false)); // 4 fps, pixel bound
    expect(c.scale).toBeCloseTo(0.84, 5);
  });

  it('fast device: rises to the cap', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5, scale: 0.5 });
    run(c, 60, model(4, 8 / 2.25));
    expect(c.scale).toBeCloseTo(1.5, 5);
  });

  it('single 400 ms hitch: no reaction', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5 });
    const base = model(4, 12 / 2.25);
    const r = run(c, 30, (s, t) => (t > 10000 && t < 10000 + VSYNC ? 400 : base(s)));
    expect(r.changeTimes).toEqual([]);
    expect(c.scale).toBe(1.5);
  });

  it('a hitch every 2 s (chunk builds) does not drag the scale down', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5 });
    const base = model(4, 12 / 2.25);
    let next = 2000;
    const r = run(c, 30, (s, t) => {
      if (t >= next) {
        next += 2000;
        return 150;
      }
      return base(s);
    });
    expect(r.changeTimes).toEqual([]);
  });

  it('alternating frame times inside the hysteresis band: no change either way', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5, scale: 1.0 });
    let k = 0;
    const r = run(c, 60, () => (k++ & 1 ? 14 : 24)); // mean 19 ms: between 1.1× and 1.25× target
    expect(r.changeTimes).toEqual([]);
  });

  it('alternating heavy / light scenes: bounded number of changes, no pumping', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5 });
    // 3 s of a heavy view (forest), 3 s of a light one
    const heavy = model(6, 30 / 2.25);
    const light = model(6, 10 / 2.25);
    const r = run(c, 120, (s, t) => (Math.floor(t / 3000) & 1 ? light(s) : heavy(s)));
    // never more than ~2 changes per second, and on average far fewer
    for (let i = 2; i < r.changeTimes.length; i++) expect(r.changeTimes[i] - r.changeTimes[i - 2]).toBeGreaterThanOrEqual(1000);
    expect(r.changeTimes.length).toBeLessThan(120);
  });

  it('respects the quality cap and clamps when it is lowered', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.0, scale: 0.5 });
    const r = run(c, 40, model(3, 4));
    expect(Math.max(...r.trace.map((p) => p.scale))).toBeLessThanOrEqual(1.0);
    expect(c.scale).toBeCloseTo(1.0, 5);
    expect(c.setLimits(0.5, 0.75)).toBe(true);
    expect(c.scale).toBe(0.75);
    run(c, 20, model(3, 4), 40000);
    expect(c.scale).toBeLessThanOrEqual(0.75);
  });

  it('CPU-bound frame: gives the resolution back instead of blurring for nothing', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5 });
    const r = run(c, 40, () => 30); // 33 fps whatever the scale
    expect(r.changeTimes.length).toBeGreaterThan(0);
    expect(c.scale).toBeCloseTo(1.5, 5);
    expect(c.resolutionIneffective).toBe(true);
  });

  it('disabled: never changes', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5 });
    c.enabled = false;
    const r = run(c, 20, model(5, 100));
    expect(r.changeTimes).toEqual([]);
  });

  it('first seconds are ignored (warm-up)', () => {
    const c = new ResolutionController({ minScale: 0.5, maxScale: 1.5 });
    const r = run(c, 3, () => 100);
    expect(r.changeTimes).toEqual([]);
  });
});

describe('RefreshEstimator', () => {
  it('detects 120 Hz from mixed intervals and stays at 60 when only 60 Hz multiples appear', () => {
    const e = new RefreshEstimator();
    for (let i = 0; i < 200; i++) e.sample(i % 3 ? 1000 / 120 : 1000 / 60);
    expect(e.hz).toBe(120);
    const f = new RefreshEstimator();
    for (let i = 0; i < 200; i++) f.sample(i % 2 ? 1000 / 60 : 1000 / 30);
    expect(f.hz).toBe(60);
  });
});
