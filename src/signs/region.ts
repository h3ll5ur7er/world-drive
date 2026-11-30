/**
 * Regional conventions for signs and signals, from a coarse lon/lat table:
 * sign style (Vienna convention vs. MUTCD), speed units, whether the European
 * red+amber phase is used, zebra colour, and the national default limits used
 * when OSM has no maxspeed (or to resolve implicit values like "CH:urban").
 */

export type SignStyle = 'eu' | 'us';

export interface Region {
  /** short code for diagnostics: CH, DE, AT, FR, IT, GB, IE, US, CA, AM (rest of the Americas), EU (rest of the world) */
  code: string;
  style: SignStyle;
  /** speed signs in mph (internally everything is m/s) */
  mph: boolean;
  /** red+amber before green (Europe); not used in the Americas */
  redAmber: boolean;
  /** zebra stripes are yellow (Switzerland) */
  yellowZebra: boolean;
  /** default limits in the sign unit: built-up area, open road, motorway, expressway/trunk */
  urban: number;
  rural: number;
  motorway: number;
  trunk: number;
  /** residential streets / living streets in the sign unit */
  residential: number;
  living: number;
}

type Box = readonly [number, number, number, number]; // west, south, east, north
const inBox = (b: Box, lat: number, lon: number) => lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];

const CH: Box = [5.95, 45.82, 10.49, 47.81];
const AT: Box = [9.53, 46.37, 17.16, 49.02];
const DE: Box = [5.87, 47.27, 15.04, 55.06];
const FR: Box = [-4.8, 42.33, 8.23, 51.09];
const IT: Box = [6.6, 36.6, 18.52, 47.09];
const GB: Box = [-6.5, 49.9, 1.8, 60.9];
const NI: Box = [-8.2, 54.0, -5.4, 55.3];
const IE: Box = [-10.7, 51.4, -6.0, 55.4];
const US: Box = [-125, 24.4, -66.9, 49.0];
const AK: Box = [-170, 51, -141, 71.5];
const CA: Box = [-141, 41.7, -52.6, 70];
/** the populous parts of Canada south of the 49th parallel (Québec, Ontario) */
const CA_S: Box[] = [[-74.5, 45.0, -71.5, 49], [-80.5, 43.4, -74.5, 49], [-82.9, 42.2, -80.5, 46], [-71.5, 47.4, -52.6, 49]];

function make(code: string, style: SignStyle, mph: boolean, o: Partial<Region> = {}): Region {
  return {
    code,
    style,
    mph,
    redAmber: style === 'eu',
    yellowZebra: false,
    urban: mph ? 30 : 50,
    rural: mph ? 60 : 90,
    motorway: mph ? 70 : 130,
    trunk: mph ? 60 : 100,
    residential: mph ? 25 : 30,
    living: mph ? 10 : 20,
    ...o,
  };
}

export function regionAt(lat: number, lon: number): Region {
  // order matters (boxes overlap): small countries first
  if (inBox(CH, lat, lon)) return make('CH', 'eu', false, { yellowZebra: true, rural: 80, motorway: 120, trunk: 100 });
  if (inBox(AT, lat, lon) && lon > 9.6) return make('AT', 'eu', false, { rural: 100, motorway: 130 });
  if (inBox(NI, lat, lon) || inBox(GB, lat, lon)) return make('GB', 'eu', true, { urban: 30, rural: 60, motorway: 70, trunk: 70, residential: 20 });
  if (inBox(IE, lat, lon)) return make('IE', 'eu', false, { rural: 80, motorway: 120 });
  if (inBox(DE, lat, lon)) return make('DE', 'eu', false, { rural: 100, motorway: 130 });
  if (inBox(IT, lat, lon) && lat < 46.5) return make('IT', 'eu', false, { rural: 90, motorway: 130, trunk: 110 });
  if (inBox(FR, lat, lon)) return make('FR', 'eu', false, { rural: 80, motorway: 130, trunk: 110 });
  if (CA_S.some((b) => inBox(b, lat, lon))) return make('CA', 'us', false, { urban: 50, rural: 80, motorway: 100, trunk: 90, residential: 40, living: 20 });
  if (inBox(US, lat, lon) || inBox(AK, lat, lon) || (lon < -154 && lon > -161 && lat > 18 && lat < 23))
    return make('US', 'us', true, { urban: 35, rural: 55, motorway: 65, trunk: 55, residential: 25, living: 15 });
  if (inBox(CA, lat, lon)) return make('CA', 'us', false, { urban: 50, rural: 80, motorway: 100, trunk: 90, residential: 40, living: 20 });
  if (lon < -30) return make('AM', 'us', false, { urban: 40, rural: 80, motorway: 100, trunk: 90, residential: 30, living: 20 });
  return make('EU', 'eu', false);
}

export const KMH = 1 / 3.6;
export const MPH = 0.44704;

/** Sign unit → m/s. */
export function unitToMs(r: Region, v: number): number {
  return v * (r.mph ? MPH : KMH);
}

/** m/s → the number printed on a sign in this region (rounded plausibly: 5s below 40 / mph, 10s above). */
export function signNumber(r: Region, ms: number): number {
  const v = ms / (r.mph ? MPH : KMH);
  if (r.mph) return Math.max(5, Math.round(v / 5) * 5);
  if (v < 35) return Math.max(5, Math.round(v / 5) * 5);
  return Math.round(v / 10) * 10;
}

/** Country defaults for implicit maxspeed values ("CH:urban", "DE:rural", …), km/h. */
const IMPLICIT: Record<string, { urban: number; rural: number; motorway: number; trunk?: number }> = {
  CH: { urban: 50, rural: 80, motorway: 120, trunk: 100 },
  DE: { urban: 50, rural: 100, motorway: 130 },
  AT: { urban: 50, rural: 100, motorway: 130 },
  FR: { urban: 50, rural: 80, motorway: 130, trunk: 110 },
  IT: { urban: 50, rural: 90, motorway: 130, trunk: 110 },
  NL: { urban: 50, rural: 80, motorway: 100 },
  BE: { urban: 50, rural: 70, motorway: 120 },
  ES: { urban: 50, rural: 90, motorway: 120 },
  GB: { urban: 48.3, rural: 96.6, motorway: 112.7, trunk: 112.7 },
  US: { urban: 40.2, rural: 88.5, motorway: 104.6 },
};

/**
 * Parse an OSM maxspeed value to m/s. 0 = unknown / no limit ("none", "signals", "variable").
 * Handles "50", "30 mph", "50;30" (lowest), "CH:urban", "DE:zone30", "DE:zone:30", "walk".
 */
export function parseMaxspeed(raw: string | undefined): number {
  if (!raw) return 0;
  let best = 0;
  for (const part0 of raw.split(';')) {
    const part = part0.trim();
    let v = 0;
    let m = /^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph|knots)?$/i.exec(part);
    if (m) {
      const n = Number(m[1]);
      const u = (m[2] ?? '').toLowerCase();
      v = u === 'mph' ? n * MPH : u === 'knots' ? n * 0.514444 : n * KMH;
    } else if ((m = /zone:?(\d+)/i.exec(part))) {
      v = Number(m[1]) * KMH;
    } else if ((m = /^([A-Z]{2}):(\w+)$/i.exec(part))) {
      const c = IMPLICIT[m[1].toUpperCase()];
      const t = m[2].toLowerCase();
      if (t === 'living_street' || t === 'walk' || t === 'pedestrian') v = 7 * KMH;
      else if (c) {
        const k = t === 'urban' ? c.urban : t === 'rural' ? c.rural : t === 'motorway' ? c.motorway : t === 'trunk' ? c.trunk ?? c.rural : 0;
        v = k * KMH;
      }
    } else if (/^walk$/i.test(part)) v = 7 * KMH;
    if (v > 0 && (best === 0 || v < best)) best = v;
  }
  return best;
}
