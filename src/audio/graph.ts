/**
 * The car sound graph. Context-agnostic: built on a live AudioContext by
 * GameAudio, or on an OfflineAudioContext by the dev harness (dev/audio.ts),
 * which drives `update()` with scripted telemetry and an explicit clock.
 *
 * Node budget (persistent): 8 looping engine layers, 4 noise/mod loops,
 * 4 oscillators (horn ×2, idle lope, reverse whine), ~14 biquads, gains,
 * one compressor + soft clipper. Event sounds are short AudioBufferSources
 * created on the event only. `update()` allocates nothing.
 */
import type { VehicleTelemetry } from '../core/types';
import {
  ENGINE_LAYER_RPM,
  makeBrownNoise,
  makeCrunch,
  makeEngineLayer,
  makeGravel,
  makeRatchet,
  makeRelay,
  makeRelease,
  makeShift,
  makeSlowRandom,
  makeStall,
  makeStarter,
  makeThud,
  makeWhiteNoise,
} from './synth';

/** Seconds of starter cranking played when the engine goes from off to running. */
export const STARTER_CRANK_S = 0.55;

/** Raw generated sample data (cached per sample rate, reused across contexts). */
export interface SoundData {
  sr: number;
  engine: { data: Float32Array; rpm: number; onLoad: boolean }[];
  white: Float32Array;
  brown: Float32Array;
  gravel: Float32Array;
  slow: Float32Array;
  slowSr: number;
  starter: Float32Array;
  tick: Float32Array;
  tock: Float32Array;
  shift: Float32Array;
  ratchet: Float32Array;
  release: Float32Array;
  thud: Float32Array;
  crunch: Float32Array;
  stall: Float32Array;
  /** ms spent generating */
  genMs: number;
}

const cache = new Map<number, SoundData>();

export function generateSoundData(sr: number): SoundData {
  const hit = cache.get(sr);
  if (hit) return hit;
  const t0 = performance.now();
  const engine: SoundData['engine'] = [];
  ENGINE_LAYER_RPM.forEach((rpm, i) => {
    engine.push(makeEngineLayer(sr, rpm, true, 101 + i * 17));
    engine.push(makeEngineLayer(sr, rpm, false, 503 + i * 29));
  });
  const slowSr = 8000;
  const d: SoundData = {
    sr,
    engine,
    white: makeWhiteNoise(sr, 4.3, 7),
    brown: makeBrownNoise(sr, 3.7, 11),
    gravel: makeGravel(sr, 2.9, 13),
    slow: makeSlowRandom(slowSr, 8, 17),
    slowSr,
    starter: makeStarter(sr, STARTER_CRANK_S, 19),
    tick: makeRelay(sr, false, 23),
    tock: makeRelay(sr, true, 29),
    shift: makeShift(sr, 31),
    ratchet: makeRatchet(sr, 37),
    release: makeRelease(sr, 41),
    thud: makeThud(sr, 43),
    crunch: makeCrunch(sr, 47),
    stall: makeStall(sr, 53),
    genMs: 0,
  };
  d.genMs = performance.now() - t0;
  cache.set(sr, d);
  return d;
}

// surface → [smooth hiss, crunch, soft rumble, squeal-ability]; index = Surface enum value
// Asphalt, Gravel, Dirt, Grass, Rock, Sand, Water, Snow
const SURF = new Float32Array([
  1.0, 0.0, 0.15, 1.0, //
  0.25, 1.0, 0.35, 0.1, //
  0.25, 0.35, 0.75, 0.15, //
  0.12, 0.12, 0.8, 0.05, //
  0.6, 0.55, 0.25, 0.5, //
  0.2, 0.25, 0.85, 0.05, //
  0.9, 0.15, 0.7, 0.0, //
  0.2, 0.55, 0.6, 0.1, //
]);

// Mix levels (linear). Calibrated with dev/audio.html.
const L_ENGINE = 1.0;
const L_ROAD = 0.16;
const L_GRAVEL = 0.2;
const L_SOFT = 0.13;
const L_CABIN = 0.14;
const L_WIND = 0.12;
const L_SQUEAL = 3.2;
const L_SCRUB = 0.5;
const L_HORN = 0.16;
const L_REV_WHINE = 0.02;

export interface UpdateOpts {
  interior: boolean;
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export class CarAudioGraph {
  readonly ctx: BaseAudioContext;
  readonly data: SoundData;
  /** final output (after limiter) – connect to destination */
  readonly output: GainNode;
  private master: GainNode;

  private extBus: GainNode;
  private extLP: BiquadFilterNode;
  private extShelf: BiquadFilterNode;
  private extLevel: GainNode;
  private cabinBus: GainNode;

  // engine
  private engSrc: AudioBufferSourceNode[] = [];
  private engGain: GainNode[] = [];
  private engRpm: number[] = [];
  private engOnLoad: boolean[] = [];
  private layerW = new Float32Array(ENGINE_LAYER_RPM.length);
  private limGain: GainNode;
  private engLP: BiquadFilterNode;
  private engLevel: GainNode;
  private jitDepth: GainNode;
  private lopeDepth: GainNode;
  private revOsc: OscillatorNode;
  private revGain: GainNode;

  // road / wind
  private roadBP: BiquadFilterNode;
  private roadGain: GainNode;
  private gravelSrc: AudioBufferSourceNode;
  private gravelGain: GainNode;
  private softLP: BiquadFilterNode;
  private softGain: GainNode;
  private cabinGain: GainNode;
  private windBP: BiquadFilterNode;
  private windGain: GainNode;
  private gustDepth: GainNode;
  private sqBP1: BiquadFilterNode;
  private sqBP2: BiquadFilterNode;
  private sqGain: GainNode;
  private sqWobble: GainNode;
  private scrubBP: BiquadFilterNode;
  private scrubGain: GainNode;
  private hornGain: GainNode;

  private loops: AudioScheduledSourceNode[] = [];

  private b: {
    starter: AudioBuffer;
    tick: AudioBuffer;
    tock: AudioBuffer;
    shift: AudioBuffer;
    ratchet: AudioBuffer;
    release: AudioBuffer;
    thud: AudioBuffer;
    crunch: AudioBuffer;
    stall: AudioBuffer;
  };

  // state
  private inited = false;
  private audRpm = 0;
  private loadS = 0;
  private crankEnd = -1;
  private stallUntil = -1;
  private prevRunning = false;
  private prevStalled = false;
  private prevGear = 0;
  private prevHb = 0;
  private prevLit = false;
  private prevHorn = false;
  private limiting = false;
  private nextCut = 0;
  private lastImpact = -1;
  private suspPrev = new Float32Array(4);
  private suspCool = new Float32Array(4);
  private interiorS = 0;
  private cutRnd = 0.37;

  constructor(ctx: BaseAudioContext) {
    this.ctx = ctx;
    const d = (this.data = generateSoundData(ctx.sampleRate));
    const t = ctx.currentTime;
    const mk = (x: Float32Array, sr = ctx.sampleRate) => {
      const ab = ctx.createBuffer(1, x.length, sr);
      ab.copyToChannel(x as Float32Array<ArrayBuffer>, 0);
      return ab;
    };
    const gain = (v: number, dest?: AudioNode | AudioParam) => {
      const g = ctx.createGain();
      g.gain.value = v;
      if (dest instanceof AudioParam) g.connect(dest);
      else if (dest) g.connect(dest);
      return g;
    };
    const biquad = (type: BiquadFilterType, f: number, q: number, dest?: AudioNode) => {
      const b = ctx.createBiquadFilter();
      b.type = type;
      b.frequency.value = f;
      b.Q.value = q;
      if (dest) b.connect(dest);
      return b;
    };
    const loop = (ab: AudioBuffer, dest: AudioNode, offset = 0) => {
      const s = ctx.createBufferSource();
      s.buffer = ab;
      s.loop = true;
      s.connect(dest);
      s.start(t, offset % ab.duration);
      this.loops.push(s);
      return s;
    };

    // ── output chain: master → compressor → soft clip (never exceeds ±0.97)
    this.output = gain(1);
    const shaper = ctx.createWaveShaper();
    const N = 4097;
    const curve = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const x = (i / (N - 1)) * 2 - 1; // shaper domain [-1,1] = signal [-4,4]
      curve[i] = 0.97 * Math.tanh((4 * x) / 0.97);
    }
    shaper.curve = curve;
    shaper.connect(this.output);
    const pre = gain(0.25, shaper);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10;
    comp.knee.value = 6;
    comp.ratio.value = 8;
    comp.attack.value = 0.003;
    comp.release.value = 0.2;
    comp.connect(pre);
    this.master = gain(0.8, comp);

    this.extLevel = gain(1, this.master);
    this.extShelf = biquad('lowshelf', 160, 0.7, this.extLevel);
    this.extShelf.gain.value = 0;
    this.extLP = biquad('lowpass', 20000, 0.6, this.extShelf);
    this.extBus = gain(1, this.extLP);
    this.cabinBus = gain(1, this.master);

    // ── engine
    this.engLevel = gain(0, this.extBus);
    this.engLP = biquad('lowpass', 3000, 0.55, this.engLevel);
    this.limGain = gain(1, this.engLP);
    const slowBuf = mk(d.slow, d.slowSr);
    const jit = ctx.createBufferSource();
    jit.buffer = slowBuf;
    jit.loop = true;
    jit.playbackRate.value = 3.1; // speeds the 0.4–7 Hz drift up to ~1–20 Hz
    this.jitDepth = gain(7); // cents
    jit.connect(this.jitDepth);
    jit.start(t);
    this.loops.push(jit);
    const lope = ctx.createOscillator();
    lope.frequency.value = 1.35;
    this.lopeDepth = gain(0); // cents
    lope.connect(this.lopeDepth);
    lope.start(t);
    this.loops.push(lope);
    d.engine.forEach((layer, i) => {
      const g = gain(0, this.limGain);
      const s = loop(mk(layer.data), g, i * 0.137);
      s.playbackRate.value = 850 / layer.rpm;
      this.jitDepth.connect(s.detune);
      this.lopeDepth.connect(s.detune);
      this.engSrc.push(s);
      this.engGain.push(g);
      this.engRpm.push(layer.rpm);
      this.engOnLoad.push(layer.onLoad);
    });
    // reverse gear whine (straight-cut gears)
    this.revGain = gain(0, this.extBus);
    const revBP = biquad('bandpass', 900, 1.2, this.revGain);
    this.revOsc = ctx.createOscillator();
    this.revOsc.type = 'sawtooth';
    this.revOsc.frequency.value = 200;
    this.revOsc.connect(revBP);
    this.revOsc.start(t);
    this.loops.push(this.revOsc);

    // ── road, wind, skid (white noise shared, filtered differently)
    const white = mk(d.white);
    const whiteA = ctx.createGain();
    loop(white, whiteA, 0);
    const whiteB = ctx.createGain();
    loop(white, whiteB, 2.11);
    this.roadGain = gain(0, this.extBus);
    this.roadBP = biquad('bandpass', 600, 0.5, this.roadGain);
    whiteA.connect(this.roadBP);
    this.windGain = gain(0, this.extBus);
    this.windBP = biquad('bandpass', 400, 0.5, this.windGain);
    whiteB.connect(this.windBP);
    this.sqGain = gain(0, this.extBus);
    this.sqBP2 = biquad('bandpass', 900, 7, this.sqGain);
    this.sqBP1 = biquad('bandpass', 900, 7, this.sqBP2);
    whiteA.connect(this.sqBP1);
    this.scrubGain = gain(0, this.extBus);
    this.scrubBP = biquad('bandpass', 220, 1.6, this.scrubGain);
    whiteB.connect(this.scrubBP);

    const brown = mk(d.brown);
    const brownA = ctx.createGain();
    loop(brown, brownA, 0);
    this.softGain = gain(0, this.extBus);
    this.softLP = biquad('lowpass', 300, 0.7, this.softGain);
    brownA.connect(this.softLP);
    this.cabinGain = gain(0, this.cabinBus);
    const cabinLP = biquad('lowpass', 110, 0.8, this.cabinGain);
    brownA.connect(cabinLP);

    this.gravelGain = gain(0, this.extBus);
    const gravelLP = biquad('lowpass', 5500, 0.6, this.gravelGain);
    const gravelHP = biquad('highpass', 250, 0.7, gravelLP);
    this.gravelSrc = loop(mk(d.gravel), gravelHP, 0);

    // modulation: wind gusts + squeal pitch wobble from one slow random loop
    const slow = ctx.createBufferSource();
    slow.buffer = slowBuf;
    slow.loop = true;
    slow.start(t, 3.3);
    this.loops.push(slow);
    this.gustDepth = gain(0, this.windGain.gain);
    slow.connect(this.gustDepth);
    this.sqWobble = gain(0);
    slow.connect(this.sqWobble);
    this.sqWobble.connect(this.sqBP1.frequency);
    this.sqWobble.connect(this.sqBP2.frequency);

    // ── horn: dual-tone square → diaphragm resonance
    this.hornGain = gain(0, this.extBus);
    const hornLP = biquad('lowpass', 3800, 0.7, this.hornGain);
    const hornPk = biquad('peaking', 2100, 2.5, hornLP);
    hornPk.gain.value = 8;
    const hornHP = biquad('highpass', 280, 0.7, hornPk);
    for (const f of [412, 518]) {
      const o = ctx.createOscillator();
      o.type = 'square';
      o.frequency.value = f;
      o.connect(hornHP);
      o.start(t);
      this.loops.push(o);
    }

    this.b = {
      starter: mk(d.starter),
      tick: mk(d.tick),
      tock: mk(d.tock),
      shift: mk(d.shift),
      ratchet: mk(d.ratchet),
      release: mk(d.release),
      thud: mk(d.thud),
      crunch: mk(d.crunch),
      stall: mk(d.stall),
    };
  }

  /** Master gain (0..1+), ramped. */
  setMaster(v: number, now: number, tau = 0.05): void {
    this.master.gain.setTargetAtTime(v * 0.8, now, tau);
  }

  private oneShot(ab: AudioBuffer, when: number, gain: number, rate: number, dest: AudioNode): void {
    if (gain <= 0.0005) return;
    const s = this.ctx.createBufferSource();
    s.buffer = ab;
    s.playbackRate.value = rate;
    const g = this.ctx.createGain();
    g.gain.value = gain;
    s.connect(g);
    g.connect(dest);
    s.start(when);
    s.onended = () => {
      s.disconnect();
      g.disconnect();
    };
  }

  /**
   * Advance one frame. `now` is the audio-clock time the frame's parameter
   * targets start at (ctx.currentTime live; scripted time offline).
   */
  update(tel: VehicleTelemetry, dt: number, opts: UpdateOpts, now: number): void {
    if (!(dt > 0)) dt = 1 / 60;
    if (dt > 0.1) dt = 0.1;
    const spec = tel.spec;
    const idle = spec.idleRpm || 850;
    const redline = spec.redlineRpm || 6500;
    const running = tel.engineRunning;
    const interior = opts.interior;
    const speed = Math.abs(tel.speed) || 0;

    if (!this.inited) {
      this.inited = true;
      this.prevRunning = running;
      this.prevStalled = tel.stalled;
      this.prevGear = tel.gear;
      this.prevHb = tel.handbrake;
      this.prevLit = tel.indicatorLit;
      this.prevHorn = false; // a horn held on the first frame still sounds
      this.audRpm = running ? tel.rpm : 0;
      this.interiorS = interior ? 1 : 0;
      for (let i = 0; i < 4; i++) this.suspPrev[i] = tel.wheels[i].compression;
    }
    const inW = interior ? 1 : 0;
    this.interiorS += (inW - this.interiorS) * (1 - Math.exp(-dt / 0.08));
    const cabinEv = interior ? 1 : 0.3; // level of cabin-only events (relay, lever) outside

    // ───────── engine state machine
    if (running && !this.prevRunning) {
      if (!tel.stalled) {
        this.crankEnd = now + STARTER_CRANK_S;
        this.oneShot(this.b.starter, now, 0.4, 1, this.extBus);
      }
    }
    if (!running && this.prevRunning) this.crankEnd = -1;
    if (tel.stalled && !this.prevStalled) {
      this.stallUntil = now + 0.5;
      this.oneShot(this.b.stall, now, 0.9, 1, this.extBus);
    }
    let gate: number;
    let rpm = this.audRpm;
    if (running) {
      if (now < this.crankEnd) {
        gate = 0;
        rpm = 300;
      } else {
        let target = tel.rpm;
        const since = this.crankEnd > 0 ? now - this.crankEnd : 99;
        if (since < 0.7) {
          // catch: flare above idle, then settle
          const flare = idle * 1.55;
          const k = since / 0.7;
          target = Math.max(target, flare * (1 - k) + target * k);
          rpm += (target - rpm) * (1 - Math.exp(-dt / 0.07));
          gate = clamp01(since / 0.06);
        } else {
          rpm = target;
          gate = 1;
        }
      }
    } else {
      const tau = now < this.stallUntil ? 0.13 : 0.3;
      rpm *= Math.exp(-dt / tau);
      gate = clamp01((rpm - 60) / (idle * 0.7));
    }
    if (!(rpm >= 0)) rpm = 0;
    if (rpm > redline * 1.2) rpm = redline * 1.2;
    this.audRpm = rpm;

    const rawLoad = running ? clamp01(0.7 * (tel.engineLoad || 0) + 0.3 * (tel.throttle || 0)) : 0;
    this.loadS += (rawLoad - this.loadS) * (1 - Math.exp(-dt / 0.05));
    const L = this.loadS;
    const rn = clamp01(rpm / redline);

    // layer weights (equal-power cross-fade in log-rpm)
    const W = this.layerW;
    const R = ENGINE_LAYER_RPM;
    W.fill(0);
    if (rpm <= R[0]) W[0] = 1;
    else if (rpm >= R[R.length - 1]) W[R.length - 1] = 1;
    else {
      for (let i = 0; i < R.length - 1; i++) {
        if (rpm < R[i + 1]) {
          const x = Math.log(rpm / R[i]) / Math.log(R[i + 1] / R[i]);
          W[i] = Math.cos(x * Math.PI * 0.5);
          W[i + 1] = Math.sin(x * Math.PI * 0.5);
          break;
        }
      }
    }
    const lw = Math.sqrt(L);
    const ow = Math.sqrt(1 - L);
    const rateRpm = Math.max(rpm, 1);
    for (let i = 0; i < this.engSrc.length; i++) {
      const li = i >> 1;
      const g = W[li] * (this.engOnLoad[i] ? lw : ow);
      this.engGain[i].gain.setTargetAtTime(g, now, 0.03);
      this.engSrc[i].playbackRate.setTargetAtTime(rateRpm / this.engRpm[i], now, 0.012);
    }
    const level = L_ENGINE * gate * (0.4 + 0.6 * L) * (0.55 + 0.45 * rn);
    this.engLevel.gain.setTargetAtTime(level, now, gate < 1 ? 0.04 : 0.025);
    this.engLP.frequency.setTargetAtTime(1300 + 2400 * L + rpm * (0.35 + 0.55 * L), now, 0.04);
    // idle lope: only near idle, off-load
    const idleness = clamp01(1 - (rpm - idle) / 500) * (1 - L) * gate;
    this.lopeDepth.gain.setTargetAtTime(14 * idleness, now, 0.2);

    // rev limiter stutter
    const lim = running && tel.rpm >= redline - 80 && tel.throttle > 0.5;
    if (lim) {
      if (!this.limiting) this.nextCut = now;
      while (this.nextCut < now + 0.1) {
        const g = this.limGain.gain;
        g.setTargetAtTime(0.22, this.nextCut, 0.004);
        g.setTargetAtTime(1, this.nextCut + 0.035, 0.006);
        this.cutRnd = (this.cutRnd * 9301 + 0.49297) % 1;
        this.nextCut += 0.075 + this.cutRnd * 0.03;
      }
    } else if (this.limiting) {
      this.limGain.gain.cancelScheduledValues(now);
      this.limGain.gain.setTargetAtTime(1, now, 0.01);
    }
    this.limiting = lim;

    // reverse whine
    const rev = tel.gear === -1 && running && tel.clutch < 0.5 ? clamp01(speed / 3) : 0;
    this.revGain.gain.setTargetAtTime(L_REV_WHINE * rev * (0.5 + L), now, 0.05);
    this.revOsc.frequency.setTargetAtTime(Math.max(40, (rpm / 60) * 9), now, 0.02);

    // ───────── tyres / road
    let ws = 0,
      wc = 0,
      wf = 0,
      grip = 0,
      ground = 0,
      skidMax = 0,
      skidLoose = 0;
    for (let i = 0; i < 4; i++) {
      const w = tel.wheels[i];
      if (!w.onGround) continue;
      ground += 0.25;
      const s = ((w.surface as number) | 0) & 7;
      ws += SURF[s * 4] * 0.25;
      wc += SURF[s * 4 + 1] * 0.25;
      wf += SURF[s * 4 + 2] * 0.25;
      const sq = SURF[s * 4 + 3];
      const sk = clamp01(w.skid || 0);
      if (sk * sq > skidMax) skidMax = sk * sq;
      if (sk * (1 - sq) > skidLoose) skidLoose = sk * (1 - sq);
      grip += sq * 0.25;
    }
    const sv = Math.min(speed, 70);
    this.roadGain.gain.setTargetAtTime(L_ROAD * ws * Math.min(1.6, Math.pow(sv / 25, 1.1)), now, 0.05);
    this.roadBP.frequency.setTargetAtTime(350 + 40 * sv, now, 0.05);
    const loose = Math.min(1.4, sv / 12 + skidLoose * 0.6);
    this.gravelGain.gain.setTargetAtTime(L_GRAVEL * wc * Math.pow(loose, 0.9), now, 0.05);
    this.gravelSrc.playbackRate.setTargetAtTime(0.55 + Math.min(1.5, sv / 18 + skidLoose * 0.4), now, 0.05);
    this.softGain.gain.setTargetAtTime(L_SOFT * wf * Math.min(1.4, sv / 15 + skidLoose * 0.5), now, 0.05);
    this.softLP.frequency.setTargetAtTime(180 + 22 * sv, now, 0.05);
    const rough = 1 + wc * 0.8 + wf * 0.3;
    this.cabinGain.gain.setTargetAtTime(L_CABIN * this.interiorS * ground * Math.min(1.4, sv / 22) * rough, now, 0.06);

    // skid squeal (paved) – pitched narrow-band noise with wobble
    const sqAmt = Math.pow(skidMax, 1.3) * Math.min(1, 0.3 + speed / 3);
    const sqF = 640 + 380 * skidMax + 3 * Math.min(sv, 40);
    this.sqGain.gain.setTargetAtTime(L_SQUEAL * sqAmt, now, 0.04);
    this.sqBP1.frequency.setTargetAtTime(sqF, now, 0.05);
    this.sqBP2.frequency.setTargetAtTime(sqF * 1.01, now, 0.05);
    this.sqWobble.gain.setTargetAtTime(sqF * 0.04, now, 0.1);

    // parking scrub: low speed, steering held, on grippy ground
    const scrub =
      Math.abs(tel.steer || 0) * clamp01(speed / 0.4) * clamp01((5 - speed) / 3) * grip + skidMax * clamp01((4 - speed) / 4) * 0.5;
    this.scrubGain.gain.setTargetAtTime(L_SCRUB * clamp01(scrub), now, 0.06);
    this.scrubBP.frequency.setTargetAtTime(170 + 50 * speed, now, 0.06);

    // ───────── wind
    const wind = Math.min(2.2, (sv / 40) * (sv / 40));
    this.windGain.gain.setTargetAtTime(L_WIND * wind, now, 0.1);
    this.gustDepth.gain.setTargetAtTime(L_WIND * wind * 0.25, now, 0.1);
    this.windBP.frequency.setTargetAtTime(220 + 16 * sv, now, 0.1);

    // ───────── horn
    if (tel.horn !== this.prevHorn) this.hornGain.gain.setTargetAtTime(tel.horn ? L_HORN : 0, now, tel.horn ? 0.008 : 0.03);

    // ───────── interior / exterior
    this.extLP.frequency.setTargetAtTime(interior ? 1500 : 20000, now, 0.06);
    this.extShelf.gain.setTargetAtTime(interior ? 5 : 0, now, 0.06);
    this.extLevel.gain.setTargetAtTime(interior ? 0.85 : 1, now, 0.06);

    // ───────── events
    if (tel.indicatorLit !== this.prevLit) {
      this.oneShot(tel.indicatorLit ? this.b.tick : this.b.tock, now, 0.4 * cabinEv, 1, this.cabinBus);
    }
    if (tel.gear !== this.prevGear) {
      const toNeutral = tel.gear === 0;
      this.oneShot(this.b.shift, now, (toNeutral ? 0.3 : 0.5) * cabinEv, toNeutral ? 1.25 : 1, this.cabinBus);
    }
    const hb = tel.handbrake || 0;
    if (hb > 0.15 && this.prevHb <= 0.15) this.oneShot(this.b.ratchet, now, 0.45 * cabinEv, 1, this.cabinBus);
    else if (hb < 0.08 && this.prevHb >= 0.08) this.oneShot(this.b.release, now, 0.45 * cabinEv, 1, this.cabinBus);
    const imp = tel.impact || 0;
    if (imp > 0.3 && now - this.lastImpact > 0.08) {
      this.lastImpact = now;
      const s = Math.pow(clamp01(imp / 10), 0.7);
      this.oneShot(this.b.thud, now, 0.9 * s, 0.9 + 0.2 * this.cutRnd, this.extBus);
      if (imp > 3) this.oneShot(this.b.crunch, now, 0.75 * clamp01((imp - 3) / 9), 0.92 + 0.16 * this.cutRnd, this.extBus);
    }
    // suspension thumps on fast compression
    for (let i = 0; i < 4; i++) {
      const c = tel.wheels[i].compression || 0;
      const rate = (c - this.suspPrev[i]) / dt;
      this.suspPrev[i] = c;
      if (this.suspCool[i] > 0) this.suspCool[i] -= dt;
      else if (rate > 4) {
        this.suspCool[i] = 0.15;
        this.oneShot(this.b.thud, now, 0.25 * clamp01((rate - 4) / 12) * (0.6 + 0.4 * this.interiorS), 1.5, this.extBus);
      }
    }

    this.prevRunning = running;
    this.prevStalled = tel.stalled;
    this.prevGear = tel.gear;
    this.prevHb = hb;
    this.prevLit = tel.indicatorLit;
    this.prevHorn = tel.horn;
  }

  dispose(): void {
    for (const s of this.loops) {
      try {
        s.stop();
      } catch {
        /* not started */
      }
      s.disconnect();
    }
    this.loops.length = 0;
    this.output.disconnect();
  }
}
