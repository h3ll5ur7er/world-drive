/**
 * Heading-up circular minimap from OSM raster tiles at zoom 16 (reused from the
 * shared cache). Redraws only when the view moved by a fraction of a pixel or
 * a tile arrived. Zooms out gently with speed.
 */
import { SOURCES } from '../core/config';
import { latToMercY, lonToMercX } from '../core/geo';
import { h } from './dom';
import { osmTiles, type TileCache } from './tiles';

const Z = 16;
const TILE = 256;
const N = 1 << Z;

export class Minimap {
  readonly el: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private north: HTMLDivElement;
  private tiles: TileCache;
  private size = 0;
  private dpr = 1;
  private dirty = true;
  private ro: ResizeObserver;
  private offLoad: () => void;
  // last drawn view
  private lwx = NaN;
  private lwy = NaN;
  private lh = NaN;
  private lzs = NaN;
  private zoomScale = 1;
  private northHeading = NaN;
  private wx = 0;
  private wy = 0;
  private heading = 0;
  // route overlay (unfiltered canvas above the inverted tiles)
  private rcanvas: HTMLCanvasElement;
  private rctx: CanvasRenderingContext2D;
  private route: Float64Array | null = null;
  private routeFrom = 0;
  private dest: { mx: number; my: number } | null = null;

  constructor(onClick: () => void) {
    this.tiles = osmTiles();
    this.canvas = h('canvas', { class: 'wd-mini-canvas' });
    this.ctx = this.canvas.getContext('2d')!;
    this.north = h('div', { class: 'wd-mini-n', text: 'N' });
    this.rcanvas = h('canvas', { class: 'wd-mini-route' });
    this.rctx = this.rcanvas.getContext('2d')!;
    const btn = h(
      'button',
      { class: 'wd-mini-disc', type: 'button', 'aria-label': 'Open the big map (M)', title: 'Map (M)' },
      this.canvas,
      this.rcanvas,
      h('span', {
        class: 'wd-mini-car',
        html: '<svg viewBox="-20 -20 40 40" width="100%" height="100%"><circle r="16" fill="rgba(56,189,248,.18)"/><path d="M0-11L8 9 0 5-8 9z" fill="#38bdf8" stroke="#fff" stroke-width="2.2" stroke-linejoin="round"/></svg>',
      }),
      this.north,
    );
    btn.addEventListener('click', onClick);
    this.el = h('div', { class: 'wd-minimap' }, btn, h('div', { class: 'wd-mini-attr', text: SOURCES.osmRaster.attribution }));
    this.offLoad = this.tiles.onLoad(() => (this.dirty = true));
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.canvas);
  }

  private resize(): void {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.size = Math.max(1, Math.round(r.width));
    this.canvas.width = this.canvas.height = Math.round(this.size * this.dpr);
    this.rcanvas.width = this.rcanvas.height = this.canvas.width;
    this.dirty = true;
    this.lwx = NaN;
    this.draw();
  }

  /** Route as flat normalised-mercator [mx, my, …] (null = none) + destination. */
  setRoute(merc: Float64Array | null, dest: { mx: number; my: number } | null): void {
    this.route = merc;
    this.dest = dest;
    this.routeFrom = 0;
    this.dirty = true;
  }

  /** Trim the driven part: index (+fraction) of the car's position on the route. */
  setProgress(i: number): void {
    const q = Math.floor(i);
    if (q === this.routeFrom) return;
    this.routeFrom = q;
    this.dirty = true;
  }

  update(lat: number, lon: number, headingDeg: number, speedMs: number, dt: number): void {
    this.wx = lonToMercX(lon) * TILE * N;
    this.wy = latToMercY(lat) * TILE * N;
    this.heading = headingDeg;
    // zoom out with speed: 1 (city) .. 2.2 (motorway), smoothed
    const target = 1 + Math.min(1.2, Math.max(0, Math.abs(speedMs) - 8) / 25);
    this.zoomScale += (target - this.zoomScale) * Math.min(1, dt * 1.5);

    const pxMoved = Math.abs(this.wx - this.lwx) + Math.abs(this.wy - this.lwy);
    let dh = Math.abs(headingDeg - this.lh);
    if (dh > 180) dh = 360 - dh;
    if (
      this.dirty ||
      !(pxMoved / this.zoomScale < 0.2) || // also true for NaN
      !(dh < 0.15) ||
      !(Math.abs(this.zoomScale - this.lzs) < 0.004)
    ) {
      this.draw();
    }
    if (!(Math.abs(headingDeg - this.northHeading) < 0.2)) {
      this.northHeading = headingDeg;
      this.north.style.transform = `rotate(${-headingDeg}deg) translateY(calc(var(--mini) * -0.5 + 11px)) rotate(${headingDeg}deg)`;
    }
  }

  private draw(): void {
    const { ctx, size } = this;
    if (size < 2) return;
    this.dirty = false;
    this.lwx = this.wx;
    this.lwy = this.wy;
    this.lh = this.heading;
    this.lzs = this.zoomScale;
    const zs = this.zoomScale;
    const r = size / 2;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#e4e0d8';
    ctx.fillRect(0, 0, size, size);
    ctx.translate(r, r);
    ctx.rotate((-this.heading * Math.PI) / 180);
    ctx.scale(1 / zs, 1 / zs);
    const rm = r * zs * 1.02;
    const wx = this.wx;
    const wy = this.wy;
    const x0 = Math.floor((wx - rm) / TILE);
    const x1 = Math.floor((wx + rm) / TILE);
    const y0 = Math.floor((wy - rm) / TILE);
    const y1 = Math.floor((wy + rm) / TILE);
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        // skip tiles whose nearest point is outside the circle
        const nx = Math.max(tx * TILE, Math.min(wx, (tx + 1) * TILE)) - wx;
        const ny = Math.max(ty * TILE, Math.min(wy, (ty + 1) * TILE)) - wy;
        if (nx * nx + ny * ny > rm * rm) continue;
        const dx = tx * TILE - wx;
        const dy = ty * TILE - wy;
        const img = this.tiles.get(Z, tx, ty);
        if (img) {
          ctx.drawImage(img, dx, dy, TILE + 0.6, TILE + 0.6);
          continue;
        }
        for (let d = 1; d <= 3; d++) {
          const pimg = this.tiles.get(Z - d, tx >> d, ty >> d, false);
          if (!pimg) continue;
          const sub = TILE >> d;
          ctx.drawImage(pimg, (tx - ((tx >> d) << d)) * sub, (ty - ((ty >> d) << d)) * sub, sub, sub, dx, dy, TILE + 0.6, TILE + 0.6);
          break;
        }
      }
    }
    this.drawRoute(rm);
  }

  private drawRoute(rm: number): void {
    const c = this.rctx;
    const size = this.size;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.rcanvas.width, this.rcanvas.height);
    const route = this.route;
    if (!route && !this.dest) return;
    const r = size / 2;
    const zs = this.zoomScale;
    const k = TILE * N;
    const wx = this.wx;
    const wy = this.wy;
    const rot = (-this.heading * Math.PI) / 180;
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (route && route.length >= 4) {
      c.save();
      c.translate(r, r);
      c.rotate(rot);
      c.scale(1 / zs, 1 / zs);
      c.beginPath();
      const lim = rm * 1.2;
      const n = route.length / 2;
      const from = Math.max(0, Math.min(n - 1, this.routeFrom));
      // starts at the car (the driven part is trimmed); segments fully on one side outside the view are skipped
      c.moveTo(0, 0);
      let pen = true;
      let px = 0;
      let py = 0;
      for (let i = from + 1; i < n; i++) {
        const x = route[2 * i] * k - wx;
        const y = route[2 * i + 1] * k - wy;
        const skip = (x < -lim && px < -lim) || (x > lim && px > lim) || (y < -lim && py < -lim) || (y > lim && py > lim);
        if (skip) pen = false;
        else {
          if (!pen) c.moveTo(px, py);
          c.lineTo(x, y);
          pen = true;
        }
        px = x;
        py = y;
      }
      c.lineJoin = 'round';
      c.lineCap = 'round';
      c.strokeStyle = 'rgba(8, 28, 74, 0.85)';
      c.lineWidth = 8.5 * zs;
      c.stroke();
      c.strokeStyle = '#4f93ff';
      c.lineWidth = 5 * zs;
      c.stroke();
      c.restore();
    }
    const d = this.dest;
    if (d) {
      // destination pin, upright, clamped to the rim when outside
      const dx = (d.mx * k - wx) / zs;
      const dy = (d.my * k - wy) / zs;
      let sx = dx * cos - dy * sin;
      let sy = dx * sin + dy * cos;
      const len = Math.hypot(sx, sy);
      const max = r - 14;
      const out = len > max;
      if (out) {
        sx *= max / len;
        sy *= max / len;
      }
      drawPin(c, r + sx, r + sy + (out ? 8 : 0), out ? 0.7 : 0.9);
    }
  }

  dispose(): void {
    this.route = null;
    this.ro.disconnect();
    this.offLoad();
    this.el.remove();
  }
}

/** Destination pin glyph (tip at x,y). */
export function drawPin(ctx: CanvasRenderingContext2D, x: number, y: number, s: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);
  ctx.fillStyle = '#ff5a36';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.bezierCurveTo(-4, -10, -11, -14, -11, -22);
  ctx.arc(0, -22, 11, Math.PI, 0);
  ctx.bezierCurveTo(11, -14, 4, -10, 0, 0);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.arc(0, -22, 4.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
