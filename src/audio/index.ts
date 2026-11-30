/**
 * Audio module public API. All sounds are synthesised (see synth.ts / graph.ts);
 * no sample files, no AudioWorklet (works on plain http too).
 */
import type { VehicleTelemetry } from '../core/types';
import { CarAudioGraph, generateSoundData } from './graph';

export { CarAudioGraph, STARTER_CRANK_S } from './graph';

type Ctor = typeof AudioContext;

export class GameAudio {
  private ctx: AudioContext | null = null;
  private graph: CarAudioGraph | null = null;
  private unlocking: Promise<void> | null = null;
  private volume = 0.7;
  private paused = false;
  private disposed = false;
  private suspendTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // Pre-synthesise the sound bank (~0.1–0.25 s of CPU) while the page is idle, at the
    // most common hardware rate, so unlock() inside the Start-button gesture is instant.
    // If the context ends up at another rate the bank is regenerated for it on unlock.
    if (typeof window === 'undefined') return;
    const pre = () => {
      if (!this.disposed && !this.graph) generateSoundData(48000);
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) ric.call(window, pre, { timeout: 4000 });
    else setTimeout(pre, 300);
  }

  /** Create/resume the AudioContext. Call from a user gesture; safe to call repeatedly. */
  unlock(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.ctx) {
      const C: Ctor | undefined =
        (globalThis as unknown as { AudioContext?: Ctor; webkitAudioContext?: Ctor }).AudioContext ??
        (globalThis as unknown as { webkitAudioContext?: Ctor }).webkitAudioContext;
      if (!C) return Promise.resolve();
      try {
        // the AudioContext must be created synchronously inside the gesture
        this.ctx = new C({ latencyHint: 'interactive' });
      } catch (e) {
        console.warn('[audio] AudioContext unavailable', e);
        return Promise.resolve();
      }
    }
    const ctx = this.ctx;
    if (this.unlocking) {
      if (ctx.state === 'suspended' && !this.paused) void ctx.resume().catch(() => {});
      return this.unlocking;
    }
    const resume = ctx.state === 'suspended' && !this.paused ? ctx.resume() : Promise.resolve();
    this.unlocking = resume
      .catch(() => {})
      .then(() => {
        if (this.disposed || this.graph) return;
        // buffer synthesis takes a few tens of ms; it is cached per sample rate
        const g = new CarAudioGraph(ctx);
        g.output.connect(ctx.destination);
        g.setMaster(this.paused ? 0 : this.volume, ctx.currentTime, 0.02);
        this.graph = g;
      })
      .catch((e) => console.warn('[audio] init failed', e));
    return this.unlocking;
  }

  /** Per rendered frame. Does nothing until unlock() has completed. */
  update(tel: VehicleTelemetry, dt: number, opts: { interior: boolean }): void {
    const g = this.graph;
    if (!g || this.paused || !this.ctx) return;
    g.update(tel, dt, opts, this.ctx.currentTime);
  }

  setVolume(master: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(master) ? master : 0));
    if (this.graph && this.ctx && !this.paused) this.graph.setMaster(this.volume, this.ctx.currentTime);
  }

  /** Fade out and suspend the context while the menu is open; fade back in on resume. */
  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    const ctx = this.ctx;
    if (!ctx) return;
    if (this.suspendTimer) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
    if (paused) {
      this.graph?.setMaster(0, ctx.currentTime, 0.04);
      this.suspendTimer = setTimeout(() => {
        this.suspendTimer = null;
        if (this.paused && ctx.state === 'running') void ctx.suspend().catch(() => {});
      }, 250);
    } else {
      void ctx
        .resume()
        .catch(() => {})
        .then(() => this.graph?.setMaster(this.volume, ctx.currentTime, 0.08));
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.suspendTimer) clearTimeout(this.suspendTimer);
    this.graph?.dispose();
    this.graph = null;
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}
