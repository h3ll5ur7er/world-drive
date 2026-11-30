/**
 * Round analogue dial drawn on a canvas. The static face (ticks, numbers,
 * redline) is pre-rendered into an offscreen canvas; per update only the value
 * arc + needle are redrawn, and only when the value moved noticeably.
 */

export interface GaugeOptions {
  max: number;
  majorStep: number;
  minorStep: number;
  /** value → printed number (e.g. rpm / 1000) */
  labelDiv: number;
  redFrom?: number;
  /** minimum change (in value units) that triggers a redraw */
  epsilon: number;
  caption: string;
}

const A0 = Math.PI * 0.75;
const SWEEP = Math.PI * 1.5;

export class Gauge {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private face: HTMLCanvasElement;
  private opt: GaugeOptions;
  private size = 0;
  private dpr = 1;
  private shown = NaN;
  private value = 0;
  private ro: ResizeObserver;

  constructor(opt: GaugeOptions) {
    this.opt = opt;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'wd-gauge-canvas';
    this.ctx = this.canvas.getContext('2d')!;
    this.face = document.createElement('canvas');
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.canvas);
  }

  setOptions(opt: Partial<GaugeOptions>): void {
    this.opt = { ...this.opt, ...opt };
    this.renderFace();
    this.shown = NaN;
    this.draw();
  }

  set(v: number): void {
    this.value = v;
    if (!(Math.abs(v - this.shown) < this.opt.epsilon)) this.draw();
  }

  private resize(): void {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.size = Math.max(1, Math.round(r.width));
    const px = Math.round(this.size * this.dpr);
    this.canvas.width = this.canvas.height = px;
    this.face.width = this.face.height = px;
    this.renderFace();
    this.shown = NaN;
    this.draw();
  }

  private ang(v: number): number {
    return A0 + SWEEP * Math.max(0, Math.min(1, v / this.opt.max));
  }

  private renderFace(): void {
    const s = this.size;
    if (s < 2) return;
    const c = this.face.getContext('2d')!;
    const o = this.opt;
    const r = s / 2;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, s, s);
    c.translate(r, r);
    // disc
    const g = c.createRadialGradient(0, -r * 0.3, r * 0.1, 0, 0, r);
    g.addColorStop(0, 'rgba(30,36,46,0.78)');
    g.addColorStop(1, 'rgba(8,10,14,0.86)');
    c.fillStyle = g;
    c.beginPath();
    c.arc(0, 0, r - 1, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.14)';
    c.lineWidth = 1;
    c.stroke();
    // track
    const tr = r * 0.8;
    c.lineCap = 'butt';
    c.strokeStyle = 'rgba(255,255,255,0.08)';
    c.lineWidth = r * 0.075;
    c.beginPath();
    c.arc(0, 0, tr, A0, A0 + SWEEP);
    c.stroke();
    // red zone
    if (o.redFrom !== undefined && o.redFrom < o.max) {
      c.strokeStyle = 'rgba(255,59,48,0.85)';
      c.lineWidth = r * 0.075;
      c.beginPath();
      c.arc(0, 0, tr, this.ang(o.redFrom), A0 + SWEEP);
      c.stroke();
    }
    // ticks
    const tickOuter = r * 0.92;
    for (let v = 0; v <= o.max + 1e-6; v += o.minorStep) {
      const major = Math.abs(v / o.majorStep - Math.round(v / o.majorStep)) < 1e-6;
      const a = this.ang(v);
      const inner = major ? r * 0.84 : r * 0.88;
      const red = o.redFrom !== undefined && v >= o.redFrom - 1e-6;
      c.strokeStyle = red ? 'rgba(255,99,88,0.95)' : major ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.35)';
      c.lineWidth = major ? Math.max(1.5, r * 0.022) : 1;
      c.beginPath();
      c.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
      c.lineTo(Math.cos(a) * tickOuter, Math.sin(a) * tickOuter);
      c.stroke();
      if (major) {
        const lr = r * 0.69;
        c.fillStyle = red ? '#ff8a80' : 'rgba(255,255,255,0.78)';
        c.font = `600 ${Math.round(r * 0.12)}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.fillText(String(Math.round(v / o.labelDiv)), Math.cos(a) * lr, Math.sin(a) * lr);
      }
    }
    // caption at the bottom opening
    c.fillStyle = 'rgba(255,255,255,0.42)';
    c.font = `600 ${Math.round(r * 0.1)}px ui-sans-serif, system-ui, sans-serif`;
    c.textAlign = 'center';
    c.fillText(o.caption, 0, r * 0.78);
  }

  private draw(): void {
    const s = this.size;
    if (s < 2) return;
    const c = this.ctx;
    const v = this.value;
    this.shown = v;
    const r = s / 2;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.drawImage(this.face, 0, 0);
    c.setTransform(this.dpr, 0, 0, this.dpr, r * this.dpr, r * this.dpr);
    const a = this.ang(v);
    const red = this.opt.redFrom !== undefined && v >= this.opt.redFrom;
    // value arc
    if (v > 0) {
      c.lineCap = 'butt';
      c.strokeStyle = red ? '#ff3b30' : '#38bdf8';
      c.lineWidth = r * 0.075;
      c.beginPath();
      c.arc(0, 0, r * 0.8, A0, a);
      c.stroke();
    }
    // needle
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    c.lineCap = 'round';
    c.strokeStyle = red ? '#ff6b5e' : '#ff7a1a';
    c.lineWidth = Math.max(2, r * 0.035);
    c.shadowColor = 'rgba(255,122,26,0.7)';
    c.shadowBlur = r * 0.08;
    c.beginPath();
    c.moveTo(ca * r * 0.5, sa * r * 0.5);
    c.lineTo(ca * r * 0.9, sa * r * 0.9);
    c.stroke();
    c.shadowBlur = 0;
  }

  dispose(): void {
    this.ro.disconnect();
  }
}
