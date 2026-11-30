/**
 * Procedural sign faces drawn into one canvas atlas (256 px per face, alpha =
 * the sign's outline). European (Vienna convention, Swiss/German look) or
 * North-American (MUTCD) style; speed limits in km/h or mph.
 *
 * Face ids: giveway, stop, priority, roundabout, roundabout_cw, noentry, oneway,
 * pedestrian, limit:N (EU); stop, yield, donotenter, oneway_us, ped_us,
 * roundabout_us, roundabout_us_cw, limit:N (US).
 */
import type { SignStyle } from './region';

export const CELL = 256;
const COLS = 8;

const RED = '#c8102e';
const BLUE = '#0b4ea2';
const YEL = '#f6c200';
const USYEL = '#ffd200';
const BLACK = '#111';
const WHITE = '#fafafa';
const FONT = '"DejaVu Sans Condensed", "Arial Narrow", "Liberation Sans Narrow", Arial, Helvetica, sans-serif';

export interface Atlas {
  canvas: HTMLCanvasElement;
  /** face id → [u0, v0, du, dv] (texture coordinates, flipY = true) */
  uv: Map<string, [number, number, number, number]>;
  faces: string[];
  style: SignStyle;
  mph: boolean;
}

export function limitValues(mph: boolean): number[] {
  return mph ? [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80] : [5, 10, 15, 20, 25, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130];
}

export function faceList(style: SignStyle, mph: boolean): string[] {
  const base =
    style === 'eu'
      ? ['giveway', 'stop', 'priority', 'roundabout', 'roundabout_cw', 'noentry', 'oneway', 'pedestrian']
      : ['stop', 'yield', 'donotenter', 'oneway_us', 'ped_us', 'roundabout_us', 'roundabout_us_cw'];
  return base.concat(limitValues(mph).map((v) => `limit:${v}`));
}

export function buildAtlas(style: SignStyle, mph: boolean): Atlas {
  const faces = faceList(style, mph);
  const rows = Math.ceil(faces.length / COLS);
  // power-of-two height
  let H = 1;
  while (H < rows) H *= 2;
  const canvas = document.createElement('canvas');
  canvas.width = COLS * CELL;
  canvas.height = H * CELL;
  const g = canvas.getContext('2d')!;
  const uv = new Map<string, [number, number, number, number]>();
  const inset = 1.5 / CELL;
  faces.forEach((f, i) => {
    const c = i % COLS, r = Math.floor(i / COLS);
    g.save();
    g.translate(c * CELL, r * CELL);
    drawFace(g, f, style, CELL);
    g.restore();
    uv.set(f, [c / COLS + inset / COLS, 1 - (r + 1) / H + inset / H, (1 - 2 * inset) / COLS, (1 - 2 * inset) / H]);
  });
  return { canvas, uv, faces, style, mph };
}

/** UV rect for a face; unknown limits snap to the nearest value in the atlas. */
export function faceUv(a: Atlas, face: string): [number, number, number, number] {
  const r = a.uv.get(face);
  if (r) return r;
  if (face.startsWith('limit:')) {
    const v = Number(face.slice(6));
    let best = '', bd = Infinity;
    for (const k of limitValues(a.mph)) if (Math.abs(k - v) < bd) { bd = Math.abs(k - v); best = `limit:${k}`; }
    return a.uv.get(best)!;
  }
  return a.uv.get(a.faces[0])!;
}

// ───────────────────────────── drawing ─────────────────────────────

type G = CanvasRenderingContext2D;

function poly(g: G, pts: number[][]) {
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
  g.closePath();
}

/** regular polygon / triangle points scaled into the cell, rounded corners via lineJoin */
function regular(n: number, cx: number, cy: number, r: number, rot: number): number[][] {
  const p: number[][] = [];
  for (let i = 0; i < n; i++) {
    const a = rot + (i / n) * Math.PI * 2;
    p.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return p;
}

function fillRounded(g: G, pts: number[][], color: string, round: number) {
  poly(g, pts);
  g.fillStyle = color;
  g.fill();
  if (round > 0) {
    g.lineJoin = 'round';
    g.lineWidth = round;
    g.strokeStyle = color;
    g.stroke();
  }
}

/** shrink polygon towards centroid by d px (convex shapes) */
function inset(pts: number[][], d: number): number[][] {
  const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  // distance from centroid to the first edge (regular shapes: inradius)
  const [a, b] = [pts[0], pts[1]];
  const ex = b[0] - a[0], ey = b[1] - a[1];
  const inr = Math.abs((cx - a[0]) * ey - (cy - a[1]) * ex) / Math.hypot(ex, ey);
  const k = (inr - d) / inr;
  return pts.map((p) => [cx + (p[0] - cx) * k, cy + (p[1] - cy) * k]);
}

function text(g: G, s: string, cx: number, cy: number, size: number, maxW: number, color: string, weight = 'bold') {
  g.font = `${weight} ${size}px ${FONT}`;
  g.fillStyle = color;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const w = g.measureText(s).width;
  g.save();
  g.translate(cx, cy);
  if (w > maxW) g.scale(maxW / w, 1);
  g.fillText(s, 0, size * 0.04);
  g.restore();
}

function circle(g: G, cx: number, cy: number, r: number, color: string) {
  g.beginPath();
  g.arc(cx, cy, r, 0, Math.PI * 2);
  g.fillStyle = color;
  g.fill();
}

/** three curved arrows chasing each other round a circle (roundabout) */
function roundArrows(g: G, cx: number, cy: number, r: number, color: string, cw: boolean) {
  g.save();
  g.translate(cx, cy);
  if (!cw) g.scale(-1, 1);
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineWidth = r * 0.24;
  g.lineCap = 'butt';
  for (let i = 0; i < 3; i++) {
    const a0 = (i / 3) * Math.PI * 2 - Math.PI / 2 + 0.22;
    const a1 = a0 + Math.PI * 2 / 3 - 0.75;
    g.beginPath();
    g.arc(0, 0, r, a0, a1);
    g.stroke();
    // arrow head at a1, pointing clockwise (tangent)
    const hx = Math.cos(a1) * r, hy = Math.sin(a1) * r;
    const tx = -Math.sin(a1), ty = Math.cos(a1);
    const nx = Math.cos(a1), ny = Math.sin(a1);
    const L = r * 0.42, W = r * 0.3;
    g.beginPath();
    g.moveTo(hx + tx * L, hy + ty * L);
    g.lineTo(hx + nx * W, hy + ny * W);
    g.lineTo(hx - nx * W, hy - ny * W);
    g.closePath();
    g.fill();
  }
  g.restore();
}

function arrowUp(g: G, cx: number, cy: number, len: number, w: number, color: string) {
  g.fillStyle = color;
  const head = w * 2.3;
  g.beginPath();
  g.moveTo(cx, cy - len / 2);
  g.lineTo(cx + head / 2, cy - len / 2 + head * 0.85);
  g.lineTo(cx + w / 2, cy - len / 2 + head * 0.85);
  g.lineTo(cx + w / 2, cy + len / 2);
  g.lineTo(cx - w / 2, cy + len / 2);
  g.lineTo(cx - w / 2, cy - len / 2 + head * 0.85);
  g.lineTo(cx - head / 2, cy - len / 2 + head * 0.85);
  g.closePath();
  g.fill();
}

/** walking person, about `h` px tall, feet at (cx, by) */
function walker(g: G, cx: number, by: number, h: number, color: string) {
  const u = h / 10;
  g.save();
  g.translate(cx, by);
  g.fillStyle = color;
  g.strokeStyle = color;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  circle(g, 0.4 * u, -9.0 * u, 0.95 * u, color);
  g.lineWidth = 1.5 * u;
  g.beginPath();
  g.moveTo(0.2 * u, -7.6 * u); // torso
  g.lineTo(-0.2 * u, -4.2 * u);
  g.stroke();
  g.lineWidth = 1.25 * u;
  g.beginPath(); // legs
  g.moveTo(-0.2 * u, -4.2 * u);
  g.lineTo(1.6 * u, -2.0 * u);
  g.lineTo(2.2 * u, 0);
  g.moveTo(-0.2 * u, -4.2 * u);
  g.lineTo(-1.2 * u, -2.0 * u);
  g.lineTo(-2.6 * u, -0.6 * u);
  g.stroke();
  g.lineWidth = 1.0 * u;
  g.beginPath(); // arms
  g.moveTo(0.15 * u, -7.0 * u);
  g.lineTo(1.6 * u, -5.4 * u);
  g.lineTo(2.3 * u, -4.4 * u);
  g.moveTo(0.15 * u, -7.0 * u);
  g.lineTo(-1.3 * u, -5.6 * u);
  g.lineTo(-1.8 * u, -4.4 * u);
  g.stroke();
  g.restore();
}

export function drawFace(g: G, face: string, style: SignStyle, S: number): void {
  const c = S / 2;
  const m = S * 0.04; // margin
  const R = c - m;
  g.clearRect(0, 0, S, S);
  if (face.startsWith('limit:')) {
    const v = face.slice(6);
    if (style === 'eu') {
      circle(g, c, c, R, RED);
      circle(g, c, c, R * 0.8, WHITE);
      text(g, v, c, c, S * (v.length > 2 ? 0.36 : 0.46), R * 1.3, BLACK);
    } else {
      // white portrait rectangle, black border: SPEED / LIMIT / NN
      const w = S * 0.74, h = S * 0.92;
      const x0 = c - w / 2, y0 = c - h / 2;
      g.fillStyle = BLACK;
      roundRect(g, x0, y0, w, h, S * 0.04);
      g.fill();
      g.fillStyle = WHITE;
      roundRect(g, x0 + S * 0.022, y0 + S * 0.022, w - S * 0.044, h - S * 0.044, S * 0.03);
      g.fill();
      text(g, 'SPEED', c, y0 + h * 0.17, S * 0.15, w * 0.8, BLACK);
      text(g, 'LIMIT', c, y0 + h * 0.35, S * 0.15, w * 0.8, BLACK);
      text(g, v, c, y0 + h * 0.7, S * 0.4, w * 0.84, BLACK);
    }
    return;
  }
  switch (face) {
    case 'giveway': {
      const t = regular(3, c, c - S * 0.12, R * 1.0, Math.PI / 2);
      // inverted triangle: point down; fit into the cell
      const pts = t.map(([x, y]) => [x, y]);
      fillRounded(g, pts, RED, S * 0.05);
      fillRounded(g, inset(pts, S * 0.085), WHITE, S * 0.02);
      break;
    }
    case 'yield': {
      const pts = regular(3, c, c - S * 0.12, R * 1.0, Math.PI / 2);
      fillRounded(g, pts, RED, S * 0.05);
      fillRounded(g, inset(pts, S * 0.11), WHITE, S * 0.01);
      fillRounded(g, inset(pts, S * 0.17), RED, 0);
      text(g, 'YIELD', c, c - S * 0.2, S * 0.13, S * 0.42, WHITE);
      break;
    }
    case 'stop': {
      const pts = regular(8, c, c, R, Math.PI / 8);
      fillRounded(g, pts, WHITE, S * 0.02);
      fillRounded(g, inset(pts, S * 0.025), RED, 0);
      text(g, 'STOP', c, c, S * 0.3, R * 1.5, WHITE);
      break;
    }
    case 'priority': {
      const pts = regular(4, c, c, R, 0);
      fillRounded(g, pts, '#222', S * 0.02);
      fillRounded(g, inset(pts, S * 0.012), WHITE, 0);
      fillRounded(g, inset(pts, S * 0.12), YEL, 0);
      break;
    }
    case 'roundabout':
    case 'roundabout_cw':
      circle(g, c, c, R, WHITE);
      circle(g, c, c, R * 0.96, BLUE);
      roundArrows(g, c, c, R * 0.55, WHITE, face === 'roundabout_cw');
      break;
    case 'roundabout_us':
    case 'roundabout_us_cw': {
      const pts = regular(4, c, c, R, 0);
      fillRounded(g, pts, BLACK, S * 0.03);
      fillRounded(g, inset(pts, S * 0.02), USYEL, 0);
      roundArrows(g, c, c, R * 0.42, BLACK, face === 'roundabout_us_cw');
      break;
    }
    case 'noentry':
      circle(g, c, c, R, WHITE);
      circle(g, c, c, R * 0.96, RED);
      g.fillStyle = WHITE;
      g.fillRect(c - R * 0.72, c - R * 0.17, R * 1.44, R * 0.34);
      break;
    case 'donotenter':
      g.fillStyle = WHITE;
      g.fillRect(m, m, S - 2 * m, S - 2 * m);
      circle(g, c, c, R * 0.92, RED);
      g.fillStyle = WHITE;
      g.fillRect(c - R * 0.72, c - R * 0.12, R * 1.44, R * 0.24);
      text(g, 'DO NOT', c, c - R * 0.45, S * 0.12, R * 1.2, WHITE);
      text(g, 'ENTER', c, c + R * 0.45, S * 0.12, R * 1.2, WHITE);
      break;
    case 'oneway':
      g.fillStyle = WHITE;
      roundRect(g, m, m, S - 2 * m, S - 2 * m, S * 0.06);
      g.fill();
      g.fillStyle = BLUE;
      roundRect(g, m + S * 0.02, m + S * 0.02, S - 2 * m - S * 0.04, S - 2 * m - S * 0.04, S * 0.05);
      g.fill();
      arrowUp(g, c, c, S * 0.68, S * 0.14, WHITE);
      break;
    case 'oneway_us': {
      const h = S * 0.36;
      g.fillStyle = WHITE;
      g.fillRect(m, c - h / 2, S - 2 * m, h);
      g.fillStyle = BLACK;
      g.fillRect(m + S * 0.015, c - h / 2 + S * 0.015, S - 2 * m - S * 0.03, h - S * 0.03);
      // white arrow pointing right with ONE WAY in it
      g.save();
      g.translate(c, c);
      g.rotate(Math.PI / 2);
      arrowUp(g, 0, 0, S * 0.84, h * 0.5, WHITE);
      g.restore();
      text(g, 'ONE WAY', c - S * 0.07, c, h * 0.36, S * 0.56, BLACK);
      break;
    }
    case 'pedestrian': {
      g.fillStyle = WHITE;
      roundRect(g, m, m, S - 2 * m, S - 2 * m, S * 0.06);
      g.fill();
      g.fillStyle = BLUE;
      roundRect(g, m + S * 0.02, m + S * 0.02, S - 2 * m - S * 0.04, S - 2 * m - S * 0.04, S * 0.05);
      g.fill();
      const tri = regular(3, c, c + S * 0.06, R * 0.86, -Math.PI / 2);
      fillRounded(g, tri, WHITE, S * 0.03);
      // zebra under the feet
      g.fillStyle = BLACK;
      for (let i = -2; i <= 2; i++) g.fillRect(c + i * S * 0.075 - S * 0.022, c + S * 0.24, S * 0.044, S * 0.05);
      walker(g, c, c + S * 0.22, S * 0.42, BLACK);
      break;
    }
    case 'ped_us': {
      const pts = regular(4, c, c, R, 0);
      fillRounded(g, pts, BLACK, S * 0.03);
      fillRounded(g, inset(pts, S * 0.02), '#c8e000', 0);
      walker(g, c, c + S * 0.24, S * 0.5, BLACK);
      break;
    }
    default:
      circle(g, c, c, R, '#888');
  }
}

function roundRect(g: G, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
