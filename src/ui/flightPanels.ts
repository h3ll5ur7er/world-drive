/**
 * Flight planner (modal body) and the full-screen cruise view, both drawn on
 * the airport-dot world map (worldMap.ts).
 */
import { airportsNear, bearingDeg, distanceKm, findAirport, searchAirports, type Airport } from '../flight/airports';
import { h, svg, ICONS } from './dom';
import { WorldMap, drawPlane } from './worldMap';

const FAMOUS = ['LHR', 'JFK', 'HND', 'SYD', 'DXB', 'GIG', 'CPT', 'SIN', 'CDG', 'LAX', 'HKG', 'GRU'];
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

export interface PlannerFrom {
  lat: number;
  lon: number;
  iata: string;
}

function fmtKm(km: number, metric: boolean): string {
  const v = metric ? km : km / 1.852;
  return `${v < 100 ? v.toFixed(0) : Math.round(v).toLocaleString('en-US')} ${metric ? 'km' : 'nm'}`;
}

/** Planner content; `done(iata | null)` ends it. */
export class FlightPlanner {
  readonly el: HTMLElement;
  private from: PlannerFrom;
  private fromAp: Airport | null;
  private metric: boolean;
  private done: (iata: string | null) => void;
  private input: HTMLInputElement;
  private results: HTMLElement;
  private resultsHead: HTMLElement;
  private sel: Airport | null = null;
  private selTxt: HTMLElement;
  private go: HTMLButtonElement;
  private canvas: HTMLCanvasElement;
  private map = new WorldMap();
  private ro: ResizeObserver;
  private timer = 0;

  constructor(from: PlannerFrom, metric: boolean, done: (iata: string | null) => void) {
    this.from = from;
    this.fromAp = from.iata ? findAirport(from.iata) : null;
    this.metric = metric;
    this.done = done;
    this.input = h('input', {
      class: 'wd-search-input',
      type: 'search',
      id: 'wd-fp-q',
      placeholder: 'City, airport or code — e.g. London, Narita, JFK',
      autocomplete: 'off',
      spellcheck: 'false',
      enterkeyhint: 'search',
      'aria-controls': 'wd-fp-results',
    });
    this.input.addEventListener('input', () => {
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.search(), 120);
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const first = this.results.querySelector<HTMLButtonElement>('.wd-fp-item');
        if (this.sel && document.activeElement === this.input && !this.input.value.trim()) this.pick();
        else first?.click();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.results.querySelector<HTMLButtonElement>('.wd-fp-item')?.focus();
      }
    });
    this.results = h('div', { class: 'wd-fp-list', id: 'wd-fp-results', role: 'listbox', 'aria-label': 'Airports' });
    this.results.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = [...this.results.querySelectorAll<HTMLButtonElement>('.wd-fp-item')];
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      if (i < 0) return;
      e.preventDefault();
      if (e.key === 'ArrowUp' && i === 0) this.input.focus();
      else items[Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
    });
    this.resultsHead = h('div', { class: 'wd-chips-head', text: 'Nearby airports' });
    const chips = h('div', { class: 'wd-fp-famous', role: 'list', 'aria-label': 'Famous destinations' });
    for (const code of FAMOUS) {
      const a = findAirport(code);
      if (!a || a.iata === from.iata) continue;
      const b = h('button', { class: 'wd-chip', type: 'button', role: 'listitem', title: a.name }, h('span', { class: 'wd-chip-t', text: a.city || a.iata }), h('span', { class: 'wd-chip-s', text: `${a.iata} · ${fmtKm(distanceKm(from.lat, from.lon, a.lat, a.lon), metric)}` }));
      b.addEventListener('click', () => this.select(a));
      chips.append(b);
    }
    this.canvas = h('canvas', { class: 'wd-fp-map', 'aria-hidden': 'true' });
    this.selTxt = h('div', { class: 'wd-fp-sel', text: 'Choose a destination' });
    this.go = h('button', { class: 'wd-btn wd-btn-primary', type: 'button', disabled: true }, svg(ICONS.play), h('span', { text: 'Fly there' }));
    this.go.addEventListener('click', () => this.pick());
    const cancel = h('button', { class: 'wd-btn wd-btn-ghost', type: 'button', text: 'Cancel' });
    cancel.addEventListener('click', () => this.done(null));
    this.el = h(
      'div',
      { class: 'wd-view wd-fp' },
      h('div', { class: 'wd-fp-from' }, h('span', { class: 'wd-fp-froml', text: 'From' }), h('b', { text: this.fromAp ? `${this.fromAp.iata} · ${this.fromAp.name}` : from.iata || `${from.lat.toFixed(3)}, ${from.lon.toFixed(3)}` })),
      h('div', { class: 'wd-fp-grid' },
        h('div', { class: 'wd-fp-left' },
          h('form', { class: 'wd-search', role: 'search' }, h('label', { class: 'wd-sr', for: 'wd-fp-q', text: 'Search airports' }), h('span', { class: 'wd-search-ico' }, svg(ICONS.search)), this.input),
          this.resultsHead,
          this.results,
          h('div', { class: 'wd-chips-head', text: 'Far away' }),
          chips,
        ),
        h('div', { class: 'wd-fp-right' }, this.canvas, this.selTxt),
      ),
      h('div', { class: 'wd-fp-actions' }, cancel, this.go),
    );
    this.el.querySelector('form')!.addEventListener('submit', (e) => e.preventDefault());
    this.showNearby();
    this.ro = new ResizeObserver(() => this.drawMap());
    this.ro.observe(this.canvas);
  }

  focus(): void {
    this.input.focus();
  }

  dispose(): void {
    this.ro.disconnect();
    clearTimeout(this.timer);
  }

  private item(a: Airport): HTMLButtonElement {
    const km = distanceKm(this.from.lat, this.from.lon, a.lat, a.lon);
    const brg = bearingDeg(this.from.lat, this.from.lon, a.lat, a.lon);
    const b = h(
      'button',
      { class: 'wd-fp-item' + (a.large ? ' is-large' : '') + (this.sel === a ? ' is-sel' : ''), type: 'button', role: 'option', 'aria-selected': String(this.sel === a) },
      h('span', { class: 'wd-fp-code', text: a.iata }),
      h('span', { class: 'wd-fp-txt' }, h('span', { class: 'wd-fp-name', text: a.name }), h('span', { class: 'wd-fp-city', text: `${a.city}${a.city ? ', ' : ''}${a.country}` })),
      h('span', { class: 'wd-fp-dist' }, h('b', { text: fmtKm(km, this.metric) }), h('span', { text: `${COMPASS[Math.round(brg / 45) % 8]} ${Math.round(brg)}°` })),
    );
    b.addEventListener('click', () => this.select(a));
    b.addEventListener('dblclick', () => {
      this.select(a);
      this.pick();
    });
    return b;
  }

  private showNearby(): void {
    this.resultsHead.textContent = 'Nearby airports';
    const near = airportsNear(this.from.lat, this.from.lon, 800)
      .filter((x) => x.airport.iata !== this.from.iata && x.km > 2)
      .sort((p, q) => Number(q.airport.large) - Number(p.airport.large) || p.km - q.km)
      .slice(0, 10);
    this.results.replaceChildren(...near.map((x) => this.item(x.airport)));
    if (!near.length) this.results.append(h('p', { class: 'wd-fp-empty', text: 'No other airports within 800 km — search for one or pick a far destination.' }));
  }

  private search(): void {
    const q = this.input.value.trim();
    if (!q) return this.showNearby();
    const hits = searchAirports(q, 12).filter((a) => a.iata !== this.from.iata);
    this.resultsHead.textContent = hits.length ? 'Search results' : 'No airport found';
    this.results.replaceChildren(...hits.map((a) => this.item(a)));
    if (!hits.length) this.results.append(h('p', { class: 'wd-fp-empty', text: `Nothing matches “${q}”. Try the city name or the 3-letter code.` }));
  }

  private select(a: Airport): void {
    this.sel = a;
    for (const el of this.results.querySelectorAll<HTMLElement>('.wd-fp-item')) {
      const on = el.querySelector('.wd-fp-code')?.textContent === a.iata;
      el.classList.toggle('is-sel', on);
      el.setAttribute('aria-selected', String(on));
    }
    const km = distanceKm(this.from.lat, this.from.lon, a.lat, a.lon);
    this.selTxt.replaceChildren(
      h('b', { text: `${a.iata} · ${a.name}` }),
      h('span', { text: `${a.city}${a.city ? ', ' : ''}${a.country} · ${fmtKm(km, this.metric)} · heading ${Math.round(bearingDeg(this.from.lat, this.from.lon, a.lat, a.lon))}°` }),
    );
    this.go.disabled = false;
    this.drawMap();
  }

  private pick(): void {
    if (this.sel) this.done(this.sel.iata);
  }

  private drawMap(): void {
    const r = this.canvas.getBoundingClientRect();
    const w = Math.round(r.width);
    const hh = Math.round(r.height);
    if (w < 20 || hh < 20) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(hh * dpr);
    const c = this.canvas.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const f = this.from;
    if (this.sel) this.map.fitRoute(f.lat, f.lon, this.sel.lat, this.sel.lon, w, hh);
    else this.map.fitWorld(w, hh);
    this.map.drawBase(c, w, hh, dpr);
    if (this.sel) this.map.drawRoute(c, f.lat, f.lon, this.sel.lat, this.sel.lon, 0);
    else {
      c.fillStyle = '#38bdf8';
      c.strokeStyle = '#fff';
      c.lineWidth = 2;
      c.beginPath();
      c.arc(this.map.x(f.lon), this.map.y(f.lat), 5, 0, Math.PI * 2);
      c.fill();
      c.stroke();
    }
  }
}

export interface CruiseState {
  fromName: string;
  toName: string;
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  progress: number;
  etaText: string;
}

/** Full-screen en-route view. update() redraws only when something changed. */
export class CruiseView {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private map = new WorldMap();
  private from: HTMLElement;
  private to: HTMLElement;
  private eta: HTMLElement;
  private bar: HTMLElement;
  private pct: HTMLElement;
  private w = 0;
  private hgt = 0;
  private dpr = 1;
  private ro: ResizeObserver;
  private s: CruiseState | null = null;
  private key = '';
  private pq = -1;
  private routeKey = '';
  private plane = { x: 0, y: 0, rot: 0 };

  constructor() {
    this.canvas = h('canvas', { class: 'wd-cruise-map', 'aria-hidden': 'true' });
    this.ctx = this.canvas.getContext('2d')!;
    this.from = h('span', { class: 'wd-cruise-a' });
    this.to = h('span', { class: 'wd-cruise-b' });
    this.eta = h('span', { class: 'wd-cruise-eta' });
    this.bar = h('span', { class: 'wd-cruise-fill' });
    this.pct = h('span', { class: 'wd-cruise-pct' });
    this.el = h(
      'div',
      { class: 'wd-layer wd-cruise', 'aria-live': 'polite' },
      this.canvas,
      h(
        'div',
        { class: 'wd-cruise-card' },
        h('div', { class: 'wd-cruise-head' }, h('span', { class: 'wd-cruise-l', text: 'En route' }), this.eta),
        h('div', { class: 'wd-cruise-route' }, this.from, h('span', { class: 'wd-cruise-arrow', text: '✈' }), this.to),
        h('div', { class: 'wd-cruise-bar' }, this.bar),
        this.pct,
      ),
    );
    this.el.hidden = true;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.el);
  }

  private resize(): void {
    const r = this.el.getBoundingClientRect();
    this.w = Math.round(r.width);
    this.hgt = Math.round(r.height);
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.max(1, Math.round(this.w * this.dpr));
    this.canvas.height = Math.max(1, Math.round(this.hgt * this.dpr));
    this.routeKey = '';
    this.pq = -1;
    if (this.s) this.draw(this.s);
  }

  update(s: CruiseState | null): void {
    if (!s) {
      if (!this.el.hidden) this.el.hidden = true;
      this.s = null;
      return;
    }
    if (this.el.hidden) {
      this.el.hidden = false;
      this.pq = -1;
    }
    this.s = s;
    const key = s.fromName + '|' + s.toName + '|' + s.etaText;
    if (key !== this.key) {
      this.key = key;
      this.from.textContent = s.fromName;
      this.to.textContent = s.toName;
      this.eta.textContent = s.etaText;
    }
    const pq = Math.round(Math.max(0, Math.min(1, s.progress)) * 1000);
    if (pq !== this.pq) {
      this.pq = pq;
      this.bar.style.transform = `scaleX(${pq / 1000})`;
      this.pct.textContent = `${Math.round(pq / 10)} %`;
      this.draw(s);
    }
  }

  private draw(s: CruiseState): void {
    const w = this.w;
    const hh = this.hgt;
    if (w < 20 || hh < 20) return;
    const rk = `${s.fromLat},${s.fromLon},${s.toLat},${s.toLon},${w},${hh}`;
    if (rk !== this.routeKey) {
      this.routeKey = rk;
      this.map.fitRoute(s.fromLat, s.fromLon, s.toLat, s.toLon, w, hh);
    }
    const c = this.ctx;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.map.drawBase(c, w, hh, this.dpr);
    this.map.drawRoute(c, s.fromLat, s.fromLon, s.toLat, s.toLon, s.progress, this.plane);
    drawPlane(c, this.plane.x, this.plane.y, this.plane.rot, Math.max(1, Math.min(1.8, w / 700)));
  }

  dispose(): void {
    this.ro.disconnect();
  }
}
