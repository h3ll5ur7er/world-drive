/**
 * Procedural sound bank. Every sound in the game is generated here at startup
 * from noise and simple physical models — no sample files.
 *
 * Engine: an inline-4 four-stroke fires twice per crank revolution, so the
 * firing frequency (2nd engine order) is rpm/60*2. Each engine layer is a
 * seamless loop of whole 720° cycles rendered at a base rpm; at run time it is
 * resampled (playbackRate = rpm/baseRpm) and neighbouring layers are
 * cross-faded, so resonances only shift by ±25 % before the next layer takes
 * over (like a multi-sampled engine, but synthesised). Two variants per base
 * rpm: on-load (strong combustion pulses, intake roar, exhaust rasp) and
 * off-load/overrun (weak pulses, more mechanical valvetrain, uneven pops).
 *
 * Per-cylinder amplitude bias and per-firing jitter create the half orders
 * (0.5, 1, 1.5 …) that make it sound like an engine instead of a buzzer.
 */
import {
  addDampedSine,
  addNoiseBurst,
  bandpass,
  fadeEdges,
  filterCircular,
  filterInPlace,
  highpass,
  lowpass,
  mixInto,
  normalizePeak,
  normalizeRms,
  removeMean,
  rng,
} from './dsp';

/** Base rpm of the engine layers (log-spaced ~1.8x). */
export const ENGINE_LAYER_RPM = [1000, 1800, 3200, 5600] as const;
/** Target loop length of an engine layer in seconds (whole cycles). */
const ENGINE_LOOP_S = 1.2;
/** RMS every engine layer is normalised to. */
export const ENGINE_LAYER_RMS = 0.2;

export interface EngineLayer {
  data: Float32Array;
  /** exact rpm the loop was rendered at (after rounding to whole samples) */
  rpm: number;
  onLoad: boolean;
}

export function makeEngineLayer(sr: number, baseRpm: number, onLoad: boolean, seed: number): EngineLayer {
  const rnd = rng(seed);
  const cycleS = 120 / baseRpm; // 720° = 2 revolutions
  const cycles = Math.max(4, Math.round(ENGINE_LOOP_S / cycleS));
  const len = Math.round(cycles * cycleS * sr);
  const rpm = (cycles * 120 * sr) / len;
  const tf = (30 / rpm) * sr; // samples between firings
  const firings = cycles * 4;
  const hi = Math.min(1, baseRpm / 5600); // 0..1 "how high revving this layer is"

  const blip = new Float32Array(len); // combustion/exhaust pressure pulses
  const noise = new Float32Array(len); // turbulent intake / exhaust gas noise
  const mech = new Float32Array(len); // valvetrain / injector ticks

  // per-cylinder strength (firing order 1-3-4-2) – makes the half orders
  const cyl = onLoad ? [1.0, 0.93, 1.06, 0.96] : [1.0, 0.8, 1.15, 0.9];
  const jitter = onLoad ? 0.012 : 0.03; // fraction of a firing interval
  const ampVar = onLoad ? 0.1 : 0.3;
  const w = Math.max(0.0018 * sr, Math.min(tf * 0.42, 0.011 * sr)); // pulse width, samples

  for (let j = 0; j < firings; j++) {
    const t0 = Math.round(j * tf + (rnd() - 0.5) * jitter * tf + len) % len;
    let a = cyl[j & 3] * (1 + (rnd() - 0.5) * ampVar);
    if (!onLoad && rnd() < 0.05) a *= 0.35; // occasional weak/lean firing on overrun
    // pressure pulse: raised cosine followed by a softer rarefaction
    const wn = Math.round(w);
    for (let k = 0; k < wn; k++) blip[(t0 + k) % len] += a * 0.5 * (1 - Math.cos((2 * Math.PI * k) / wn));
    const wr = Math.round(w * 1.6);
    for (let k = 0; k < wr; k++)
      blip[(t0 + wn + k) % len] -= a * 0.32 * 0.5 * (1 - Math.cos((2 * Math.PI * k) / wr));
    // gas noise
    addNoiseBurst(noise, t0, onLoad ? 0.0028 : 0.0015, a * (onLoad ? 1 : 0.4), sr, rnd, true);
    // overrun crackle
    if (!onLoad && rnd() < 0.035) addNoiseBurst(noise, (t0 + Math.round(tf * 0.5)) % len, 0.0009, 2.2, sr, rnd, true);
    // valve ticks: two per firing (intake + exhaust valve seating)
    const tickA = (t0 + Math.round(tf * (0.31 + rnd() * 0.04))) % len;
    const tickB = (t0 + Math.round(tf * (0.68 + rnd() * 0.04))) % len;
    addNoiseBurst(mech, tickA, 0.00025, 0.8 + rnd() * 0.4, sr, rnd, true);
    addNoiseBurst(mech, tickB, 0.0002, 0.5 + rnd() * 0.4, sr, rnd, true);
  }

  const out = new Float32Array(len);
  // low-end thump at the firing frequency (exhaust low end)
  mixInto(out, filterCircular(filterCircular(blip, lowpass(160, 0.7, sr)), lowpass(160, 0.7, sr)), onLoad ? 1.0 : 0.5);
  // exhaust pipe / silencer resonances (fixed Hz within a layer)
  mixInto(out, filterCircular(blip, bandpass(105, 2.2, sr)), onLoad ? 0.9 : 0.45);
  mixInto(out, filterCircular(blip, bandpass(230, 2.8, sr)), onLoad ? 0.75 : 0.4);
  mixInto(out, filterCircular(blip, bandpass(480, 2.5, sr)), (onLoad ? 0.45 : 0.22) * (0.7 + 0.6 * hi));
  // exhaust rasp: gas noise through the pipe
  mixInto(out, filterCircular(noise, bandpass(700 + 500 * hi, 1.3, sr)), (onLoad ? 0.55 : 0.25) * (0.6 + 0.8 * hi));
  // intake growl (on load) – higher, breathy
  if (onLoad) mixInto(out, filterCircular(noise, bandpass(1700 + 600 * hi, 2.0, sr)), 0.28 * (0.5 + hi));
  // mechanical valvetrain
  mixInto(out, filterCircular(mech, bandpass(3100, 2.0, sr)), onLoad ? 0.06 : 0.11);
  mixInto(out, filterCircular(mech, bandpass(1250, 3.0, sr)), onLoad ? 0.05 : 0.1);

  removeMean(out);
  const dcBlocked = filterCircular(out, highpass(18, 0.7, sr), 3);
  normalizeRms(dcBlocked, ENGINE_LAYER_RMS);
  return { data: dcBlocked, rpm, onLoad };
}

/** White noise loop. */
export function makeWhiteNoise(sr: number, seconds: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = new Float32Array(Math.round(sr * seconds));
  for (let i = 0; i < x.length; i++) x[i] = r() * 2 - 1;
  return normalizeRms(x, 0.5);
}

/** Brown (red) noise loop, seamless. */
export function makeBrownNoise(sr: number, seconds: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = new Float32Array(Math.round(sr * seconds));
  for (let i = 0; i < x.length; i++) x[i] = r() * 2 - 1;
  // leaky integrator as a circular one-pole lowpass ≈ 40 Hz corner
  const y = filterCircular(x, lowpass(60, 0.5, sr), 2);
  removeMean(y);
  return normalizeRms(filterCircular(y, highpass(15, 0.7, sr), 3), 0.5);
}

/** Gravel crunch loop: dense random little stone impacts. */
export function makeGravel(sr: number, seconds: number, seed: number): Float32Array {
  const r = rng(seed);
  const len = Math.round(sr * seconds);
  const x = new Float32Array(len);
  const grains = Math.round(seconds * 420);
  for (let i = 0; i < grains; i++) {
    const at = Math.floor(r() * len);
    const a = r() * r();
    addDampedSine(x, at, 900 + r() * 4200, 0.0003 + r() * 0.0012, a, sr, true);
    if (r() < 0.12) addDampedSine(x, at, 180 + r() * 380, 0.003 + r() * 0.004, a * 0.6, sr, true);
  }
  for (let i = 0; i < Math.round(seconds * 160); i++) addNoiseBurst(x, Math.floor(r() * len), 0.0006, r() * 0.5, sr, r, true);
  removeMean(x);
  return normalizeRms(x, 0.3);
}

/**
 * Slow smooth random control signal in [-1, 1], seamless: sum of sines with an
 * integer number of cycles over the loop. Played as a modulation source.
 */
export function makeSlowRandom(sr: number, seconds: number, seed: number): Float32Array {
  const r = rng(seed);
  const len = Math.round(sr * seconds);
  const x = new Float32Array(len);
  const ks = [3, 5, 8, 13, 21, 34, 55];
  for (const k of ks) {
    const ph = r() * Math.PI * 2;
    const a = 1 / Math.sqrt(k);
    const w = (2 * Math.PI * k) / len;
    for (let i = 0; i < len; i++) x[i] += a * Math.sin(w * i + ph);
  }
  return normalizePeak(x, 1);
}

// ───────────────────────────── one-shots ─────────────────────────────

function buf(sr: number, seconds: number): Float32Array {
  return new Float32Array(Math.round(sr * seconds));
}

/** Starter motor cranking (≈ crankS seconds) – whine modulated by compression strokes. */
export function makeStarter(sr: number, crankS: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = buf(sr, crankS + 0.08);
  const compHz = 8.6; // ~260 rpm cranking → 8.6 compressions / s
  let ph = 0,
    ph2 = 0;
  for (let i = 0; i < x.length; i++) {
    const t = i / sr;
    const c = Math.sin(2 * Math.PI * compHz * t);
    const load = 0.5 + 0.5 * Math.max(0, c); // compression slows the motor
    const spinUp = Math.min(1, t / 0.08);
    const fm = (95 + 45 * spinUp) * (1 - 0.12 * load); // motor fundamental
    ph += (2 * Math.PI * fm) / sr;
    ph2 += (2 * Math.PI * fm * 9.1) / sr; // pinion gear mesh whine
    let s = 0;
    for (let h = 1; h <= 6; h++) s += Math.sin(ph * h) / h;
    s = s * 0.5 + 0.12 * Math.sin(ph2) + (r() * 2 - 1) * 0.12;
    x[i] = s * (0.55 + 0.45 * (1 - load)) * spinUp;
  }
  // compression thumps
  for (let t = 0.05; t < crankS; t += 1 / compHz) addDampedSine(x, Math.round(t * sr), 55, 0.025, 0.6, sr, false);
  // bendix engagement clack
  addNoiseBurst(x, 0, 0.004, 1.2, sr, r, false);
  addDampedSine(x, 0, 1800, 0.006, 0.6, sr, false);
  filterInPlace(x, lowpass(4500, 0.7, sr));
  filterInPlace(x, highpass(35, 0.7, sr));
  fadeEdges(x, sr, 1, 60);
  return normalizePeak(x, 0.8);
}

/** Indicator relay: tick (contact closes) or tock (opens, softer, lower). */
export function makeRelay(sr: number, tock: boolean, seed: number): Float32Array {
  const r = rng(seed);
  const x = buf(sr, 0.05);
  addNoiseBurst(x, 0, 0.0004, 1, sr, r, false);
  addDampedSine(x, 0, tock ? 2100 : 2900, 0.0025, tock ? 0.5 : 0.7, sr, false);
  addDampedSine(x, 0, tock ? 650 : 900, 0.006, 0.4, sr, false);
  addDampedSine(x, Math.round(0.0016 * sr), tock ? 4300 : 5200, 0.0012, 0.3, sr, false);
  fadeEdges(x, sr, 0.05, 10);
  return normalizePeak(x, tock ? 0.55 : 0.8);
}

/** Gear lever: detent click + selector clunk. */
export function makeShift(sr: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = buf(sr, 0.18);
  addNoiseBurst(x, 0, 0.0008, 0.6, sr, r, false);
  addDampedSine(x, 0, 1500, 0.004, 0.5, sr, false);
  const t2 = Math.round(0.035 * sr);
  addNoiseBurst(x, t2, 0.002, 0.7, sr, r, false);
  addDampedSine(x, t2, 380, 0.018, 0.9, sr, false);
  addDampedSine(x, t2, 140, 0.03, 0.6, sr, false);
  filterInPlace(x, lowpass(6000, 0.7, sr));
  fadeEdges(x, sr, 0.1, 30);
  return normalizePeak(x, 0.8);
}

/** Handbrake ratchet while pulling. */
export function makeRatchet(sr: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = buf(sr, 0.32);
  let t = 0.005;
  for (let i = 0; i < 7; i++) {
    const at = Math.round(t * sr);
    addNoiseBurst(x, at, 0.0005, 0.7, sr, r, false);
    addDampedSine(x, at, 3300 + r() * 300, 0.0015, 0.6, sr, false);
    addDampedSine(x, at, 1100, 0.003, 0.3, sr, false);
    t += 0.045 - i * 0.003;
  }
  fadeEdges(x, sr, 0.1, 20);
  return normalizePeak(x, 0.7);
}

/** Handbrake release: button click + lever drop clunk. */
export function makeRelease(sr: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = buf(sr, 0.2);
  addNoiseBurst(x, 0, 0.0006, 0.5, sr, r, false);
  addDampedSine(x, 0, 2500, 0.002, 0.5, sr, false);
  const t2 = Math.round(0.07 * sr);
  addNoiseBurst(x, t2, 0.002, 0.5, sr, r, false);
  addDampedSine(x, t2, 260, 0.02, 0.8, sr, false);
  fadeEdges(x, sr, 0.1, 30);
  return normalizePeak(x, 0.7);
}

/** Low body thud (impacts, suspension bottoming). */
export function makeThud(sr: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = buf(sr, 0.45);
  let ph = 0;
  for (let i = 0; i < x.length; i++) {
    const t = i / sr;
    const f = 38 + 40 * Math.exp(-t / 0.04);
    ph += (2 * Math.PI * f) / sr;
    x[i] = Math.sin(ph) * Math.exp(-t / 0.09);
  }
  const n = buf(sr, 0.45);
  addNoiseBurst(n, 0, 0.03, 0.8, sr, r, false);
  filterInPlace(n, lowpass(700, 0.7, sr));
  mixInto(x, n, 1);
  addDampedSine(x, 0, 180, 0.03, 0.4, sr, false);
  filterInPlace(x, highpass(28, 0.7, sr));
  fadeEdges(x, sr, 0.3, 40);
  return normalizePeak(x, 0.9);
}

/** Metal / plastic crunch with a little glass for hard impacts. */
export function makeCrunch(sr: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = buf(sr, 0.7);
  for (let i = 0; i < 70; i++) {
    const t = Math.pow(r(), 2.2) * 0.45;
    const at = Math.round(t * sr);
    const a = (1 - t / 0.5) * (0.3 + r() * 0.7);
    addNoiseBurst(x, at, 0.002 + r() * 0.006, a, sr, r, false);
    addDampedSine(x, at, 600 + r() * 2600, 0.01 + r() * 0.03, a * 0.5, sr, false);
  }
  for (let i = 0; i < 14; i++) addDampedSine(x, Math.round((0.02 + r() * 0.4) * sr), 4000 + r() * 5000, 0.02 + r() * 0.05, 0.12, sr, false);
  filterInPlace(x, highpass(150, 0.7, sr));
  fadeEdges(x, sr, 0.2, 80);
  return normalizePeak(x, 0.9);
}

/** Stall: 3 shuddering, decaying engine jerks then the engine-mount clunk. */
export function makeStall(sr: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = buf(sr, 0.75);
  const times = [0.0, 0.1, 0.22, 0.38];
  for (let i = 0; i < times.length; i++) {
    const at = Math.round(times[i] * sr);
    const a = 1 - i * 0.2;
    addDampedSine(x, at, 34 + r() * 8, 0.05, a, sr, false);
    addDampedSine(x, at, 95 + r() * 30, 0.025, a * 0.6, sr, false);
    addNoiseBurst(x, at, 0.01, a * 0.25, sr, r, false);
  }
  const ck = Math.round(0.46 * sr);
  addDampedSine(x, ck, 160, 0.03, 0.8, sr, false);
  addDampedSine(x, ck, 62, 0.06, 0.8, sr, false);
  addNoiseBurst(x, ck, 0.004, 0.5, sr, r, false);
  filterInPlace(x, lowpass(2500, 0.7, sr));
  filterInPlace(x, highpass(25, 0.7, sr));
  fadeEdges(x, sr, 0.5, 60);
  return normalizePeak(x, 0.9);
}
