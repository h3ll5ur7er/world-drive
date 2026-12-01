/**
 * Location picker: worldwide search (Nominatim), coordinates / map-URL input,
 * preset chips, "use my location", and a draggable preview map whose centre is
 * the exact start point. Used by the start screen and the in-game
 * "Change location" panel.
 */
import { PRESETS, SOURCES } from '../core/config';
import { fmtCoord, h, svg, ICONS } from './dom';
import { interpretInput } from './coords';
import { MapView } from './mapView';
import type { Place } from './index';

interface NominatimHit {
  display_name: string;
  name?: string;
  lat: string;
  lon: string;
  place_rank?: number;
  type?: string;
  addresstype?: string;
  category?: string;
}

interface Result {
  title: string;
  sub: string;
  lat: number;
  lon: number;
  zoom: number;
  name: string;
}

let lastGeocode = 0;

function zoomForRank(rank: number | undefined): number {
  const r = rank ?? 16;
  if (r >= 26) return 17;
  if (r >= 19) return 15;
  if (r >= 16) return 14;
  if (r >= 12) return 11;
  if (r >= 8) return 8;
  return 5;
}

/** "Thun, Bern, Switzerland" → name + "Switzerland" */
function placeName(title: string, sub: string): string {
  const parts = sub.split(',').map((s) => s.trim()).filter(Boolean);
  const country = parts[parts.length - 1];
  return country && country !== title ? `${title}, ${country}` : title;
}

export interface PickerOptions {
  initial: Place;
  /** primary action when Enter is pressed outside the search box / on a confirmed selection */
  onSubmit?: () => void;
  idPrefix: string;
  /** caption under the preview map */
  hint?: string;
  /** accessible label of the preview map */
  mapLabel?: string;
}

export class LocationPicker {
  readonly el: HTMLDivElement;
  private map: MapView;
  private input: HTMLInputElement;
  private results: HTMLUListElement;
  private status: HTMLDivElement;
  private coordsEl: HTMLSpanElement;
  private nameEl: HTMLSpanElement;
  private searchBtn: HTMLButtonElement;
  private items: Result[] = [];
  private active = -1;
  private anchor: Place;
  private current: Place;
  private abort: AbortController | null = null;
  private timer = 0;
  private opt: PickerOptions;
  private lastSetText = '';
  private visitedHead: HTMLElement;
  private visitedChips: HTMLElement;
  private visitedKey = '';

  constructor(opt: PickerOptions) {
    this.opt = opt;
    this.anchor = { ...opt.initial };
    this.current = { ...opt.initial };
    const id = opt.idPrefix;

    this.input = h('input', {
      class: 'wd-search-input',
      type: 'search',
      id: `${id}-q`,
      placeholder: 'City, address, place — or paste coordinates / a map link',
      autocomplete: 'off',
      spellcheck: 'false',
      enterkeyhint: 'search',
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': 'false',
      'aria-controls': `${id}-results`,
      'aria-describedby': `${id}-status`,
    });
    this.searchBtn = h('button', { class: 'wd-btn wd-btn-search', type: 'submit' }, svg(ICONS.search), h('span', { text: 'Search' }));
    const form = h(
      'form',
      { class: 'wd-search', role: 'search' },
      h('label', { class: 'wd-sr', for: `${id}-q`, text: 'Search for a place or enter coordinates' }),
      h('span', { class: 'wd-search-ico' }, svg(ICONS.search)),
      this.input,
      this.searchBtn,
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const v = this.input.value.trim();
      if (this.active >= 0 && this.items[this.active] && !this.results.hidden) this.choose(this.active);
      else if (!v || v === this.lastSetText) this.opt.onSubmit?.();
      else this.run();
    });
    this.input.addEventListener('keydown', this.onInputKey);
    this.input.addEventListener('input', () => {
      if (!this.input.value.trim()) this.clearResults();
    });

    this.results = h('ul', { class: 'wd-results', id: `${id}-results`, role: 'listbox', 'aria-label': 'Search results', hidden: true });
    this.status = h('div', { class: 'wd-status', id: `${id}-status`, role: 'status', 'aria-live': 'polite' });

    this.map = new MapView({
      centerPin: true,
      minZoom: 3,
      maxZoom: 18,
      label: opt.mapLabel ?? 'Start point preview. Drag the map to fine-tune the exact start point; plus and minus zoom.',
      onMove: (lat, lon) => this.onMapMove(lat, lon),
    });
    this.map.setView(opt.initial.lat, opt.initial.lon, 15);

    const locate = h('button', { class: 'wd-btn wd-btn-ghost wd-btn-sm', type: 'button' }, svg(ICONS.locate), h('span', { text: 'Use my location' }));
    locate.addEventListener('click', () => this.locate());

    this.nameEl = h('span', { class: 'wd-sel-name' });
    this.coordsEl = h('span', { class: 'wd-sel-coords' });
    const copyBtn = h('button', { class: 'wd-btn wd-btn-ghost wd-btn-xs', type: 'button', title: 'Put these coordinates in the box to edit them', text: 'Edit' });
    copyBtn.addEventListener('click', () => {
      this.input.value = `${this.current.lat.toFixed(6)}, ${this.current.lon.toFixed(6)}`;
      this.input.focus();
      this.input.select();
    });

    const chips = h('div', { class: 'wd-chips', role: 'list', 'aria-label': 'Popular places' });
    for (const p of PRESETS) {
      const [title, ...rest] = p.name.split(', ');
      const b = h(
        'button',
        { class: 'wd-chip', type: 'button', role: 'listitem', title: p.name },
        h('span', { class: 'wd-chip-t', text: title }),
        rest.length ? h('span', { class: 'wd-chip-s', text: rest.join(', ') }) : null,
      );
      b.addEventListener('click', () => this.setPlace({ lat: p.lat, lon: p.lon, name: p.name }, 15));
      chips.append(b);
    }

    this.visitedHead = h('div', { class: 'wd-chips-head', text: 'Your cities', hidden: true });
    this.visitedChips = h('div', { class: 'wd-chips wd-chips-visited', role: 'list', 'aria-label': 'Cities you have worked in', hidden: true });
    this.el = h(
      'div',
      { class: 'wd-picker' },
      h('div', { class: 'wd-search-wrap' }, form, this.results),
      this.status,
      h(
        'div',
        { class: 'wd-preview' },
        this.map.el,
        h('div', { class: 'wd-preview-hint', text: opt.hint ?? 'Drag to fine-tune · the car starts on the nearest road' }),
      ),
      h(
        'div',
        { class: 'wd-sel' },
        h('div', { class: 'wd-sel-text' }, this.nameEl, h('span', { class: 'wd-sel-row' }, this.coordsEl, copyBtn)),
        locate,
      ),
      this.visitedHead,
      this.visitedChips,
      h('div', { class: 'wd-chips-head', text: 'Popular places' }),
      chips,
    );
    this.renderSel();
  }

  get place(): Place {
    return { ...this.current };
  }

  setPlace(p: Place, zoom?: number): void {
    this.anchor = { ...p };
    this.current = { ...p };
    this.map.setView(p.lat, p.lon, zoom);
    this.renderSel();
  }

  /** Quick chips for cities the driver has worked in (empty = hidden). */
  setVisited(list: { name: string; lat: number; lon: number; trips: number }[]): void {
    const key = list.map((v) => `${v.name}|${v.trips}`).join(';');
    if (key === this.visitedKey) return;
    this.visitedKey = key;
    this.visitedChips.replaceChildren();
    const sorted = [...list].sort((a, b) => b.trips - a.trips).slice(0, 12);
    for (const v of sorted) {
      const [title, ...rest] = v.name.split(', ');
      const b = h(
        'button',
        { class: 'wd-chip wd-chip-visited', type: 'button', role: 'listitem', title: v.name },
        h('span', { class: 'wd-chip-t', text: title }),
        h('span', { class: 'wd-chip-s', text: `${v.trips} trip${v.trips === 1 ? '' : 's'}${rest.length ? ' · ' + rest.join(', ') : ''}` }),
      );
      b.addEventListener('click', () => this.setPlace({ lat: v.lat, lon: v.lon, name: v.name }, 15));
      this.visitedChips.append(b);
    }
    this.visitedHead.hidden = this.visitedChips.hidden = sorted.length === 0;
  }

  focusSearch(): void {
    this.input.focus();
  }

  /** the preview map needs a redraw after becoming visible */
  refresh(): void {
    this.map.requestDraw();
  }

  dispose(): void {
    this.abort?.abort();
    clearTimeout(this.timer);
    this.map.dispose();
    this.el.remove();
  }

  // ───────── internals ─────────

  private onMapMove(lat: number, lon: number): void {
    const d = distM(lat, lon, this.anchor.lat, this.anchor.lon);
    this.current = { lat, lon, name: d < 3000 ? this.anchor.name : `Pin ${lat.toFixed(4)}, ${lon.toFixed(4)}` };
    this.renderSel();
  }

  private renderSel(): void {
    this.nameEl.textContent = this.current.name;
    this.coordsEl.textContent = fmtCoord(this.current.lat, this.current.lon);
  }

  private setStatus(text: string, kind: '' | 'error' | 'busy' = ''): void {
    this.status.textContent = text;
    this.status.className = 'wd-status' + (kind ? ' is-' + kind : '');
  }

  private onInputKey = (e: KeyboardEvent): void => {
    if (!this.items.length || this.results.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = this.items.length;
      this.active = e.key === 'ArrowDown' ? (this.active + 1) % n : (this.active - 1 + n) % n;
      this.markActive();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.clearResults();
    }
  };

  private markActive(): void {
    const lis = this.results.children;
    for (let i = 0; i < lis.length; i++) {
      const on = i === this.active;
      lis[i].classList.toggle('is-active', on);
      lis[i].setAttribute('aria-selected', String(on));
      if (on) (lis[i] as HTMLElement).scrollIntoView({ block: 'nearest' });
    }
    this.input.setAttribute('aria-activedescendant', this.active >= 0 ? `${this.opt.idPrefix}-r${this.active}` : '');
  }

  private clearResults(): void {
    this.items = [];
    this.active = -1;
    this.results.replaceChildren();
    this.results.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }

  private run(): void {
    const q = this.input.value;
    const r = interpretInput(q);
    if (r.kind === 'error') {
      this.clearResults();
      this.setStatus(r.message, 'error');
      return;
    }
    if (r.kind === 'coords') {
      this.clearResults();
      this.setPlace({ lat: r.lat, lon: r.lon, name: `${r.lat.toFixed(5)}, ${r.lon.toFixed(5)}` }, 16);
      this.lastSetText = q.trim();
      this.setStatus('Coordinates set — drag the map to fine-tune. Enter again to go.');
      return;
    }
    this.search(q.trim());
  }

  private search(q: string): void {
    clearTimeout(this.timer);
    const wait = Math.max(0, lastGeocode + 1100 - performance.now());
    this.setStatus('Searching…', 'busy');
    this.searchBtn.disabled = true;
    this.timer = window.setTimeout(() => void this.doSearch(q), wait);
  }

  private async doSearch(q: string): Promise<void> {
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    lastGeocode = performance.now();
    try {
      const langs = (navigator.languages?.length ? navigator.languages : [navigator.language || 'en']).slice(0, 3).join(',');
      const url = SOURCES.geocoder.url.replace('{q}', encodeURIComponent(q)) + '&accept-language=' + encodeURIComponent(langs || 'en');
      const res = await fetch(url, { signal: ac.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const hits = (await res.json()) as NominatimHit[];
      if (ac.signal.aborted) return;
      this.items = hits
        .map((x) => {
          const lat = parseFloat(x.lat);
          const lon = parseFloat(x.lon);
          const title = x.name || x.display_name.split(',')[0];
          let sub = x.display_name;
          if (sub.startsWith(title)) sub = sub.slice(title.length).replace(/^,\s*/, '');
          return { title, sub, lat, lon, zoom: zoomForRank(x.place_rank), name: placeName(title, sub) };
        })
        .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon));
      this.renderResults();
      this.setStatus(
        this.items.length ? `${this.items.length} result${this.items.length > 1 ? 's' : ''} — pick one (↑ ↓ Enter)` : `Nothing found for “${q}”. Try another spelling, add the country, or paste coordinates.`,
        this.items.length ? '' : 'error',
      );
    } catch (err) {
      if (ac.signal.aborted) return;
      this.clearResults();
      this.setStatus('Search is unavailable right now (offline?). You can still paste coordinates or pick a preset.', 'error');
    } finally {
      if (this.abort === ac) this.searchBtn.disabled = false;
    }
  }

  private renderResults(): void {
    this.results.replaceChildren();
    this.items.forEach((r, i) => {
      const li = h(
        'li',
        { id: `${this.opt.idPrefix}-r${i}`, role: 'option', 'aria-selected': 'false', class: 'wd-result' },
        h('span', { class: 'wd-result-t', text: r.title }),
        h('span', { class: 'wd-result-s', text: r.sub }),
      );
      li.addEventListener('mousedown', (e) => e.preventDefault());
      li.addEventListener('click', () => this.choose(i));
      this.results.append(li);
    });
    this.active = this.items.length ? 0 : -1;
    this.results.hidden = !this.items.length;
    this.input.setAttribute('aria-expanded', String(!!this.items.length));
    this.markActive();
  }

  private choose(i: number): void {
    const r = this.items[i];
    if (!r) return;
    this.setPlace({ lat: r.lat, lon: r.lon, name: r.name }, r.zoom);
    this.clearResults();
    this.input.value = r.title;
    this.lastSetText = r.title;
    this.setStatus(`Selected ${r.name}. Drag the map to fine-tune — Enter again to go.`);
  }

  private locate(): void {
    if (!('geolocation' in navigator)) {
      this.setStatus('Your browser does not provide a location.', 'error');
      return;
    }
    this.setStatus('Asking your browser for your location…', 'busy');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude: lat, longitude: lon } = pos.coords;
        this.setPlace({ lat, lon, name: 'My location' }, 16);
        this.setStatus('Using your location — drag the map to fine-tune.');
      },
      (err) => {
        const msg =
          err.code === err.PERMISSION_DENIED
            ? 'Location permission was denied. Search for your town instead, or allow location access for this site.'
            : err.code === err.TIMEOUT
              ? 'Getting your location took too long. Try again or search instead.'
              : 'Your location is unavailable. Search for a place instead.';
        this.setStatus(msg, 'error');
      },
      { enableHighAccuracy: false, timeout: 12000, maximumAge: 600000 },
    );
  }
}

function distM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const p = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * p) / 2) ** 2 + Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin(((lon2 - lon1) * p) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
