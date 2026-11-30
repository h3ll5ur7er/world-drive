import { describe, expect, it } from 'vitest';
import { ENGINE_LAYER_RMS, makeEngineLayer, makeGravel, makeWhiteNoise } from './synth';
import { rms } from './dsp';

/** max |x[n]-x[n-1]| over the loop, and across the wrap point */
function deltas(x: Float32Array) {
  let md = 0;
  for (let i = 1; i < x.length; i++) md = Math.max(md, Math.abs(x[i] - x[i - 1]));
  return { inner: md, wrap: Math.abs(x[0] - x[x.length - 1]) };
}

describe('engine layers', () => {
  for (const onLoad of [true, false])
    for (const rpm of [1000, 5600])
      it(`seamless, finite, normalised (${rpm} rpm, ${onLoad ? 'load' : 'coast'})`, () => {
        const l = makeEngineLayer(44100, rpm, onLoad, 1);
        expect(l.data.every(Number.isFinite)).toBe(true);
        expect(rms(l.data)).toBeCloseTo(ENGINE_LAYER_RMS, 3);
        // whole number of 720° cycles in the loop
        const cycles = (l.data.length / 44100) * (l.rpm / 120);
        expect(Math.abs(cycles - Math.round(cycles))).toBeLessThan(1e-6);
        expect(Math.abs(l.rpm - rpm) / rpm).toBeLessThan(0.01);
        const d = deltas(l.data);
        expect(d.wrap).toBeLessThanOrEqual(d.inner);
      });
});

describe('noise loops', () => {
  it('are finite and seamless', () => {
    for (const x of [makeWhiteNoise(44100, 1, 3), makeGravel(44100, 1, 3)]) {
      expect(x.every(Number.isFinite)).toBe(true);
      const d = deltas(x);
      expect(d.wrap).toBeLessThanOrEqual(d.inner);
    }
  });
});
