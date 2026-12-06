/**
 * Per-class road styles: widths, render layer, surface type, colours and
 * lane-marking profile.
 */
import { Surface, type RoadFeature } from '../../core/types';

export type RoadKind = 'road' | 'path' | 'rail' | 'pier';

/**
 * Marking code packed into a float attribute (decoded in the shader):
 *   bits 0-1: centre line (0 none, 1 dashed, 2 solid)
 *   bit  2  : edge lines
 *   bits 3-4: number of lanes for one-way roads (lane separators = lanes-1, dashed)
 *   bit  5  : rail sleepers pattern
 */
export const MARK_CENTRE_DASH = 1;
export const MARK_CENTRE_SOLID = 2;
export const MARK_EDGES = 4;
export const MARK_LANES = 8; // multiply by lane count
export const MARK_SLEEPERS = 32;

export interface RoadStyle {
  kind: RoadKind;
  /** half width of the carriageway / strip (m) */
  hw: number;
  /** render layer 1..5 (0 is reserved for junction fills); also tie-break priority in sample() */
  prio: number;
  /** usable by cars (spawn / nearestRoad) */
  drivable: boolean;
  /** included in sample() (rail beds are, but with onRoad = false) */
  surface: Surface;
  /** sRGB colour of the surface */
  color: number;
  mark: number;
  /** corner (kerb return) radius at junctions, m */
  fillet: number;
  /** preferred corner rounding radius of the centreline, m */
  cornerR: number;
  /** max distance between centreline samples, m */
  spacing: number;
  /** unique key for merging compatible pieces */
  key: string;
}

const ASPHALT = 0x454547;
const ASPHALT_MINOR = 0x4c4b4c;
const PATH_PAVED = 0x8c8a84;
const PATH_UNPAVED = 0xa08d6e;
const GRAVEL = 0x8f8068;
const BALLAST = 0x6e655b;
const WOOD = 0x7d5f42;
const PEDESTRIAN = 0x9b958b;

const cache = new Map<string, RoadStyle>();

function mk(key: string, s: Omit<RoadStyle, 'key'>): RoadStyle {
  let st = cache.get(key);
  if (!st) {
    st = { ...s, key };
    cache.set(key, st);
  }
  return st;
}

/**
 * Style for a feature, or null if it should not be built at all. `width` (m): the roadway measured
 * from the street corridor, or a dual carriageway narrowed to leave a median (corridor.ts); 0 = the
 * class width.
 */
export function styleFor(f: RoadFeature, width = 0): RoadStyle | null {
  const base = classStyle(f);
  if (!base || !(width > 0) || Math.abs(width - 2 * base.hw) < 0.01 || base.kind !== 'road') return base;
  return widened(base, f, width);
}

/** a road style widened to `width` m: lanes, kerb returns and corner rounding follow the width */
function widened(base: RoadStyle, f: RoadFeature, width: number): RoadStyle {
  const key = `${base.key}:w${Math.round(width * 10)}`;
  const have = cache.get(key);
  if (have) return have;
  const ow = f.oneway !== 0;
  let mark = base.mark;
  if (base.mark !== 0 || (f.cls !== 'minor' && f.surface !== 'unpaved')) {
    if (ow) {
      const n = Math.max(1, Math.min(3, Math.round(width / 3.3)));
      mark = MARK_EDGES | (n >= 2 ? MARK_LANES * n : 0);
    } else mark = MARK_EDGES | (width >= 13 ? MARK_CENTRE_SOLID : MARK_CENTRE_DASH);
  }
  const hw = width / 2;
  const extra = hw - base.hw;
  return mk(key, {
    ...base,
    hw,
    mark,
    fillet: Math.min(12, base.fillet + 0.3 * extra),
    cornerR: Math.max(base.cornerR, 1.5 * hw),
  });
}

function classStyle(f: RoadFeature): RoadStyle | null {
  const cls = f.cls;
  const sub = f.subclass;
  const ow = f.oneway !== 0;
  const unpaved = f.surface === 'unpaved';
  switch (cls) {
    case 'motorway':
    case 'trunk':
    case 'primary':
    case 'secondary':
    case 'tertiary': {
      if (f.ramp) {
        return mk(`${cls}:ramp:${ow}`, {
          kind: 'road', hw: ow ? 2.6 : 3.6, prio: 5, drivable: true, surface: Surface.Asphalt, color: ASPHALT,
          mark: ow ? MARK_EDGES : MARK_EDGES | MARK_CENTRE_DASH, fillet: 6, cornerR: 25, spacing: 4,
        });
      }
      const W: Record<string, [number, number]> = {
        motorway: [10.5, 10.5],
        trunk: [9, 7.5],
        primary: [7.5, 6],
        secondary: [7, 5.5],
        tertiary: [6.5, 4.6],
      };
      const w = W[cls][ow ? 1 : 0];
      let mark = 0;
      if (cls === 'motorway') mark = MARK_EDGES | MARK_LANES * 3;
      else if (ow) mark = cls === 'trunk' ? MARK_EDGES | MARK_LANES * 2 : cls === 'tertiary' ? 0 : MARK_EDGES;
      else mark = MARK_CENTRE_DASH | (cls === 'tertiary' ? 0 : MARK_EDGES);
      return mk(`${cls}:${ow}:${unpaved}`, {
        kind: 'road', hw: w / 2, prio: cls === 'tertiary' || cls === 'secondary' ? 4 : 5, drivable: true,
        surface: unpaved ? Surface.Gravel : Surface.Asphalt, color: unpaved ? GRAVEL : ASPHALT, mark: unpaved ? 0 : mark,
        fillet: cls === 'motorway' || cls === 'trunk' ? 8 : 6, cornerR: cls === 'motorway' ? 60 : cls === 'tertiary' ? 14 : 20,
        spacing: 4,
      });
    }
    case 'minor':
    case 'busway':
    case 'raceway': {
      const living = sub === 'living_street';
      const w = cls === 'raceway' ? 10 : cls === 'busway' ? (ow ? 3.6 : 6.5) : living ? 5 : ow ? 4 : 5.5;
      return mk(`${cls}:${sub}:${ow}:${unpaved}`, {
        kind: 'road', hw: w / 2, prio: cls === 'raceway' ? 5 : 3, drivable: true,
        surface: unpaved ? Surface.Gravel : Surface.Asphalt, color: unpaved ? GRAVEL : ASPHALT_MINOR,
        mark: cls === 'raceway' ? MARK_EDGES : 0, fillet: 4.5, cornerR: 9, spacing: 4,
      });
    }
    case 'service': {
      const w = sub === 'parking_aisle' ? 5 : sub === 'driveway' ? 3 : ow ? 3.4 : 3.6;
      return mk(`service:${sub}:${unpaved}:${ow}`, {
        kind: 'road', hw: w / 2, prio: 2, drivable: true, surface: unpaved ? Surface.Gravel : Surface.Asphalt,
        color: unpaved ? GRAVEL : ASPHALT_MINOR, mark: 0, fillet: 3, cornerR: 6, spacing: 4,
      });
    }
    case 'track': {
      const paved = f.surface === 'paved';
      return mk(`track:${paved}`, {
        kind: 'road', hw: 1.4, prio: 1, drivable: true, surface: paved ? Surface.Asphalt : Surface.Gravel,
        color: paved ? ASPHALT_MINOR : GRAVEL, mark: 0, fillet: 2.5, cornerR: 6, spacing: 4,
      });
    }
    case 'path': {
      if (sub === 'steps' || sub === 'corridor' || sub === 'elevator' || sub === 'via_ferrata') return null;
      if (f.brunnel === 'tunnel' && sub !== 'pedestrian' && sub !== 'footway' && sub !== 'cycleway' && sub !== 'path')
        return null;
      let w = 1.6;
      let paved = f.surface === 'paved';
      let color = PATH_UNPAVED;
      if (sub === 'pedestrian') { w = 4.5; paved = f.surface !== 'unpaved'; }
      else if (sub === 'footway') { w = 1.8; paved = f.surface !== 'unpaved'; }
      else if (sub === 'cycleway') { w = 2.2; paved = f.surface !== 'unpaved'; }
      else if (sub === 'platform') { w = 3; paved = true; }
      else if (sub === 'bridleway') w = 1.6;
      if (paved) color = sub === 'pedestrian' || sub === 'platform' ? PEDESTRIAN : PATH_PAVED;
      return mk(`path:${sub}:${paved}`, {
        kind: 'path', hw: w / 2, prio: 1, drivable: false, surface: paved ? Surface.Asphalt : Surface.Gravel,
        color, mark: 0, fillet: sub === 'pedestrian' ? 2.5 : 1.2, cornerR: 3, spacing: 5,
      });
    }
    case 'rail':
    case 'transit': {
      if (f.brunnel === 'tunnel') return null; // rail / subway tunnels are not modelled
      if (sub === 'subway' || sub === 'funicular' || sub === 'monorail' || sub === 'abandoned' || sub === 'disused') return null;
      return mk(`rail:${sub === 'tram' ? 'tram' : 'rail'}`, {
        kind: 'rail', hw: 1.6, prio: 1, drivable: false, surface: Surface.Gravel, color: BALLAST, mark: MARK_SLEEPERS,
        fillet: 0, cornerR: 80, spacing: 5,
      });
    }
    case 'pier':
      return mk('pier', {
        kind: 'pier', hw: 1.5, prio: 1, drivable: false, surface: Surface.Asphalt, color: WOOD, mark: 0, fillet: 0,
        cornerR: 2, spacing: 4,
      });
    default:
      return null; // ferry, other, construction
  }
}

export const SKIRT_COLOR = 0x7a7452;
export const CONCRETE_COLOR = 0x9d9a93;
export const RAIL_COLOR = 0x6a6660;
export const RAILING_COLOR = 0x7b7f84;

/** Structural thickness of a bridge deck below the driving surface. */
export function deckThickness(s: RoadStyle): number {
  if (s.kind === 'rail') return 1.3;
  if (s.kind === 'road') return Math.min(1.4, Math.max(0.8, 0.55 + s.hw * 0.12));
  return 0.45;
}
