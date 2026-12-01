/**
 * Regional flavour: currency + local taxi tariff + passenger names, from rough lat/lon boxes.
 * Boxes are checked in order (first match wins); anything unmatched uses the generic '$' tariff.
 */

export interface Tariff {
  /** ISO-ish code, e.g. 'CHF' */
  code: string;
  /** what the HUD shows, e.g. 'CHF', '€', '£' */
  sign: string;
  /** local units per US dollar (cash is stored in USD so it survives travelling between currencies) */
  perUsd: number;
  /** flag fall (base fare) */
  flag: number;
  /** per kilometre driven */
  perKm: number;
  /** per minute of waiting / slow traffic (below WAIT_SPEED) */
  perMin: number;
  /** cash rounding step for fares and tips */
  step: number;
}

export type NameSet = 'de' | 'fr' | 'it' | 'es' | 'en' | 'ja' | 'ko' | 'zh' | 'nordic' | 'pt' | 'in';

/** Below this speed (m/s, ≈ 12 km/h) the meter charges by time instead of distance. */
export const WAIT_SPEED = 3.4;

const T = (code: string, sign: string, perUsd: number, flag: number, perKm: number, perMin: number, step: number): Tariff => ({
  code, sign, perUsd, flag, perKm, perMin, step,
});

export const TARIFFS = {
  CHF: T('CHF', 'CHF', 0.88, 6.8, 3.8, 1.2, 0.05),
  EUR: T('EUR', '€', 0.92, 4.0, 2.2, 0.6, 0.1),
  GBP: T('GBP', '£', 0.79, 3.8, 2.0, 0.5, 0.1),
  USD: T('USD', '$', 1, 3.5, 2.0, 0.6, 0.05),
  CAD: T('CAD', 'C$', 1.36, 4.0, 2.0, 0.6, 0.05),
  AUD: T('AUD', 'A$', 1.5, 4.2, 2.3, 0.9, 0.1),
  NZD: T('NZD', 'NZ$', 1.65, 4.0, 3.0, 0.9, 0.1),
  JPY: T('JPY', '¥', 150, 500, 400, 100, 10),
  KRW: T('KRW', '₩', 1350, 4800, 800, 200, 100),
  CNY: T('CNY', 'CN¥', 7.2, 13, 2.7, 0.5, 1),
  SEK: T('SEK', 'kr', 10.5, 55, 15, 8, 1),
  NOK: T('NOK', 'kr', 10.7, 60, 18, 9, 1),
  DKK: T('DKK', 'kr', 6.9, 40, 14, 6, 1),
  INR: T('INR', '₹', 83, 50, 18, 2, 1),
  BRL: T('BRL', 'R$', 5.0, 5.5, 3.0, 0.6, 0.1),
} as const satisfies Record<string, Tariff>;

export interface Region {
  tariff: Tariff;
  names: NameSet;
}

type Box = readonly [latMin: number, latMax: number, lonMin: number, lonMax: number];
const REGIONS: readonly { box: Box; tariff: Tariff; names: NameSet }[] = [
  { box: [45.8, 47.85, 5.95, 10.5], tariff: TARIFFS.CHF, names: 'de' },
  { box: [51.3, 55.4, -10.7, -6.0], tariff: TARIFFS.EUR, names: 'en' }, // Ireland
  { box: [49.8, 61, -8.7, 1.8], tariff: TARIFFS.GBP, names: 'en' },
  { box: [24, 46, 122.9, 146], tariff: TARIFFS.JPY, names: 'ja' },
  { box: [33, 38.7, 124.5, 130], tariff: TARIFFS.KRW, names: 'ko' },
  { box: [18, 54, 73, 135], tariff: TARIFFS.CNY, names: 'zh' },
  { box: [59.7, 70.1, 21.5, 31.6], tariff: TARIFFS.EUR, names: 'nordic' }, // Finland
  { box: [57.9, 71.2, 4.5, 11.0], tariff: TARIFFS.NOK, names: 'nordic' },
  { box: [55.3, 69.1, 11.0, 24.2], tariff: TARIFFS.SEK, names: 'nordic' },
  { box: [54.5, 57.8, 8.0, 12.7], tariff: TARIFFS.DKK, names: 'nordic' },
  { box: [47.3, 55.1, 5.9, 14.5], tariff: TARIFFS.EUR, names: 'de' }, // Germany / Benelux east
  { box: [46.4, 49.0, 9.5, 17.2], tariff: TARIFFS.EUR, names: 'de' }, // Austria
  { box: [36.6, 47.1, 6.6, 18.5], tariff: TARIFFS.EUR, names: 'it' },
  { box: [36.0, 43.8, -9.5, 3.3], tariff: TARIFFS.EUR, names: 'es' },
  { box: [42.0, 51.5, -5.0, 8.2], tariff: TARIFFS.EUR, names: 'fr' },
  { box: [49.4, 53.6, 2.5, 7.3], tariff: TARIFFS.EUR, names: 'de' }, // Benelux
  // Canada before the US box (southern Ontario / Québec poke into it)
  { box: [49.0, 83, -141, -95], tariff: TARIFFS.CAD, names: 'en' },
  { box: [48.3, 83, -95, -83], tariff: TARIFFS.CAD, names: 'en' },
  { box: [43.4, 83, -83, -76.2], tariff: TARIFFS.CAD, names: 'en' },
  { box: [45.0, 83, -76.2, -52], tariff: TARIFFS.CAD, names: 'fr' },
  { box: [24.5, 49.4, -125, -66.9], tariff: TARIFFS.USD, names: 'en' },
  { box: [51, 71.5, -170, -130], tariff: TARIFFS.USD, names: 'en' },
  { box: [18.8, 22.4, -160.5, -154.7], tariff: TARIFFS.USD, names: 'en' },
  { box: [-44, -10, 112, 154], tariff: TARIFFS.AUD, names: 'en' },
  { box: [-47.5, -34, 166, 178.7], tariff: TARIFFS.NZD, names: 'en' },
  { box: [6.5, 35.5, 68, 89], tariff: TARIFFS.INR, names: 'in' },
  { box: [-33.8, 5.3, -74, -34.8], tariff: TARIFFS.BRL, names: 'pt' },
];

const FALLBACK: Region = { tariff: TARIFFS.USD, names: 'en' };

export function regionAt(lat: number, lon: number): Region {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return FALLBACK;
  for (const r of REGIONS) {
    const b = r.box;
    if (lat >= b[0] && lat <= b[1] && lon >= b[2] && lon <= b[3]) return r;
  }
  return FALLBACK;
}

export function tariffByCode(code: string): Tariff {
  return (TARIFFS as Record<string, Tariff>)[code] ?? TARIFFS.USD;
}

/** Round an amount to the tariff's cash step (never below 0). */
export function roundCash(amount: number, t: Tariff): number {
  if (!(amount > 0)) return 0;
  const r = Math.round(amount / t.step) * t.step;
  return t.step >= 1 ? Math.round(r) : Math.round(r * 100) / 100;
}

const FIRST: Record<NameSet, readonly string[]> = {
  de: ['Anna', 'Lukas', 'Mia', 'Jonas', 'Lea', 'Noah', 'Laura', 'Elias', 'Sophie', 'Felix', 'Heidi', 'Urs'],
  fr: ['Camille', 'Louis', 'Chloé', 'Hugo', 'Léa', 'Jules', 'Manon', 'Gabriel', 'Inès', 'Arthur'],
  it: ['Giulia', 'Marco', 'Sofia', 'Luca', 'Chiara', 'Matteo', 'Aurora', 'Lorenzo', 'Elena', 'Davide'],
  es: ['Lucía', 'Hugo', 'Martina', 'Pablo', 'Sofía', 'Javier', 'Carmen', 'Diego', 'Elena', 'Álvaro'],
  en: ['Olivia', 'James', 'Emma', 'Oliver', 'Ava', 'Jack', 'Grace', 'Harry', 'Chloe', 'Leo', 'Maya', 'Sam'],
  ja: ['Yui', 'Haruto', 'Sakura', 'Ren', 'Aoi', 'Sota', 'Hina', 'Yuto', 'Mei', 'Kenji'],
  ko: ['Ji-woo', 'Min-jun', 'Seo-yeon', 'Do-yun', 'Ha-eun', 'Ji-ho', 'Soo-ah', 'Joon'],
  zh: ['Wei', 'Li Na', 'Hao', 'Mei', 'Jun', 'Xin', 'Yang', 'Ling'],
  nordic: ['Astrid', 'Erik', 'Freja', 'Lars', 'Ingrid', 'Oskar', 'Saga', 'Nils', 'Elsa', 'Mikko'],
  pt: ['Ana', 'João', 'Beatriz', 'Pedro', 'Mariana', 'Lucas', 'Gabriela', 'Rafael'],
  in: ['Aarav', 'Priya', 'Vihaan', 'Ananya', 'Arjun', 'Diya', 'Rohan', 'Isha'],
};
const LAST: Record<NameSet, readonly string[]> = {
  de: ['Müller', 'Meier', 'Schmid', 'Keller', 'Weber', 'Huber', 'Frei', 'Brunner', 'Gerber', 'Baumann'],
  fr: ['Martin', 'Bernard', 'Dubois', 'Moreau', 'Laurent', 'Girard', 'Roux', 'Fontaine'],
  it: ['Rossi', 'Russo', 'Ferrari', 'Bianchi', 'Romano', 'Colombo', 'Ricci', 'Greco'],
  es: ['García', 'López', 'Martínez', 'Sánchez', 'Romero', 'Navarro', 'Ruiz', 'Torres'],
  en: ['Smith', 'Jones', 'Taylor', 'Brown', 'Walker', 'Wilson', 'Evans', 'Clarke', 'Hughes', 'Price'],
  ja: ['Sato', 'Suzuki', 'Takahashi', 'Tanaka', 'Watanabe', 'Ito', 'Yamamoto', 'Kobayashi'],
  ko: ['Kim', 'Lee', 'Park', 'Choi', 'Jung', 'Kang'],
  zh: ['Wang', 'Li', 'Zhang', 'Liu', 'Chen', 'Zhao'],
  nordic: ['Andersson', 'Hansen', 'Nielsen', 'Larsen', 'Berg', 'Lindqvist', 'Virtanen'],
  pt: ['Silva', 'Santos', 'Oliveira', 'Souza', 'Costa', 'Pereira'],
  in: ['Sharma', 'Patel', 'Singh', 'Iyer', 'Gupta', 'Reddy'],
};

/** e.g. 'Anna M.' (family name first for Japanese / Korean / Chinese, as is customary). */
export function regionalName(set: NameSet, rng: () => number): string {
  const f = FIRST[set];
  const l = LAST[set];
  const first = f[Math.floor(rng() * f.length) % f.length];
  const last = l[Math.floor(rng() * l.length) % l.length];
  if (set === 'ja') return `${last}-san`;
  if (set === 'ko' || set === 'zh') return `${last} ${first}`;
  return `${first} ${last[0]}.`;
}
