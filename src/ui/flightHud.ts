/**
 * Flight instruments: one canvas "primary flight display" (attitude with pitch
 * ladder and bank scale, speed tape with stall / rotate / max markings,
 * altitude tape + vertical speed, heading tape with the destination bug,
 * ILS-style localizer / glide-path diamonds on approach), a DOM systems column
 * (throttle, flaps, gear, brakes, phase), a top strip (destination, message,
 * runway) and overlays (STALL, landing score, crashed).
 * The state is mutated in place every frame: the canvas is only redrawn when a
 * quantized value changes, number labels come from caches, nothing allocates
 * in steady state.
 */
import type { FlightHudState } from '../flight/types';
import { h } from './dom';

const R2D = 180 / Math.PI;

const strCache = new Map<number, string>();
/** integer → string without allocating after the first time */
function ns(n: number): string {
  let s = strCache.get(n);
  if (s === undefined) {
    s = String(n);
    if (strCache.size < 20000) strCache.set(n, s);
  }
  return s;
}
const oneDec = new Map<number, string>();
/** value with one decimal, cached by tenths */
function ns1(v: number): string {
  const q = Math.round(v * 10);
  let s = oneDec.get(q);
  if (s === undefined) {
    s = (q / 10).toFixed(1);
    if (oneDec.size < 5000) oneDec.set(q, s);
  }
  return s;
}
const HDG3: string[] = [];
for (let i = 0; i < 360; i++) HDG3.push(String(i).padStart(3, '0'));
const HDG_LABEL: string[] = [];
for (let i = 0; i < 36; i++) HDG_LABEL.push(i === 0 ? 'N' : i === 9 ? 'E' : i === 18 ? 'S' : i === 27 ? 'W' : String(i));

const fontCache = new Map<number, string>();
/** cached CSS font string (px rounded to 0.5, weight, mono) */
function fontStr(px: number, w: number, mono = false): string {
  const k = Math.round(px * 2) * 10000 + w * 2 + (mono ? 1 : 0);
  let f = fontCache.get(k);
  if (f === undefined) {
    f = `${w} ${Math.round(px * 2) / 2}px ${mono ? 'ui-monospace, Menlo, Consolas, monospace' : 'ui-sans-serif, system-ui, sans-serif'}`;
    fontCache.set(k, f);
  }
  return f;
}

class T {
  private v = '\u0000';
  constructor(readonly el: HTMLElement) {}
  set(s: string): void {
    if (s === this.v) return;
    this.v = s;
    this.el.textContent = s;
  }
}
class F {
  private v: boolean | null = null;
  constructor(
    readonly el: HTMLElement,
    private cls: string,
  ) {}
  set(on: boolean): void {
    if (on === this.v) return;
    this.v = on;
    if (this.cls === 'hidden') this.el.hidden = !on;
    else this.el.classList.toggle(this.cls, on);
  }
}

export class FlightHud {
  readonly el: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private cw = 0;
  private ch = 0;
  private dpr = 1;
  private ro: ResizeObserver;
  private dirty = true;
  // last drawn (quantized)
  private q = new Float64Array(12).fill(NaN);
  private shown: F;
  // systems
  private thrFill: HTMLElement;
  private thrQ = -1;
  private thrTxt: T;
  private flapsTxt: T;
  private gearTxt: T;
  private gearF: F;
  private brakeF: F;
  private phaseTxt: T;
  private engF: F;
  private gTxt: T;
  // strip
  private destCode: T;
  private destName: T;
  private destDist: T;
  private destQ = NaN;
  private destBox: F;
  private msg: T;
  private msgF: F;
  private appr: T;
  private apprF: F;
  private apprQ = NaN;
  // overlays
  private stallF: F;
  private scoreBox: HTMLElement;
  private scoreF: F;
  private scoreQ = -2;
  private crashF: F;
  private metric = true;

  constructor() {
    this.canvas = h('canvas', { class: 'wd-fl-pfd', 'aria-hidden': 'true' });
    this.ctx = this.canvas.getContext('2d')!;
    this.thrFill = h('span', { class: 'wd-fl-thr-fill' });
    const thrTxt = h('span', { class: 'wd-fl-v' });
    this.thrTxt = new T(thrTxt);
    const flaps = h('span', { class: 'wd-fl-v' });
    this.flapsTxt = new T(flaps);
    const gear = h('span', { class: 'wd-fl-v' });
    this.gearTxt = new T(gear);
    const gearRow = h('div', { class: 'wd-fl-row wd-fl-gear' }, h('span', { class: 'wd-fl-l', text: 'GEAR' }), gear);
    this.gearF = new F(gearRow, 'is-down');
    const brakeRow = h('div', { class: 'wd-fl-row wd-fl-brk' }, h('span', { class: 'wd-fl-l', text: 'BRAKES' }), h('span', { class: 'wd-fl-v', text: 'SET' }));
    this.brakeF = new F(brakeRow, 'is-on');
    const phase = h('span', { class: 'wd-fl-phase' });
    this.phaseTxt = new T(phase);
    const eng = h('span', { class: 'wd-fl-eng', text: 'ENGINE OFF' });
    this.engF = new F(eng, 'hidden');
    const gv = h('span', { class: 'wd-fl-v' });
    this.gTxt = new T(gv);
    const sys = h(
      'div',
      { class: 'wd-fl-sys' },
      phase,
      h('div', { class: 'wd-fl-row' }, h('span', { class: 'wd-fl-l', text: 'THR' }), h('span', { class: 'wd-fl-thr' }, this.thrFill), thrTxt),
      h('div', { class: 'wd-fl-row' }, h('span', { class: 'wd-fl-l', text: 'FLAPS' }), flaps),
      gearRow,
      brakeRow,
      h('div', { class: 'wd-fl-row wd-fl-grow' }, h('span', { class: 'wd-fl-l', text: 'G' }), gv),
      eng,
    );
    const panel = h('div', { class: 'wd-fl-panel' }, this.canvas, sys);

    // strip
    const code = h('span', { class: 'wd-fl-code' });
    const name = h('span', { class: 'wd-fl-name' });
    const dist = h('span', { class: 'wd-fl-dist' });
    this.destCode = new T(code);
    this.destName = new T(name);
    this.destDist = new T(dist);
    const destEl = h('div', { class: 'wd-fl-dest' }, h('span', { class: 'wd-fl-to', text: 'TO' }), code, name, dist);
    this.destBox = new F(destEl, 'hidden');
    const msg = h('div', { class: 'wd-fl-msg', role: 'status', 'aria-live': 'polite' });
    this.msg = new T(msg);
    this.msgF = new F(msg, 'hidden');
    const appr = h('div', { class: 'wd-fl-appr' });
    this.appr = new T(appr);
    this.apprF = new F(appr, 'hidden');
    const strip = h('div', { class: 'wd-fl-strip' }, destEl, appr, msg);

    const stall = h('div', { class: 'wd-fl-stall', role: 'alert', text: 'STALL' });
    this.stallF = new F(stall, 'hidden');
    this.scoreBox = h('div', { class: 'wd-fl-score', role: 'status' });
    this.scoreF = new F(this.scoreBox, 'hidden');
    const crash = h(
      'div',
      { class: 'wd-fl-crash', role: 'alert' },
      h('b', { text: 'Crashed' }),
      h('span', { text: 'The flight is over. Use Reset (⌫ / pause menu → Reset) to start again.' }),
    );
    this.crashF = new F(crash, 'hidden');

    this.el = h('div', { class: 'wd-fl' }, panel, strip, stall, this.scoreBox, crash);
    this.shown = new F(this.el, 'hidden');
    this.shown.set(false);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.canvas);
  }

  get visible(): boolean {
    return !this.el.hidden;
  }

  private resize(): void {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.cw = Math.max(1, Math.round(r.width));
    this.ch = Math.max(1, Math.round(r.height));
    this.canvas.width = Math.round(this.cw * this.dpr);
    this.canvas.height = Math.round(this.ch * this.dpr);
    this.dirty = true;
  }

  update(s: FlightHudState | null, units: 'kmh' | 'mph'): void {
    if (!s) {
      this.shown.set(false);
      return;
    }
    this.shown.set(true);
    const metric = units !== 'mph';
    if (metric !== this.metric) {
      this.metric = metric;
      this.dirty = true;
    }
    const t = s.tel;
    const g = s.guide;
    // ── canvas (redraw on noticeable change)
    const q = this.q;
    const v0 = Math.round(t.airspeed * 4);
    const v1 = Math.round(t.altitude * 2);
    const v2 = Math.round(t.verticalSpeed * 10);
    const v3 = Math.round(t.heading * R2D * 4);
    const v4 = Math.round(t.pitch * R2D * 8);
    const v5 = Math.round(t.roll * R2D * 8);
    const v6 = Math.round(g.bearingDeg * 2);
    const v7 = g.thresholdDistance > 0 ? Math.round(g.lateralDeviation) : -99999;
    const v8 = g.thresholdDistance > 0 ? Math.round(g.glideDeviation * 2) : -99999;
    const v9 = Math.round(s.stallSpeed * 10 + s.rotateSpeed * 1000 + s.maxSpeed * 100000);
    if (this.dirty || q[0] !== v0 || q[1] !== v1 || q[2] !== v2 || q[3] !== v3 || q[4] !== v4 || q[5] !== v5 || q[6] !== v6 || q[7] !== v7 || q[8] !== v8 || q[9] !== v9) {
      q[0] = v0;
      q[1] = v1;
      q[2] = v2;
      q[3] = v3;
      q[4] = v4;
      q[5] = v5;
      q[6] = v6;
      q[7] = v7;
      q[8] = v8;
      q[9] = v9;
      this.dirty = false;
      this.draw(s);
    }
    // ── systems
    const tq = Math.round(Math.max(0, Math.min(1, t.throttle)) * 100);
    if (tq !== this.thrQ) {
      this.thrQ = tq;
      this.thrFill.style.transform = `scaleX(${tq / 100})`;
      this.thrTxt.set(`${ns(tq)}%`);
    }
    this.flapsTxt.set(t.flaps <= 0.001 ? 'UP' : t.flaps <= 1 ? `${ns(Math.round(t.flaps * 100))}%` : ns(Math.round(t.flaps)));
    this.gearTxt.set(t.gearDown ? 'DOWN' : 'UP');
    this.gearF.set(t.gearDown);
    this.brakeF.set(t.wheelBrakes > 0.05);
    this.phaseTxt.set(s.phase.toUpperCase());
    this.engF.set(!t.engineRunning && !t.crashed);
    this.gTxt.set(ns1(t.g));
    // ── strip
    this.destBox.set(g.iata !== '');
    if (g.iata) {
      this.destCode.set(g.iata);
      this.destName.set(g.name);
      const dq = Math.round(g.distanceKm * (g.distanceKm < 100 ? 10 : 1));
      if (dq !== this.destQ) {
        this.destQ = dq;
        const d = metric ? g.distanceKm : g.distanceKm / 1.852;
        this.destDist.set(`${d < 100 ? d.toFixed(1) : Math.round(d)} ${metric ? 'km' : 'nm'}`);
      }
    }
    this.msg.set(g.message);
    this.msgF.set(g.message !== '');
    const onAppr = g.thresholdDistance > 0;
    this.apprF.set(onAppr);
    if (onAppr) {
      const aq = Math.round(g.thresholdDistance / 50) + (g.runway.length << 20);
      if (aq !== this.apprQ) {
        this.apprQ = aq;
        const d = metric ? `${(g.thresholdDistance / 1000).toFixed(1)} km` : `${(g.thresholdDistance / 1852).toFixed(1)} nm`;
        this.appr.set(`${g.runway ? `RWY ${g.runway} · ` : ''}${d} to threshold`);
      }
    }
    // ── overlays
    this.stallF.set(t.stall && !t.onGround && !t.crashed);
    this.crashF.set(t.crashed);
    const sc = t.crashed ? -1 : s.landingScore;
    if (sc !== this.scoreQ) {
      this.scoreQ = sc;
      this.scoreF.set(sc >= 0);
      if (sc >= 0) {
        const rate = metric ? `${t.touchdownRate.toFixed(1)} m/s` : `${Math.round(t.touchdownRate * 196.85)} ft/min`;
        const word = sc >= 90 ? 'Butter!' : sc >= 75 ? 'Smooth landing' : sc >= 50 ? 'Firm landing' : 'Hard landing';
        this.scoreBox.replaceChildren(
          h('span', { class: 'wd-fl-score-l', text: 'Landing' }),
          h('b', { class: 'wd-fl-score-v' + (sc >= 75 ? ' is-good' : sc >= 50 ? ' is-mid' : ' is-bad'), text: `${Math.round(sc)}` }),
          h('span', { class: 'wd-fl-score-t', text: `${word} · touchdown ${rate}` }),
        );
      }
    }
  }

  // ───────────────────────── PFD drawing ─────────────────────────

  private draw(s: FlightHudState): void {
    const c = this.ctx;
    const W = this.cw;
    const H = this.ch;
    if (W < 40 || H < 40) return;
    const t = s.tel;
    const g = s.guide;
    const metric = this.metric;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const SW = Math.round(W * 0.16);
    const AW = Math.round(W * 0.18);
    const HH = Math.max(18, Math.round(H * 0.13));
    const ax = SW;
    const aw = W - SW - AW;
    const ah = H - HH;
    const cx = ax + aw / 2;
    const cy = ah / 2;
    const fs = Math.max(9, Math.min(13, H / 17));

    // ── attitude
    c.save();
    c.beginPath();
    c.rect(ax, 0, aw, ah);
    c.clip();
    const ppd = ah / 44;
    const pitch = t.pitch * R2D;
    c.translate(cx, cy);
    c.rotate(-t.roll);
    c.translate(0, pitch * ppd);
    const big = aw + ah;
    c.fillStyle = '#2f7fd0';
    c.fillRect(-big, -big * 2, big * 2, big * 2);
    c.fillStyle = '#7a5530';
    c.fillRect(-big, 0, big * 2, big * 2);
    c.strokeStyle = '#fff';
    c.lineWidth = 1.5;
    c.beginPath();
    c.moveTo(-big, 0);
    c.lineTo(big, 0);
    c.stroke();
    c.lineWidth = 1.2;
    c.font = fontStr(fs * 0.8, 650);
    c.fillStyle = '#fff';
    c.textAlign = 'right';
    c.textBaseline = 'middle';
    const p0 = Math.ceil((pitch - 22) / 5) * 5;
    for (let p = p0; p <= pitch + 22; p += 5) {
      if (p === 0) continue;
      const y = -p * ppd;
      const half = p % 10 === 0 ? aw * 0.16 : aw * 0.07;
      c.beginPath();
      c.moveTo(-half, y);
      c.lineTo(half, y);
      c.stroke();
      if (p % 10 === 0) {
        c.fillText(ns(Math.abs(p)), -half - 3, y);
      }
    }
    c.restore();
    // bank scale
    c.save();
    c.beginPath();
    c.rect(ax, 0, aw, ah);
    c.clip();
    const br = Math.min(aw, ah) * 0.42;
    c.strokeStyle = '#fff';
    c.lineWidth = 1.5;
    c.beginPath();
    c.arc(cx, cy, br, -Math.PI / 2 - Math.PI / 3, -Math.PI / 2 + Math.PI / 3);
    c.stroke();
    for (let i = 0; i < BANK.length; i++) {
      const a = (BANK[i] * Math.PI) / 180 - Math.PI / 2;
      const len = BANK[i] % 30 === 0 ? 8 : 5;
      c.beginPath();
      c.moveTo(cx + Math.cos(a) * br, cy + Math.sin(a) * br);
      c.lineTo(cx + Math.cos(a) * (br + len), cy + Math.sin(a) * (br + len));
      c.stroke();
    }
    // roll pointer
    c.translate(cx, cy);
    c.rotate(-t.roll);
    c.fillStyle = '#fff';
    c.beginPath();
    c.moveTo(0, -br + 1);
    c.lineTo(-5, -br + 9);
    c.lineTo(5, -br + 9);
    c.closePath();
    c.fill();
    c.restore();
    // aircraft symbol
    c.strokeStyle = '#111';
    c.fillStyle = '#ffd21f';
    c.lineWidth = 1;
    const wl = aw * 0.17;
    c.fillRect(cx - wl - 14, cy - 2, wl, 4);
    c.strokeRect(cx - wl - 14, cy - 2, wl, 4);
    c.fillRect(cx + 14, cy - 2, wl, 4);
    c.strokeRect(cx + 14, cy - 2, wl, 4);
    c.fillRect(cx - 3, cy - 3, 6, 6);
    c.strokeRect(cx - 3, cy - 3, 6, 6);

    // ── ILS diamonds on approach
    if (g.thresholdDistance > 0) {
      c.fillStyle = '#ff4fd8';
      c.strokeStyle = 'rgba(255,255,255,0.8)';
      c.lineWidth = 1;
      // glide path scale (right edge of the attitude area)
      const gx = ax + aw - 10;
      const gh = ah * 0.32;
      for (let i = -2; i <= 2; i++) {
        c.beginPath();
        c.arc(gx, cy + (i * gh) / 2, i === 0 ? 0.1 : 2.5, 0, Math.PI * 2);
        c.stroke();
      }
      const gd = Math.max(-1, Math.min(1, g.glideDeviation / 60));
      diamond(c, gx, cy + gd * gh, 6);
      // localizer scale (bottom of the attitude area)
      const ly = ah - 10;
      const lw = aw * 0.3;
      for (let i = -2; i <= 2; i++) {
        c.beginPath();
        c.arc(cx + (i * lw) / 2, ly, i === 0 ? 0.1 : 2.5, 0, Math.PI * 2);
        c.stroke();
      }
      const ld = Math.max(-1, Math.min(1, g.lateralDeviation / 150));
      diamond(c, cx - ld * lw, ly, 6);
    }

    // ── speed tape
    const kv = metric ? 3.6 : 1.943844;
    const spd = t.airspeed * kv;
    const sRange = metric ? 160 : 80;
    const spp = ah / sRange;
    c.fillStyle = 'rgba(12, 16, 22, 0.86)';
    c.fillRect(0, 0, SW, ah);
    c.save();
    c.beginPath();
    c.rect(0, 0, SW, ah);
    c.clip();
    const sy = (v: number) => cy - (v - spd) * spp;
    // stall band (red), max (red above)
    const stall = s.stallSpeed * kv;
    const vmax = s.maxSpeed * kv;
    c.fillStyle = '#e5322d';
    if (stall > 0) c.fillRect(SW - 5, sy(stall), 5, ah * 2);
    if (vmax > 0) {
      c.fillStyle = '#e5322d';
      for (let y = sy(vmax); y > -10; y -= 8) c.fillRect(SW - 5, y - 4, 5, 4);
    }
    c.strokeStyle = '#d7dde6';
    c.fillStyle = '#e8edf3';
    c.lineWidth = 1;
    c.font = fontStr(fs * 0.85, 650);
    c.textAlign = 'right';
    const step = metric ? 10 : 5;
    const lstep = metric ? 20 : 10;
    for (let v = Math.max(0, Math.floor((spd - sRange / 2) / step) * step); v <= spd + sRange / 2; v += step) {
      const y = sy(v);
      c.beginPath();
      c.moveTo(SW - 6, y);
      c.lineTo(SW - (v % lstep === 0 ? 14 : 10), y);
      c.stroke();
      if (v % lstep === 0) c.fillText(ns(v), SW - 17, y);
    }
    // rotate bug
    if (s.rotateSpeed > 0) {
      const y = sy(s.rotateSpeed * kv);
      c.fillStyle = '#4ade80';
      c.textAlign = 'left';
      c.font = fontStr(fs * 0.8, 800);
      c.fillText('R', SW - 4 - fs * 0.75, y);
      c.fillRect(SW - 3, y - 1, 3, 2);
    }
    c.restore();
    // value box
    c.fillStyle = 'rgba(12, 16, 22, 0.96)';
    c.fillRect(0, ah - fs * 1.3, SW, fs * 1.3);
    valueBox(c, 2, cy, SW - 6, fs * 1.9, ns(Math.max(0, Math.round(spd))), fs * 1.15, t.stall ? '#ff453a' : '#fff', 'left');
    c.font = fontStr(fs * 0.7, 750);
    c.fillStyle = '#9fb0c4';
    c.textAlign = 'center';
    c.fillText(metric ? 'KM/H' : 'KT', SW / 2, ah - 7);

    // ── altitude tape
    const ka = metric ? 1 : 3.28084;
    const alt = t.altitude * ka;
    const aRange = metric ? 300 : 1000;
    const app = ah / aRange;
    const x0 = W - AW;
    c.fillStyle = 'rgba(12, 16, 22, 0.86)';
    c.fillRect(x0, 0, AW, ah);
    c.save();
    c.beginPath();
    c.rect(x0, 0, AW, ah);
    c.clip();
    const astep = metric ? 20 : 100;
    const alstep = metric ? 100 : 500;
    c.strokeStyle = '#d7dde6';
    c.fillStyle = '#e8edf3';
    c.lineWidth = 1;
    c.font = fontStr(fs * 0.85, 650);
    c.textAlign = 'left';
    for (let a = Math.floor((alt - aRange / 2) / astep) * astep; a <= alt + aRange / 2; a += astep) {
      const y = cy - (a - alt) * app;
      const major = a % alstep === 0;
      c.beginPath();
      c.moveTo(x0, y);
      c.lineTo(x0 + (major ? 9 : 5), y);
      c.stroke();
      if (major) c.fillText(ns(a), x0 + 12, y);
    }
    // ground (AGL 0) line
    const gy = cy + t.agl * ka * app;
    if (gy < ah) {
      c.fillStyle = 'rgba(122, 85, 48, 0.75)';
      c.fillRect(x0, gy, AW, ah);
    }
    c.restore();
    valueBox(c, x0 + 4, cy, AW - 6, fs * 1.9, ns(Math.round(alt)), fs * 1.1, '#fff', 'right');
    // vertical speed (header box over the tape)
    c.fillStyle = 'rgba(12, 16, 22, 0.96)';
    c.fillRect(x0, 0, AW, fs * 2.3);
    c.fillRect(x0, ah - fs * 1.3, AW, fs * 1.3);
    const vs = metric ? t.verticalSpeed : Math.round((t.verticalSpeed * 196.85) / 50) * 50;
    c.font = fontStr(fs * 0.82, 750);
    c.textAlign = 'center';
    c.fillStyle = vs > 0.05 ? '#4ade80' : vs < -0.05 ? '#fbbf24' : '#cbd5e1';
    const vsText = metric ? ns1(t.verticalSpeed) : ns(vs);
    c.textAlign = 'right';
    c.fillText(vs > 0.05 ? ARROW_UP : vs < -0.05 ? ARROW_DN : '', x0 + AW * 0.3, fs * 0.9);
    c.textAlign = 'center';
    c.fillText(vsText, x0 + AW * 0.62, fs * 0.9);
    c.font = fontStr(fs * 0.62, 750);
    c.fillStyle = '#9fb0c4';
    c.fillText(metric ? 'M/S' : 'FT/MIN', x0 + AW / 2, fs * 1.85);
    c.fillText(metric ? 'M' : 'FT', x0 + AW / 2, ah - 7);

    // ── heading tape
    const hy = ah;
    c.fillStyle = 'rgba(12, 16, 22, 0.9)';
    c.fillRect(0, hy, W, HH);
    const hdg = ((t.heading * R2D) % 360 + 360) % 360;
    const hpp = W / 80;
    c.save();
    c.beginPath();
    c.rect(0, hy, W, HH);
    c.clip();
    c.strokeStyle = '#d7dde6';
    c.fillStyle = '#e8edf3';
    c.font = fontStr(fs * 0.85, 700);
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    for (let d = Math.floor((hdg - 45) / 5) * 5; d <= hdg + 45; d += 5) {
      const x = W / 2 + (d - hdg) * hpp;
      const n = ((d % 360) + 360) % 360;
      c.beginPath();
      c.moveTo(x, hy);
      c.lineTo(x, hy + (n % 10 === 0 ? 6 : 3));
      c.stroke();
      if (n % 10 === 0) {
        c.fillStyle = n % 90 === 0 ? '#ffd21f' : '#e8edf3';
        c.fillText(HDG_LABEL[n / 10], x, hy + HH * 0.62);
      }
    }
    // destination bug
    if (g.iata || g.thresholdDistance > 0) {
      let dd = g.bearingDeg - hdg;
      dd = ((dd + 540) % 360) - 180;
      const x = W / 2 + Math.max(-40, Math.min(40, dd)) * hpp;
      c.fillStyle = '#ff4fd8';
      c.beginPath();
      c.moveTo(x, hy + 7);
      c.lineTo(x - 6, hy);
      c.lineTo(x + 6, hy);
      c.closePath();
      c.fill();
    }
    c.restore();
    // heading box
    c.fillStyle = '#000';
    c.strokeStyle = '#fff';
    const bw = fs * 3;
    c.fillRect(W / 2 - bw / 2, hy - fs * 1.35, bw, fs * 1.3);
    c.strokeRect(W / 2 - bw / 2, hy - fs * 1.35, bw, fs * 1.3);
    c.fillStyle = '#fff';
    c.font = fontStr(fs * 0.95, 800);
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(HDG3[Math.round(hdg) % 360], W / 2, hy - fs * 0.7);
  }

  dispose(): void {
    this.ro.disconnect();
  }
}

const BANK = [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60];
const ARROW_UP = '▲';
const ARROW_DN = '▼';

function diamond(c: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  c.beginPath();
  c.moveTo(x, y - r);
  c.lineTo(x + r, y);
  c.lineTo(x, y + r);
  c.lineTo(x - r, y);
  c.closePath();
  c.fill();
  c.stroke();
}

function valueBox(c: CanvasRenderingContext2D, x: number, cy: number, w: number, hgt: number, text: string, px: number, color: string, align: 'left' | 'right'): void {
  c.fillStyle = '#000';
  c.strokeStyle = '#fff';
  c.lineWidth = 1.2;
  c.beginPath();
  if (align === 'left') {
    c.moveTo(x, cy - hgt / 2);
    c.lineTo(x + w - 6, cy - hgt / 2);
    c.lineTo(x + w, cy);
    c.lineTo(x + w - 6, cy + hgt / 2);
    c.lineTo(x, cy + hgt / 2);
  } else {
    c.moveTo(x + 6, cy - hgt / 2);
    c.lineTo(x + w, cy - hgt / 2);
    c.lineTo(x + w, cy + hgt / 2);
    c.lineTo(x + 6, cy + hgt / 2);
    c.lineTo(x, cy);
  }
  c.closePath();
  c.fill();
  c.stroke();
  c.fillStyle = color;
  c.font = fontStr(px, 800, true);
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(text, x + w / 2 + (align === 'left' ? -3 : 3), cy + 0.5);
}
