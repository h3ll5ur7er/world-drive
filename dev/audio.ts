// Audio harness: renders scripted telemetry scenarios through the real car
// sound graph on OfflineAudioContexts and reports numerical analysis on
// window.__result (and a spectrogram of the acceleration run on the canvas).
import * as THREE from 'three';
import { DEFAULT_CAR } from '../src/core/config';
import type { VehicleTelemetry, WheelTelemetry } from '../src/core/types';
import { CarAudioGraph, generateSoundData } from '../src/audio/graph';
import { GameAudio } from '../src/audio/index';

const SR = 48000;
const FPS = 60;
const log = (s: string) => ((document.getElementById('log')!.textContent += s + '\n'), console.log(s));

function makeWheel(): WheelTelemetry {
  return {
    position: new THREE.Vector3(),
    spin: 0,
    steer: 0,
    compression: 0.4,
    onGround: true,
    surface: 0,
    slipRatio: 0,
    slipAngle: 0,
    skid: 0,
  };
}

function makeTel(): VehicleTelemetry {
  return {
    spec: DEFAULT_CAR,
    position: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
    velocity: new THREE.Vector3(),
    angularVelocity: new THREE.Vector3(),
    speed: 0,
    accelLong: 0,
    accelLat: 0,
    rpm: 850,
    gear: 0,
    engineRunning: true,
    stalled: false,
    engineLoad: 0.05,
    transmission: 'manual',
    throttle: 0,
    brake: 0,
    clutch: 0,
    handbrake: 0,
    steer: 0,
    indicators: 'off',
    indicatorLit: false,
    headlights: false,
    brakeLights: false,
    reverseLights: false,
    horn: false,
    wheels: [makeWheel(), makeWheel(), makeWheel(), makeWheel()],
    odometer: 0,
    impact: 0,
  };
}

interface Scenario {
  dur: number;
  step: (tel: VehicleTelemetry, t: number, dt: number) => void;
  interior?: (t: number) => boolean;
}

interface Rendered {
  x: Float32Array;
  buildMs: number;
  updateMs: number;
  renderMs: number;
  rpm: number[];
}

async function render(sc: Scenario): Promise<Rendered> {
  const ctx = new OfflineAudioContext(1, Math.round(sc.dur * SR), SR);
  const t0 = performance.now();
  const g = new CarAudioGraph(ctx);
  g.output.connect(ctx.destination);
  const buildMs = performance.now() - t0;
  const tel = makeTel();
  const rpm: number[] = [];
  const t1 = performance.now();
  const n = Math.round(sc.dur * FPS);
  for (let f = 0; f < n; f++) {
    const t = f / FPS;
    sc.step(tel, t, 1 / FPS);
    g.update(tel, 1 / FPS, { interior: sc.interior ? sc.interior(t) : false }, t);
    rpm.push(tel.rpm);
    tel.impact = 0;
  }
  const updateMs = performance.now() - t1;
  const t2 = performance.now();
  const buf = await ctx.startRendering();
  const renderMs = performance.now() - t2;
  return { x: buf.getChannelData(0), buildMs, updateMs, renderMs, rpm };
}

// ───────────────────────────── analysis ─────────────────────────────

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang),
      wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1,
        ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k,
          b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** magnitude spectrum of a Hann-windowed segment, zero padded to nfft */
function spectrum(x: Float32Array, t0: number, t1: number, nfft = 65536): { mag: Float64Array; df: number } {
  const a = Math.round(t0 * SR),
    b = Math.min(x.length, Math.round(t1 * SR));
  const n = b - a;
  const re = new Float64Array(nfft),
    im = new Float64Array(nfft);
  for (let i = 0; i < n && i < nfft; i++) re[i] = x[a + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)));
  fft(re, im);
  const mag = new Float64Array(nfft / 2);
  for (let i = 0; i < nfft / 2; i++) mag[i] = Math.hypot(re[i], im[i]);
  return { mag, df: SR / nfft };
}

function peakIn(sp: { mag: Float64Array; df: number }, f0: number, f1: number): { f: number; m: number } {
  const { mag, df } = sp;
  let bi = Math.max(1, Math.floor(f0 / df));
  const e = Math.min(mag.length - 2, Math.ceil(f1 / df));
  let best = bi;
  for (let i = bi; i <= e; i++) if (mag[i] > mag[best]) best = i;
  const y0 = mag[best - 1],
    y1 = mag[best],
    y2 = mag[best + 1];
  const d = y0 - 2 * y1 + y2 !== 0 ? (0.5 * (y0 - y2)) / (y0 - 2 * y1 + y2) : 0;
  bi = best;
  return { f: (bi + d) * df, m: y1 };
}

function stats(x: Float32Array, t0 = 0, t1 = x.length / SR) {
  const a = Math.round(t0 * SR),
    b = Math.min(x.length, Math.round(t1 * SR));
  let s = 0,
    s2 = 0,
    pk = 0,
    md = 0,
    bad = 0;
  for (let i = a; i < b; i++) {
    const v = x[i];
    if (!Number.isFinite(v)) {
      bad++;
      continue;
    }
    s += v;
    s2 += v * v;
    pk = Math.max(pk, Math.abs(v));
    if (i > a) md = Math.max(md, Math.abs(v - x[i - 1]));
  }
  const n = Math.max(1, b - a);
  const rms = Math.sqrt(s2 / n);
  return { rms: +rms.toFixed(5), rmsDb: +(20 * Math.log10(rms + 1e-12)).toFixed(1), peak: +pk.toFixed(4), dc: +(s / n).toFixed(6), maxDelta: +md.toFixed(4), nonFinite: bad };
}

const db = (r: number) => 20 * Math.log10(r + 1e-12);
const r2 = (v: number, d = 2) => +v.toFixed(d);

/** pitch estimate: spectral peak nearest the expected firing frequency (±tol) + global dominant peak */
function pitch(x: Float32Array, t0: number, t1: number, expected: number, tol = 0.08) {
  const sp = spectrum(x, t0, t1);
  const near = peakIn(sp, expected * (1 - tol), expected * (1 + tol));
  const dom = peakIn(sp, 15, 4000);
  // how strong the firing-order line is vs the strongest line
  return {
    expected: r2(expected),
    measured: r2(near.f),
    errPct: r2((100 * (near.f - expected)) / expected, 3),
    dominant: r2(dom.f),
    dominantOrder: r2((dom.f / expected) * 2, 2), // in engine orders (firing = order 2)
    firingVsDominantDb: r2(db(near.m) - db(dom.m), 1),
  };
}

// ───────────────────────────── scenarios ─────────────────────────────

const R = DEFAULT_CAR;
const wheelRpm = (v: number, ratio: number) => (v / (2 * Math.PI * R.wheelRadius)) * 60 * ratio * R.finalDrive;

function setSurface(tel: VehicleTelemetry, s: number) {
  for (const w of tel.wheels) w.surface = s as never;
}

const STEP_RPMS = [850, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 6400];
const STEP_S = 0.8;
function steps(load: boolean): Scenario {
  return {
    dur: STEP_RPMS.length * STEP_S,
    step: (tel, t) => {
      const i = Math.min(STEP_RPMS.length - 1, Math.floor(t / STEP_S));
      tel.rpm = STEP_RPMS[i];
      tel.throttle = load ? 1 : 0;
      tel.engineLoad = load ? 1 : 0;
      tel.gear = 3;
    },
  };
}

function sweep(load: boolean): Scenario {
  return {
    dur: 6.5,
    step: (tel, t) => {
      const k = Math.min(1, Math.max(0, (t - 0.25) / 6));
      tel.rpm = load ? 850 + (6500 - 850) * k : 6500 - (6500 - 850) * k;
      tel.throttle = load ? 1 : 0;
      tel.engineLoad = load ? 1 : 0;
      tel.gear = 3;
    },
  };
}

interface AccelState {
  v: number;
  gear: number;
  shiftT: number;
  rpm: number;
}
function accel(): Scenario {
  const s: AccelState = { v: 0, gear: 0, shiftT: -1, rpm: 850 };
  return {
    dur: 10,
    step: (tel, t, dt) => {
      tel.indicators = 'off';
      if (t < 0.5) {
        s.rpm = 850;
        tel.throttle = 0;
        tel.engineLoad = 0.05;
        tel.clutch = 1;
        tel.gear = 0;
      } else if (s.gear === 0) {
        s.gear = 1;
      }
      if (s.gear > 0) {
        const ratio = R.gearRatios[s.gear - 1];
        const inShift = s.shiftT >= 0 && t - s.shiftT < 0.5;
        if (inShift) {
          const k = t - s.shiftT;
          tel.throttle = 0;
          tel.engineLoad = 0;
          tel.clutch = 1;
          s.rpm += (1100 - s.rpm) * (1 - Math.exp(-dt / 0.35));
          tel.gear = k < 0.22 ? 0 : s.gear;
          s.v -= 0.25 * dt;
        } else {
          tel.throttle = 1;
          tel.engineLoad = 1;
          tel.gear = s.gear;
          const a = 3.6 * Math.pow(ratio / R.gearRatios[0], 0.8);
          s.v += a * dt;
          const wr = wheelRpm(s.v, ratio);
          if (wr < 1900 && s.gear === 1) {
            // clutch slipping off the line
            tel.clutch = 1 - (wr - 0) / 1900;
            s.rpm += (1900 - s.rpm) * (1 - Math.exp(-dt / 0.12));
          } else {
            tel.clutch = 0;
            // post-shift: engine speed syncs to the wheels
            s.rpm += (wr - s.rpm) * (1 - Math.exp(-dt / 0.06));
          }
          if (s.rpm > 4300 && s.gear < 3) {
            s.shiftT = t;
            s.gear++;
          }
        }
      }
      tel.rpm = s.rpm;
      tel.speed = s.v;
      tel.odometer += s.v * dt;
    },
  };
}

// ───────────────────────────── spectrogram ─────────────────────────────

function drawSpectrogram(x: Float32Array, rpm: number[], title: string, y0: number, h: number) {
  const cv = document.getElementById('c') as HTMLCanvasElement;
  const g = cv.getContext('2d')!;
  const W = cv.width;
  const nfft = 8192;
  const fMin = 20,
    fMax = 6000;
  const img = g.createImageData(W, h);
  const dur = x.length / SR;
  const re = new Float64Array(nfft),
    im = new Float64Array(nfft);
  const win = 4096;
  for (let col = 0; col < W; col++) {
    const c = Math.round((col / W) * (x.length - win));
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < win; i++) re[i] = x[c + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1)));
    fft(re, im);
    for (let row = 0; row < h; row++) {
      const f = fMin * Math.pow(fMax / fMin, 1 - row / (h - 1));
      const bin = Math.round((f / SR) * nfft);
      const m = db(Math.hypot(re[bin], im[bin]));
      const v = Math.max(0, Math.min(1, (m + 5) / 60));
      const o = (row * W + col) * 4;
      img.data[o] = 255 * Math.min(1, v * 1.6);
      img.data[o + 1] = 255 * Math.max(0, v * 1.6 - 0.6);
      img.data[o + 2] = 255 * (v < 0.4 ? v * 1.5 : Math.max(0, 1.2 - v * 1.5));
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, y0);
  // expected firing frequency overlay (dashed white)
  g.strokeStyle = 'rgba(255,255,255,0.7)';
  g.setLineDash([3, 5]);
  g.beginPath();
  for (let col = 0; col < W; col += 2) {
    const t = (col / W) * (dur - win / SR) + win / SR / 2;
    const r = rpm[Math.min(rpm.length - 1, Math.floor(t * FPS))];
    const f = r / 30;
    const yy = y0 + (1 - Math.log(f / fMin) / Math.log(fMax / fMin)) * (h - 1);
    if (col === 0) g.moveTo(col, yy);
    else g.lineTo(col, yy);
  }
  g.stroke();
  g.setLineDash([]);
  g.fillStyle = '#fff';
  g.font = '12px monospace';
  g.fillText(title + '  (log f 20–6000 Hz, dashed = rpm/30)', 6, y0 + 14);
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  const res: Record<string, unknown> = {};
  const gd = generateSoundData(SR);
  res.genMs = r2(gd.genMs, 1);
  res.engineLayers = gd.engine.map((l) => ({ rpm: r2(l.rpm, 1), onLoad: l.onLoad, seconds: r2(l.data.length / SR, 3) }));

  // idle
  {
    const r = await render({ dur: 3, step: (tel) => ((tel.rpm = 850), (tel.engineLoad = 0.05)) });
    res.idle = { pitch: pitch(r.x, 1, 3, 850 / 30), level: stats(r.x, 0.5, 3) };
  }

  // steady steps, load vs coast
  {
    const a = await render(steps(true));
    const b = await render(steps(false));
    const rows = STEP_RPMS.map((rpm, i) => {
      const t0 = i * STEP_S + 0.3,
        t1 = (i + 1) * STEP_S;
      const pl = pitch(a.x, t0, t1, rpm / 30);
      const po = pitch(b.x, t0, t1, rpm / 30);
      const sl = stats(a.x, t0, t1),
        so = stats(b.x, t0, t1);
      return {
        rpm,
        fFire: pl.expected,
        loadErrPct: pl.errPct,
        coastErrPct: po.errPct,
        loadDomOrder: pl.dominantOrder,
        coastDomOrder: po.dominantOrder,
        loadFireVsDomDb: pl.firingVsDominantDb,
        loadDb: sl.rmsDb,
        coastDb: so.rmsDb,
        loadMinusCoastDb: r2(sl.rmsDb - so.rmsDb, 1),
        loadPeak: sl.peak,
      };
    });
    const errs = rows.flatMap((r) => [Math.abs(r.loadErrPct), Math.abs(r.coastErrPct)]);
    res.steps = { rows, maxAbsPitchErrPct: r2(Math.max(...errs), 3), meanAbsPitchErrPct: r2(errs.reduce((p, c) => p + c, 0) / errs.length, 3) };
    res.stepsLevelLoad = stats(a.x);
    res.stepsLevelCoast = stats(b.x);
  }

  // sweeps
  for (const load of [true, false]) {
    const sc = sweep(load);
    const r = await render(sc);
    const errs: number[] = [];
    for (let t = 0.5; t + 0.2 < 6.25; t += 0.2) {
      const tm = t + 0.1;
      const k = Math.min(1, Math.max(0, (tm - 0.25) / 6));
      const rpm = load ? 850 + 5650 * k : 6500 - 5650 * k;
      if (rpm < 1500) continue;
      errs.push(Math.abs(pitch(r.x, t, t + 0.2, rpm / 30, 0.1).errPct));
    }
    res[load ? 'sweepLoad' : 'sweepCoast'] = {
      level: stats(r.x),
      trackWindows: errs.length,
      meanAbsErrPct: r2(errs.reduce((p, c) => p + c, 0) / errs.length, 3),
      maxAbsErrPct: r2(Math.max(...errs), 3),
    };
  }

  // rev limiter
  {
    const r = await render({ dur: 2, step: (tel) => ((tel.rpm = 6500), (tel.throttle = 1), (tel.engineLoad = 1)) });
    // 5 ms envelope → modulation depth
    const env: number[] = [];
    const hop = Math.round(0.005 * SR);
    for (let i = Math.round(0.5 * SR); i + hop < r.x.length; i += hop) {
      let s = 0;
      for (let k = 0; k < hop; k++) s += r.x[i + k] * r.x[i + k];
      env.push(Math.sqrt(s / hop));
    }
    const sorted = [...env].sort((p, q) => p - q);
    res.limiter = { level: stats(r.x, 0.5, 2), envP10Db: r2(db(sorted[Math.floor(sorted.length * 0.1)]), 1), envP90Db: r2(db(sorted[Math.floor(sorted.length * 0.9)]), 1) };
  }

  // clicks at abrupt parameter changes (constant 3000 rpm)
  {
    const sc: Scenario = {
      dur: 6,
      step: (tel, t) => {
        tel.rpm = 3000;
        tel.gear = 3;
        const on = (t >= 1 && t < 4) || t >= 5.5;
        tel.throttle = on ? 1 : 0;
        tel.engineLoad = on ? 1 : 0;
        tel.speed = 20;
      },
      interior: (t) => t >= 2 && t < 3,
    };
    const r = await render(sc);
    const steady = Math.max(stats(r.x, 0.4, 0.9).maxDelta, stats(r.x, 1.4, 1.9).maxDelta, stats(r.x, 4.4, 4.9).maxDelta);
    const trans = [1, 2, 3, 4, 5.5].map((t) => ({ t, maxDelta: stats(r.x, t - 0.02, t + 0.1).maxDelta }));
    res.clicks = { steadyMaxDelta: steady, transitions: trans, worstRatio: r2(Math.max(...trans.map((q) => q.maxDelta)) / steady, 2), level: stats(r.x) };
  }

  // acceleration 1st → 2nd → 3rd with rolling + wind; CPU benchmark (10 s)
  let accelR: Rendered;
  {
    const r = (accelR = await render(accel()));
    res.accel = {
      level: stats(r.x),
      renderMs10s: r2(r.renderMs, 1),
      realtimeFactor: r2(10000 / r.renderMs, 1),
      updateMsTotal: r2(r.updateMs, 1),
      updateUsPerFrame: r2((r.updateMs * 1000) / (10 * FPS), 1),
      graphBuildMs: r2(r.buildMs, 1),
    };
  }

  // everything at once (worst case CPU): engine + gravel + skid + wind + horn + indicators + reverse whine
  {
    const r = await render({
      dur: 10,
      step: (tel, t) => {
        tel.rpm = 3000 + 2000 * Math.sin(t);
        tel.throttle = 1;
        tel.engineLoad = 1;
        tel.speed = 30;
        tel.gear = -1;
        tel.horn = true;
        tel.indicators = 'hazard';
        tel.indicatorLit = Math.floor(t / 0.36) % 2 === 0;
        tel.steer = 0.6;
        tel.wheels.forEach((w, i) => ((w.skid = 0.8), (w.surface = (i < 2 ? 0 : 1) as never)));
      },
      interior: (t) => t > 5,
    });
    res.worstCase = { level: stats(r.x), renderMs10s: r2(r.renderMs, 1), realtimeFactor: r2(10000 / r.renderMs, 1) };
  }

  // stall: 1st gear, 900 rpm → stall at 1.0 s
  {
    const r = await render({
      dur: 3,
      step: (tel, t) => {
        tel.gear = 1;
        if (t < 1) {
          tel.rpm = 900;
          tel.engineLoad = 0.6;
          tel.throttle = 0.1;
        } else {
          tel.engineRunning = false;
          tel.stalled = t < 1.3;
          tel.rpm = Math.max(0, 900 - (t - 1) * 3000);
          tel.engineLoad = 0;
          tel.throttle = 0;
        }
      },
    });
    res.stall = { before: stats(r.x, 0.5, 1), shudder: stats(r.x, 1, 1.6), after: stats(r.x, 2.2, 3) };
  }

  // starter: off until 0.5 s, then running at idle
  {
    const r = await render({
      dur: 3.5,
      step: (tel, t) => {
        tel.engineRunning = t >= 0.5;
        tel.rpm = t >= 0.5 ? 850 : 0;
        tel.engineLoad = 0.05;
      },
    });
    const crank = spectrum(r.x, 0.6, 1.0);
    res.starter = {
      silentBefore: stats(r.x, 0, 0.45),
      crank: stats(r.x, 0.55, 1.0),
      crankDominantHz: r2(peakIn(crank, 40, 2000).f, 1),
      catch: stats(r.x, 1.05, 1.6),
      idleAfter: { pitch: pitch(r.x, 2.5, 3.5, 850 / 30), level: stats(r.x, 2.5, 3.5) },
    };
  }

  // engine off → rundown
  {
    const r = await render({
      dur: 2.5,
      step: (tel, t) => {
        tel.engineRunning = t < 0.5;
        tel.rpm = t < 0.5 ? 850 : 0;
      },
    });
    res.shutdown = { running: stats(r.x, 0.1, 0.5), at0_8: stats(r.x, 0.75, 0.85), after: stats(r.x, 1.6, 2.5) };
  }

  // skid squeal on asphalt (engine off to isolate)
  {
    const r = await render({
      dur: 3,
      step: (tel, t) => {
        tel.engineRunning = false;
        tel.rpm = 0;
        tel.speed = 15;
        for (const w of tel.wheels) w.skid = t > 0.5 && t < 2.5 ? 0.8 : 0;
      },
    });
    const sp = spectrum(r.x, 1, 2.4);
    res.skid = { noSkid: stats(r.x, 0.1, 0.5), skidding: stats(r.x, 1, 2.4), squealPeakHz: r2(peakIn(sp, 400, 3000).f, 1), expectedHz: 640 + 380 * 0.8 + 45 };
  }

  // rolling noise by surface at 15 m/s, engine off; plus parking scrub
  {
    const surf: Record<string, unknown> = {};
    for (const [name, s] of [['asphalt', 0], ['gravel', 1], ['grass', 3]] as [string, number][]) {
      const r = await render({ dur: 1.5, step: (tel) => ((tel.engineRunning = false), (tel.rpm = 0), (tel.speed = 15), setSurface(tel, s)) });
      const sp = spectrum(r.x, 0.5, 1.5);
      // spectral centroid
      let num = 0,
        den = 0;
      for (let i = 1; i < sp.mag.length; i++) {
        num += i * sp.df * sp.mag[i] * sp.mag[i];
        den += sp.mag[i] * sp.mag[i];
      }
      surf[name] = { ...stats(r.x, 0.5, 1.5), centroidHz: r2(num / den, 0) };
    }
    const sc = await render({ dur: 1.5, step: (tel) => ((tel.engineRunning = false), (tel.rpm = 0), (tel.speed = 1.2), (tel.steer = 0.9)) });
    surf.parkingScrub = stats(sc.x, 0.5, 1.5);
    const w = await render({ dur: 1.5, step: (tel) => ((tel.engineRunning = false), (tel.rpm = 0), (tel.speed = 40)) });
    surf.asphalt40ms_withWind = stats(w.x, 0.5, 1.5);
    const wi = await render({ dur: 1.5, step: (tel) => ((tel.engineRunning = false), (tel.rpm = 0), (tel.speed = 40)), interior: () => true });
    surf.asphalt40ms_interior = stats(wi.x, 0.5, 1.5);
    res.rolling = surf;
  }

  // horn
  {
    const r = await render({ dur: 2, step: (tel, t) => ((tel.engineRunning = false), (tel.rpm = 0), (tel.horn = t > 0.5 && t < 1.5)) });
    const sp = spectrum(r.x, 0.7, 1.4);
    const p1 = peakIn(sp, 380, 450),
      p2 = peakIn(sp, 480, 560);
    res.horn = { on: stats(r.x, 0.6, 1.4), off: stats(r.x, 1.7, 2), toneA: r2(p1.f, 1), toneB: r2(p2.f, 1) };
  }

  // indicators (interior, engine off): edges every 0.36 s
  {
    const edges: number[] = [];
    let prev = false;
    const r = await render({
      dur: 3,
      step: (tel, t) => {
        tel.engineRunning = false;
        tel.rpm = 0;
        tel.indicators = t > 0.3 && t < 2.6 ? 'left' : 'off';
        tel.indicatorLit = tel.indicators !== 'off' && Math.floor((t - 0.3) / 0.36) % 2 === 0;
        if (tel.indicatorLit !== prev) edges.push(t);
        prev = tel.indicatorLit;
      },
      interior: () => true,
    });
    const offs = edges.map((te) => {
      const a = Math.round(te * SR),
        b = Math.round((te + 0.04) * SR);
      let bi = a;
      for (let i = a; i < b; i++) if (Math.abs(r.x[i]) > Math.abs(r.x[bi])) bi = i;
      return (bi / SR - te) * 1000;
    });
    res.indicators = { edges: edges.length, onsetOffsetMsMax: r2(Math.max(...offs), 2), tickPeak: stats(r.x, 0.3, 2.6).peak, between: stats(r.x, 0.45, 0.6) };
  }

  // impact + gear + handbrake one-shots
  {
    const r = await render({
      dur: 3,
      step: (tel, t) => {
        tel.engineRunning = false;
        tel.rpm = 0;
        tel.impact = Math.abs(t - 0.5) < 0.5 / FPS ? 2 : Math.abs(t - 1.2) < 0.5 / FPS ? 12 : 0;
        tel.gear = t > 2 ? 1 : 0;
        tel.handbrake = t > 2.4 ? 1 : 0;
      },
    });
    res.events = { softImpact: stats(r.x, 0.5, 0.9), hardImpact: stats(r.x, 1.2, 1.8), shift: stats(r.x, 2, 2.2), ratchet: stats(r.x, 2.4, 2.8) };
  }

  // spectrogram of the acceleration run
  drawSpectrogram(accelR.x, accelR.rpm, 'accel 1→2→3 (exterior)', 0, 260);
  {
    const sc = sweep(true);
    const r = await render(sc);
    drawSpectrogram(r.x, r.rpm, 'sweep 850→6500 on load', 260, 260);
  }

  // global checks
  res.summary = {
    allPeaksBelow1: true,
    note: 'peak/rms in linear full scale; maxDelta = max |x[n]-x[n-1]|',
  };
  const peaks: number[] = [];
  const walk = (o: unknown) => {
    if (o && typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        if (k === 'peak' && typeof v === 'number') peaks.push(v);
        else walk(v);
      }
    }
  };
  walk(res);
  (res.summary as Record<string, unknown>).allPeaksBelow1 = peaks.every((p) => p < 1);
  (res.summary as Record<string, unknown>).maxPeak = Math.max(...peaks);

  (window as unknown as { __result: unknown }).__result = res;
  (window as unknown as { __ready: boolean }).__ready = true;
  log(JSON.stringify(res, null, 1));
}

// live playback for humans
let live: GameAudio | null = null;
document.getElementById('play')!.addEventListener('click', async () => {
  if (!live) live = new GameAudio();
  await live.unlock();
  const sc = accel();
  const tel = makeTel();
  let t = 0;
  let last = performance.now();
  const tick = () => {
    const now = performance.now();
    const dt = (now - last) / 1000;
    last = now;
    t += dt;
    sc.step(tel, t, dt);
    live!.update(tel, dt, { interior: false });
    if (t < sc.dur) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
});

main().catch((e) => {
  log('ERROR ' + (e as Error).stack);
  (window as unknown as { __result: unknown }).__result = { error: String(e) };
  (window as unknown as { __ready: boolean }).__ready = true;
});
