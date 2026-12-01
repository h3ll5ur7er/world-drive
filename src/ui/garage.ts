/**
 * Garage / shop panel (pause menu → Garage): cash, tabs Cars / Upgrades /
 * Aircraft, one card per item. setGarage() is called every ~2 s with freshly
 * built objects: cards are diffed by content and only changed cards are
 * replaced, so scroll position and focus survive.
 */
import type { GarageView, ShopItemView } from '../garage/types';
import { h } from './dom';

type Tab = 'cars' | 'upgrades' | 'planes';
const TABS: { id: Tab; label: string }[] = [
  { id: 'cars', label: 'Cars' },
  { id: 'upgrades', label: 'Upgrades' },
  { id: 'planes', label: 'Aircraft' },
];
const EMPTY: Record<Tab, string> = {
  cars: 'No cars in the showroom yet.',
  upgrades: 'No upgrades available for this car.',
  planes: 'No aircraft for sale yet.',
};

const LOCK = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';

interface Actions {
  buy(id: string): void;
  select(id: string): void;
}

export class GaragePanel {
  readonly el: HTMLElement;
  private cash: HTMLElement;
  private tabBtns = new Map<Tab, HTMLButtonElement>();
  private lists = new Map<Tab, HTMLElement>();
  private counts = new Map<Tab, HTMLElement>();
  private cards = new Map<string, { el: HTMLElement; key: string }>();
  private tab: Tab = 'cars';
  private actions: Actions | null = null;
  private hasData = false;
  private waiting: HTMLElement;

  constructor() {
    this.cash = h('span', { class: 'wd-gar-cash-v', text: '—' });
    const tabs = h('div', { class: 'wd-gar-tabs', role: 'tablist', 'aria-label': 'Garage sections' });
    const panes = h('div', { class: 'wd-gar-panes' });
    for (const t of TABS) {
      const count = h('span', { class: 'wd-gar-count' });
      const b = h('button', { class: 'wd-gar-tab', type: 'button', role: 'tab', id: `wd-gar-t-${t.id}`, 'aria-controls': `wd-gar-p-${t.id}` }, h('span', { text: t.label }), count);
      b.addEventListener('click', () => this.setTab(t.id, true));
      b.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const i = TABS.findIndex((x) => x.id === this.tab);
        const n = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length].id;
        this.setTab(n, true);
        this.tabBtns.get(n)?.focus();
      });
      this.tabBtns.set(t.id, b);
      this.counts.set(t.id, count);
      tabs.append(b);
      const list = h('div', { class: 'wd-gar-list', role: 'tabpanel', id: `wd-gar-p-${t.id}`, 'aria-labelledby': `wd-gar-t-${t.id}` });
      this.lists.set(t.id, list);
      panes.append(list);
    }
    this.waiting = h('p', { class: 'wd-gar-empty', text: 'The garage opens once you are on the road.' });
    this.el = h(
      'div',
      { class: 'wd-view wd-gar' },
      h('div', { class: 'wd-gar-top' }, h('span', { class: 'wd-gar-cash' }, h('span', { class: 'wd-gar-cash-l', text: 'Cash' }), this.cash), tabs),
      this.waiting,
      panes,
    );
    this.setTab('cars', false);
  }

  setTab(t: Tab, user: boolean): void {
    this.tab = t;
    for (const [id, b] of this.tabBtns) {
      const on = id === t;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    for (const [id, l] of this.lists) l.hidden = id !== t || !this.hasData;
    if (user) this.lists.get(t)!.scrollTop = 0;
  }

  /** first focus target when the panel opens */
  focusFirst(): void {
    this.tabBtns.get(this.tab)?.focus();
  }

  update(view: GarageView, actions: Actions): void {
    this.actions = actions;
    if (this.cash.textContent !== view.cashText) this.cash.textContent = view.cashText;
    if (!this.hasData) {
      this.hasData = true;
      this.waiting.hidden = true;
      this.setTab(this.tab, false);
    }
    const seen = new Set<string>();
    this.fill('cars', view.cars, seen);
    this.fill('upgrades', view.upgrades, seen);
    this.fill('planes', view.planes, seen);
    for (const [k, c] of this.cards) if (!seen.has(k)) {
      c.el.remove();
      this.cards.delete(k);
    }
  }

  private fill(tab: Tab, items: ShopItemView[], seen: Set<string>): void {
    const list = this.lists.get(tab)!;
    const cnt = String(items.length);
    const ce = this.counts.get(tab)!;
    if (ce.textContent !== cnt) ce.textContent = cnt;
    let prev: Element | null = null;
    for (const it of items) {
      const k = `${tab}:${it.id}`;
      seen.add(k);
      const key = JSON.stringify(it);
      let c = this.cards.get(k);
      if (!c || c.key !== key) {
        const el = this.card(it);
        if (c) {
          // keep focus on the equivalent control
          const focused = c.el.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.role : undefined;
          c.el.replaceWith(el);
          if (focused) (el.querySelector(`[data-role="${focused}"]`) as HTMLElement | null)?.focus();
          c.el = el;
          c.key = key;
        } else {
          c = { el, key };
          this.cards.set(k, c);
        }
      }
      // order
      const want: Element | null = prev ? prev.nextElementSibling : list.firstElementChild;
      if (want !== c.el) list.insertBefore(c.el, want);
      prev = c.el;
    }
    let empty = list.querySelector('.wd-gar-empty');
    if (!items.length && !empty) list.append(h('p', { class: 'wd-gar-empty', text: EMPTY[tab] }));
    else if (items.length && empty) empty.remove();
    empty = null;
  }

  private card(it: ShopItemView): HTMLElement {
    const upgrade = it.kind === 'upgrade';
    const badge = it.active
      ? h('span', { class: 'wd-gar-badge is-active', text: 'In use' })
      : !upgrade && it.owned
        ? h('span', { class: 'wd-gar-badge is-owned', text: 'Owned' })
        : it.locked
          ? h('span', { class: 'wd-gar-badge is-locked', html: `${LOCK}<span>Locked</span>` })
          : null;
    const stats = h('div', { class: 'wd-gar-stats' });
    for (const s of it.stats) {
      const fill = h('span', { class: 'wd-gar-bar-fill' });
      fill.style.transform = `scaleX(${Math.max(0, Math.min(1, s.value))})`;
      stats.append(h('span', { class: 'wd-gar-stat' }, h('span', { class: 'wd-gar-stat-l', text: s.label }), h('span', { class: 'wd-gar-bar', role: 'meter', 'aria-label': s.label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(s.value * 100) }, fill)));
    }
    let pips: HTMLElement | null = null;
    if (upgrade && it.maxLevel > 0) {
      pips = h('span', { class: 'wd-gar-pips', 'aria-label': `Level ${it.level} of ${it.maxLevel}` });
      for (let i = 0; i < it.maxLevel; i++) pips.append(h('span', { class: i < it.level ? 'is-on' : '' }));
    }
    // action
    let btn: HTMLButtonElement | null = null;
    let note: HTMLElement | null = null;
    const a = () => this.actions;
    if (upgrade && it.level >= it.maxLevel) {
      btn = h('button', { class: 'wd-btn wd-gar-act', type: 'button', disabled: true, 'data-role': 'act', text: 'Max' });
    } else if (!upgrade && it.owned) {
      if (!it.active) {
        btn = h('button', { class: 'wd-btn wd-btn-primary wd-gar-act', type: 'button', 'data-role': 'act', text: it.kind === 'plane' ? 'Use this aircraft' : 'Use this car' });
        btn.addEventListener('click', () => a()?.select(it.id));
      }
    } else if (it.locked) {
      btn = h('button', { class: 'wd-btn wd-gar-act', type: 'button', disabled: true, 'data-role': 'act', html: `${LOCK}<span>${esc(it.priceText || 'Locked')}</span>` });
      note = h('span', { class: 'wd-gar-note is-locked', text: it.locked });
    } else {
      const verb = upgrade ? (it.level > 0 ? 'Upgrade' : 'Fit') : 'Buy';
      btn = h('button', { class: 'wd-btn wd-gar-act' + (it.affordable ? ' wd-btn-primary' : ''), type: 'button', 'data-role': 'act', disabled: !it.affordable, text: `${verb} · ${it.priceText}` });
      if (it.affordable) btn.addEventListener('click', () => a()?.buy(it.id));
      else note = h('span', { class: 'wd-gar-note', text: 'Not enough cash' });
    }
    return h(
      'article',
      { class: `wd-gar-card is-${it.kind}` + (it.active ? ' is-active' : '') + (it.locked && !it.owned ? ' is-locked' : '') },
      h('header', { class: 'wd-gar-head' }, h('h3', { class: 'wd-gar-name', text: it.name }), pips, badge),
      h('p', { class: 'wd-gar-desc', text: it.description }),
      it.stats.length ? stats : null,
      btn || note ? h('div', { class: 'wd-gar-foot' }, note, btn) : null,
    );
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/** Car glyph for the menu entry (24×24, currentColor). */
export const GARAGE_ICON =
  '<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 16v-3l2-5a2 2 0 0 1 2-1.3h10a2 2 0 0 1 2 1.3l2 5v3a1 1 0 0 1-1 1h-1M4 17H3"/><path d="M4 12h16"/><circle cx="7.5" cy="17" r="1.8"/><circle cx="16.5" cy="17" r="1.8"/><path d="M9.3 17h5.4"/></svg>';
