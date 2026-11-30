/**
 * Small offline DSP toolkit used to synthesise the sound bank at startup.
 * Everything here works on plain Float32Arrays (no Web Audio), so it is
 * deterministic and unit-testable.
 */

/** Deterministic PRNG (mulberry32). Returns floats in [0, 1). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function norm(b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): Biquad {
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** RBJ band-pass, constant 0 dB peak gain. */
export function bandpass(f: number, q: number, sr: number): Biquad {
  const w = (2 * Math.PI * Math.min(f, sr * 0.45)) / sr;
  const al = Math.sin(w) / (2 * q);
  const c = Math.cos(w);
  return norm(al, 0, -al, 1 + al, -2 * c, 1 - al);
}

export function lowpass(f: number, q: number, sr: number): Biquad {
  const w = (2 * Math.PI * Math.min(f, sr * 0.45)) / sr;
  const al = Math.sin(w) / (2 * q);
  const c = Math.cos(w);
  return norm((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al);
}

export function highpass(f: number, q: number, sr: number): Biquad {
  const w = (2 * Math.PI * Math.min(f, sr * 0.45)) / sr;
  const al = Math.sin(w) / (2 * q);
  const c = Math.cos(w);
  return norm((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al);
}

/**
 * Filter `x` as if it were one period of an infinitely repeating signal: a
 * warm-up pass primes the filter state, so the output loops seamlessly.
 * Returns a new array.
 */
export function filterCircular(x: Float32Array, c: Biquad, passes = 2): Float32Array {
  const out = new Float32Array(x.length);
  let x1 = 0,
    x2 = 0,
    y1 = 0,
    y2 = 0;
  for (let p = 0; p < passes; p++) {
    const write = p === passes - 1;
    for (let n = 0; n < x.length; n++) {
      const xn = x[n];
      const y = c.b0 * xn + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
      x2 = x1;
      x1 = xn;
      y2 = y1;
      y1 = y;
      if (write) out[n] = y;
    }
  }
  return out;
}

/** Ordinary (one-shot) biquad filtering, in place. */
export function filterInPlace(x: Float32Array, c: Biquad): Float32Array {
  let x1 = 0,
    x2 = 0,
    y1 = 0,
    y2 = 0;
  for (let n = 0; n < x.length; n++) {
    const xn = x[n];
    const y = c.b0 * xn + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1;
    x1 = xn;
    y2 = y1;
    y1 = y;
    x[n] = y;
  }
  return x;
}

/** out += x * g */
export function mixInto(out: Float32Array, x: Float32Array, g: number): void {
  for (let i = 0; i < out.length; i++) out[i] += x[i] * g;
}

export function removeMean(x: Float32Array): Float32Array {
  let m = 0;
  for (let i = 0; i < x.length; i++) m += x[i];
  m /= x.length;
  for (let i = 0; i < x.length; i++) x[i] -= m;
  return x;
}

export function rms(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

export function peak(x: Float32Array): number {
  let p = 0;
  for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i]));
  return p;
}

export function scale(x: Float32Array, g: number): Float32Array {
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

export function normalizeRms(x: Float32Array, target: number): Float32Array {
  const r = rms(x);
  return r > 0 ? scale(x, target / r) : x;
}

export function normalizePeak(x: Float32Array, target: number): Float32Array {
  const p = peak(x);
  return p > 0 ? scale(x, target / p) : x;
}

/** Linear fade-in / fade-out (ms) so one-shots never start or end with a click. */
export function fadeEdges(x: Float32Array, sr: number, inMs: number, outMs: number): Float32Array {
  const ni = Math.min(x.length, Math.round((inMs * sr) / 1000));
  const no = Math.min(x.length, Math.round((outMs * sr) / 1000));
  for (let i = 0; i < ni; i++) x[i] *= i / ni;
  for (let i = 0; i < no; i++) x[x.length - 1 - i] *= i / no;
  return x;
}

/** Add a damped sinusoid starting at sample `at` (wraps around if `wrap`). */
export function addDampedSine(
  out: Float32Array,
  at: number,
  f: number,
  tauS: number,
  amp: number,
  sr: number,
  wrap: boolean,
): void {
  const n = Math.min(Math.round(tauS * sr * 6), wrap ? out.length : out.length - at);
  const w = (2 * Math.PI * f) / sr;
  const d = Math.exp(-1 / (tauS * sr));
  let e = amp;
  const L = out.length;
  for (let k = 0; k < n; k++) {
    const idx = wrap ? (at + k) % L : at + k;
    if (idx < 0 || idx >= L) break;
    out[idx] += e * Math.sin(w * k);
    e *= d;
  }
}

/** Add an exponentially decaying white-noise burst. */
export function addNoiseBurst(
  out: Float32Array,
  at: number,
  tauS: number,
  amp: number,
  sr: number,
  rnd: () => number,
  wrap: boolean,
): void {
  const n = Math.min(Math.round(tauS * sr * 5), out.length);
  const d = Math.exp(-1 / (tauS * sr));
  let e = amp;
  const L = out.length;
  for (let k = 0; k < n; k++) {
    const idx = wrap ? (at + k) % L : at + k;
    if (idx < 0 || idx >= L) break;
    out[idx] += e * (rnd() * 2 - 1);
    e *= d;
  }
}
