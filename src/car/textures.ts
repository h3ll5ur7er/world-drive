/** Procedural canvas textures for the car (plates, lamps, grille, gauges, mirrors, tyres). */
import * as THREE from 'three';

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')!];
}

function tex(c: HTMLCanvasElement, srgb = true): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

function rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** UV rectangles inside the plate texture: [u0, v0, u1, v1] (v up). */
export const PLATE_UV = {
  rear: [0, 0.5, 1, 1] as [number, number, number, number],
  front: [0.125, 0.0, 0.875, 0.4] as [number, number, number, number],
};

function shield(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h * 0.55);
  ctx.quadraticCurveTo(x + w, y + h * 0.9, x + w / 2, y + h);
  ctx.quadraticCurveTo(x, y + h * 0.9, x, y + h * 0.55);
  ctx.closePath();
}

/** Swiss-style licence plates: rear (long, with shields) on top, front (short) below. */
export function plateTexture(text = 'BE 123456'): THREE.CanvasTexture {
  const [c, ctx] = canvas(1024, 512);
  ctx.fillStyle = '#222';
  ctx.fillRect(0, 0, 1024, 512);
  const plate = (x: number, y: number, w: number, h: number, shields: boolean) => {
    ctx.fillStyle = '#f4f4f0';
    rr(ctx, x, y, w, h, h * 0.08);
    ctx.fill();
    ctx.strokeStyle = '#111';
    ctx.lineWidth = h * 0.035;
    rr(ctx, x + h * 0.04, y + h * 0.04, w - h * 0.08, h - h * 0.08, h * 0.06);
    ctx.stroke();
    let tx0 = x + h * 0.15;
    let tx1 = x + w - h * 0.15;
    if (shields) {
      const sw = h * 0.5;
      const sh = h * 0.6;
      // Swiss shield
      shield(ctx, x + h * 0.18, y + h * 0.2, sw, sh);
      ctx.fillStyle = '#d52b1e';
      ctx.fill();
      ctx.fillStyle = '#fff';
      const cx = x + h * 0.18 + sw / 2;
      const cy = y + h * 0.2 + sh * 0.45;
      ctx.fillRect(cx - sw * 0.1, cy - sw * 0.3, sw * 0.2, sw * 0.6);
      ctx.fillRect(cx - sw * 0.3, cy - sw * 0.1, sw * 0.6, sw * 0.2);
      // Canton Bern (red with yellow bend and a black bear)
      const bx = x + w - h * 0.18 - sw;
      const by = y + h * 0.2;
      ctx.save();
      shield(ctx, bx, by, sw, sh);
      ctx.clip();
      ctx.fillStyle = '#e8112d';
      ctx.fillRect(bx, by, sw, sh);
      ctx.fillStyle = '#ffd600';
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + sw * 0.45, by);
      ctx.lineTo(bx + sw, by + sh * 0.75);
      ctx.lineTo(bx + sw, by + sh);
      ctx.lineTo(bx + sw * 0.7, by + sh);
      ctx.lineTo(bx, by + sh * 0.2);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#111';
      ctx.beginPath();
      ctx.ellipse(bx + sw * 0.52, by + sh * 0.5, sw * 0.2, sh * 0.11, 0.9, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      tx0 = x + h * 0.18 + sw + h * 0.12;
      tx1 = bx - h * 0.12;
    }
    ctx.fillStyle = '#111';
    let size = h * 0.72;
    ctx.font = `bold ${size}px "DIN Alternate", "Arial Narrow", Arial, sans-serif`;
    const tw = ctx.measureText(text).width;
    const avail = tx1 - tx0;
    const sx = Math.min(1, avail / tw);
    ctx.save();
    ctx.translate((tx0 + tx1) / 2, y + h * 0.53);
    ctx.scale(sx, 1);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 0, size * 0.04);
    ctx.restore();
  };
  plate(4, 4, 1016, 214, true); // 520×110 mm
  plate(132, 307, 760, 202, false); // 300×80 mm (aspect 3.75)
  const t = tex(c);
  return t;
}

/** Headlight interior: map + emissive map (canvas 512×192, u = inner → outer). */
export function headlightTextures(): { map: THREE.CanvasTexture; emissive: THREE.CanvasTexture } {
  const W = 512;
  const H = 192;
  const [c, ctx] = canvas(W, H);
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#2a2d31');
  g.addColorStop(0.5, '#7d838a');
  g.addColorStop(1, '#25282b');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  // chrome reflector bowls
  const bowl = (x: number, r: number) => {
    const rg = ctx.createRadialGradient(x, H * 0.48, r * 0.1, x, H * 0.48, r);
    rg.addColorStop(0, '#ffffff');
    rg.addColorStop(0.35, '#b9c0c8');
    rg.addColorStop(0.8, '#4a4f55');
    rg.addColorStop(1, '#1a1c1f');
    ctx.fillStyle = rg;
    ctx.beginPath();
    ctx.arc(x, H * 0.48, r, 0, Math.PI * 2);
    ctx.fill();
  };
  bowl(W * 0.3, H * 0.34);
  bowl(W * 0.62, H * 0.3);
  // projector lens
  ctx.fillStyle = '#0d1014';
  ctx.beginPath();
  ctx.arc(W * 0.3, H * 0.48, H * 0.16, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(200,220,255,0.6)';
  ctx.beginPath();
  ctx.arc(W * 0.28, H * 0.42, H * 0.05, 0, Math.PI * 2);
  ctx.fill();
  // DRL strip along the bottom
  ctx.fillStyle = '#e8eef5';
  rr(ctx, W * 0.08, H * 0.8, W * 0.86, H * 0.08, H * 0.04);
  ctx.fill();
  const map = tex(c);

  const [e, ex] = canvas(W, H);
  ex.fillStyle = '#000';
  ex.fillRect(0, 0, W, H);
  const glow = (x: number, r: number) => {
    const rg = ex.createRadialGradient(x, H * 0.48, 0, x, H * 0.48, r);
    rg.addColorStop(0, '#ffffff');
    rg.addColorStop(0.6, '#c8d4e8');
    rg.addColorStop(1, '#000000');
    ex.fillStyle = rg;
    ex.beginPath();
    ex.arc(x, H * 0.48, r, 0, Math.PI * 2);
    ex.fill();
  };
  glow(W * 0.3, H * 0.36);
  glow(W * 0.62, H * 0.3);
  ex.fillStyle = '#ffffff';
  rr(ex, W * 0.08, H * 0.8, W * 0.86, H * 0.08, H * 0.04);
  ex.fill();
  return { map, emissive: tex(e) };
}

/** Tail-lamp lens: red with LED ring structure. */
export function tailTexture(): THREE.CanvasTexture {
  const W = 256;
  const H = 96;
  const [c, ctx] = canvas(W, H);
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#5a0a0c');
  g.addColorStop(0.5, '#b0141a');
  g.addColorStop(1, '#4a0709');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(255,120,120,0.7)';
  ctx.lineWidth = 5;
  rr(ctx, W * 0.12, H * 0.25, W * 0.7, H * 0.45, H * 0.2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0,0,0,0.35)';
  ctx.lineWidth = 2;
  for (let x = 8; x < W; x += 10) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
    ctx.stroke();
  }
  return tex(c);
}

/** Upper grille: gloss black slats with a chrome bar and a generic round emblem in the middle. */
export function grilleTexture(): THREE.CanvasTexture {
  const W = 512;
  const H = 96;
  const [c, ctx] = canvas(W, H);
  ctx.fillStyle = '#0b0c0d';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#25282b';
  for (let y = 10; y < H; y += 16) ctx.fillRect(0, y, W, 7);
  const cg = ctx.createLinearGradient(0, H * 0.1, 0, H * 0.24);
  cg.addColorStop(0, '#f0f3f6');
  cg.addColorStop(1, '#6d737a');
  ctx.fillStyle = cg;
  ctx.fillRect(0, H * 0.1, W, H * 0.12);
  // emblem (generic ring)
  ctx.fillStyle = '#0b0c0d';
  ctx.beginPath();
  ctx.arc(W / 2, H / 2, H * 0.44, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#dfe4ea';
  ctx.lineWidth = H * 0.08;
  ctx.beginPath();
  ctx.arc(W / 2, H / 2, H * 0.36, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(W / 2 - H * 0.2, H * 0.3);
  ctx.lineTo(W / 2, H * 0.72);
  ctx.lineTo(W / 2 + H * 0.2, H * 0.3);
  ctx.stroke();
  return tex(c);
}

/** Honeycomb mesh for the lower air intake / diffuser. */
export function honeycombTexture(): THREE.CanvasTexture {
  const W = 512;
  const H = 128;
  const [c, ctx] = canvas(W, H);
  ctx.fillStyle = '#16181a';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#020202';
  const r = 7;
  for (let row = 0; row * r * 1.5 < H + r; row++)
    for (let col = 0; col * r * 1.74 < W + r; col++) {
      const x = col * r * 1.74 + (row % 2 ? r * 0.87 : 0);
      const y = row * r * 1.5;
      ctx.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2 + Math.PI / 6;
        const px = x + Math.cos(a) * r * 0.78;
        const py = y + Math.sin(a) * r * 0.78;
        k ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
    }
  return tex(c);
}

/** Static "reflection" for mirror glass in exterior views (sky above, ground below). */
export function mirrorStaticTexture(): THREE.CanvasTexture {
  const [c, ctx] = canvas(64, 64);
  const g = ctx.createLinearGradient(0, 0, 0, 64);
  g.addColorStop(0, '#9fc1e6');
  g.addColorStop(0.5, '#dfe8f0');
  g.addColorStop(0.56, '#6f7468');
  g.addColorStop(1, '#3f423d');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return tex(c);
}

/** Tyre: tread blocks across the middle of the lathe v-range, sidewall lettering ring. */
export function tyreTexture(): THREE.CanvasTexture {
  const W = 1024;
  const H = 64;
  const [c, ctx] = canvas(W, H);
  ctx.fillStyle = '#1b1b1b';
  ctx.fillRect(0, 0, W, H);
  // tread region is v ∈ [0.3, 0.7] → canvas y ∈ [19, 45]
  ctx.fillStyle = '#0c0c0c';
  for (let i = 0; i < 64; i++) {
    const x = (i / 64) * W;
    ctx.fillRect(x, 20, 4, 24);
  }
  ctx.fillRect(0, 26, W, 2);
  ctx.fillRect(0, 36, W, 2);
  // subtle sidewall letters
  ctx.fillStyle = '#262626';
  for (let i = 0; i < 6; i++) ctx.fillRect((i / 6) * W + 40, 4, 90, 6);
  for (let i = 0; i < 6; i++) ctx.fillRect((i / 6) * W + 40, 54, 90, 6);
  return tex(c);
}

/** Instrument cluster faces: speedo (left half) and rev counter (right half). */
export function dialTexture(redline: number): THREE.CanvasTexture {
  const S = 512;
  const [c, ctx] = canvas(S * 2, S);
  const dial = (ox: number, max: number, step: number, minor: number, label: (v: number) => string, red: number, unit: string) => {
    const cx = ox + S / 2;
    const cy = S / 2;
    const R = S * 0.47;
    const bg = ctx.createRadialGradient(cx, cy, R * 0.1, cx, cy, R);
    bg.addColorStop(0, '#20242a');
    bg.addColorStop(1, '#0a0b0d');
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#8b939c';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(cx, cy, R - 3, 0, Math.PI * 2);
    ctx.stroke();
    const ang = (v: number) => (-135 + (v / max) * 270) * (Math.PI / 180); // clockwise from 12 o'clock
    if (red < max) {
      ctx.strokeStyle = '#d6222b';
      ctx.lineWidth = 18;
      ctx.beginPath();
      ctx.arc(cx, cy, R * 0.86, ang(red) - Math.PI / 2, ang(max) - Math.PI / 2);
      ctx.stroke();
    }
    for (let v = 0; v <= max + 1e-6; v += minor) {
      const a = ang(v);
      const major = Math.abs(v / step - Math.round(v / step)) < 1e-6;
      const r0 = major ? R * 0.78 : R * 0.84;
      ctx.strokeStyle = v >= red ? '#ff5050' : '#f2f4f6';
      ctx.lineWidth = major ? 7 : 3;
      ctx.beginPath();
      ctx.moveTo(cx + Math.sin(a) * r0, cy - Math.cos(a) * r0);
      ctx.lineTo(cx + Math.sin(a) * R * 0.92, cy - Math.cos(a) * R * 0.92);
      ctx.stroke();
      if (major) {
        ctx.fillStyle = '#f2f4f6';
        ctx.font = `bold ${S * 0.085}px Arial, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label(v), cx + Math.sin(a) * R * 0.63, cy - Math.cos(a) * R * 0.63);
      }
    }
    ctx.fillStyle = '#9aa3ad';
    ctx.font = `${S * 0.05}px Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(unit, cx, cy + R * 0.42);
  };
  dial(0, 240, 20, 10, (v) => String(v), 1e9, 'km/h');
  const rmax = 7000;
  dial(S, rmax, 1000, 500, (v) => String(v / 1000), redline, '1/min ×1000');
  return tex(c);
}

/** Small tell-tale strip, redrawn when the state mask changes. */
export class TellTales {
  readonly texture: THREE.CanvasTexture;
  private ctx: CanvasRenderingContext2D;
  private mask = -1;
  constructor() {
    const [c, ctx] = canvas(256, 48);
    this.ctx = ctx;
    this.texture = tex(c);
    this.draw(0);
  }
  /** bits: 1 left, 2 right, 4 lights, 8 handbrake, 16 engine off, 32 neutral */
  set(mask: number): void {
    if (mask !== this.mask) this.draw(mask);
  }
  private draw(mask: number) {
    this.mask = mask;
    const ctx = this.ctx;
    ctx.fillStyle = '#060708';
    ctx.fillRect(0, 0, 256, 48);
    const arrow = (x: number, dir: number, on: boolean) => {
      ctx.fillStyle = on ? '#2bff5a' : '#13241a';
      ctx.beginPath();
      ctx.moveTo(x + dir * 18, 24);
      ctx.lineTo(x, 8);
      ctx.lineTo(x, 17);
      ctx.lineTo(x - dir * 14, 17);
      ctx.lineTo(x - dir * 14, 31);
      ctx.lineTo(x, 31);
      ctx.lineTo(x, 40);
      ctx.closePath();
      ctx.fill();
    };
    arrow(24, -1, !!(mask & 1));
    arrow(232, 1, !!(mask & 2));
    // low beam
    ctx.fillStyle = mask & 4 ? '#3dff6a' : '#132018';
    ctx.beginPath();
    ctx.ellipse(78, 24, 9, 12, 0, -Math.PI / 2, Math.PI / 2);
    ctx.fill();
    ctx.fillRect(58, 14, 14, 3);
    ctx.fillRect(58, 22, 14, 3);
    ctx.fillRect(58, 30, 14, 3);
    // handbrake (P in circle)
    ctx.strokeStyle = mask & 8 ? '#ff3030' : '#2a1010';
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(128, 24, 14, 0, Math.PI * 2);
    ctx.stroke();
    ctx.font = 'bold 18px Arial';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('P', 128, 25);
    // battery / engine off
    ctx.fillStyle = mask & 16 ? '#ff3030' : '#2a1010';
    ctx.fillRect(160, 16, 24, 16);
    ctx.fillRect(163, 12, 5, 4);
    ctx.fillRect(176, 12, 5, 4);
    // neutral
    ctx.fillStyle = mask & 32 ? '#3dff6a' : '#132018';
    ctx.font = 'bold 22px Arial';
    ctx.fillText('N', 204, 25);
    this.texture.needsUpdate = true;
  }
}

/** Low-beam light cookie for the headlight SpotLights (canvas top = up). Sharp cut-off with the right-hand-traffic kink. */
export function lowBeamCookie(): THREE.CanvasTexture {
  const S = 256;
  const [c, ctx] = canvas(S, S);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, S, S);
  ctx.save();
  ctx.beginPath();
  // cut-off: flat on the left, rising 15° to the right of centre (right-hand traffic)
  ctx.moveTo(0, S * 0.5);
  ctx.lineTo(S * 0.52, S * 0.5);
  ctx.lineTo(S * 0.68, S * 0.455);
  ctx.lineTo(S, S * 0.455);
  ctx.lineTo(S, S);
  ctx.lineTo(0, S);
  ctx.closePath();
  ctx.clip();
  // vertical profile: hot spot just under the cut-off (far road), dimmer towards the car
  const vg = ctx.createLinearGradient(0, S * 0.45, 0, S);
  vg.addColorStop(0, '#ffffff');
  vg.addColorStop(0.12, '#f0f0f0');
  vg.addColorStop(0.3, '#6a6a6a');
  vg.addColorStop(1, '#202020');
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, S, S);
  // horizontal falloff
  ctx.globalCompositeOperation = 'multiply';
  const hg = ctx.createLinearGradient(0, 0, S, 0);
  hg.addColorStop(0, '#1a1a1a');
  hg.addColorStop(0.3, '#9a9a9a');
  hg.addColorStop(0.55, '#ffffff');
  hg.addColorStop(0.75, '#9a9a9a');
  hg.addColorStop(1, '#1a1a1a');
  ctx.fillStyle = hg;
  ctx.fillRect(0, 0, S, S);
  ctx.restore();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
