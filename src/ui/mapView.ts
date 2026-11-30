/**
 * Small north-up slippy map on a canvas (OSM raster tiles): drag / pinch to pan,
 * wheel / buttons / keys to zoom. Used by the start-screen preview and the big map.
 * Draws on demand only (dirty flag + one rAF).
 */
import { SOURCES } from '../core/config';
import { latToMercY, lonToMercX, mercXToLon, mercYToLat } from '../core/geo';
import { h, svg, ICONS } from './dom';
import { osmTiles, type TileCache } from './tiles';

export interface MapMarkers {
  car?: { mx: number; my: number; heading: number } | null;
  pin?: { mx: number; my: number } | null;
  /** route as flat normalised-mercator [mx, my, …] */
  route?: Float64Array | null;
  /** index of the car on the route: the part before it is drawn dimmed */
  routeFrom?: number;
  /** navigation destination */
  dest?: { mx: number; my: number } | null;
}

export interface MapViewOptions {
  minZoom?: number;
  maxZoom?: number;
  /** called whenever the centre changes through user interaction */
  onMove?: (lat: number, lon: number) => void;
  /** a click/tap without dragging (or Enter key → centre) */
  onPick?: (lat: number, lon: number) => void;
  /** draw a fixed crosshair pin at the centre */
  centerPin?: boolean;
  label?: string;
}

const TILE = 256;

export class MapView {
  readonly el: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private tiles: TileCache;
  private cx = 0.5;
  private cy = 0.5;
  private zoom = 14;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private raf = 0;
  private ro: ResizeObserver;
  private offLoad: () => void;
  private pointers = new Map<number, { x: number; y: number }>();
  private downAt: { x: number; y: number; t: number } | null = null;
  private moved = 0;
  private pinchDist = 0;
  markers: MapMarkers = {};
  private pendingFit: [number, number, number, number, number] | null = null;
  private opt: MapViewOptions;

  constructor(opt: MapViewOptions = {}) {
    this.opt = opt;
    this.tiles = osmTiles();
    this.canvas = h('canvas', {
      class: 'wd-map-canvas',
      tabindex: 0,
      role: 'application',
      'aria-label': opt.label ?? 'Map. Drag or use arrow keys to move, plus and minus to zoom.',
    });
    this.ctx = this.canvas.getContext('2d')!;
    const zin = h('button', { class: 'wd-map-btn', type: 'button', 'aria-label': 'Zoom in', title: 'Zoom in' }, svg(ICONS.plus));
    const zout = h('button', { class: 'wd-map-btn', type: 'button', 'aria-label': 'Zoom out', title: 'Zoom out' }, svg(ICONS.minus));
    zin.addEventListener('click', () => this.zoomBy(1));
    zout.addEventListener('click', () => this.zoomBy(-1));
    this.el = h(
      'div',
      { class: 'wd-map' },
      this.canvas,
      opt.centerPin ? h('div', { class: 'wd-map-pin', 'aria-hidden': 'true' }, h('span')) : null,
      h('div', { class: 'wd-map-zoom' }, zin, zout),
      h('div', { class: 'wd-map-attr', text: SOURCES.osmRaster.attribution }),
    );
    this.offLoad = this.tiles.onLoad(() => this.requestDraw());
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.el);

    const c = this.canvas;
    c.addEventListener('pointerdown', this.onDown);
    c.addEventListener('pointermove', this.onMovePtr);
    c.addEventListener('pointerup', this.onUp);
    c.addEventListener('pointercancel', this.onUp);
    c.addEventListener('wheel', this.onWheel, { passive: false });
    c.addEventListener('keydown', this.onKey);
    c.addEventListener('dblclick', (e) => {
      e.preventDefault();
      this.zoomAround(1, e.offsetX, e.offsetY);
    });
  }

  get lat(): number {
    return mercYToLat(this.cy);
  }
  get lon(): number {
    return mercXToLon(this.cx);
  }
  get zoomLevel(): number {
    return this.zoom;
  }

  setView(lat: number, lon: number, zoom?: number): void {
    this.cx = lonToMercX(lon);
    this.cy = latToMercY(lat);
    if (zoom !== undefined) this.zoom = this.clampZoom(zoom);
    this.requestDraw();
  }

  setMarkers(m: MapMarkers): void {
    this.markers = m;
    this.requestDraw();
  }

  focus(): void {
    this.canvas.focus();
  }

  /** Zoom/centre so that the mercator box [x0..x1]×[y0..y1] fits with `pad` px margin. */
  fitMerc(x0: number, y0: number, x1: number, y1: number, pad = 40): void {
    if (this.w < 50 || this.h < 50) {
      // not laid out yet (just un-hidden): fit after the next resize
      this.pendingFit = [x0, y0, x1, y1, pad];
      return;
    }
    this.pendingFit = null;
    const w = Math.max(40, this.w - 2 * pad);
    const hh = Math.max(40, this.h - 2 * pad);
    const dx = Math.max(1e-9, x1 - x0);
    const dy = Math.max(1e-9, y1 - y0);
    this.zoom = this.clampZoom(Math.floor(Math.log2(Math.min(w / (dx * TILE), hh / (dy * TILE))) * 4) / 4);
    this.cx = (x0 + x1) / 2;
    this.cy = (y0 + y1) / 2;
    this.wrap();
    this.requestDraw();
    this.emitMove();
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.offLoad();
    this.el.remove();
  }

  // ───────── interaction ─────────

  private clampZoom(z: number): number {
    return Math.max(this.opt.minZoom ?? 2, Math.min(this.opt.maxZoom ?? 18, z));
  }

  zoomBy(d: number): void {
    this.zoomAround(d, this.w / 2, this.h / 2);
  }

  private zoomAround(d: number, sx: number, sy: number): void {
    const before = this.screenToMerc(sx, sy);
    this.zoom = this.clampZoom(this.zoom + d);
    const after = this.screenToMerc(sx, sy);
    this.cx += before.x - after.x;
    this.cy += before.y - after.y;
    this.wrap();
    this.requestDraw();
    this.emitMove();
  }

  private screenToMerc(sx: number, sy: number): { x: number; y: number } {
    const k = TILE * 2 ** this.zoom;
    return { x: this.cx + (sx - this.w / 2) / k, y: this.cy + (sy - this.h / 2) / k };
  }

  private panBy(dx: number, dy: number): void {
    const k = TILE * 2 ** this.zoom;
    this.cx -= dx / k;
    this.cy -= dy / k;
    this.wrap();
    this.requestDraw();
    this.emitMove();
  }

  private wrap(): void {
    this.cx = ((this.cx % 1) + 1) % 1;
    this.cy = Math.max(0.001, Math.min(0.999, this.cy));
  }

  private emitMove(): void {
    this.opt.onMove?.(this.lat, this.lon);
  }

  private onDown = (e: PointerEvent): void => {
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    if (this.pointers.size === 1) {
      this.downAt = { x: e.offsetX, y: e.offsetY, t: performance.now() };
      this.moved = 0;
    } else if (this.pointers.size === 2) {
      this.pinchDist = this.pinchSpan();
      this.moved = 99; // a pinch is never a click
    }
  };

  private pinchSpan(): number {
    const [a, b] = [...this.pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  private onMovePtr = (e: PointerEvent): void => {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.offsetX - p.x;
    const dy = e.offsetY - p.y;
    p.x = e.offsetX;
    p.y = e.offsetY;
    if (this.pointers.size === 1) {
      this.moved += Math.abs(dx) + Math.abs(dy);
      this.panBy(dx, dy);
    } else if (this.pointers.size === 2) {
      const span = this.pinchSpan();
      if (this.pinchDist > 0 && span > 0) {
        const [a, b] = [...this.pointers.values()];
        this.panBy(dx / 2, dy / 2);
        this.zoomAround(Math.log2(span / this.pinchDist), (a.x + b.x) / 2, (a.y + b.y) / 2);
      }
      this.pinchDist = span;
    }
  };

  private onUp = (e: PointerEvent): void => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 0 && this.downAt && this.moved < 6 && e.type === 'pointerup') {
      const m = this.screenToMerc(e.offsetX, e.offsetY);
      this.opt.onPick?.(mercYToLat(m.y), mercXToLon(m.x));
    }
    if (this.pointers.size === 0) this.downAt = null;
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const d = -e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025);
    this.zoomAround(Math.max(-1, Math.min(1, d)), e.offsetX, e.offsetY);
  };

  private onKey = (e: KeyboardEvent): void => {
    const step = 60;
    let used = true;
    switch (e.key) {
      case 'ArrowLeft': this.panBy(step, 0); break;
      case 'ArrowRight': this.panBy(-step, 0); break;
      case 'ArrowUp': this.panBy(0, step); break;
      case 'ArrowDown': this.panBy(0, -step); break;
      case '+': case '=': this.zoomBy(1); break;
      case '-': case '_': this.zoomBy(-1); break;
      case 'Enter':
        if (this.opt.onPick) this.opt.onPick(this.lat, this.lon);
        else used = false;
        break;
      default: used = false;
    }
    if (used) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  // ───────── drawing ─────────

  private resize(): void {
    const r = this.el.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = Math.max(1, Math.round(r.width));
    this.h = Math.max(1, Math.round(r.height));
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    if (this.pendingFit) this.fitMerc(...this.pendingFit);
    this.draw();
  }

  requestDraw(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  private draw(): void {
    const { ctx, w, h } = this;
    if (w < 2 || h < 2) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#dcd8cf';
    ctx.fillRect(0, 0, w, h);
    const tz = Math.max(0, Math.min(19, Math.round(this.zoom)));
    const scale = 2 ** (this.zoom - tz);
    const ts = TILE * scale;
    const n = 1 << tz;
    const wx = this.cx * TILE * n;
    const wy = this.cy * TILE * n;
    const x0 = Math.floor((wx - w / 2 / scale) / TILE);
    const x1 = Math.floor((wx + w / 2 / scale) / TILE);
    const y0 = Math.max(0, Math.floor((wy - h / 2 / scale) / TILE));
    const y1 = Math.min(n - 1, Math.floor((wy + h / 2 / scale) / TILE));
    ctx.imageSmoothingEnabled = true;
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const sx = w / 2 + (tx * TILE - wx) * scale;
        const sy = h / 2 + (ty * TILE - wy) * scale;
        const img = this.tiles.get(tz, tx, ty);
        if (img) {
          ctx.drawImage(img, sx, sy, ts + 0.5, ts + 0.5);
          continue;
        }
        // fall back to a cached ancestor tile while this one loads
        const txw = ((tx % n) + n) % n;
        for (let d = 1; d <= 5 && tz - d >= 0; d++) {
          const pimg = this.tiles.get(tz - d, txw >> d, ty >> d, false);
          if (!pimg) continue;
          const sub = TILE / (1 << d);
          const ox = txw - ((txw >> d) << d);
          const oy = ty - ((ty >> d) << d);
          ctx.drawImage(pimg, ox * sub, oy * sub, sub, sub, sx, sy, ts + 0.5, ts + 0.5);
          break;
        }
      }
    }
    this.drawMarkers(tz, scale, wx, wy);
  }

  private drawMarkers(tz: number, scale: number, wx: number, wy: number): void {
    const { ctx, w, h } = this;
    const k = TILE * (1 << tz);
    const toS = (mx: number, my: number) => {
      let dx = mx * k - wx;
      const world = k;
      if (dx > world / 2) dx -= world;
      if (dx < -world / 2) dx += world;
      return { x: w / 2 + dx * scale, y: h / 2 + (my * k - wy) * scale };
    };
    const route = this.markers.route;
    if (route && route.length >= 4) {
      const n = route.length / 2;
      const from = Math.max(0, Math.min(n - 1, Math.floor(this.markers.routeFrom ?? 0)));
      const trace = (i0: number, i1: number) => {
        ctx.beginPath();
        let px = NaN;
        let py = NaN;
        for (let i = i0; i <= i1; i++) {
          const p = toS(route[2 * i], route[2 * i + 1]);
          // skip sub-pixel steps (long routes at low zoom)
          if (i > i0 && i < i1 && Math.abs(p.x - px) + Math.abs(p.y - py) < 1.5) continue;
          if (i === i0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
          px = p.x;
          py = p.y;
        }
      };
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (from > 0) {
        trace(0, from + 1);
        ctx.strokeStyle = 'rgba(90, 110, 140, 0.55)';
        ctx.lineWidth = 5;
        ctx.stroke();
      }
      trace(from, n - 1);
      ctx.strokeStyle = 'rgba(10, 40, 110, 0.9)';
      ctx.lineWidth = 8.5;
      ctx.stroke();
      ctx.strokeStyle = '#3d86ff';
      ctx.lineWidth = 5.5;
      ctx.stroke();
      ctx.restore();
    }
    const dest = this.markers.dest;
    if (dest) {
      const p = toS(dest.mx, dest.my);
      ctx.save();
      ctx.translate(p.x, p.y);
      // chequered-flag destination marker
      ctx.fillStyle = 'rgba(0,0,0,0.25)';
      ctx.beginPath();
      ctx.ellipse(0, 0, 6, 2.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#1b2230';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, -30);
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, -30, 18, 12);
      ctx.fillStyle = '#1b2230';
      for (let r = 0; r < 2; r++) for (let c = 0; c < 3; c++) if ((r + c) % 2 === 0) ctx.fillRect(c * 6, -30 + r * 6, 6, 6);
      ctx.strokeRect(0, -30, 18, 12);
      ctx.restore();
    }
    const pin = this.markers.pin;
    if (pin) {
      const p = toS(pin.mx, pin.my);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.fillStyle = 'rgba(0,0,0,0.25)';
      ctx.beginPath();
      ctx.ellipse(0, 0, 7, 3, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ff5a36';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(-4, -10, -11, -14, -11, -22);
      ctx.arc(0, -22, 11, Math.PI, 0);
      ctx.bezierCurveTo(11, -14, 4, -10, 0, 0);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(0, -22, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    const car = this.markers.car;
    if (car) {
      const p = toS(car.mx, car.my);
      drawCarArrow(ctx, p.x, p.y, (car.heading * Math.PI) / 180, 1);
    }
  }
}

/** Shared car arrow glyph (minimap + big map). */
export function drawCarArrow(ctx: CanvasRenderingContext2D, x: number, y: number, rot: number, s: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.scale(s, s);
  ctx.fillStyle = 'rgba(56,189,248,0.22)';
  ctx.beginPath();
  ctx.arc(0, 0, 17, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(0, -11);
  ctx.lineTo(8, 9);
  ctx.lineTo(0, 5);
  ctx.lineTo(-8, 9);
  ctx.closePath();
  ctx.fillStyle = '#38bdf8';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.fill();
  ctx.restore();
}
