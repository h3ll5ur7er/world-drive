/**
 * Sat-nav manoeuvre icons as inline SVG strings (48×48 viewBox, currentColor),
 * generated on demand and cached per (type, modifier, exit, driving side).
 */

const cache = new Map<string, string>();

const ANG: Record<string, number> = {
  straight: 0,
  'slight right': 45,
  right: 90,
  'sharp right': 135,
  uturn: 180,
  'sharp left': -135,
  left: -90,
  'slight left': -45,
};

const f = (v: number) => (Math.round(v * 100) / 100).toString();

function head(x: number, y: number, dx: number, dy: number, s = 7.5): string {
  // filled triangle with its tip at (x,y) + d·s, base at (x,y)
  const px = -dy;
  const py = dx;
  return `<path d="M${f(x + dx * s)} ${f(y + dy * s)}L${f(x + px * s * 0.95)} ${f(y + py * s * 0.95)}L${f(x - px * s * 0.95)} ${f(y - py * s * 0.95)}Z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>`;
}

const G = (inner: string) =>
  `<svg viewBox="0 0 48 48" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;

function turn(mod: string, ghost: boolean): string {
  if (mod === 'uturn') {
    return `<path d="M31 44V20a7 7 0 0 0-14 0v8"/>${head(17, 28, 0, 1)}`;
  }
  const a = ((ANG[mod] ?? 0) * Math.PI) / 180;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const sharp = Math.abs(ANG[mod] ?? 0) > 100;
  const px = 24;
  const py = sharp ? 17 : 27;
  if (mod === 'straight') return `<path d="M24 44V14"/>${head(24, 13, 0, -1)}`;
  const len = sharp ? 15 : 12;
  const ex = px + dx * len;
  const ey = py + dy * len;
  const g = ghost ? `<path d="M24 ${sharp ? 40 : 26}V5" opacity=".32"/>` : '';
  // short straight lead-in, rounded corner into the new direction
  return `${g}<path d="M24 44V${f(py + 4)}Q24 ${py} ${f(px + dx * 4)} ${f(py + dy * 4)}L${f(ex)} ${f(ey)}"/>${head(ex, ey, dx, dy, sharp ? 6.5 : 7.5)}`;
}

function roundabout(mod: string): string {
  let deg = ANG[mod] ?? 90;
  if (deg >= 179) deg = 170;
  const cx = 24;
  const cy = 22;
  const r = 10;
  const a = (deg * Math.PI) / 180;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const ex = cx + dx * r;
  const ey = cy + dy * r;
  const ox = cx + dx * (r + 4);
  const oy = cy + dy * (r + 4);
  // counter-clockwise from the bottom (right-hand traffic) through 180 − deg degrees
  const travel = 180 - deg;
  const large = travel > 180 ? 1 : 0;
  const ring = `<circle cx="${cx}" cy="${cy}" r="${r}" opacity=".35" stroke-width="4"/>`;
  const path = `<path d="M24 44V${f(cy + r)}A${r} ${r} 0 ${large} 0 ${f(ex)} ${f(ey)}L${f(ox)} ${f(oy)}"/>${head(ox, oy, dx, dy, 6)}`;
  return ring + path;
}

function fork(mod: string): string {
  const right = mod.includes('right');
  const left = mod.includes('left');
  const R = `M24 44V28Q24 22 30 17L35 12`;
  const L = `M24 44V28Q24 22 18 17L13 12`;
  if (!right && !left) return `<path d="${R}" opacity=".32"/><path d="${L}" opacity=".32"/><path d="M24 44V12"/>${head(24, 11, 0, -1)}`;
  const k = Math.SQRT1_2;
  return right
    ? `<path d="${L}" opacity=".32"/><path d="${R}"/>${head(35, 12, k, -k)}`
    : `<path d="${R}" opacity=".32"/><path d="${L}"/>${head(13, 12, -k, -k)}`;
}

function merge(mod: string): string {
  // we come from the side opposite to the modifier and join the main road
  const fromRight = mod.includes('left');
  const s = fromRight ? 1 : -1;
  return `<path d="M24 44V8" opacity=".32"/><path d="M${24 + s * 12} 44V34Q${24 + s * 12} 26 24 20V12"/>${head(24, 11, 0, -1)}`;
}

const PIN = `<svg viewBox="0 0 48 48" width="100%" height="100%"><path d="M24 45c-1.4-4.6-12.5-14.8-12.5-24A12.5 12.5 0 0 1 36.5 21c0 9.2-11.1 19.4-12.5 24z" fill="#ff5a36" stroke="#fff" stroke-width="2.6" stroke-linejoin="round"/><circle cx="24" cy="21" r="4.6" fill="#fff"/></svg>`;

const mirrorMod = (m: string) => (m.includes('left') ? m.replace('left', 'right') : m.includes('right') ? m.replace('right', 'left') : m);

/** SVG markup for a manoeuvre. */
export function maneuverIcon(type: string, modifier: string, exit = 0, side: 'left' | 'right' = 'right'): string {
  const key = `${type}|${modifier}|${exit}|${side}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const mod = modifier || 'straight';
  let out: string;
  switch (type) {
    case 'arrive':
      out = PIN;
      break;
    case 'roundabout':
    case 'rotary':
    case 'roundabout turn': {
      const inner = side === 'left' ? `<g transform="translate(48 0) scale(-1 1)">${roundabout(mirrorMod(mod))}</g>` : roundabout(mod);
      const num = exit ? `<text x="24" y="26.6" fill="currentColor" stroke="none" font-size="13" font-weight="800" text-anchor="middle" font-family="system-ui,sans-serif">${exit}</text>` : '';
      out = G(inner + num);
      break;
    }
    case 'fork':
      out = G(fork(mod));
      break;
    case 'merge':
      out = G(merge(mod));
      break;
    case 'depart':
      out = G(turn('straight', false));
      break;
    case 'off ramp':
    case 'on ramp':
      out = G(turn(mod === 'straight' ? 'straight' : mod.startsWith('slight') ? mod : mod.includes('left') ? 'slight left' : 'slight right', true));
      break;
    default:
      out = G(turn(mod, type !== 'continue' && type !== 'new name'));
  }
  cache.set(key, out);
  return out;
}

/** Spinner for the "Rerouting…" state. */
export const REROUTE_ICON = `<svg viewBox="0 0 48 48" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round"><circle cx="24" cy="24" r="15" opacity=".25"/><path d="M24 9a15 15 0 0 1 15 15" class="wd-nav-spin"/></svg>`;

/** Small navigation glyph for menu entries / buttons (24×24, matches ICONS in dom.ts). */
export const NAV_ICON = `<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l18-8-8 18-2-8z"/></svg>`;
export const FLAG_ICON = `<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/></svg>`;
export const ROUTE_ICON = `<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h7a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h7"/></svg>`;
