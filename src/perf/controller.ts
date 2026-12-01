/**
 * Dynamic-resolution controller: pure logic, no DOM / WebGL, so it can be
 * driven by synthetic frame-time traces in tests.
 *
 * Input: one frame interval (ms between consecutive presented frames) per call.
 * Output: `scale` (renderer pixel ratio) between `minScale` and `maxScale`.
 *
 * - Load estimate: mean of the last N intervals after clamping each one to 2× the window median, so a
 *   single hitch (chunk build, GC) barely moves it while vsync-quantised mixtures (16.7/33.3) average out.
 * - Down: load > overFactor × target for overHoldMs → scale × clamp(√(target/load), 0.8, 0.95)
 *   (pixel count ∝ scale²). A down step right after an up probe reverts exactly to the pre-probe scale.
 * - Up: load ≤ okFactor × target for probeDelay → scale × 1.05. Probes that fail (forced back down within
 *   failWindowMs) double the probe delay (up to 60 s); probes that hold halve it again. With clear headroom
 *   (load < headroomFactor × target, i.e. not vsync-bound) it rises faster.
 * - Resolution that does not help: when two consecutive down steps each achieve < 25 % of the improvement a
 *   pixel-bound frame would show, the frame is CPU / vertex bound — the scale goes back to where it was and
 *   down steps are blocked for 20 s (doubling each time), so the image is not blurred for nothing.
 * - At most one change per changeIntervalMs; the window is cleared after each change.
 * - Warm-up after construction / reset / hold() and after a gap (> gapMs, e.g. tab hidden, loading) is ignored.
 */
export interface ControllerOptions {
  minScale: number;
  maxScale: number;
  /** initial scale (default maxScale) */
  scale?: number;
  targetMs?: number;
  windowSize?: number;
  minSamples?: number;
  overFactor?: number;
  overHoldMs?: number;
  okFactor?: number;
  headroomFactor?: number;
  changeIntervalMs?: number;
  warmupMs?: number;
  gapMs?: number;
  probeDelayMs?: number;
  probeDelayMaxMs?: number;
  failWindowMs?: number;
  upStep?: number;
}

export class ResolutionController {
  scale: number;
  minScale: number;
  maxScale: number;
  targetMs: number;
  enabled = true;
  /** last robust load estimate (ms) */
  load = 0;
  /** true while down steps are blocked because lowering the resolution did not help */
  resolutionIneffective = false;
  /** number of scale changes so far (diagnostics) */
  changes = 0;

  private readonly o: Required<Omit<ControllerOptions, 'scale' | 'minScale' | 'maxScale' | 'targetMs'>>;
  private readonly buf: Float64Array;
  private readonly tmp: Float64Array;
  private count = 0;
  private head = 0;
  private holdUntil = 0;
  private lastChange = -Infinity;
  private overSince = -1;
  private okSince = -1;
  private probeDelay: number;
  private lastUpAt = -Infinity;
  private lastUpFrom = 0;
  private probeJudged = true;
  // effectiveness of down steps
  private pendingFrom = 0;
  private pendingTo = 0;
  private pendingLoad = 0;
  private pending = false;
  private ineffective = 0;
  private revertScale = 0;
  private blockDownUntil = -Infinity;
  private blockMs = 20000;
  private started = false;

  constructor(opts: ControllerOptions) {
    this.o = {
      windowSize: opts.windowSize ?? 20,
      minSamples: opts.minSamples ?? 6,
      overFactor: opts.overFactor ?? 1.25,
      overHoldMs: opts.overHoldMs ?? 500,
      okFactor: opts.okFactor ?? 1.1,
      headroomFactor: opts.headroomFactor ?? 0.75,
      changeIntervalMs: opts.changeIntervalMs ?? 500,
      warmupMs: opts.warmupMs ?? 3000,
      gapMs: opts.gapMs ?? 1000,
      probeDelayMs: opts.probeDelayMs ?? 2000,
      probeDelayMaxMs: opts.probeDelayMaxMs ?? 60000,
      failWindowMs: opts.failWindowMs ?? 3000,
      upStep: opts.upStep ?? 1.05,
    };
    this.minScale = opts.minScale;
    this.maxScale = Math.max(opts.minScale, opts.maxScale);
    this.scale = clamp(opts.scale ?? this.maxScale, this.minScale, this.maxScale);
    this.targetMs = opts.targetMs ?? 1000 / 60;
    this.buf = new Float64Array(this.o.windowSize);
    this.tmp = new Float64Array(this.o.windowSize);
    this.probeDelay = this.o.probeDelayMs;
  }

  /** Ignore samples until `now + ms` (loading, teleport, settings change). */
  hold(now: number, ms: number): void {
    this.holdUntil = Math.max(this.holdUntil, now + ms);
    this.clearWindow();
  }

  /** New limits (quality change / window resize). Returns true when the scale changed. */
  setLimits(minScale: number, maxScale: number): boolean {
    this.minScale = minScale;
    this.maxScale = Math.max(minScale, maxScale);
    const s = clamp(this.scale, this.minScale, this.maxScale);
    if (s === this.scale) return false;
    this.scale = s;
    return true;
  }

  /** Start over at `scale` (default: the maximum), with a warm-up. */
  reset(now: number, scale = this.maxScale): void {
    this.scale = clamp(scale, this.minScale, this.maxScale);
    this.pending = false;
    this.ineffective = 0;
    this.resolutionIneffective = false;
    this.blockDownUntil = -Infinity;
    this.blockMs = 20000;
    this.probeDelay = this.o.probeDelayMs;
    this.probeJudged = true;
    this.lastUpAt = -Infinity;
    this.lastChange = -Infinity;
    this.hold(now, this.o.warmupMs);
  }

  /**
   * Feed one frame interval. Returns true when `scale` changed (caller applies it).
   * Allocation free.
   */
  sample(dtMs: number, now: number): boolean {
    if (!this.started) {
      this.started = true;
      this.hold(now, this.o.warmupMs);
      return false;
    }
    if (!(dtMs > 0)) return false;
    if (dtMs > this.o.gapMs) {
      // paused / hidden / loading: not a measure of rendering cost
      this.hold(now, 1000);
      return false;
    }
    if (now < this.holdUntil) return false;
    this.buf[this.head] = dtMs;
    this.head = (this.head + 1) % this.buf.length;
    if (this.count < this.buf.length) this.count++;
    if (this.count < this.o.minSamples) return false;
    const load = (this.load = this.robustMean());
    if (!this.enabled) return false;
    const target = this.targetMs;

    // judge the last down step once its window is filled
    if (this.pending) {
      this.pending = false;
      const expected = 1 - (this.pendingTo / this.pendingFrom) ** 2; // fraction of pixels removed
      const achieved = expected > 0 ? (1 - load / this.pendingLoad) / expected : 1;
      if (achieved < 0.25) this.ineffective++;
      else this.ineffective = 0;
      if (this.ineffective >= 2) {
        // resolution is not what limits this frame: give the sharpness back
        this.ineffective = 0;
        this.resolutionIneffective = true;
        this.blockDownUntil = now + this.blockMs;
        this.blockMs = Math.min(this.blockMs * 2, 160000);
        return this.change(now, clamp(this.revertScale, this.minScale, this.maxScale), false);
      }
    }
    if (this.resolutionIneffective && now >= this.blockDownUntil) this.resolutionIneffective = false;

    // a probe that has held for failWindowMs succeeded
    if (!this.probeJudged && now - this.lastUpAt > this.o.failWindowMs) {
      this.probeJudged = true;
      this.probeDelay = Math.max(this.o.probeDelayMs, this.probeDelay / 2);
    }

    const over = load > this.o.overFactor * target;
    if (over) {
      if (this.overSince < 0) this.overSince = now;
    } else this.overSince = -1;
    const ok = load <= this.o.okFactor * target;
    if (ok) {
      if (this.okSince < 0) this.okSince = now;
    } else this.okSince = -1;

    if (now - this.lastChange < this.o.changeIntervalMs) return false;

    if (over && now - this.overSince >= this.o.overHoldMs && this.scale > this.minScale && now >= this.blockDownUntil) {
      if (!this.probeJudged && now - this.lastUpAt <= this.o.failWindowMs) {
        // the last probe was too much: go back exactly, wait longer next time
        this.probeJudged = true;
        this.probeDelay = Math.min(this.o.probeDelayMaxMs, this.probeDelay * 2);
        return this.change(now, this.lastUpFrom, false);
      }
      const f = clamp(Math.sqrt(target / load), 0.8, 0.95);
      const next = Math.max(this.minScale, this.scale * f);
      if (this.ineffective === 0) this.revertScale = this.scale;
      this.pending = true;
      this.pendingFrom = this.scale;
      this.pendingTo = next;
      this.pendingLoad = load;
      return this.change(now, next, false);
    }

    if (this.okSince >= 0 && this.scale < this.maxScale) {
      const headroom = load < this.o.headroomFactor * target;
      const wait = headroom ? this.o.changeIntervalMs : this.probeDelay;
      if (now - this.okSince >= wait && now - this.lastChange >= wait) {
        const next = Math.min(this.maxScale, this.scale * (headroom ? 1.1 : this.o.upStep));
        this.ineffective = 0;
        return this.change(now, next, true);
      }
    }
    return false;
  }

  private change(now: number, next: number, up: boolean): boolean {
    if (up) {
      this.lastUpAt = now;
      this.lastUpFrom = this.scale;
      this.probeJudged = false;
    }
    if (!up) this.okSince = -1;
    const changed = Math.abs(next - this.scale) > 1e-6;
    this.scale = next;
    this.lastChange = now;
    this.overSince = -1;
    this.okSince = -1;
    this.clearWindow();
    if (changed) this.changes++;
    return changed;
  }

  private clearWindow(): void {
    this.count = 0;
    this.head = 0;
  }

  /** mean of the window after clamping each sample to 2× the median */
  private robustMean(): number {
    const n = this.count;
    const t = this.tmp;
    for (let i = 0; i < n; i++) {
      // insertion sort (n ≤ ~30)
      const v = this.buf[i];
      let j = i - 1;
      while (j >= 0 && t[j] > v) {
        t[j + 1] = t[j];
        j--;
      }
      t[j + 1] = v;
    }
    const med = n & 1 ? t[n >> 1] : 0.5 * (t[(n >> 1) - 1] + t[n >> 1]);
    const cap = 2 * med;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Math.min(t[i], cap);
    return sum / n;
  }
}

/**
 * Display refresh estimate from frame intervals: counts intervals that sit within ±7 % of a standard
 * refresh period; the fastest rate seen ≥ 30 times wins. Never lowers the estimate (call reset()).
 */
export class RefreshEstimator {
  hz = 60;
  private static readonly RATES = [60, 75, 90, 120, 144];
  private readonly counts = new Float64Array(RefreshEstimator.RATES.length);

  sample(dtMs: number): void {
    const R = RefreshEstimator.RATES;
    for (let i = 0; i < R.length; i++) {
      const p = 1000 / R[i];
      if (Math.abs(dtMs - p) < 0.07 * p) {
        this.counts[i]++;
        if (this.counts[i] >= 30 && R[i] > this.hz) this.hz = R[i];
        return;
      }
    }
  }
  reset(): void {
    this.hz = 60;
    this.counts.fill(0);
  }
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}
