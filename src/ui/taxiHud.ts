/**
 * Taxi career HUD: rating / rank / cash strip, status banner, taxi meter with
 * the passenger card (mood face + speech bubble), the trip receipt, and the
 * driving-exam examiner strip. The state objects are mutated in place by the
 * game every frame: update() diffs primitives and only touches the DOM when a
 * displayed value changes (strings are only built on change).
 */
import type { ExamHudState, TaxiHudState, TripReceipt } from '../taxi/types';
import { h } from './dom';

class T {
  private v = '\u0000';
  constructor(readonly el: HTMLElement) {}
  set(s: string): void {
    if (s === this.v) return;
    this.v = s;
    this.el.textContent = s;
  }
}

class Show {
  private v: boolean | null = null;
  constructor(readonly el: HTMLElement) {}
  set(on: boolean): void {
    if (on === this.v) return;
    this.v = on;
    this.el.hidden = !on;
  }
}

const STAR = 'M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z';
function starsSvg(cls: string): string {
  let p = '';
  for (let i = 0; i < 5; i++) p += `<path transform="translate(${i * 24} 0)" d="${STAR}"/>`;
  return `<svg class="${cls}" viewBox="0 0 120 24" width="100%" height="100%">${p}</svg>`;
}

/** Rating stars with a fractional fill (one style write when the shown value changes). */
class Stars {
  readonly el: HTMLElement;
  private fill: HTMLElement;
  private q = -1;
  constructor(cls = '') {
    this.fill = h('span', { class: 'wd-stars-fill', html: starsSvg('wd-stars-on') });
    this.el = h('span', { class: 'wd-stars ' + cls, html: starsSvg('wd-stars-off') });
    this.el.append(this.fill);
  }
  set(rating: number): void {
    const q = Math.round(Math.max(0, Math.min(5, rating)) * 10);
    if (q === this.q) return;
    this.q = q;
    this.fill.style.width = `${q * 2}%`;
  }
}

// mood faces, 0 = furious … 4 = delighted
const MOUTHS = ['M8 17.5q4-4 8 0', 'M8.5 16.5q3.5-2 7 0', 'M8.5 16h7', 'M8.5 15q3.5 2.5 7 0', 'M7.5 14q4.5 5 9 0z'];
const BROWS = ['<path d="M7 8.5l3 1.4M17 8.5l-3 1.4"/>', '', '', '', ''];
const FACES = MOUTHS.map(
  (m, i) =>
    `<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10" fill="currentColor" fill-opacity=".16"/><circle cx="9" cy="10.5" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="10.5" r="1.1" fill="currentColor" stroke="none"/>${BROWS[i]}<path d="${m}"${i === 4 ? ' fill="currentColor" fill-opacity=".5"' : ''}/></svg>`,
);
const MOOD_LABEL = ['Furious', 'Annoyed', 'Neutral', 'Happy', 'Delighted'];

const AVATAR_COLORS = ['#f59e0b', '#38bdf8', '#a78bfa', '#34d399', '#f472b6', '#fb7185', '#60a5fa', '#facc15'];

function initials(name: string): string {
  const p = name.trim().split(/\s+/);
  return ((p[0]?.[0] ?? '?') + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
}
function hash(s: string): number {
  let x = 0;
  for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(x);
}

export function fmtMoney(v: number, cur: string): string {
  return `${cur} ${v.toFixed(2)}`;
}
function fmtKm(m: number): string {
  return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`;
}
function fmtClock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  const mm = Math.floor(t / 60);
  return `${mm}:${String(t % 60).padStart(2, '0')}`;
}

const SAY_MS = 4500;

export class TaxiHud {
  readonly el: HTMLDivElement;
  private shown = new Show(h('div'));
  private phase = '';
  // status strip
  private stars = new Stars();
  private ratingTxt: T;
  private rankTxt: T;
  private rankBar: HTMLElement;
  private rankQ = -1;
  private cashTxt: T;
  private cashQ = NaN;
  private cur = '';
  // banner
  private bannerTxt: T;
  private banner: Show;
  // passenger
  private pax: Show;
  private avatar: HTMLElement;
  private paxName = '\u0000';
  private nameTxt: T;
  private traitTxt: T;
  private traitEl: HTMLElement;
  private trait = '';
  private face: HTMLElement;
  private faceI = -1;
  private moodSegs: HTMLElement[] = [];
  private moodWrap: HTMLElement;
  private bubble: HTMLElement;
  private bubbleTxt: T;
  private lastSay = '';
  private sayUntil = 0;
  private bubbleOn = new Show(h('div'));
  // meter
  private meter: Show;
  private fareTxt: T;
  private fareQ = NaN;
  private tripTxt: T;
  private tripKey = NaN;
  // destination
  private dest: Show;
  private destTxt: T;
  private destDist: T;
  private destQ = NaN;
  private destLabel: T;
  // receipt
  private receiptBox: HTMLElement;
  private receiptShow: Show;
  private receipt: TripReceipt | null = null;
  private receiptKey = '';

  constructor() {
    const ratingTxt = h('span', { class: 'wd-tx-rnum' });
    this.ratingTxt = new T(ratingTxt);
    const rankTxt = h('span', { class: 'wd-tx-rank' });
    this.rankTxt = new T(rankTxt);
    this.rankBar = h('span', { class: 'wd-tx-rbar-fill' });
    const cash = h('span', { class: 'wd-tx-cash' });
    this.cashTxt = new T(cash);
    const status = h(
      'div',
      { class: 'wd-tx-status' },
      h('span', { class: 'wd-tx-rating', title: 'Driver rating' }, this.stars.el, ratingTxt),
      h('span', { class: 'wd-tx-rankbox' }, rankTxt, h('span', { class: 'wd-tx-rbar', title: 'Progress to the next rank' }, this.rankBar)),
      cash,
    );

    const bannerT = h('span', { class: 'wd-tx-banner-t' });
    this.bannerTxt = new T(bannerT);
    const bannerEl = h('div', { class: 'wd-tx-banner', role: 'status', 'aria-live': 'polite' }, h('span', { class: 'wd-tx-banner-ico', 'aria-hidden': 'true', text: 'TAXI' }), bannerT);
    this.banner = new Show(bannerEl);

    // meter
    const fare = h('span', { class: 'wd-tx-fare' });
    this.fareTxt = new T(fare);
    const trip = h('span', { class: 'wd-tx-trip' });
    this.tripTxt = new T(trip);
    const meterEl = h('div', { class: 'wd-tx-meter', 'aria-label': 'Taxi meter' }, h('span', { class: 'wd-tx-meter-l', text: 'METER' }), fare, trip);
    this.meter = new Show(meterEl);

    // passenger
    this.avatar = h('span', { class: 'wd-tx-avatar', 'aria-hidden': 'true' });
    const name = h('span', { class: 'wd-tx-name' });
    this.nameTxt = new T(name);
    this.traitEl = h('span', { class: 'wd-tx-trait' });
    this.traitTxt = new T(this.traitEl);
    this.face = h('span', { class: 'wd-tx-face', role: 'img' });
    this.moodWrap = h('span', { class: 'wd-tx-mood' });
    for (let i = 0; i < 5; i++) {
      const s = h('span');
      this.moodSegs.push(s);
      this.moodWrap.append(s);
    }
    const bubbleT = h('span');
    this.bubbleTxt = new T(bubbleT);
    this.bubble = h('div', { class: 'wd-tx-bubble', 'aria-live': 'polite' }, bubbleT);
    this.bubbleOn = new Show(this.bubble);
    const paxEl = h(
      'div',
      { class: 'wd-tx-pax' },
      this.avatar,
      h('span', { class: 'wd-tx-paxtxt' }, name, this.traitEl),
      h('span', { class: 'wd-tx-moodbox' }, this.face, this.moodWrap),
      this.bubble,
    );
    this.pax = new Show(paxEl);

    const destLabel = h('span', { class: 'wd-tx-dlabel' });
    this.destLabel = new T(destLabel);
    const destT = h('span', { class: 'wd-tx-dname' });
    this.destTxt = new T(destT);
    const destD = h('span', { class: 'wd-tx-ddist' });
    this.destDist = new T(destD);
    const destEl = h('div', { class: 'wd-tx-dest' }, destLabel, destT, destD);
    this.dest = new Show(destEl);

    this.receiptBox = h('div', { class: 'wd-tx-receipt', role: 'status' });
    this.receiptShow = new Show(this.receiptBox);

    const job = h('div', { class: 'wd-tx-job' }, meterEl, paxEl, destEl);
    this.el = h('div', { class: 'wd-tx', role: 'region', 'aria-label': 'Taxi' }, status, bannerEl, job, this.receiptBox);
    this.shown = new Show(this.el);
    this.shown.set(false);
  }

  update(s: TaxiHudState | null, now: number): void {
    if (!s || s.phase === 'off') {
      this.shown.set(false);
      return;
    }
    this.shown.set(true);
    if (s.phase !== this.phase) {
      this.phase = s.phase;
      this.el.dataset.phase = s.phase;
    }
    // status strip
    this.stars.set(s.rating);
    this.ratingTxt.set(RATING[Math.round(Math.max(0, Math.min(5, s.rating)) * 10)]);
    this.rankTxt.set(s.rank);
    const rq = Math.round(Math.max(0, Math.min(1, s.rankProgress)) * 100);
    if (rq !== this.rankQ) {
      this.rankQ = rq;
      this.rankBar.style.transform = `scaleX(${rq / 100})`;
    }
    const cq = Math.round(s.cash * 100);
    if (cq !== this.cashQ || s.currency !== this.cur) {
      this.cashQ = cq;
      this.cur = s.currency;
      this.cashTxt.set(s.cash >= 10000 ? `${s.currency} ${Math.round(s.cash).toLocaleString('en-US')}` : fmtMoney(s.cash, s.currency));
    }
    // banner
    this.bannerTxt.set(s.banner);
    this.banner.set(s.banner !== '' && s.phase !== 'arrived');

    const ride = s.phase === 'ride';
    const p = s.passenger;
    // meter
    this.meter.set(ride);
    if (ride) {
      const fq = Math.round(s.fare * 100);
      if (fq !== this.fareQ) {
        this.fareQ = fq;
        this.fareTxt.set(fmtMoney(s.fare, s.currency));
      }
      const tk = Math.floor(s.tripTime) * 100000 + Math.round(s.tripDistance / 10);
      if (tk !== this.tripKey) {
        this.tripKey = tk;
        this.tripTxt.set(`${fmtKm(s.tripDistance)} · ${fmtClock(s.tripTime)}`);
      }
    }
    // passenger
    const showPax = !!p && (ride || s.phase === 'pickup');
    this.pax.set(showPax);
    if (p && showPax) {
      if (p.name !== this.paxName) {
        this.paxName = p.name;
        this.nameTxt.set(p.name);
        this.avatar.textContent = initials(p.name);
        this.avatar.style.background = AVATAR_COLORS[hash(p.name) % AVATAR_COLORS.length];
        this.lastSay = '';
      }
      if (p.trait !== this.trait) {
        this.trait = p.trait;
        this.traitEl.dataset.trait = p.trait;
      }
      this.traitTxt.set(p.traitLabel);
      const fi = Math.max(0, Math.min(4, Math.floor(p.mood * 5)));
      if (fi !== this.faceI) {
        const prev = this.faceI;
        this.faceI = fi;
        this.face.innerHTML = FACES[fi];
        this.face.dataset.mood = String(fi);
        this.face.setAttribute('aria-label', `Mood: ${MOOD_LABEL[fi]}`);
        for (let i = 0; i < 5; i++) this.moodSegs[i].classList.toggle('is-on', i <= fi);
        this.moodWrap.dataset.mood = String(fi);
        if (prev >= 0 && typeof this.face.animate === 'function')
          this.face.animate(fi < prev ? SHAKE : HOP, { duration: 480, easing: 'ease-out' });
      }
      if (p.say !== this.lastSay) {
        this.lastSay = p.say;
        if (p.say) {
          this.bubbleTxt.set(p.say);
          this.sayUntil = now + SAY_MS;
        }
      }
      this.bubbleOn.set(this.lastSay !== '' && now < this.sayUntil);
    } else this.bubbleOn.set(false);

    // destination / pickup distance
    const showDest = (ride && s.destination !== '') || (s.phase === 'pickup' && s.distanceToGo > 0);
    this.dest.set(showDest);
    if (showDest) {
      this.destLabel.set(ride ? 'To' : 'Pickup');
      this.destTxt.set(ride ? s.destination : 'waiting at the kerb');
      const dq = Math.round(s.distanceToGo / 10);
      if (dq !== this.destQ) {
        this.destQ = dq;
        this.destDist.set(s.distanceToGo > 0 ? fmtKm(s.distanceToGo) : '');
      }
    }

    // receipt
    const r = s.phase === 'arrived' ? s.receipt : null;
    this.receiptShow.set(!!r);
    if (r && (r !== this.receipt || this.receiptKey !== receiptKey(r))) {
      this.receipt = r;
      this.receiptKey = receiptKey(r);
      this.renderReceipt(r, s.currency);
    } else if (!r) this.receipt = null;
  }

  private renderReceipt(r: TripReceipt, cur: string): void {
    const up = r.ratingDelta >= 0;
    const stars = h('span', { class: 'wd-rc-stars', 'aria-label': `${r.stars} of 5 stars` });
    for (let i = 0; i < 5; i++) {
      const st = h('span', { class: 'wd-rc-star' + (i < Math.round(r.stars) ? ' is-on' : ''), html: `<svg viewBox="0 0 24 24" width="100%" height="100%"><path d="${STAR}"/></svg>` });
      st.style.animationDelay = `${0.25 + i * 0.16}s`;
      stars.append(st);
    }
    const row = (l: string, v: string, cls = '') => h('div', { class: 'wd-rc-row ' + cls }, h('span', { text: l }), h('span', { text: v }));
    this.receiptBox.replaceChildren();
    this.receiptBox.append(
      h('div', { class: 'wd-rc-head' }, h('span', { class: 'wd-rc-title', text: 'Trip complete' }), h('span', { class: 'wd-rc-sub', text: `${r.destination ? r.destination + ' · ' : ''}${fmtKm(r.distance)} · ${fmtClock(r.time)}` })),
      row('Fare', fmtMoney(r.fare, cur)),
      row('Tip', fmtMoney(r.tip, cur), r.tip > 0 ? 'is-tip' : ''),
      row('Total', fmtMoney(r.total, cur), 'is-total'),
      h(
        'div',
        { class: 'wd-rc-rate' },
        stars,
        h('span', { class: 'wd-rc-delta ' + (up ? 'is-up' : 'is-down'), text: `${up ? '▲' : '▼'} ${Math.abs(r.ratingDelta).toFixed(2)}` }),
      ),
    );
    if (r.comment) this.receiptBox.append(h('p', { class: 'wd-rc-comment', text: `“${r.comment}”` }));
  }
}

function receiptKey(r: TripReceipt): string {
  return `${r.total}|${r.stars}|${r.comment}`;
}

const SHAKE: Keyframe[] = [{ transform: 'translateX(0)' }, { transform: 'translateX(-3px) rotate(-8deg)' }, { transform: 'translateX(3px) rotate(8deg)' }, { transform: 'translateX(0)' }];
const HOP: Keyframe[] = [{ transform: 'scale(1)' }, { transform: 'scale(1.3) translateY(-2px)' }, { transform: 'scale(1)' }];
const RATING: string[] = [];
for (let i = 0; i <= 50; i++) RATING.push((i / 10).toFixed(1));

/** Examiner strip while the driving test runs. */
export class ExamStrip {
  readonly el: HTMLDivElement;
  private shown: Show;
  private task: T;
  private bar: HTMLElement;
  private q = -1;
  private faults: T;
  private faultN = -1;
  private faultEl: HTMLElement;
  private remark: T;
  private remarkShow: Show;
  private lastRemark = '';
  private remarkUntil = 0;
  private title: T;
  private head: HTMLElement;

  constructor() {
    const task = h('span', { class: 'wd-ex-task' });
    this.task = new T(task);
    this.bar = h('span', { class: 'wd-ex-bar-fill' });
    this.faultEl = h('span', { class: 'wd-ex-faults' });
    this.faults = new T(this.faultEl);
    const remarkT = h('span');
    this.remark = new T(remarkT);
    const remarkEl = h('div', { class: 'wd-ex-remark', 'aria-live': 'polite' }, h('span', { class: 'wd-ex-who', text: 'Examiner' }), remarkT);
    this.remarkShow = new Show(remarkEl);
    this.el = h(
      'div',
      { class: 'wd-ex', role: 'region', 'aria-label': 'Driving test' },
      (this.head = h('div', { class: 'wd-ex-head' }, h('span', { class: 'wd-lplate wd-lplate-sm', 'aria-hidden': 'true', text: 'L' }), h('span', { class: 'wd-ex-title' }), this.faultEl)),
      task,
      h('span', { class: 'wd-ex-bar' }, this.bar),
      remarkEl,
    );
    this.title = new T(this.head.querySelector('.wd-ex-title') as HTMLElement);
    this.shown = new Show(this.el);
    this.shown.set(false);
  }

  update(s: ExamHudState | null, now: number): void {
    if (!s || !s.active) {
      this.shown.set(false);
      return;
    }
    this.shown.set(true);
    const title = s.title ?? 'Driving test';
    if (title !== this.title.el.textContent) {
      this.title.set(title);
      this.el.setAttribute('aria-label', title);
    }
    this.task.set(s.task);
    const q = Math.round(Math.max(0, Math.min(1, s.progress)) * 200);
    if (q !== this.q) {
      this.q = q;
      this.bar.style.transform = `scaleX(${q / 200})`;
    }
    if (s.faults !== this.faultN) {
      const more = this.faultN >= 0 && s.faults > this.faultN;
      this.faultN = s.faults;
      this.faults.set(s.faults === 1 ? '1 fault' : `${s.faults} faults`);
      this.faultEl.classList.toggle('is-bad', s.faults > 0);
      if (more && typeof this.faultEl.animate === 'function') this.faultEl.animate(HOP, { duration: 450 });
    }
    if (s.remark !== this.lastRemark) {
      this.lastRemark = s.remark;
      if (s.remark) {
        this.remark.set(s.remark);
        this.remarkUntil = now + SAY_MS;
      }
    }
    this.remarkShow.set(this.lastRemark !== '' && now < this.remarkUntil);
  }
}
