/**
 * Runway geometry in world space from the airport dataset (src/flight/airports.ts).
 *
 * The dataset is the single authority for where runways are: every chunk (and airportLayout)
 * derives the same rectangles from it, so runway surfaces agree across chunk borders and with
 * the flight code's idea of where to land / park.
 */
import type { GeoFrame } from '../../core/geo';
import { airportsNear, type Airport, type Runway } from '../../flight/airports';

/** glyph codes: 0–9 digits, 10 L, 11 C, 12 R, 15 none */
export const GLYPH_NONE = 15;

export interface RunwayGeo {
  /** airport IATA + runway index (stable id) */
  key: string;
  identA: string;
  identB: string;
  /** end A (= dataset 'le' end) and end B */
  ax: number;
  az: number;
  bx: number;
  bz: number;
  /** centre */
  cx: number;
  cz: number;
  /** unit direction A → B and its right-hand perpendicular (pilot's right when rolling A → B) */
  ux: number;
  uz: number;
  rx: number;
  rz: number;
  /** length (world metres, A → B) and half of it */
  L: number;
  hl: number;
  /** half width of the marked runway, shoulder width, half width incl. shoulders */
  hw: number;
  sw: number;
  half: number;
  /** compass heading (radians) of A → B */
  heading: number;
  /** packed glyph codes (c0 + 16 c1 + 256 c2) of the designators painted at end A / end B */
  codeA: number;
  codeB: number;
}

/** '14' → [1, 4, none], '16L' → [1, 6, L], '9' → [0, 9, none]; non-numeric idents → all none */
export function identGlyphs(ident: string): [number, number, number] {
  const m = /^(\d{1,2})([LCR]?)/.exec(ident.trim().toUpperCase());
  if (!m) return [GLYPH_NONE, GLYPH_NONE, GLYPH_NONE];
  const n = m[1].padStart(2, '0');
  const letter = m[2] === 'L' ? 10 : m[2] === 'C' ? 11 : m[2] === 'R' ? 12 : GLYPH_NONE;
  return [n.charCodeAt(0) - 48, n.charCodeAt(1) - 48, letter];
}

function packGlyphs(ident: string): number {
  const g = identGlyphs(ident);
  return g[0] + 16 * g[1] + 256 * g[2];
}

/** paved shoulder width beside the marked runway, by runway width */
export function shoulderWidth(width: number): number {
  return width >= 44 ? 7.5 : width >= 29 ? 3 : 1.5;
}

export function runwayGeo(airport: Airport, index: number, frame: GeoFrame): RunwayGeo {
  const r: Runway = airport.runways[index];
  const a = frame.toLocal(r.leLat, r.leLon);
  const b = frame.toLocal(r.heLat, r.heLon);
  const dx = b.x - a.x, dz = b.z - a.z;
  const L = Math.hypot(dx, dz) || 1;
  const ux = dx / L, uz = dz / L;
  // the frame is a Web-Mercator plane scaled for lat0: local scale relative to true metres
  const lat = (r.leLat + r.heLat) * 0.5;
  const k = Math.cos((frame.lat0 * Math.PI) / 180) / Math.cos((lat * Math.PI) / 180);
  const width = (r.width > 0 ? r.width : 30) * k;
  const hw = width * 0.5;
  const sw = shoulderWidth(width);
  let heading = Math.atan2(ux, -uz);
  if (heading < 0) heading += Math.PI * 2;
  return {
    key: `${airport.iata}#${index}`,
    identA: r.leIdent,
    identB: r.heIdent,
    ax: a.x, az: a.z, bx: b.x, bz: b.z,
    cx: (a.x + b.x) * 0.5, cz: (a.z + b.z) * 0.5,
    ux, uz, rx: -uz, rz: ux,
    L, hl: L * 0.5,
    hw, sw, half: hw + sw,
    heading,
    codeA: packGlyphs(r.leIdent),
    codeB: packGlyphs(r.heIdent),
  };
}

/** Distance from (x,z) to the runway rectangle (incl. shoulders) expanded by `grow` (0 inside). */
export function rectDistance(g: RunwayGeo, x: number, z: number, grow = 0): number {
  const px = x - g.cx, pz = z - g.cz;
  const qa = Math.abs(px * g.ux + pz * g.uz) - g.hl - grow;
  const qb = Math.abs(px * g.rx + pz * g.rz) - g.half - grow;
  const ea = qa > 0 ? qa : 0, eb = qb > 0 ? qb : 0;
  return Math.sqrt(ea * ea + eb * eb);
}

/** Does the runway rectangle grown by `grow` touch the axis-aligned box? (separating axis test) */
export function rectTouchesBox(g: RunwayGeo, grow: number, minX: number, minZ: number, maxX: number, maxZ: number): boolean {
  const hx = Math.abs(g.ux) * (g.hl + grow) + Math.abs(g.rx) * (g.half + grow);
  const hz = Math.abs(g.uz) * (g.hl + grow) + Math.abs(g.rz) * (g.half + grow);
  if (g.cx + hx < minX || g.cx - hx > maxX || g.cz + hz < minZ || g.cz - hz > maxZ) return false;
  // box against the rectangle's own axes
  const bcx = (minX + maxX) * 0.5, bcz = (minZ + maxZ) * 0.5, bhx = (maxX - minX) * 0.5, bhz = (maxZ - minZ) * 0.5;
  const dx = bcx - g.cx, dz = bcz - g.cz;
  const ra = Math.abs(dx * g.ux + dz * g.uz), rb = Math.abs(dx * g.rx + dz * g.rz);
  if (ra > g.hl + grow + bhx * Math.abs(g.ux) + bhz * Math.abs(g.uz)) return false;
  if (rb > g.half + grow + bhx * Math.abs(g.rx) + bhz * Math.abs(g.rz)) return false;
  return true;
}

/** Runway rectangle corners (incl. shoulders) as [x,z,...] (counter-clockwise in x/z). */
export function rectCorners(g: RunwayGeo, grow = 0): number[] {
  const a = g.hl + grow, b = g.half + grow;
  const out: number[] = [];
  for (const [sa, sb] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    out.push(g.cx + g.ux * a * sa + g.rx * b * sb, g.cz + g.uz * a * sa + g.rz * b * sb);
  }
  return out;
}

/** All dataset runways whose rectangle grown by `grow` touches the box. */
export function runwaysTouching(frame: GeoFrame, minX: number, minZ: number, maxX: number, maxZ: number, grow: number): { runways: RunwayGeo[]; airports: Airport[] } {
  const c = frame.toLatLon((minX + maxX) * 0.5, (minZ + maxZ) * 0.5);
  const radiusKm = Math.hypot(maxX - minX, maxZ - minZ) * 0.0005 + 6 + grow / 1000;
  const runways: RunwayGeo[] = [];
  const airports: Airport[] = [];
  for (const { airport } of airportsNear(c.lat, c.lon, radiusKm)) {
    let any = false;
    for (let i = 0; i < airport.runways.length; i++) {
      const g = runwayGeo(airport, i, frame);
      if (rectTouchesBox(g, grow, minX, minZ, maxX, maxZ)) {
        runways.push(g);
        any = true;
      }
    }
    if (any) airports.push(airport);
  }
  return { runways, airports };
}
