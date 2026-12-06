/**
 * Sat-nav guidance card in the HUD: manoeuvre arrow, distance counting down,
 * street, "then …" hint and a footer with remaining distance · time · ETA.
 * update() only touches the DOM when a displayed value changes.
 */
import type { NavGuidance } from '../nav';
import { formatDistance, formatDuration, formatEta, roundDistance, type Units } from '../nav/format';
import { h, svg, ICONS } from './dom';
import { maneuverIcon, REROUTE_ICON } from './navIcons';

class T {
  private v = '\u0000';
  constructor(readonly el: HTMLElement) {}
  set(s: string): void {
    if (s === this.v) return;
    this.v = s;
    this.el.textContent = s;
  }
}

export class NavCard {
  readonly el: HTMLDivElement;
  private icon: HTMLElement;
  private iconKey = '';
  private dist: T;
  private unit: T;
  private street: T;
  private then: HTMLElement;
  private thenIcon: HTMLElement;
  private thenKey = '';
  private rem: T;
  private dest: T;
  private shown = false;
  private state = '';
  private etaMin = -1;
  private etaText = '';

  constructor(onClose: () => void) {
    this.icon = h('span', { class: 'wd-nav-ico', 'aria-hidden': 'true' });
    const dist = h('span', { class: 'wd-nav-dist' });
    const unit = h('span', { class: 'wd-nav-unit' });
    const street = h('span', { class: 'wd-nav-street' });
    this.dist = new T(dist);
    this.unit = new T(unit);
    this.street = new T(street);
    this.thenIcon = h('span', { class: 'wd-nav-then-ico', 'aria-hidden': 'true' });
    this.then = h('span', { class: 'wd-nav-then', title: 'Next manoeuvre follows right after' }, h('span', { text: 'then' }), this.thenIcon);
    this.then.hidden = true;
    const rem = h('span', { class: 'wd-nav-rem' });
    const dest = h('span', { class: 'wd-nav-dest' });
    this.rem = new T(rem);
    this.dest = new T(dest);
    const close = h('button', { class: 'wd-nav-x', type: 'button', 'aria-label': 'End navigation', title: 'End navigation' }, svg(ICONS.close));
    close.addEventListener('click', onClose);
    this.el = h(
      'div',
      { class: 'wd-nav', role: 'region', 'aria-label': 'Route guidance' },
      h(
        'div',
        { class: 'wd-nav-main' },
        this.icon,
        h('div', { class: 'wd-nav-txt', 'aria-live': 'off' }, h('span', { class: 'wd-nav-drow' }, dist, unit), street),
        this.then,
      ),
      h('div', { class: 'wd-nav-foot' }, h('span', { class: 'wd-nav-sub' }, rem, dest), close),
    );
    this.el.hidden = true;
    // phones show a one-line card; tapping it unfolds the footer (remaining distance, ETA, end button)
    this.el.firstElementChild!.addEventListener('click', () => this.el.classList.toggle('is-open'));
  }

  get visible(): boolean {
    return this.shown;
  }

  update(g: NavGuidance | null, units: Units): void {
    if (!g) {
      if (this.shown) {
        this.shown = false;
        this.el.hidden = true;
        this.el.classList.remove('is-open');
      }
      return;
    }
    if (!this.shown) {
      this.shown = true;
      this.el.hidden = false;
    }
    const state = g.arrived ? 'arrived' : g.rerouting ? 'rerouting' : 'guide';
    if (state !== this.state) {
      this.state = state;
      this.el.dataset.state = state;
    }
    // icon
    const key = state === 'rerouting' ? 'R' : `${g.maneuver}|${g.modifier}|${g.exit}|${g.drivingSide ?? 'right'}`;
    if (key !== this.iconKey) {
      this.iconKey = key;
      this.icon.innerHTML = state === 'rerouting' ? REROUTE_ICON : maneuverIcon(g.maneuver, g.modifier, g.exit, g.drivingSide ?? 'right');
    }
    // distance + street
    if (state === 'rerouting') {
      this.dist.set('Rerouting…');
      this.unit.set('');
      this.street.set('Calculating a new route');
    } else if (state === 'arrived') {
      this.dist.set('You have arrived');
      this.unit.set('');
      this.street.set(g.destination);
    } else {
      const r = roundDistance(g.distance, units);
      this.dist.set(r.text);
      this.unit.set(r.unit);
      this.street.set(g.street || g.text);
    }
    this.el.title = g.text;
    // "then" chip
    const tk = !g.arrived && !g.rerouting && g.thenManeuver ? `${g.thenManeuver}|${g.thenModifier ?? ''}` : '';
    if (tk !== this.thenKey) {
      this.thenKey = tk;
      this.then.hidden = !tk;
      if (tk) this.thenIcon.innerHTML = maneuverIcon(g.thenManeuver!, g.thenModifier ?? '', 0, g.drivingSide ?? 'right');
    }
    // footer: remaining distance · time · ETA (ETA string only rebuilt when the minute changes)
    if (state === 'arrived') {
      this.rem.set('');
    } else {
      const etaMin = Math.floor((Date.now() + g.remainingTime * 1000) / 60000);
      if (etaMin !== this.etaMin) {
        this.etaMin = etaMin;
        this.etaText = formatEta(g.remainingTime);
      }
      this.rem.set(`${formatDistance(g.remainingDistance, units)} · ${formatDuration(g.remainingTime)} · ${this.etaText}`);
    }
    this.dest.set(state === 'arrived' ? '' : g.destination);
  }
}
