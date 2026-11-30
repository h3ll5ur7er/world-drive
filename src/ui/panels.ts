/** Settings panel, controls help (generated from BINDINGS) and shared option texts. */
import type { Density, ImageryChoice, Quality, Settings, TransmissionMode } from '../core/types';
import { BINDINGS, keyLabel, type Action, type Binding } from '../input/bindings';
import { h } from './dom';

export const TRANSMISSIONS: { value: TransmissionMode; title: string; note: string }[] = [
  { value: 'manual', title: 'Manual with clutch', note: 'You work the clutch yourself — let it out too fast and you stall, just like on the test.' },
  { value: 'manual-autoclutch', title: 'Manual, auto-clutch', note: 'You pick the gears, the clutch is handled for you. Good to learn the shift points.' },
  { value: 'automatic', title: 'Automatic', note: 'Just accelerate and brake — the car changes gear by itself.' },
];

const IMAGERY: { value: ImageryChoice; title: string; note: string }[] = [
  { value: 'auto', title: 'Auto', note: 'Best available: swisstopo inside Switzerland, Esri World Imagery elsewhere.' },
  { value: 'swissimage', title: 'SWISSIMAGE', note: 'swisstopo 10 cm aerial photos — razor sharp, Switzerland & Liechtenstein only.' },
  { value: 'esri', title: 'Esri World', note: 'Esri World Imagery — global, detailed in most cities. Free to view, not open data.' },
  { value: 's2cloudless', title: 'Sentinel-2', note: 'EOX Sentinel-2 cloudless — fully open and global, but only 10 m per pixel (blurry up close).' },
];

const QUALITY: { value: Quality; title: string; note: string }[] = [
  { value: 'low', title: 'Low', note: 'Shorter view distance and fewer details — for phones and older laptops.' },
  { value: 'medium', title: 'Medium', note: 'Balanced view distance and detail.' },
  { value: 'high', title: 'High', note: 'Far view distance and full detail — needs a decent GPU.' },
];

const TRAFFIC: { value: Density; title: string; note: string }[] = [
  { value: 'off', title: 'Off', note: 'Empty roads — good for practising manoeuvres in peace.' },
  { value: 'light', title: 'Light', note: 'A car now and then.' },
  { value: 'normal', title: 'Normal', note: 'Everyday traffic.' },
  { value: 'busy', title: 'Busy', note: 'Rush hour (costs some performance).' },
];

const PEDESTRIANS: { value: Density; title: string; note: string }[] = [
  { value: 'off', title: 'Off', note: 'Nobody about.' },
  { value: 'light', title: 'Few', note: 'A few people on the pavements.' },
  { value: 'normal', title: 'Normal', note: 'People walking and crossing — watch out near junctions.' },
  { value: 'busy', title: 'Busy', note: 'Crowded pavements (costs some performance).' },
];

const TOGGLES: { key: 'showMinimap' | 'showInputs' | 'steeringAssist' | 'stabilityControl' | 'mirrors' | 'voiceGuidance'; title: string; note: string }[] = [
  { key: 'showMinimap', title: 'Minimap', note: 'Rotating street map in the corner (M opens the big map).' },
  { key: 'showInputs', title: 'Pedal & steering bars', note: 'Shows throttle, brake, clutch and steering — handy while learning the clutch.' },
  { key: 'steeringAssist', title: 'Steering assist', note: 'Keyboard steering gets gentler at speed.' },
  { key: 'stabilityControl', title: 'Stability control (ESC)', note: 'Brakes single wheels to catch slides, like every modern car. Turn off to practise without it.' },
  { key: 'mirrors', title: 'Mirrors', note: 'Rear-view and side mirrors (costs some performance).' },
  { key: 'voiceGuidance', title: 'Voice guidance', note: 'Spoken turn-by-turn directions while navigating.' },
];

type Change = <K extends keyof Settings>(key: K, value: Settings[K]) => void;

let uid = 0;

function radioGroup<T extends string>(
  name: string,
  legend: string,
  opts: { value: T; title: string; note: string }[],
  onPick: (v: T) => void,
): { el: HTMLElement; set: (v: T) => void } {
  const id = `wd-rg-${name}-${++uid}`;
  const note = h('p', { class: 'wd-field-note', id: id + '-note' });
  const seg = h('div', { class: 'wd-seg', role: 'radiogroup', 'aria-labelledby': id + '-l', 'aria-describedby': id + '-note' });
  const inputs: HTMLInputElement[] = [];
  for (const o of opts) {
    const inp = h('input', { type: 'radio', name: id, value: o.value, class: 'wd-seg-in', id: `${id}-${o.value}` });
    inp.addEventListener('change', () => inp.checked && onPick(o.value));
    inputs.push(inp);
    seg.append(h('label', { class: 'wd-seg-opt', for: `${id}-${o.value}` }, inp, h('span', { text: o.title })));
  }
  const el = h('div', { class: 'wd-field' }, h('div', { class: 'wd-field-l', id: id + '-l', text: legend }), seg, note);
  return {
    el,
    set: (v: T) => {
      inputs.forEach((i) => (i.checked = i.value === v));
      note.textContent = opts.find((o) => o.value === v)?.note ?? '';
    },
  };
}

function fmtTime(t: number): string {
  const hh = Math.floor(t) % 24;
  const mm = Math.round((t - Math.floor(t)) * 60);
  return `${String(mm === 60 ? (hh + 1) % 24 : hh).padStart(2, '0')}:${String(mm === 60 ? 0 : mm).padStart(2, '0')}`;
}

function timeNote(t: number): string {
  if (t < 5 || t >= 21.5) return 'Night — headlights on (L).';
  if (t < 7) return 'Dawn';
  if (t < 10) return 'Morning';
  if (t < 17) return 'Daytime';
  if (t < 19.5) return 'Evening';
  return 'Dusk';
}

export class SettingsPanel {
  readonly el: HTMLElement;
  private setters: ((s: Settings) => void)[] = [];

  constructor(change: Change) {
    const tr = radioGroup('tr', 'Transmission', TRANSMISSIONS, (v) => change('transmission', v));
    const units = radioGroup('un', 'Speed units', [
      { value: 'kmh', title: 'km/h', note: '' },
      { value: 'mph', title: 'mph', note: '' },
    ], (v) => change('units', v));
    const img = radioGroup('im', 'Aerial imagery', IMAGERY, (v) => change('imagery', v));
    const q = radioGroup('q', 'Graphics quality', QUALITY, (v) => change('quality', v));
    const traffic = radioGroup('tf', 'Traffic', TRAFFIC, (v) => change('traffic', v));
    const peds = radioGroup('pd', 'Pedestrians', PEDESTRIANS, (v) => change('pedestrians', v));
    this.setters.push((s) => tr.set(s.transmission), (s) => units.set(s.units), (s) => img.set(s.imagery), (s) => q.set(s.quality));
    this.setters.push((s) => traffic.set(s.traffic), (s) => peds.set(s.pedestrians));

    // sliders
    const slider = (label: string, min: number, max: number, step: number, fmt: (v: number) => string, note: (v: number) => string, on: (v: number) => void, get: (s: Settings) => number) => {
      const id = `wd-sl-${++uid}`;
      const out = h('output', { class: 'wd-slider-v', for: id });
      const n = h('p', { class: 'wd-field-note' });
      const inp = h('input', { type: 'range', id, min, max, step, class: 'wd-range' });
      inp.addEventListener('input', () => {
        const v = parseFloat(inp.value);
        out.textContent = fmt(v);
        n.textContent = note(v);
        inp.style.setProperty('--p', String((v - min) / (max - min)));
        on(v);
      });
      this.setters.push((s) => {
        const v = get(s);
        inp.value = String(v);
        out.textContent = fmt(v);
        n.textContent = note(v);
        inp.style.setProperty('--p', String((v - min) / (max - min)));
      });
      return h('div', { class: 'wd-field' }, h('div', { class: 'wd-field-l' }, h('label', { for: id, text: label }), out), inp, n);
    };
    const vol = slider('Master volume', 0, 100, 1, (v) => `${Math.round(v)} %`, (v) => (v === 0 ? 'Muted' : ''), (v) => change('masterVolume', v / 100), (s) => Math.round(s.masterVolume * 100));
    const tod = slider('Time of day', 0, 24, 0.25, fmtTime, timeNote, (v) => change('timeOfDay', v), (s) => s.timeOfDay);
    tod.classList.add('wd-tod');

    const toggles = h('div', { class: 'wd-toggles' });
    for (const t of TOGGLES) {
      const id = `wd-tg-${++uid}`;
      const inp = h('input', { type: 'checkbox', role: 'switch', id, class: 'wd-switch-in' });
      inp.addEventListener('change', () => change(t.key, inp.checked));
      this.setters.push((s) => (inp.checked = s[t.key]));
      toggles.append(
        h('label', { class: 'wd-toggle', for: id }, h('span', { class: 'wd-toggle-text' }, h('span', { class: 'wd-toggle-t', text: t.title }), h('span', { class: 'wd-toggle-n', text: t.note })), inp, h('span', { class: 'wd-switch', 'aria-hidden': 'true' })),
      );
    }

    this.el = h(
      'div',
      { class: 'wd-settings' },
      h('section', { class: 'wd-sgroup' }, h('h3', { text: 'Driving' }), tr.el, units.el),
      h('section', { class: 'wd-sgroup' }, h('h3', { text: 'World' }), traffic.el, peds.el, img.el, tod),
      h('section', { class: 'wd-sgroup' }, h('h3', { text: 'Display & sound' }), q.el, vol),
      h('section', { class: 'wd-sgroup' }, h('h3', { text: 'Assists & HUD' }), toggles),
    );
  }

  set(s: Settings): void {
    for (const f of this.setters) f(s);
  }
}

function keysOf(b: Binding): HTMLElement {
  const wrap = h('span', { class: 'wd-keys' });
  const seen = new Set<string>();
  b.keys.forEach((k) => {
    const l = keyLabel(k);
    if (seen.has(l)) return;
    if (seen.size) wrap.append(h('span', { class: 'wd-or', text: '/' }));
    seen.add(l);
    wrap.append(h('kbd', { text: l }));
  });
  return wrap;
}

export function controlsPanel(extra: { label: string; key: string; group: Binding['group'] }[]): HTMLElement {
  const groups = new Map<string, HTMLElement>();
  const el = h('div', { class: 'wd-controls' });
  const grid = h('div', { class: 'wd-cgrid' });
  const clutch = BINDINGS.find((b) => b.action === 'clutch');
  const up = BINDINGS.find((b) => b.action === 'shiftUp');
  if (clutch && up) {
    el.append(
      h(
        'p',
        { class: 'wd-learn' },
        h('span', { class: 'wd-lplate wd-lplate-sm', text: 'L' }),
        h('span', {
          text: `Manual gearbox: hold the clutch (${keyLabel(clutch.keys[0])}), change gear (${up.keys.map(keyLabel).join(' / ')} or the number keys), then release the clutch gently while adding a little throttle. Stalled? Clutch in, neutral, ignition.`,
        }),
      ),
    );
  }
  const row = (label: string, keys: HTMLElement, pad: string) =>
    h('div', { class: 'wd-crow', role: 'row' }, h('span', { class: 'wd-clabel', role: 'cell', text: label }), h('span', { role: 'cell' }, keys), h('span', { class: 'wd-pad', role: 'cell' }, pad ? h('span', { class: 'wd-padbtn', text: pad }) : ''));
  const add = (group: string, r: HTMLElement) => {
    let g = groups.get(group);
    if (!g) {
      g = h('div', { class: 'wd-cgroup', role: 'table', 'aria-label': group }, h('h3', { text: group }), h('div', { class: 'wd-crow wd-chead', role: 'row' }, h('span', { role: 'columnheader', text: '' }), h('span', { role: 'columnheader', text: 'Keyboard' }), h('span', { role: 'columnheader', text: 'Gamepad' })));
      groups.set(group, g);
      grid.append(g);
    }
    g.append(r);
  };
  // direct gear-selection bindings (gear1..gearN) collapse into one row
  const gearRows = BINDINGS.filter((b) => /^gear\d$/.test(b.action));
  let gearsDone = false;
  for (const b of BINDINGS) {
    if (gearRows.length > 1 && gearRows.includes(b)) {
      if (gearsDone) continue;
      gearsDone = true;
      const keys = h('span', { class: 'wd-keys' });
      gearRows.forEach((g, i) => {
        if (i) keys.append(h('span', { class: 'wd-or', text: ' ' }));
        keys.append(h('kbd', { text: keyLabel(g.keys[0]) }));
      });
      add(b.group, row(`Select gear 1–${gearRows.length}`, keys, gearRows.find((g) => g.gamepad)?.gamepad ?? ''));
      continue;
    }
    add(b.group, row(b.label, keysOf(b), b.gamepad));
  }
  for (const x of extra) add(x.group, row(x.label, h('span', { class: 'wd-keys' }, h('kbd', { text: x.key })), ''));
  el.append(grid);
  return el;
}

/** Compact controls summary for the start screen. */
export function controlsSummary(): HTMLElement {
  const pick: [string, Action[]][] = [
    ['Drive', ['throttle', 'brake', 'steerLeft', 'steerRight']],
    ['Clutch', ['clutch']],
    ['Gears', ['shiftUp', 'shiftDown']],
    ['Handbrake', ['handbrake']],
    ['Indicators', ['indicatorLeft', 'indicatorRight']],
    ['Lights', ['toggleLights']],
    ['Camera', ['cycleCamera']],
    ['Menu', ['pause']],
  ];
  const el = h('div', { class: 'wd-summary' });
  for (const [label, actions] of pick) {
    const keys = h('span', { class: 'wd-keys' });
    const seen = new Set<string>();
    for (const a of actions) {
      const b = BINDINGS.find((x) => x.action === a);
      if (!b) continue;
      const k = keyLabel(b.keys[0]);
      if (seen.has(k)) continue;
      seen.add(k);
      keys.append(h('kbd', { text: k }));
    }
    if (seen.size) el.append(h('div', { class: 'wd-sum-item' }, keys, h('span', { text: label })));
  }
  el.append(h('div', { class: 'wd-sum-item' }, h('span', { class: 'wd-keys' }, h('kbd', { text: 'M' })), h('span', { text: 'Map' })));
  return el;
}
