/**
 * Parse user-typed / pasted coordinates:
 *   "46.7548, 7.6296" · "46.7548 7.6296" · "46.7548N 7.6296E" · "N 46.7548 E 7.6296"
 *   46°45'17"N 7°37'47"E · 46°45.28'N 7°37.78'E · "46 45 17 N 7 37 47 E" · "46,7548 7,6296"
 *   Google Maps URLs (@lat,lon,z · !3dLAT!4dLON · q= / ll= / query= / center= / destination=)
 *   OpenStreetMap URLs (#map=z/lat/lon · mlat= & mlon=) · geo:lat,lon · Apple Maps ll= / q=
 */

export interface LatLon {
  lat: number;
  lon: number;
}

export type ParseResult =
  | { kind: 'coords'; lat: number; lon: number }
  | { kind: 'error'; message: string }
  | { kind: 'text' };

const NUM = '(-?\\d{1,3}(?:\\.\\d+)?)';

function valid(lat: number, lon: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

function fromUrl(s: string): LatLon | null | 'nocoords' {
  const tries: RegExp[] = [
    // Google: precise place coordinates come after !3d / !4d, prefer them over the viewport @
    new RegExp(`!3d${NUM}!4d${NUM}`),
    new RegExp(`@${NUM},${NUM}(?:,|$|/|\\?)`),
    // OSM
    new RegExp(`[?&#]mlat=${NUM}&mlon=${NUM}`),
    new RegExp(`#map=\\d+(?:\\.\\d+)?/${NUM}/${NUM}`),
    // geo: URI
    new RegExp(`^geo:${NUM},${NUM}`, 'i'),
    // generic query params (Google q= / ll= / query= / destination= / center=, Apple ll= / q= / sll=)
    new RegExp(`[?&](?:q|ll|sll|query|destination|daddr|center|cp)=(?:loc:)?${NUM}(?:,|%2C|~|\\+|%20)+${NUM}`, 'i'),
  ];
  for (const re of tries) {
    const m = s.match(re);
    if (m) {
      const lat = parseFloat(m[1]);
      const lon = parseFloat(m[2]);
      if (valid(lat, lon)) return { lat, lon };
    }
  }
  // OSM ?lat=..&lon=.. (any order)
  const la = s.match(/[?&](?:m?lat)=(-?\d+(?:\.\d+)?)/i);
  const lo = s.match(/[?&](?:m?lon|lng)=(-?\d+(?:\.\d+)?)/i);
  if (la && lo && valid(+la[1], +lo[1])) return { lat: +la[1], lon: +lo[1] };
  return 'nocoords';
}

interface Part {
  value: number;
  hemi: '' | 'N' | 'S' | 'E' | 'W';
}

function parsePart(p: string): Part | null {
  let s = p.trim().toUpperCase();
  if (!s) return null;
  let hemi: Part['hemi'] = '';
  const lead = s.match(/^([NSEW])\s*/);
  if (lead) {
    hemi = lead[1] as Part['hemi'];
    s = s.slice(lead[0].length);
  }
  const trail = s.match(/\s*([NSEW])$/);
  if (trail) {
    if (hemi) return null;
    hemi = trail[1] as Part['hemi'];
    s = s.slice(0, s.length - trail[0].length);
  }
  // remaining: numbers with optional ° ' " separators
  if (!/^[-+]?[\d.\s°'"]+$/.test(s)) return null;
  const nums = s.match(/[-+]?\d+(?:\.\d+)?/g);
  if (!nums || nums.length > 3) return null;
  const d = parseFloat(nums[0]);
  const m = nums[1] !== undefined ? parseFloat(nums[1]) : 0;
  const sec = nums[2] !== undefined ? parseFloat(nums[2]) : 0;
  if (nums.length > 1 && (nums[0].includes('.') || m >= 60 || sec >= 60 || m < 0 || sec < 0)) return null;
  if (nums.length > 2 && nums[1].includes('.')) return null;
  const neg = d < 0 || /^-/.test(nums[0]);
  let v = Math.abs(d) + m / 60 + sec / 3600;
  if (neg) v = -v;
  if (hemi === 'S' || hemi === 'W') {
    if (neg) return null;
    v = -v;
  }
  return { value: v, hemi };
}

function splitPair(s: string): [string, string] | null {
  // decimal commas: "46,7548 7,6296"
  const dc = s.match(/^\s*(-?\d+),(\d+)\s+(-?\d+),(\d+)\s*$/);
  if (dc) return [`${dc[1]}.${dc[2]}`, `${dc[3]}.${dc[4]}`];
  const bySep = s.split(/\s*[,;/|]\s*/).filter((x) => x.length);
  if (bySep.length === 2) return [bySep[0], bySep[1]];
  // leading hemisphere letters: N 46.75 E 7.63
  const lm = s.match(/^\s*([NS][^EW]+)([EW].+)$/i);
  if (lm) return [lm[1], lm[2]];
  const lm2 = s.match(/^\s*([EW][^NS]+)([NS].+)$/i);
  if (lm2) return [lm2[1], lm2[2]];
  // split after a trailing hemisphere letter: 46°45'17"N 7°37'47"E · 7.63E 46.75N
  const hm = s.match(/^(.*?\d\s*[°'"]?\s*[NSEW])\s*([-+]?\d.*)$/i);
  if (hm) return [hm[1], hm[2]];
  // plain numbers separated by spaces: 2, 4 or 6 numbers
  const toks = s.trim().split(/\s+/);
  if (toks.every((t) => /^[-+]?\d+(?:\.\d+)?[°'"]*$/.test(t))) {
    if (toks.length === 2 || toks.length === 4 || toks.length === 6) {
      const half = toks.length / 2;
      return [toks.slice(0, half).join(' '), toks.slice(half).join(' ')];
    }
  }
  return null;
}

export function parseCoords(input: string): LatLon | null {
  let s = input
    .trim()
    .replace(/[′’‘`´]/g, "'")
    .replace(/[″“”]|''/g, '"')
    .replace(/º/g, '°')
    .replace(/\s+/g, ' ');
  if (!s) return null;
  s = s.replace(/^\(|\)$/g, '');
  const pair = splitPair(s);
  if (!pair) return null;
  const a = parsePart(pair[0]);
  const b = parsePart(pair[1]);
  if (!a || !b) return null;
  let lat = a.value;
  let lon = b.value;
  const aLat = a.hemi === 'N' || a.hemi === 'S';
  const aLon = a.hemi === 'E' || a.hemi === 'W';
  const bLat = b.hemi === 'N' || b.hemi === 'S';
  const bLon = b.hemi === 'E' || b.hemi === 'W';
  if ((aLat && bLat) || (aLon && bLon)) return null;
  if (aLon || bLat) {
    lat = b.value;
    lon = a.value;
  }
  return valid(lat, lon) ? { lat, lon } : null;
}

/** Classify what the user typed in the location box. */
export function interpretInput(input: string): ParseResult {
  const s = input.trim();
  if (!s) return { kind: 'error', message: 'Type a place name, an address or coordinates.' };
  const isUrl = /^(https?:\/\/|www\.|geo:)/i.test(s) || /\b(google\.[a-z.]+\/maps|openstreetmap\.org|maps\.apple|goo\.gl|maps\.app)/i.test(s);
  if (isUrl) {
    let dec = s;
    try {
      dec = decodeURIComponent(s);
    } catch {
      /* keep raw */
    }
    const r = fromUrl(dec);
    if (r && r !== 'nocoords') return { kind: 'coords', ...r };
    if (/goo\.gl|maps\.app/i.test(s))
      return { kind: 'error', message: 'Short share links hide the coordinates — open the link in your browser and paste the full URL from the address bar.' };
    return { kind: 'error', message: 'No coordinates found in this link. Paste a map URL that shows a position, or type "lat, lon".' };
  }
  const c = parseCoords(s);
  if (c) return { kind: 'coords', ...c };
  // looks like coordinates (digits, separators, hemisphere letters only) but didn't parse
  if (/^[\s\d.,;°'"′″+\-NSEWnsew]+$/.test(s) && /\d/.test(s) && (s.match(/\d+/g)?.length ?? 0) >= 2) {
    return {
      kind: 'error',
      message: 'Couldn’t read these coordinates. Use latitude, longitude — e.g. 46.7548, 7.6296 or 46°45\'17"N 7°37\'47"E (latitude −90…90, longitude −180…180).',
    };
  }
  return { kind: 'text' };
}
