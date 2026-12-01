/**
 * Equirectangular world map on a canvas without coastline data: a graticule
 * plus one dot per airport of the dataset (which outlines the inhabited
 * continents well enough), a great-circle route and an aircraft marker.
 * The static part is cached in an offscreen canvas per view/size; drawing the
 * route + aircraft does not allocate.
 */
import { allAirports } from '../flight/airports';

const D2R = Math.PI / 180;

/** Point at fraction f along the great circle a→b (writes into `out`). */
export function gcPoint(lat1: number, lon1: number, lat2: number, lon2: number, f: number, out: { lat: number; lon: number }): void {
  const p1 = lat1 * D2R;
  const l1 = lon1 * D2R;
  const p2 = lat2 * D2R;
  const l2 = lon2 * D2R;
  const x1 = Math.cos(p1) * Math.cos(l1);
  const y1 = Math.cos(p1) * Math.sin(l1);
  const z1 = Math.sin(p1);
  const x2 = Math.cos(p2) * Math.cos(l2);
  const y2 = Math.cos(p2) * Math.sin(l2);
  const z2 = Math.sin(p2);
  const d = Math.acos(Math.max(-1, Math.min(1, x1 * x2 + y1 * y2 + z1 * z2)));
  if (d < 1e-9) {
    out.lat = lat1;
    out.lon = lon1;
    return;
  }
  const a = Math.sin((1 - f) * d) / Math.sin(d);
  const b = Math.sin(f * d) / Math.sin(d);
  const x = a * x1 + b * x2;
  const y = a * y1 + b * y2;
  const z = a * z1 + b * z2;
  out.lat = Math.atan2(z, Math.sqrt(x * x + y * y)) / D2R;
  out.lon = Math.atan2(y, x) / D2R;
}

const P = { lat: 0, lon: 0 };
const Q = { lat: 0, lon: 0 };

export class WorldMap {
  /** view: lon0..lon1 (may exceed ±180 when a route crosses the antimeridian), lat0 (south) .. lat1 (north) */
  lon0 = -180;
  lon1 = 180;
  lat0 = -60;
  lat1 = 80;
  private base: HTMLCanvasElement | null = null;
  private baseKey = '';
  private w = 0;
  private h = 0;
  /** draw a dot per airport (false = graticule only) */
  dots = true;

  /** Fit the view around a route a→b with some margin, keeping the aspect ratio of w×h. */
  fitRoute(lat1: number, lon1: number, lat2: number, lon2: number, w: number, h: number): void {
    // sample the great circle; unwrap longitudes relative to the start
    let minLat = 90;
    let maxLat = -90;
    let minLon = 1e9;
    let maxLon = -1e9;
    let prev = lon1;
    let off = 0;
    for (let i = 0; i <= 32; i++) {
      gcPoint(lat1, lon1, lat2, lon2, i / 32, P);
      let lon = P.lon + off;
      if (lon - prev > 180) {
        off -= 360;
        lon -= 360;
      } else if (lon - prev < -180) {
        off += 360;
        lon += 360;
      }
      prev = lon;
      minLat = Math.min(minLat, P.lat);
      maxLat = Math.max(maxLat, P.lat);
      minLon = Math.min(minLon, lon);
      maxLon = Math.max(maxLon, lon);
    }
    let spanLon = Math.max(24, (maxLon - minLon) * 1.5);
    let spanLat = Math.max(12, (maxLat - minLat) * 1.5);
    const aspect = w / Math.max(1, h);
    if (spanLon / spanLat < aspect) spanLon = spanLat * aspect;
    else spanLat = spanLon / aspect;
    if (spanLon > 360) {
      spanLon = 360;
      spanLat = Math.min(170, 360 / aspect);
    }
    const cLon = (minLon + maxLon) / 2;
    let cLat = (minLat + maxLat) / 2;
    cLat = Math.max(-85 + spanLat / 2, Math.min(85 - spanLat / 2, cLat));
    this.lon0 = cLon - spanLon / 2;
    this.lon1 = cLon + spanLon / 2;
    this.lat0 = cLat - spanLat / 2;
    this.lat1 = cLat + spanLat / 2;
  }

  /** whole world (−180..180, −58..82), aspect-corrected */
  fitWorld(w: number, h: number): void {
    const aspect = w / Math.max(1, h);
    const spanLon = 360;
    const spanLat = Math.min(170, spanLon / aspect);
    const c = 12;
    this.lon0 = -180;
    this.lon1 = 180;
    this.lat0 = Math.max(-85, c - spanLat / 2);
    this.lat1 = Math.min(85, c + spanLat / 2);
  }

  x(lon: number): number {
    // pick the copy of lon nearest the view
    let l = lon;
    const mid = (this.lon0 + this.lon1) / 2;
    while (l - mid > 180) l -= 360;
    while (l - mid < -180) l += 360;
    return ((l - this.lon0) / (this.lon1 - this.lon0)) * this.w;
  }
  y(lat: number): number {
    return ((this.lat1 - lat) / (this.lat1 - this.lat0)) * this.h;
  }

  /** Draws the cached base (graticule + airport dots) into ctx (CSS px coordinates). */
  drawBase(ctx: CanvasRenderingContext2D, w: number, h: number, dpr: number): void {
    this.w = w;
    this.h = h;
    const key = `${w}x${h}@${dpr}:${this.lon0.toFixed(3)},${this.lon1.toFixed(3)},${this.lat0.toFixed(3)},${this.lat1.toFixed(3)}`;
    if (key !== this.baseKey || !this.base) {
      this.baseKey = key;
      const c = (this.base ??= document.createElement('canvas'));
      c.width = Math.max(1, Math.round(w * dpr));
      c.height = Math.max(1, Math.round(h * dpr));
      const g = c.getContext('2d')!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const bg = g.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, '#0b2233');
      bg.addColorStop(1, '#081723');
      g.fillStyle = bg;
      g.fillRect(0, 0, w, h);
      // graticule
      const span = this.lon1 - this.lon0;
      const step = span > 200 ? 30 : span > 80 ? 15 : span > 30 ? 10 : 5;
      g.strokeStyle = 'rgba(140, 190, 230, 0.12)';
      g.lineWidth = 1;
      g.beginPath();
      for (let lon = Math.ceil(this.lon0 / step) * step; lon <= this.lon1; lon += step) {
        const x = ((lon - this.lon0) / span) * w;
        g.moveTo(x, 0);
        g.lineTo(x, h);
      }
      for (let lat = Math.ceil(this.lat0 / step) * step; lat <= this.lat1; lat += step) {
        const y = this.y(lat);
        g.moveTo(0, y);
        g.lineTo(w, y);
      }
      g.stroke();
      g.strokeStyle = 'rgba(140, 190, 230, 0.28)';
      g.beginPath();
      const ye = this.y(0);
      g.moveTo(0, ye);
      g.lineTo(w, ye);
      g.stroke();
      if (this.dots) {
        const r = span > 200 ? 0.9 : span > 60 ? 1.3 : 1.8;
        for (const a of allAirports()) {
          if (a.lat < this.lat0 - 1 || a.lat > this.lat1 + 1) continue;
          const x = this.x(a.lon);
          if (x < -2 || x > w + 2) continue;
          g.fillStyle = a.large ? 'rgba(255, 220, 140, 0.85)' : 'rgba(170, 210, 235, 0.45)';
          g.fillRect(x - r, this.y(a.lat) - r, r * 2, r * 2);
        }
      }
    }
    ctx.drawImage(this.base, 0, 0, w, h);
  }

  /**
   * Great-circle route a→b; the flown part (< progress) solid bright, the rest dashed.
   * Returns nothing; aircraft position/heading are written to `plane` when given.
   */
  drawRoute(ctx: CanvasRenderingContext2D, lat1: number, lon1: number, lat2: number, lon2: number, progress: number, plane?: { x: number; y: number; rot: number }): void {
    const N = 96;
    const w = this.w;
    const seg = (from: number, to: number) => {
      ctx.beginPath();
      let px = NaN;
      for (let i = 0; i <= N; i++) {
        const f = from + ((to - from) * i) / N;
        gcPoint(lat1, lon1, lat2, lon2, f, P);
        const x = this.x(P.lon);
        const y = this.y(P.lat);
        if (i === 0 || Math.abs(x - px) > w / 2) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        px = x;
      }
      ctx.stroke();
    };
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const p = Math.max(0, Math.min(1, progress));
    if (p < 1) {
      ctx.setLineDash([6, 6]);
      ctx.strokeStyle = 'rgba(255, 210, 31, 0.75)';
      ctx.lineWidth = 2;
      seg(p, 1);
      ctx.setLineDash([]);
    }
    if (p > 0) {
      ctx.strokeStyle = '#ffd21f';
      ctx.lineWidth = 3;
      seg(0, p);
    }
    // endpoints
    for (let k = 0; k < 2; k++) {
      const x = this.x(k ? lon2 : lon1);
      const y = this.y(k ? lat2 : lat1);
      ctx.fillStyle = k ? '#ff6a3d' : '#38bdf8';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
    if (plane) {
      gcPoint(lat1, lon1, lat2, lon2, p, P);
      gcPoint(lat1, lon1, lat2, lon2, Math.min(1, p + 0.002), Q);
      let x0 = this.x(P.lon);
      const y0 = this.y(P.lat);
      let x1 = this.x(Q.lon);
      const y1 = this.y(Q.lat);
      if (Math.abs(x1 - x0) > w / 2) x1 = x0 + Math.sign(x0 - x1);
      if (p >= 0.999) {
        gcPoint(lat1, lon1, lat2, lon2, 0.995, Q);
        x1 = x0;
        x0 = this.x(Q.lon);
        plane.rot = Math.atan2(this.y(P.lat) - this.y(Q.lat), x1 - x0);
        plane.x = x1;
        plane.y = this.y(P.lat);
        return;
      }
      plane.x = x0;
      plane.y = y0;
      plane.rot = Math.atan2(y1 - y0, x1 - x0);
    }
  }
}

/** Top-view aircraft glyph pointing along +x, centred on (x,y). */
export function drawPlane(ctx: CanvasRenderingContext2D, x: number, y: number, rot: number, s: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.scale(s, s);
  ctx.beginPath();
  ctx.moveTo(12, 0);
  ctx.lineTo(9, -1.6);
  ctx.lineTo(1.5, -1.8);
  ctx.lineTo(-3, -10);
  ctx.lineTo(-5.5, -10);
  ctx.lineTo(-2.5, -1.8);
  ctx.lineTo(-8.5, -1.6);
  ctx.lineTo(-10.5, -5);
  ctx.lineTo(-12, -5);
  ctx.lineTo(-11, 0);
  ctx.lineTo(-12, 5);
  ctx.lineTo(-10.5, 5);
  ctx.lineTo(-8.5, 1.6);
  ctx.lineTo(-2.5, 1.8);
  ctx.lineTo(-5.5, 10);
  ctx.lineTo(-3, 10);
  ctx.lineTo(1.5, 1.8);
  ctx.lineTo(9, 1.6);
  ctx.closePath();
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = 'rgba(0,0,0,0.6)';
  ctx.lineWidth = 1.2 / s;
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}
