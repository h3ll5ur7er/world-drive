/**
 * Human-readable text for navigation: distances in the user's units, durations,
 * ETA and the turn-by-turn instruction phrases built from OSRM steps.
 * Pure functions (no DOM, no three.js) so the UI can import them too.
 */

export type Units = 'kmh' | 'mph';
/** Imperial short-distance unit: feet (US) or yards (UK). */
export type ShortImperial = 'ft' | 'yd';

const M_PER_MI = 1609.344;
const M_PER_FT = 0.3048;
const M_PER_YD = 0.9144;

/** Rounds a distance like a sat-nav does and returns the number + unit separately. */
export function roundDistance(m: number, units: Units, short: ShortImperial = 'ft'): { value: number; unit: 'm' | 'km' | 'ft' | 'yd' | 'mi'; text: string } {
  const d = Math.max(0, m);
  if (units === 'mph') {
    const mi = d / M_PER_MI;
    if (mi >= 0.1) {
      const v = mi >= 10 ? Math.round(mi) : Math.round(mi * 10) / 10;
      return { value: v, unit: 'mi', text: mi >= 10 ? String(v) : v.toFixed(1) };
    }
    const per = short === 'yd' ? M_PER_YD : M_PER_FT;
    const x = d / per;
    const step = short === 'yd' ? (x < 50 ? 5 : 10) : x < 100 ? 10 : 50;
    const v = Math.round(x / step) * step;
    return { value: v, unit: short, text: String(v) };
  }
  if (d >= 999.5) {
    const km = d / 1000;
    const v = km >= 10 ? Math.round(km) : Math.round(km * 10) / 10;
    return { value: v, unit: 'km', text: km >= 10 ? String(v) : v.toFixed(1) };
  }
  const step = d < 100 ? 5 : d < 300 ? 10 : 50;
  const v = Math.round(d / step) * step;
  if (v >= 1000) return { value: 1, unit: 'km', text: '1.0' };
  return { value: v, unit: 'm', text: String(v) };
}

/** "350 m", "1.2 km", "900 ft", "0.3 mi" */
export function formatDistance(m: number, units: Units, short: ShortImperial = 'ft'): string {
  const r = roundDistance(m, units, short);
  return `${r.text} ${r.unit}`;
}

const SPOKEN_UNIT = { m: ['metre', 'metres'], km: ['kilometre', 'kilometres'], ft: ['foot', 'feet'], yd: ['yard', 'yards'], mi: ['mile', 'miles'] } as const;

/** "350 metres", "1.2 kilometres", "a quarter mile" — for speech. */
export function spokenDistance(m: number, units: Units, short: ShortImperial = 'ft'): string {
  const r = roundDistance(m, units, short);
  if (r.unit === 'mi') {
    if (r.value === 0.3 || r.value === 0.2) return 'a quarter mile';
    if (r.value === 0.5) return 'half a mile';
    if (r.value === 1) return '1 mile';
  }
  const names = SPOKEN_UNIT[r.unit];
  return `${r.text} ${r.value === 1 ? names[0] : names[1]}`;
}

/** "45 s", "9 min", "1 h 05 min" */
export function formatDuration(s: number): string {
  const t = Math.max(0, s);
  if (t < 60) return `${Math.max(1, Math.round(t / 10) * 10)} s`;
  const min = Math.round(t / 60);
  if (min < 60) return `${min} min`;
  const hh = Math.floor(min / 60);
  const mm = min % 60;
  return `${hh} h ${String(mm).padStart(2, '0')} min`;
}

/** Clock time `s` seconds from `now` (ms since epoch), "14:32". */
export function formatEta(s: number, now = Date.now()): string {
  const d = new Date(now + Math.max(0, s) * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th';
  return `${n}${s}`;
}

const ORDINAL_WORDS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
export function ordinalWord(n: number): string {
  return ORDINAL_WORDS[n] ?? ordinal(n);
}

const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
export function compassWord(bearingDeg: number): string {
  return COMPASS[Math.round((((bearingDeg % 360) + 360) % 360) / 45) % 8];
}

// ─────────────────────────── instructions ───────────────────────────

/** The subset of an OSRM RouteStep the phrases need. */
export interface StepInfo {
  type: string;
  modifier: string;
  exit: number;
  name: string;
  ref: string;
  destinations: string;
  rotaryName: string;
  bearingAfter: number;
  drivingSide: 'left' | 'right';
}

/** Best label for the road a step leads onto ('' if unnamed). */
export function wayName(s: Pick<StepInfo, 'name' | 'ref'>): string {
  const name = s.name.trim();
  const ref = s.ref.split(';')[0].trim();
  if (name && ref && !name.includes(ref)) return `${name} (${ref})`;
  return name || ref;
}

/** "A6: Bern, Kiesen" → "Bern, Kiesen" (max two destinations). */
export function destinationText(destinations: string): string {
  if (!destinations) return '';
  const i = destinations.indexOf(':');
  const list = (i >= 0 ? destinations.slice(i + 1) : destinations).split(',').map((x) => x.trim()).filter(Boolean);
  return list.slice(0, 2).join(', ');
}

/** What the card shows as the street of the next manoeuvre. */
export function streetLabel(s: StepInfo): string {
  const w = wayName(s);
  if (w) return w;
  const d = destinationText(s.destinations);
  return d ? `towards ${d}` : '';
}

function dirWord(mod: string): string {
  // 'slight left' → 'slightly left', 'sharp right' → 'sharp right'
  if (mod.startsWith('slight ')) return `slightly ${mod.slice(7)}`;
  return mod;
}

function side(mod: string): 'left' | 'right' | '' {
  if (mod.includes('left')) return 'left';
  if (mod.includes('right')) return 'right';
  return '';
}

function onto(s: StepInfo): string {
  const w = wayName(s);
  if (w) return ` onto ${w}`;
  const d = destinationText(s.destinations);
  return d ? ` towards ${d}` : '';
}

function towards(s: StepInfo): string {
  const d = destinationText(s.destinations);
  if (d) return ` towards ${d}`;
  const w = wayName(s);
  return w ? ` onto ${w}` : '';
}

/**
 * Instruction for a step, e.g. "Turn left onto Seestrasse",
 * "At the roundabout, take the 2nd exit onto Burgstrasse", "Keep right towards Bern".
 * `destination` names the target for arrive steps.
 */
export function instructionText(s: StepInfo, destination = ''): string {
  const mod = s.modifier || 'straight';
  const sd = side(mod);
  switch (s.type) {
    case 'depart': {
      const w = wayName(s);
      return `Head ${compassWord(s.bearingAfter)}${w ? ` on ${w}` : ''}`;
    }
    case 'arrive': {
      const where = destination ? `Arrive at ${destination}` : 'Arrive at your destination';
      return sd ? `${where}, on the ${sd}` : where;
    }
    case 'turn':
      if (mod === 'uturn') return `Make a U-turn${onto(s)}`;
      if (mod === 'straight') return `Go straight${onto(s)}`;
      return `Turn ${dirWord(mod)}${onto(s)}`;
    case 'new name':
    case 'notification':
      return `Continue${onto(s)}`;
    case 'continue':
      if (mod === 'uturn') return `Make a U-turn${onto(s)}`;
      if (mod === 'straight') return `Continue straight${wayName(s) ? ` on ${wayName(s)}` : ''}`;
      return `Continue ${dirWord(mod)}${onto(s)}`;
    case 'end of road':
      if (mod === 'uturn') return `At the end of the road, make a U-turn${onto(s)}`;
      return `At the end of the road, turn ${sd || 'right'}${onto(s)}`;
    case 'merge':
      return sd ? `Merge ${sd}${onto(s)}` : `Merge${onto(s)}`;
    case 'on ramp':
      return `Take the ramp${sd && sd !== s.drivingSide ? ` on the ${sd}` : ''}${towards(s)}`;
    case 'off ramp':
      return `Take the exit${sd && sd !== s.drivingSide ? ` on the ${sd}` : ''}${towards(s)}`;
    case 'fork':
      return sd ? `Keep ${sd} at the fork${towards(s)}` : `Keep straight at the fork${towards(s)}`;
    case 'use lane':
      return sd ? `Keep ${sd}${onto(s)}` : `Continue straight${onto(s)}`;
    case 'roundabout':
    case 'rotary':
    case 'roundabout turn': {
      const what = s.type === 'rotary' && s.rotaryName ? s.rotaryName : 'the roundabout';
      if (!s.exit) return `At ${what}, ${mod === 'straight' ? 'go straight' : `turn ${sd || 'right'}`}${onto(s)}`;
      return `At ${what}, take the ${ordinal(s.exit)} exit${onto(s)}`;
    }
    case 'exit roundabout':
    case 'exit rotary':
      return `Exit the roundabout${onto(s)}`;
    default:
      return sd ? `Turn ${dirWord(mod)}${onto(s)}` : `Continue${onto(s)}`;
  }
}

/** Same phrase for speech: ordinals spelled out ("take the second exit"). */
export function spokenInstruction(s: StepInfo, destination = ''): string {
  let t = instructionText(s, destination);
  if (s.exit) t = t.replace(ordinal(s.exit), ordinalWord(s.exit));
  // speech engines stumble over "(6)" and "A6:"-style refs
  return t.replace(/\s*\(([^)]*)\)/g, '');
}

/** Short spoken verb phrase used after "then": "turn left", "take the second exit". */
export function shortSpoken(s: StepInfo): string {
  const mod = s.modifier || 'straight';
  const sd = side(mod);
  switch (s.type) {
    case 'arrive':
      return 'you will arrive at your destination';
    case 'roundabout':
    case 'rotary':
      return s.exit ? `take the ${ordinalWord(s.exit)} exit` : 'enter the roundabout';
    case 'fork':
    case 'use lane':
      return sd ? `keep ${sd}` : 'keep straight';
    case 'off ramp':
      return 'take the exit';
    case 'merge':
      return 'merge';
    default:
      if (mod === 'uturn') return 'make a U-turn';
      if (mod === 'straight') return 'go straight';
      return `turn ${dirWord(mod)}`;
  }
}

/** Steps that are not announced as a manoeuvre of their own (no decision to make). */
export function isSilent(s: Pick<StepInfo, 'type' | 'modifier'>): boolean {
  switch (s.type) {
    case 'depart':
    case 'exit roundabout':
    case 'exit rotary':
    case 'notification':
      return true;
    case 'new name':
      return s.modifier === 'straight' || s.modifier === '' || s.modifier.startsWith('slight');
    case 'continue':
      return s.modifier === 'straight' || s.modifier === '';
    default:
      return false;
  }
}
