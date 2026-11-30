/** Tiny DOM helpers + inline SVG icons (no external assets). */

type Attrs = Record<string, string | number | boolean | undefined | null>;
type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const k in attrs) {
      const v = attrs[k];
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = String(v);
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'html') el.innerHTML = String(v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c);
  }
  return el;
}

export function svg(markup: string, cls = ''): HTMLElement {
  const span = document.createElement('span');
  span.className = 'wd-icon ' + cls;
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = markup;
  return span;
}

const S = (inner: string, vb = '0 0 24 24') =>
  `<svg viewBox="${vb}" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;

export const ICONS = {
  pause: S('<rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/>'),
  search: S('<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>'),
  locate: S('<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/>'),
  plus: S('<path d="M12 5v14M5 12h14"/>'),
  minus: S('<path d="M5 12h14"/>'),
  close: S('<path d="M6 6l12 12M18 6L6 18"/>'),
  back: S('<path d="M15 6l-6 6 6 6"/>'),
  target: S('<circle cx="12" cy="12" r="3"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/>'),
  play: S('<path d="M7 5l12 7-12 7z" fill="currentColor"/>'),
  reset: S('<path d="M4 12a8 8 0 1 0 2.5-5.8"/><path d="M4 4v4h4"/>'),
  globe: S('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>'),
  gear: S('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  keyboard: S('<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>'),
  map: S('<path d="M9 4L3 6v14l6-2 6 2 6-2V4l-6 2-6-2z"/><path d="M9 4v14M15 6v14"/>'),
  // tell-tales (filled glyphs)
  headlight: S('<path d="M10 6C5 6 4 9 4 12s1 6 6 6c2 0 3-2.5 3-6s-1-6-3-6z" fill="currentColor" stroke="none"/><path d="M15 7.5h6M15 10.5h6M15 13.5h6M15 16.5h6"/>'),
  handbrake: S('<circle cx="12" cy="12" r="6.5"/><path d="M4.5 6.5a10 10 0 0 0 0 11M19.5 6.5a10 10 0 0 1 0 11"/><path d="M10 15.5v-7h2.5a2 2 0 0 1 0 4H10" stroke-width="1.8"/>'),
  brake: S('<circle cx="12" cy="12" r="6.5"/><path d="M4.5 6.5a10 10 0 0 0 0 11M19.5 6.5a10 10 0 0 1 0 11"/><path d="M12 8.5v4.2M12 15.4v.1" stroke-width="2.2"/>'),
  engine: S('<path d="M4 10v6M4 13h2M6 9h3V7h5v2h2l2 2h2v6h-2l-2 2H8l-2-2V9z" fill="none"/>'),
  arrowL: `<svg viewBox="0 0 24 24" width="100%" height="100%"><path d="M2 12l9-8v5h11v6H11v5z" fill="currentColor"/></svg>`,
  arrowR: `<svg viewBox="0 0 24 24" width="100%" height="100%"><path d="M22 12l-9-8v5H2v6h11v5z" fill="currentColor"/></svg>`,
  wheel: S('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.2"/><path d="M3.5 10.5l6.5 1M20.5 10.5l-6.5 1M12 14.2V21"/>'),
};

/** Blue-and-white learner ("L") plate badge — the driving-school motif used across the UI. */
export function lPlate(cls = ''): HTMLElement {
  const el = h('span', { class: 'wd-lplate ' + cls, 'aria-hidden': 'true' }, 'L');
  return el;
}

export function fmtCoord(lat: number, lon: number, digits = 5): string {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(digits)}° ${ns}  ${Math.abs(lon).toFixed(digits)}° ${ew}`;
}

/** Focusable descendants (for focus trapping / initial focus). */
export function focusables(root: HTMLElement): HTMLElement[] {
  const list = root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]), a[href]',
  );
  const out: HTMLElement[] = [];
  list.forEach((e) => {
    if (e instanceof HTMLInputElement && e.type === 'radio' && !e.checked) return;
    if (e.offsetParent !== null || e === document.activeElement) out.push(e);
  });
  return out;
}
