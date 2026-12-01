/**
 * Performance governor: picks sensible defaults for the device, keeps the
 * frame rate up by scaling the render resolution, and measures where the
 * frame time goes.
 *
 * Per frame (allocation free): beginFrame() … section('x')() … endFrame().
 * On demand: audit(scene, camera), longFrames(), snapshot(). `window.__perf` is the instance.
 */
import * as THREE from 'three';
import type { Quality, Settings } from '../core/types';
import { auditScene, type AuditOptions, type AuditResult } from './audit';
import { ResolutionController, RefreshEstimator } from './controller';
import { defaultsFor, detectDevice, deviceLabel, type DeviceInfo } from './device';
import { GpuTimer } from './gpuTimer';

export { auditScene } from './audit';
export { ResolutionController } from './controller';
export { classifyGpu, detectDevice, defaultsFor } from './device';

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
  /** smoothed CPU ms from beginFrame to endFrame */
  cpuMs?: number;
  /** smoothed GPU ms per frame (EXT_disjoint_timer_query_webgl2), NaN when unavailable */
  gpuMs?: number;
  /** dynamic-resolution range and state */
  scaleMin?: number;
  scaleMax?: number;
  dynamic?: boolean;
  /** frame-rate target and detected display refresh */
  targetFps?: number;
  refreshHz?: number;
  /** true while lowering the resolution was found not to help (CPU / vertex bound) */
  notPixelBound?: boolean;
  /** drawing buffer size in device pixels */
  bufferW?: number;
  bufferH?: number;
  geometries?: number;
  textures?: number;
  programs?: number;
  /** used JS heap (Chromium only), MB; NaN when unknown */
  heapMB?: number;
  /** device tier, e.g. 'phone' */
  tier?: string;
}

export interface LongFrame {
  /** seconds since the governor started */
  t: number;
  /** frame interval, CPU (begin→end), GPU (if known), time outside the frame (async tasks, GC, workers' messages…) */
  ms: number;
  cpuMs: number;
  gpuMs: number;
  outsideMs: number;
  pixelRatio: number;
  drawCalls: number;
  triangles: number;
  sections: Record<string, number>;
  note: string;
}

/** Same caps as main.ts PIXEL_RATIO_CAP. */
const QUALITY_CAP: Record<Quality, number> = { low: 1, medium: 1.5, high: 2 };
/** never render fewer pixels than ~640×360 (unless the cap is lower), never below 0.5 × CSS pixels */
const MIN_PIXELS = 640 * 360;
const LONG_FRAME_MS = 50;
const LONG_RING = 20;
const OVERLAY_INTERVAL_MS = 330;

/** localStorage key of src/ui/settings.ts (to tell a first-time player from a returning one) */
export const SETTINGS_STORAGE_KEY = 'world-drive.settings';

class Section {
  start = 0;
  cur = 0;
  smooth = 0;
  readonly end: () => void;
  constructor(readonly name: string) {
    this.end = () => {
      this.cur += performance.now() - this.start;
    };
  }
}

interface LongSlot extends LongFrame {
  used: boolean;
}

export class PerfGovernor {
  readonly stats: PerfStats = {
    fps: 60,
    frameMs: 16.7,
    worstMs: 16.7,
    pixelRatio: 1,
    drawCalls: 0,
    triangles: 0,
    sections: {},
    cpuMs: 0,
    gpuMs: NaN,
    scaleMin: 0.5,
    scaleMax: 1,
    dynamic: true,
    targetFps: 60,
    refreshHz: 60,
    notPixelBound: false,
    bufferW: 0,
    bufferH: 0,
    geometries: 0,
    textures: 0,
    programs: 0,
    heapMB: NaN,
    tier: '',
  };
  readonly device: DeviceInfo;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly ctrl: ResolutionController;
  private readonly refresh = new RefreshEstimator();
  private readonly gpu: GpuTimer;
  private readonly sectionMap = new Map<string, Section>();
  private readonly sectionList: Section[] = [];
  private readonly ring: LongSlot[] = [];
  private ringHead = 0;
  private quality: Quality = 'medium';
  private dynamic = true;
  private maxFps = 60;
  private beginAt = 0;
  private lastEnd = 0;
  private readonly t0 = performance.now();
  private secondStart = 0;
  private secondWorst = 0;
  private limitsCheckAt = 0;
  private overlay: HTMLDivElement | null = null;
  private overlayAt = 0;
  private frameNote = '';
  private readonly size = new THREE.Vector2();
  private inFrame = false;

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;
    this.device = detectDevice(renderer.getContext());
    this.stats.tier = this.device.tier;
    this.gpu = new GpuTimer(renderer.getContext());
    // count mirrors + shadow + main pass of a frame together (reset in beginFrame)
    renderer.info.autoReset = false;
    const max = this.maxScale();
    this.ctrl = new ResolutionController({ minScale: this.minScale(max), maxScale: max, scale: Math.min(max, renderer.getPixelRatio()) });
    for (let i = 0; i < LONG_RING; i++)
      this.ring.push({ used: false, t: 0, ms: 0, cpuMs: 0, gpuMs: NaN, outsideMs: 0, pixelRatio: 0, drawCalls: 0, triangles: 0, sections: {}, note: '' });
    this.syncStats();
    (window as unknown as { __perf?: PerfGovernor }).__perf = this;
  }

  /** Defaults for a first-time player on this device (phone → lower quality, fewer extras). */
  static deviceDefaults(): Partial<Settings> {
    return defaultsFor(detectDevice());
  }

  /** Device info (tier, GPU string, cores, memory…) without a governor instance. */
  static device(): DeviceInfo {
    return detectDevice();
  }

  /**
   * Settings for this page load: `loaded` (from loadSettings()) unchanged for a returning player, with the
   * device defaults merged over it for a first-time player (nothing stored under SETTINGS_STORAGE_KEY).
   * The result is not persisted, so detection keeps applying until the player changes a setting.
   */
  static applyDeviceDefaults(loaded: Settings, hasStored = PerfGovernor.hasStoredSettings()): Settings {
    return hasStored ? loaded : { ...loaded, ...PerfGovernor.deviceDefaults() };
  }

  static hasStoredSettings(): boolean {
    try {
      return localStorage.getItem(SETTINGS_STORAGE_KEY) !== null;
    } catch {
      return false;
    }
  }

  /** Upper bound of the render scale for a quality level on this device. */
  setQuality(q: Quality): void {
    this.quality = q;
    const max = this.maxScale();
    this.ctrl.setLimits(this.minScale(max), max);
    // fresh start at the new cap (main.ts has just set the cap itself), after a short warm-up
    this.ctrl.reset(performance.now(), max);
    this.apply();
  }

  /** Dynamic resolution on/off (on by default). Off → the quality cap. */
  setDynamicResolution(on: boolean): void {
    this.dynamic = on;
    this.ctrl.enabled = on;
    if (!on) this.ctrl.reset(performance.now(), this.ctrl.maxScale);
    this.apply();
  }

  /** Highest frame rate to aim for (default 60; the display rate is used when lower). */
  setTargetFps(fps: number): void {
    this.maxFps = Math.max(20, fps);
  }

  /** Ignore frame times for `ms` (e.g. after a teleport / world rebuild). Gaps > 1 s are detected anyway. */
  hold(ms: number): void {
    this.ctrl.hold(performance.now(), ms);
  }

  /** Annotate the current frame (shown in the long-frame log), e.g. perf.note('chunk build'). */
  note(text: string): void {
    this.frameNote = text;
  }

  /** Call at the start / end of every rendered frame. `endFrame` may change the renderer's pixel ratio. */
  beginFrame(): void {
    this.beginAt = performance.now();
    this.inFrame = true;
    this.renderer.info.reset();
    this.gpu.begin();
  }

  endFrame(): void {
    if (!this.inFrame) return;
    this.inFrame = false;
    const now = performance.now();
    this.gpu.end();
    const st = this.stats;
    const cpu = now - this.beginAt;
    const dt = this.lastEnd > 0 ? now - this.lastEnd : 0;
    this.lastEnd = now;
    const info = this.renderer.info;
    st.drawCalls = info.render.calls;
    st.triangles = info.render.triangles;
    st.cpuMs = st.cpuMs! + (cpu - st.cpuMs!) * 0.1;
    st.gpuMs = this.gpu.ms;

    // sections
    let note = this.frameNote;
    const long = dt > LONG_FRAME_MS;
    for (let i = 0; i < this.sectionList.length; i++) {
      const s = this.sectionList[i];
      s.smooth += (s.cur - s.smooth) * 0.1;
      st.sections[s.name] = s.smooth;
      if (long && !note && s.cur > 20 && /chunk|build|stream|load|world/i.test(s.name)) note = 'chunk build';
    }
    if (long) this.recordLong(now, dt, cpu, note);
    for (let i = 0; i < this.sectionList.length; i++) this.sectionList[i].cur = 0;
    this.frameNote = '';

    if (dt > 0) {
      if (dt < 1000) {
        st.frameMs += (dt - st.frameMs) * 0.1;
        st.fps = 1000 / st.frameMs;
        if (dt > this.secondWorst) this.secondWorst = dt;
      }
      this.refresh.sample(dt);
    }
    if (now - this.secondStart >= 1000) {
      st.worstMs = this.secondWorst || st.frameMs;
      this.secondWorst = 0;
      this.secondStart = now;
    }

    // resolution
    if (now >= this.limitsCheckAt) {
      // window resize / dpr change (zoom, moving the window to another screen)
      this.limitsCheckAt = now + 1000;
      const max = this.maxScale();
      if (this.ctrl.setLimits(this.minScale(max), max)) this.apply();
      st.refreshHz = this.refresh.hz;
      st.targetFps = Math.min(this.refresh.hz, this.maxFps);
      this.ctrl.targetMs = 1000 / st.targetFps;
      const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      st.heapMB = mem ? mem.usedJSHeapSize / 1048576 : NaN;
      st.geometries = info.memory.geometries;
      st.textures = info.memory.textures;
      st.programs = info.programs?.length ?? 0;
    }
    if (dt > 0 && this.ctrl.sample(dt, now)) this.apply();
    else if (this.renderer.getPixelRatio() !== this.ctrl.scale) this.apply(); // someone else changed it
    st.notPixelBound = this.ctrl.resolutionIneffective;

    if (this.overlay && now - this.overlayAt >= OVERLAY_INTERVAL_MS) {
      this.overlayAt = now;
      this.overlay.textContent = this.overlayText();
    }
  }

  /** Time a named section of the frame: const end = perf.section('traffic'); …; end(); */
  section(name: string): () => void {
    let s = this.sectionMap.get(name);
    if (!s) {
      s = new Section(name);
      this.sectionMap.set(name, s);
      this.sectionList.push(s);
      this.stats.sections[name] = 0;
    }
    s.start = performance.now();
    return s.end;
  }

  /** Run `fn` as a timed section (convenience; the closure passed in may allocate). */
  time<T>(name: string, fn: () => T): T {
    const end = this.section(name);
    try {
      return fn();
    } finally {
      end();
    }
  }

  /** The last ~20 frames that took > 50 ms, oldest first, with their per-section breakdown. */
  longFrames(): LongFrame[] {
    const out: LongFrame[] = [];
    for (let i = 0; i < LONG_RING; i++) {
      const s = this.ring[(this.ringHead + i) % LONG_RING];
      if (!s.used) continue;
      const { used: _u, ...rest } = s;
      out.push({ ...rest, sections: { ...s.sections } });
    }
    return out;
  }

  /** Plain JSON copy of the stats, device and controller state (for remote diagnosis). */
  snapshot(): Record<string, unknown> {
    const r = (v: number | undefined, d = 1) => (v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
    const st = this.stats;
    const sections: Record<string, number | null> = {};
    for (const s of this.sectionList) sections[s.name] = r(s.smooth, 2);
    return {
      fps: r(st.fps),
      frameMs: r(st.frameMs),
      worstMs: r(st.worstMs),
      cpuMs: r(st.cpuMs),
      gpuMs: r(st.gpuMs),
      gpuTimer: this.gpu.supported,
      pixelRatio: r(st.pixelRatio, 3),
      scaleMin: r(st.scaleMin, 3),
      scaleMax: r(st.scaleMax, 3),
      buffer: [st.bufferW, st.bufferH],
      dynamic: this.dynamic,
      controller: { load: r(this.ctrl.load), targetMs: r(this.ctrl.targetMs), changes: this.ctrl.changes, notPixelBound: this.ctrl.resolutionIneffective },
      refreshHz: st.refreshHz,
      drawCalls: st.drawCalls,
      triangles: st.triangles,
      geometries: st.geometries,
      textures: st.textures,
      programs: st.programs,
      heapMB: r(st.heapMB),
      sections,
      quality: this.quality,
      device: { ...this.device, label: deviceLabel(this.device), defaults: defaultsFor(this.device) },
      longFrames: this.longFrames().length,
    };
  }

  /** Developer tool: triangles / draw calls per category, visible vs total, overdraw estimate. */
  audit(scene: THREE.Scene, camera: THREE.Camera, opts?: AuditOptions): AuditResult {
    return auditScene(this.renderer, scene, camera, opts);
  }

  /** Show / hide the on-screen stats overlay. */
  setOverlay(on: boolean): void {
    if (!on) {
      this.overlay?.remove();
      this.overlay = null;
      return;
    }
    if (this.overlay || typeof document === 'undefined') return;
    const el = document.createElement('div');
    el.className = 'wd-perf';
    el.setAttribute('aria-hidden', 'true');
    const s = el.style;
    s.position = 'fixed';
    // top-right, below the minimap / cluster (phones in landscape keep both in the top corners)
    s.top = 'calc(env(safe-area-inset-top, 0px) + 136px)';
    s.right = 'calc(env(safe-area-inset-right, 0px) + 6px)';
    s.zIndex = '9999';
    s.pointerEvents = 'none';
    s.userSelect = 'none';
    s.whiteSpace = 'pre';
    s.font = '10px/1.3 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    s.color = '#e9f2ea';
    s.background = 'rgba(0, 0, 0, 0.55)';
    s.padding = '3px 6px';
    s.borderRadius = '4px';
    s.textShadow = '0 1px 1px #000';
    el.textContent = this.overlayText();
    document.body.appendChild(el);
    this.overlay = el;
  }

  dispose(): void {
    this.setOverlay(false);
    this.gpu.dispose();
    this.renderer.info.autoReset = true;
    const w = window as unknown as { __perf?: PerfGovernor };
    if (w.__perf === this) delete w.__perf;
  }

  // ───────────── internals ─────────────

  private maxScale(): number {
    return Math.min(window.devicePixelRatio || 1, QUALITY_CAP[this.quality]);
  }

  private minScale(max: number): number {
    this.renderer.getSize(this.size);
    const px = Math.max(1, this.size.x * this.size.y);
    return Math.min(max, Math.max(0.5, Math.sqrt(MIN_PIXELS / px)));
  }

  private apply(): void {
    const target = this.dynamic ? this.ctrl.scale : this.ctrl.maxScale;
    if (this.renderer.getPixelRatio() !== target) this.renderer.setPixelRatio(target);
    const st = this.stats;
    st.pixelRatio = target;
    st.scaleMin = this.ctrl.minScale;
    st.scaleMax = this.ctrl.maxScale;
    st.dynamic = this.dynamic;
    this.syncStats();
  }

  private syncStats(): void {
    const st = this.stats;
    st.pixelRatio = this.renderer.getPixelRatio();
    st.scaleMin = this.ctrl.minScale;
    st.scaleMax = this.ctrl.maxScale;
    this.renderer.getSize(this.size);
    st.bufferW = Math.floor(this.size.x * st.pixelRatio);
    st.bufferH = Math.floor(this.size.y * st.pixelRatio);
  }

  private recordLong(now: number, dt: number, cpu: number, note: string): void {
    const s = this.ring[this.ringHead];
    this.ringHead = (this.ringHead + 1) % LONG_RING;
    const gpu = this.gpu.lastMs;
    const outside = Math.max(0, dt - cpu - (Number.isFinite(gpu) ? gpu : 0));
    if (!note && outside > 30 && outside > 0.5 * dt) note = Number.isFinite(gpu) ? 'outside frame: async/GC' : 'outside frame: GPU/async/GC';
    s.used = true;
    s.t = Math.round((now - this.t0) / 100) / 10;
    s.ms = Math.round(dt * 10) / 10;
    s.cpuMs = Math.round(cpu * 10) / 10;
    s.gpuMs = Number.isFinite(gpu) ? Math.round(gpu * 10) / 10 : NaN;
    s.outsideMs = Math.round(outside * 10) / 10;
    s.pixelRatio = this.ctrl.scale;
    s.drawCalls = this.stats.drawCalls;
    s.triangles = this.stats.triangles;
    for (const k in s.sections) s.sections[k] = 0;
    for (let i = 0; i < this.sectionList.length; i++) {
      const sec = this.sectionList[i];
      if (sec.cur > 0.05 || sec.name in s.sections) s.sections[sec.name] = Math.round(sec.cur * 10) / 10;
    }
    s.note = note;
  }

  private overlayText(): string {
    const st = this.stats;
    const f = (v: number | undefined, d = 1) => (v === undefined || !Number.isFinite(v) ? '–' : v.toFixed(d));
    const gpu = Number.isFinite(st.gpuMs) ? ` gpu ${f(st.gpuMs)}` : '';
    const lines = [
      `${f(st.fps, 0)} fps ${f(st.frameMs)} ms  worst ${f(st.worstMs, 0)}`,
      `cpu ${f(st.cpuMs)}${gpu}  target ${st.targetFps}/${st.refreshHz}Hz`,
      `scale ${f(st.pixelRatio, 2)} [${f(st.scaleMin, 2)}–${f(st.scaleMax, 2)}]${this.dynamic ? '' : ' fixed'}${st.notPixelBound ? ' !px' : ''}`,
      `${st.bufferW}×${st.bufferH} ${this.quality}`,
      `draws ${st.drawCalls}  tris ${fmtCount(st.triangles)}`,
      `geo ${st.geometries} tex ${st.textures} prg ${st.programs}${Number.isFinite(st.heapMB) ? ` heap ${f(st.heapMB, 0)}M` : ''}`,
    ];
    const top = this.sectionList
      .filter((s) => s.smooth >= 0.05)
      .sort((a, b) => b.smooth - a.smooth)
      .slice(0, 4);
    for (let i = 0; i < top.length; i += 2) lines.push(top.slice(i, i + 2).map((s) => `${s.name.slice(0, 9)} ${s.smooth.toFixed(1)}`).join('  '));
    const lf = this.longFrames();
    if (lf.length) {
      const l = lf[lf.length - 1];
      lines.push(`long ${lf.length}: ${l.ms.toFixed(0)}ms${l.note ? ' ' + l.note.slice(0, 14) : ''}`);
    }
    lines.push(deviceLabel(this.device));
    return lines.join('\n');
  }
}

function fmtCount(n: number): string {
  return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(0) + 'k' : String(n);
}
