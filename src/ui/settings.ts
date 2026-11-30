import { DEFAULT_SETTINGS, type Settings } from '../core/types';

const KEY = 'world-drive.settings';

const ENUMS: { [K in keyof Settings]?: readonly string[] } = {
  transmission: ['manual', 'manual-autoclutch', 'automatic'],
  units: ['kmh', 'mph'],
  imagery: ['auto', 'swissimage', 'esri', 's2cloudless'],
  quality: ['low', 'medium', 'high'],
  traffic: ['off', 'light', 'normal', 'busy'],
  pedestrians: ['off', 'light', 'normal', 'busy'],
};

/** Merge an untrusted object over DEFAULT_SETTINGS, dropping invalid fields. */
export function validateSettings(raw: unknown): Settings {
  const out: Settings = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  const o = out as unknown as Record<string, unknown>;
  for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const v = r[k];
    const def = DEFAULT_SETTINGS[k];
    const allowed = ENUMS[k];
    if (allowed) {
      if (typeof v === 'string' && allowed.includes(v)) o[k] = v;
    } else if (typeof def === 'boolean') {
      if (typeof v === 'boolean') o[k] = v;
    } else if (typeof def === 'number') {
      if (typeof v === 'number' && Number.isFinite(v)) {
        o[k] = k === 'masterVolume' ? clamp(v, 0, 1) : k === 'timeOfDay' ? clamp(v, 0, 24) : v;
      }
    }
  }
  return out;
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

export function loadSettings(): Settings {
  try {
    const s = localStorage.getItem(KEY);
    return validateSettings(s ? JSON.parse(s) : null);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(validateSettings(s)));
  } catch {
    /* private mode / quota: ignore */
  }
}
