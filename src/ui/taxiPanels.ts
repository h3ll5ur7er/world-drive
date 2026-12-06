/**
 * Taxi Worldwide sheets: driving-exam intro + result, career panel with the
 * fast-travel list of visited cities. Built on demand (not per frame).
 */
import type { CareerProfile, ExamResult, VisitedPlace } from '../taxi/types';
import { h, svg, ICONS } from './dom';

export function examIntroBody(onStart: () => void, onSkip: () => void): HTMLElement {
  const start = h('button', { class: 'wd-btn wd-btn-primary wd-btn-wide wd-ex-go', type: 'button' }, svg(ICONS.play), h('span', { text: 'Start the test' }));
  start.addEventListener('click', onStart);
  const skip = h('button', { class: 'wd-btn wd-btn-ghost wd-btn-wide', type: 'button', text: 'Skip — start with a provisional rating' });
  skip.addEventListener('click', onSkip);
  const li = (t: string, s: string) => h('li', null, h('b', { text: t }), h('span', { text: s }));
  return h(
    'div',
    { class: 'wd-view wd-exi' },
    h('div', { class: 'wd-exi-hero' }, h('span', { class: 'wd-lplate wd-lplate-lg', 'aria-hidden': 'true', text: 'L' }), h('p', { text: 'Before you get a taxi licence, an examiner rides along for a short practical test on the streets around you.' })),
    h(
      'ul',
      { class: 'wd-exi-list' },
      li('Follow the sat-nav', ' — the examiner gives you a route; stay on it and in your lane.'),
      li('Obey signs and limits', ' — speed limits, stop signs, traffic lights and right of way.'),
      li('Indicate and check', ' — signal before every turn and lane change.'),
      li('Emergency stop and parking', ' — stop quickly when asked, then park neatly.'),
    ),
    h('p', { class: 'wd-exi-note', text: 'Your score becomes your starting taxi rating — the better you drive, the better the fares.' }),
    h('div', { class: 'wd-exi-actions' }, start, skip),
  );
}

/** Flight-school intro: one free lesson with an instructor; "Start the lesson (free)" / "Not now". */
export function lessonIntroBody(onStart: () => void, onSkip: () => void): HTMLElement {
  const start = h('button', { class: 'wd-btn wd-btn-primary wd-btn-wide wd-ex-go', type: 'button' }, svg(ICONS.play), h('span', { text: 'Start the lesson (free)' }));
  start.addEventListener('click', onStart);
  const skip = h('button', { class: 'wd-btn wd-btn-ghost wd-btn-wide', type: 'button', text: 'Not now' });
  skip.addEventListener('click', onSkip);
  const li = (t: string, s: string) => h('li', null, h('b', { text: t }), h('span', { text: s }));
  return h(
    'div',
    { class: 'wd-view wd-exi' },
    h(
      'div',
      { class: 'wd-exi-hero' },
      h('span', { class: 'wd-lplate wd-lplate-lg wd-lplate-fly', 'aria-hidden': 'true', html: PLANE_ICON }),
      h('p', { text: 'An instructor takes you through one free lesson in the school’s trainer — about 5 minutes.' }),
    ),
    h(
      'ul',
      { class: 'wd-exi-list' },
      li('Take-off', ' — line up, full power, rotate and climb away.'),
      li('Climbing and turning', ' — hold a heading and an altitude, fly coordinated turns.'),
      li('The autopilot', ' — let it hold the aircraft while you plan ahead.'),
      li('Approach and landing', ' — line up with the runway, slow down and touch down.'),
    ),
    h('p', { class: 'wd-exi-note', text: 'You cannot damage anything: a crash just restarts that part of the lesson.' }),
    h('div', { class: 'wd-exi-actions' }, start, skip),
  );
}

/** Result sheet of the flight lesson: score, verdict and items (no taxi rating); retry is optional. */
export function lessonResultBody(r: ExamResult, onClose: () => void, onRetry?: () => void): HTMLElement {
  const el = examResultBody(r, onClose, { label: 'Back to the apron', rating: false });
  if (onRetry) {
    const again = h('button', { class: 'wd-btn wd-btn-ghost wd-btn-wide', type: 'button' }, svg(ICONS.reset), h('span', { text: 'Fly the lesson again' }));
    again.addEventListener('click', onRetry);
    el.append(again);
  }
  return el;
}

export function examResultBody(r: ExamResult, onClose: () => void, opt: { label?: string; rating?: boolean } = {}): HTMLElement {
  const go = h('button', { class: 'wd-btn wd-btn-primary wd-btn-wide', type: 'button' }, svg(ICONS.play), h('span', { text: opt.label ?? 'Start working' }));
  go.addEventListener('click', onClose);
  const rows = h('div', { class: 'wd-exr-items', role: 'table', 'aria-label': 'Test items' });
  for (const it of r.items) {
    const f = it.max > 0 ? it.score / it.max : 1;
    const bar = h('span', { class: 'wd-exr-bar' }, h('span', { class: 'wd-exr-bar-fill' }));
    (bar.firstElementChild as HTMLElement).style.transform = `scaleX(${Math.max(0, Math.min(1, f))})`;
    rows.append(
      h(
        'div',
        { class: 'wd-exr-row' + (f >= 0.8 ? ' is-good' : f >= 0.5 ? ' is-mid' : ' is-bad'), role: 'row' },
        h('span', { class: 'wd-exr-label', role: 'cell', text: it.label }),
        h('span', { class: 'wd-exr-pts', role: 'cell', text: `${it.score}/${it.max}` }),
        bar,
        it.note ? h('span', { class: 'wd-exr-note', role: 'cell', text: it.note }) : null,
      ),
    );
  }
  const stars = h('span', { class: 'wd-exr-stars', 'aria-hidden': 'true' });
  for (let i = 0; i < 5; i++) {
    const fill = Math.max(0, Math.min(1, r.rating - i));
    const s = h('span', { class: 'wd-exr-star', html: '<svg viewBox="0 0 24 24" width="100%" height="100%"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z"/></svg>' });
    s.style.setProperty('--f', String(fill));
    stars.append(s);
  }
  return h(
    'div',
    { class: 'wd-view wd-exr' },
    h(
      'div',
      { class: 'wd-exr-top' + (r.passed ? ' is-pass' : ' is-fail') },
      h('span', { class: 'wd-exr-score' }, h('b', { text: String(Math.round(r.score)) }), h('small', { text: '/100' })),
      h('span', { class: 'wd-exr-verdict' }, h('span', { class: 'wd-exr-badge', text: r.passed ? 'PASSED' : 'NOT PASSED' }), h('span', { class: 'wd-exr-vtext', text: r.verdict })),
    ),
    rows,
    opt.rating === false ? null : h('div', { class: 'wd-exr-rating' }, h('span', { text: 'Starting taxi rating' }), stars, h('b', { text: r.rating.toFixed(1) })),
    go,
  );
}

/** Career panel content; `onTravel` fast-travels to a visited city. */
export function careerBody(p: CareerProfile | null, cur: string, onTravel: (v: VisitedPlace) => void): HTMLElement {
  const el = h('div', { class: 'wd-view wd-career' });
  if (!p) {
    el.append(h('p', { class: 'wd-career-empty', text: 'Your taxi career starts with the driving test on your first drive.' }));
    return el;
  }
  const stat = (l: string, v: string) => h('div', { class: 'wd-cs' }, h('span', { class: 'wd-cs-v', text: v }), h('span', { class: 'wd-cs-l', text: l }));
  el.append(
    h(
      'div',
      { class: 'wd-career-stats' },
      stat('Rating', p.licensed ? `★ ${p.rating.toFixed(1)}` : '—'),
      stat('Cash', `${cur} ${p.cash.toFixed(2)}`),
      stat('Trips', String(p.trips)),
      stat('Distance', `${p.distanceKm.toFixed(1)} km`),
      stat('Driving test', !p.licensed ? 'Not taken' : p.examScore < 0 ? 'Skipped' : `${Math.round(p.examScore)}/100`),
      stat('Rated rides', String(p.ratedTrips)),
    ),
    h('h3', { class: 'wd-mini-title wd-career-h', text: 'Visited cities — fast travel' }),
  );
  if (!p.visited.length) {
    el.append(h('p', { class: 'wd-career-empty', text: 'No cities yet. Finish a fare somewhere and the city appears here — then you can jump straight back to work there.' }));
    return el;
  }
  const list = h('div', { class: 'wd-career-list', role: 'list' });
  const sorted = [...p.visited].sort((a, b) => b.trips - a.trips);
  for (const v of sorted) {
    const b = h(
      'button',
      { class: 'wd-career-city', type: 'button', role: 'listitem', title: `Fast travel to ${v.name}` },
      svg(ICONS.globe),
      h('span', { class: 'wd-career-cname', text: v.name }),
      h('span', { class: 'wd-career-trips', text: v.trips === 1 ? '1 trip' : `${v.trips} trips` }),
      h('span', { class: 'wd-career-go', text: 'Travel' }),
    );
    b.addEventListener('click', () => onTravel(v));
    list.append(b);
  }
  el.append(list);
  return el;
}

/** Small walking glyph for the on-foot indicator. */
export const WALK_ICON =
  '<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="13" cy="4" r="2" fill="currentColor"/><path d="M10 21l2-6 3 3v4M8 12l2-4 4 1 2 4 3 1M12 15l-1-6"/></svg>';

/** Small aeroplane glyph (flight-school sheets). */
export const PLANE_ICON =
  '<svg viewBox="0 0 24 24" width="70%" height="70%" fill="currentColor"><path d="M21 15.5v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0v5l-8 5v2l8-2.5v5l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg>';

/** Yellow taxi roof sign used for the branding. */
export function taxiSign(cls = ''): HTMLElement {
  return h('span', { class: 'wd-taxisign ' + cls, 'aria-hidden': 'true' }, h('span', { text: 'TAXI' }));
}
