/**
 * Cheap procedural aircraft sound (WebAudio, no samples): engine drone (propeller buzz for piston /
 * turboprop, rumble + turbine whine for jets) tied to rpm and power, wind noise with airspeed,
 * gear / flap motor whirr, stall warning horn, touchdown thump, rolling rumble and tyre screech.
 * The AudioContext is created lazily inside a user gesture (or shared via setContext).
 */
import type { AircraftSpec } from './specs';

type Ctor = typeof AudioContext;

export interface SoundFrame {
  rpm: number;
  power: number;
  airspeed: number;
  onGround: boolean;
  groundSpeed: number;
  stall: boolean;
  gearMoving: boolean;
  flapsMoving: boolean;
  tyreSlip: number;
  touchdowns: number;
  touchdownRate: number;
  crashed: boolean;
  /** 0..1 distance attenuation / interior damping */
  gain: number;
  interior: boolean;
}

export class FlightSound {
  private ctx: AudioContext | null = null;
  private ownCtx = false;
  private destination: AudioNode | null = null;
  private master: GainNode | null = null;
  private nodes: {
    eng1: OscillatorNode; eng2: OscillatorNode; engF: BiquadFilterNode; engG: GainNode;
    whine: OscillatorNode; whineG: GainNode;
    rumbleF: BiquadFilterNode; rumbleG: GainNode;
    windF: BiquadFilterNode; windG: GainNode;
    horn: OscillatorNode; hornG: GainNode;
    motor: OscillatorNode; motorG: GainNode;
    rollF: BiquadFilterNode; rollG: GainNode;
    screechF: BiquadFilterNode; screechG: GainNode;
    interiorF: BiquadFilterNode;
    noise: AudioBuffer;
    sources: AudioScheduledSourceNode[];
  } | null = null;
  private volume = 0.7;
  private paused = false;
  private lastTouchdowns = 0;
  private waitingGesture = false;

  constructor(private readonly spec: AircraftSpec) {}

  /** share the game's AudioContext (call before the first update) */
  setContext(ctx: AudioContext, destination?: AudioNode): void {
    if (this.ctx) return;
    this.ctx = ctx;
    this.destination = destination ?? ctx.destination;
    this.build();
  }

  private onGesture = () => {
    this.removeGesture();
    this.ensure();
  };
  private removeGesture() {
    if (!this.waitingGesture || typeof window === 'undefined') return;
    this.waitingGesture = false;
    window.removeEventListener('pointerdown', this.onGesture, true);
    window.removeEventListener('keydown', this.onGesture, true);
  }

  /** create / resume the context; safe to call every frame (only acts inside / after a gesture) */
  ensure(): void {
    if (typeof window === 'undefined') return;
    if (!this.ctx) {
      const C: Ctor | undefined =
        (globalThis as unknown as { AudioContext?: Ctor }).AudioContext ?? (globalThis as unknown as { webkitAudioContext?: Ctor }).webkitAudioContext;
      if (!C) return;
      const ua = (navigator as unknown as { userActivation?: { hasBeenActive: boolean } }).userActivation;
      if (ua && !ua.hasBeenActive) {
        if (!this.waitingGesture) {
          this.waitingGesture = true;
          window.addEventListener('pointerdown', this.onGesture, true);
          window.addEventListener('keydown', this.onGesture, true);
        }
        return;
      }
      try {
        this.ctx = new C({ latencyHint: 'interactive' });
        this.ownCtx = true;
        this.destination = this.ctx.destination;
      } catch {
        return;
      }
      this.build();
    }
    if (this.ctx.state === 'suspended' && !this.paused) void this.ctx.resume().catch(() => {});
  }

  private build(): void {
    const ctx = this.ctx!;
    const sr = ctx.sampleRate;
    const noise = ctx.createBuffer(1, sr * 2, sr);
    const d = noise.getChannelData(0);
    let seed = 12345;
    for (let i = 0; i < d.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      d[i] = seed / 2147483648 - 1;
    }
    const master = (this.master = ctx.createGain());
    master.gain.value = 0;
    const interiorF = ctx.createBiquadFilter();
    interiorF.type = 'lowpass';
    interiorF.frequency.value = 20000;
    interiorF.connect(master);
    master.connect(this.destination!);
    const sources: AudioScheduledSourceNode[] = [];
    const noiseSrc = () => {
      const s = ctx.createBufferSource();
      s.buffer = noise;
      s.loop = true;
      s.loopStart = Math.random() * 1.5;
      s.start();
      sources.push(s);
      return s;
    };
    const gain = (to: AudioNode) => {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(to);
      return g;
    };
    const filt = (type: BiquadFilterType, f: number, q: number, to: AudioNode) => {
      const b = ctx.createBiquadFilter();
      b.type = type;
      b.frequency.value = f;
      b.Q.value = q;
      b.connect(to);
      return b;
    };
    const osc = (type: OscillatorType, f: number, to: AudioNode) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f;
      o.connect(to);
      o.start();
      sources.push(o);
      return o;
    };
    const engG = gain(interiorF);
    const engF = filt('lowpass', 600, 2, engG);
    const eng1 = osc('sawtooth', 80, engF);
    const eng2 = osc('sawtooth', 81.3, engF);
    const whineG = gain(interiorF);
    const whine = osc('sine', 3000, whineG);
    const rumbleG = gain(interiorF);
    const rumbleF = filt('lowpass', 300, 0.7, rumbleG);
    noiseSrc().connect(rumbleF);
    const windG = gain(interiorF);
    const windF = filt('bandpass', 600, 0.6, windG);
    noiseSrc().connect(windF);
    const hornG = gain(master);
    const horn = osc('square', 430, filt('lowpass', 1500, 0.7, hornG));
    const motorG = gain(interiorF);
    const motor = osc('sawtooth', 140, filt('lowpass', 500, 1, motorG));
    const rollG = gain(interiorF);
    const rollF = filt('lowpass', 160, 0.8, rollG);
    noiseSrc().connect(rollF);
    const screechG = gain(interiorF);
    const screechF = filt('bandpass', 1700, 6, screechG);
    noiseSrc().connect(screechF);
    this.nodes = { eng1, eng2, engF, engG, whine, whineG, rumbleF, rumbleG, windF, windG, horn, hornG, motor, motorG, rollF, rollG, screechF, screechG, interiorF, noise, sources };
    master.gain.value = this.paused ? 0 : this.volume;
  }

  update(f: SoundFrame): void {
    const n = this.nodes;
    const ctx = this.ctx;
    if (!n || !ctx || this.paused) return;
    const t = ctx.currentTime;
    const set = (p: AudioParam, v: number, tc = 0.06) => p.setTargetAtTime(v, t, tc);
    const s = this.spec;
    const rpm = f.rpm;
    const pw = f.power;
    if (s.kind === 'jet') {
      set(n.engG.gain, 0);
      set(n.rumbleG.gain, rpm > 0.01 ? (0.08 + 0.35 * pw) * Math.min(1, rpm * 2) : 0, 0.2);
      set(n.rumbleF.frequency, 180 + 500 * pw);
      set(n.whine.frequency, 1500 + 4200 * rpm, 0.3);
      set(n.whineG.gain, rpm * 0.05, 0.2);
    } else {
      const base = s.kind === 'piston' ? 70 + 55 * rpm : 60 + 50 * rpm;
      set(n.eng1.frequency, base * Math.max(rpm, 0.05) * 1.6, 0.1);
      set(n.eng2.frequency, base * Math.max(rpm, 0.05) * 1.612, 0.1);
      set(n.engF.frequency, 300 + 1500 * pw * rpm + 300 * rpm);
      set(n.engG.gain, rpm > 0.02 ? (s.kind === 'piston' ? 0.16 : 0.1) * (0.4 + 0.6 * pw) * Math.min(1, rpm * 2) : 0, 0.1);
      const turb = s.kind === 'turboprop';
      set(n.whine.frequency, 2500 + 3500 * rpm, 0.3);
      set(n.whineG.gain, turb ? rpm * 0.035 : 0, 0.2);
      set(n.rumbleG.gain, rpm * (0.05 + 0.1 * pw), 0.2);
      set(n.rumbleF.frequency, 200 + 300 * pw);
    }
    const v = f.airspeed;
    set(n.windG.gain, Math.min(0.5, (v / 120) ** 2 * 0.28), 0.2);
    set(n.windF.frequency, 300 + v * 9, 0.2);
    set(n.hornG.gain, f.stall && Math.floor(t * 4) % 2 === 0 ? 0.08 : 0, 0.01);
    set(n.motorG.gain, f.gearMoving || f.flapsMoving ? 0.05 : 0, 0.1);
    set(n.rollG.gain, f.onGround ? Math.min(0.35, f.groundSpeed / 60) : 0, 0.05);
    set(n.screechG.gain, f.onGround ? Math.min(0.25, Math.max(0, f.tyreSlip - 0.8) * 0.12) : 0, 0.03);
    set(n.interiorF.frequency, f.interior ? 2500 : 20000, 0.1);
    if (this.master) set(this.master.gain, this.volume * f.gain, 0.1);
    if (f.touchdowns !== this.lastTouchdowns) {
      if (f.touchdowns > this.lastTouchdowns) this.thump(Math.min(1, 0.25 + f.touchdownRate / 3));
      this.lastTouchdowns = f.touchdowns;
    }
  }

  private thump(strength: number): void {
    const ctx = this.ctx;
    const n = this.nodes;
    if (!ctx || !n) return;
    const src = ctx.createBufferSource();
    src.buffer = n.noise;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 220;
    const g = ctx.createGain();
    const t = ctx.currentTime;
    g.gain.setValueAtTime(0.9 * strength, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
    src.connect(lp).connect(g).connect(n.interiorF);
    src.start(t, Math.random());
    src.stop(t + 0.4);
    // a short chirp of the tyres spinning up
    const s2 = ctx.createBufferSource();
    s2.buffer = n.noise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1500;
    bp.Q.value = 5;
    const g2 = ctx.createGain();
    g2.gain.setValueAtTime(0.25 * strength, t);
    g2.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
    s2.connect(bp).connect(g2).connect(n.interiorF);
    s2.start(t, Math.random());
    s2.stop(t + 0.3);
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  }
  setPaused(p: boolean): void {
    this.paused = p;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(p ? 0 : this.volume, this.ctx.currentTime, 0.03);
  }
  /** fade out (aircraft not heard) */
  silence(): void {
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(0, this.ctx.currentTime, 0.1);
  }

  dispose(): void {
    this.removeGesture();
    if (this.nodes) for (const s of this.nodes.sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.master?.disconnect();
    if (this.ownCtx) void this.ctx?.close().catch(() => {});
    this.nodes = null;
    this.ctx = null;
  }
}
