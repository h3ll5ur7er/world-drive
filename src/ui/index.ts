/**
 * World Drive UI: start screen + location picker, loading overlay, driving HUD,
 * minimap / big map, pause menu, settings, controls help, toasts, attribution.
 * Plain DOM + CSS + canvas. See the module report for integration notes.
 */
import './style.css';
import type { Settings, VehicleTelemetry } from '../core/types';
import { latToMercY, lonToMercX } from '../core/geo';
import { h, svg, ICONS, lPlate, fmtCoord, focusables } from './dom';
import { Hud } from './hud';
import { LocationPicker } from './locationPicker';
import { MapView, type MapMarkers } from './mapView';
import { SettingsPanel, TRANSMISSIONS, controlsPanel, controlsSummary } from './panels';
import { loadSettings, saveSettings, validateSettings } from './settings';
import { NavCard } from './navCard';
import { FLAG_ICON, NAV_ICON, ROUTE_ICON } from './navIcons';
import type { NavGuidance, NavPlace } from '../nav';
import { ROUTING_ATTRIBUTION } from '../nav/osrm';
import type { CareerProfile, ExamHudState, ExamResult, TaxiHudState, TaxiUi } from '../taxi/types';
import { ExamStrip, TaxiHud } from './taxiHud';
import { GARAGE_ICON, GaragePanel } from './garage';
import type { FlightHudState, FlightUi } from '../flight/types';
import { FlightHud } from './flightHud';
import { CruiseView, FlightPlanner, type CruiseState } from './flightPanels';
import type { GarageUi, GarageView } from '../garage/types';
import { PLANE_ICON, careerBody, examIntroBody, examResultBody, lessonIntroBody, lessonResultBody, taxiSign } from './taxiPanels';

export { loadSettings, saveSettings };

export interface Place {
  lat: number;
  lon: number;
  name: string;
}

export interface UICallbacks {
  onStart(place: Place): void;
  onTeleport(place: Place): void;
  onSettingsChange(s: Settings, key: keyof Settings): void;
  onPauseChange(paused: boolean): void;
  onResetCar(): void;
  /** "Navigate here" from the map / location picker; null = cancel navigation */
  onNavigate?(place: Place | null): void;
  /** G while the flight instruments are shown */
  onFlightPlan?(): void;
  /** touch devices: the contextual prompt ("F — get in") was tapped; should do what the key does */
  onPromptAction?(): void;
  /** pause menu "Flight school" (button shown only when set); the menu closes first */
  onFlightSchool?(): void;
  /** pause menu "Dev console" (small button at the bottom, shown only when set); the menu closes first */
  onDevConsole?(): void;
}

export interface HudFrame {
  tel: VehicleTelemetry;
  lat: number;
  lon: number;
  headingDeg: number;
  roadName: string;
  placeName: string;
  fps: number;
  hint: string;
  /** the driver is walking: hide the driving instruments */
  onFoot?: boolean;
  /** speed limit at the car in m/s (0 or undefined = unknown) and whether the driver is over it */
  speedLimit?: number;
  speeding?: boolean;
}

type PauseView = 'main' | 'settings' | 'controls' | 'location' | 'navigate' | 'career' | 'garage';

function isEditable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  if (t instanceof HTMLInputElement) return !['checkbox', 'radio', 'range', 'button', 'submit'].includes(t.type);
  return false;
}

export class UI implements TaxiUi, GarageUi, FlightUi {
  private root: HTMLElement;
  private cb: UICallbacks;
  private settings: Settings;
  private hud: Hud;

  // layers
  private startEl: HTMLElement;
  private loadingEl: HTMLElement;
  private loadBar: HTMLElement;
  private loadLabel: HTMLElement;
  private loadPct: HTMLElement;
  private pauseEl: HTMLElement;
  private pauseSheet: HTMLElement;
  private pauseTitle: HTMLElement;
  private pauseBack: HTMLButtonElement;
  private pauseViews: Record<PauseView, HTMLElement>;
  private pauseView: PauseView = 'main';
  private bigEl: HTMLElement;
  private bigMap: MapView;
  private bigPinTxt: HTMLElement;
  private bigGo: HTMLButtonElement;
  private bigPin: { mx: number; my: number; lat: number; lon: number } | null = null;
  private bigCar = { mx: 0.5, my: 0.5, heading: 0 };
  private toastsEl: HTMLElement;
  private attrEl: HTMLElement;
  private attrBase = '';

  // navigation
  private navCard: NavCard;
  private navPicker: LocationPicker | null = null;
  private navEndItem!: HTMLButtonElement;
  private navEndSub!: HTMLElement;
  private bigNav: HTMLButtonElement;
  private bigEnd: HTMLButtonElement;
  private bigFit: HTMLButtonElement;
  private navRoute: Float64Array | null = null;
  private navDest: { mx: number; my: number; place: NavPlace } | null = null;
  private navFrom = 0;

  // taxi career
  private taxiHud = new TaxiHud();
  private examStrip = new ExamStrip();
  private txOn = false;
  private examOn = false;
  private promptEl!: HTMLElement;
  private promptKey!: HTMLElement;
  private promptLabel!: HTMLElement;
  private promptText = '';
  private modalEl!: HTMLElement;
  private modalSheet!: HTMLElement;
  private modalTitle!: HTMLElement;
  private modalIcon!: HTMLElement;
  private modalBody!: HTMLElement;
  private modalOpen = false;
  private modalEsc: (() => void) | null = null;
  private career: CareerProfile | null = null;
  private currency = 'CHF';
  private careerKey = '';
  private garage = new GaragePanel();
  private flight = new FlightHud();
  private flightOn = false;
  private cruise = new CruiseView();
  private planner: FlightPlanner | null = null;

  private startPicker: LocationPicker;
  private pausePicker: LocationPicker | null = null;
  private settingsPanels: SettingsPanel[] = [];
  private startTrans: HTMLInputElement[] = [];

  private menuOpen = false;
  private mapOpen = false;
  private wasPaused = false;
  private hudOn = false;
  private startOn = false;
  private loadingOn = false;
  private lastEsc = 0;
  private lastToggle = 0;
  private restoreFocus: HTMLElement | null = null;
  private carLat = NaN;
  private carLon = NaN;
  private loadShown = -1;

  constructor(root: HTMLElement, settings: Settings, cb: UICallbacks) {
    this.root = root;
    this.cb = cb;
    this.settings = validateSettings(settings);
    root.classList.add('wd-root');
    try {
      if (matchMedia('(pointer: coarse)').matches) root.classList.add('wd-touch');
    } catch {
      /* ignore */
    }
    // some phones report a fine primary pointer: switch to the touch layout on the first real touch
    if (!root.classList.contains('wd-touch')) window.addEventListener('pointerdown', this.onFirstTouch, true);

    this.hud = new Hud(
      () => this.setPaused(true),
      () => this.toggleBigMap(),
    );
    this.hud.el.hidden = true;
    this.navCard = new NavCard(() => this.endNavigation());
    this.hud.el.append(this.navCard.el);
    this.hud.el.append(h('div', { class: 'wd-tx-col' }, this.examStrip.el, this.taxiHud.el));
    this.hud.el.append(this.flight.el);
    this.buildPrompt();
    this.buildModal();

    this.startPicker = new LocationPicker({ initial: { lat: 46.7548, lon: 7.6296, name: 'Thun, Switzerland' }, idPrefix: 'wd-sp', onSubmit: () => this.drive() });
    this.startEl = this.buildStart();
    this.startEl.hidden = true;

    // loading
    this.loadBar = h('span', { class: 'wd-load-fill' });
    this.loadLabel = h('span', { class: 'wd-load-label' });
    this.loadPct = h('span', { class: 'wd-load-pct' });
    this.loadingEl = h(
      'div',
      { class: 'wd-layer wd-loading', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': 'Loading' },
      h(
        'div',
        { class: 'wd-load-card' },
        h('div', { class: 'wd-load-road', 'aria-hidden': 'true' }, h('span')),
        h('div', { class: 'wd-load-row' }, this.loadLabel, this.loadPct),
        h('div', { class: 'wd-load-track' }, this.loadBar),
      ),
    );
    this.loadingEl.hidden = true;

    // pause
    this.pauseTitle = h('h2', { class: 'wd-sheet-title', id: 'wd-pause-title', text: 'Paused' });
    this.pauseBack = h('button', { class: 'wd-iconbtn', type: 'button', 'aria-label': 'Back' }, svg(ICONS.back));
    this.pauseBack.addEventListener('click', () => this.setPauseView('main'));
    const closeBtn = h('button', { class: 'wd-iconbtn', type: 'button', 'aria-label': 'Resume driving' }, svg(ICONS.close));
    closeBtn.addEventListener('click', () => this.setPaused(false));
    this.pauseViews = {
      main: this.buildPauseMain(),
      settings: this.buildSettingsView(),
      controls: h('div', { class: 'wd-view' }, controlsPanel([
        { label: 'Big map', key: 'M', group: 'View & game' },
        { label: 'Navigate to…', key: 'G', group: 'View & game' },
        { label: 'Taxi: pick up a fare — stop right next to a waving passenger', key: 'Stop', group: 'Driving' },
        { label: 'Taxi: drop off — stop at the destination, the meter stops by itself', key: 'Stop', group: 'Driving' },
        { label: 'Taxi: smooth, legal driving keeps passengers happy (and tipping)', key: '★', group: 'Driving' },
      ])),
      location: h('div', { class: 'wd-view wd-view-loc' }),
      navigate: h('div', { class: 'wd-view wd-view-loc wd-view-nav' }),
      career: h('div', { class: 'wd-view-wrap' }),
      garage: h('div', { class: 'wd-view-wrap' }),
    };
    this.pauseSheet = h(
      'div',
      { class: 'wd-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wd-pause-title' },
      h('header', { class: 'wd-sheet-head' }, this.pauseBack, this.pauseTitle, closeBtn),
      h('div', { class: 'wd-sheet-body' }, ...Object.values(this.pauseViews)),
    );
    this.pauseEl = h('div', { class: 'wd-layer wd-pause' }, this.pauseSheet);
    this.pauseEl.addEventListener('pointerdown', (e) => {
      if (e.target === this.pauseEl) this.setPaused(false);
    });
    this.pauseEl.hidden = true;

    // big map
    this.bigMap = new MapView({
      minZoom: 3,
      maxZoom: 19,
      label: 'Map. Drag to pan, plus and minus to zoom, click or press Enter to choose a point to navigate or teleport to.',
      onPick: (lat, lon) => this.setBigPin(lat, lon),
    });
    this.bigPinTxt = h('span', { class: 'wd-big-pin', text: 'Click the map to choose a point' });
    this.bigGo = h('button', { class: 'wd-btn wd-btn-ghost', type: 'button', disabled: true }, svg(ICONS.target), h('span', { text: 'Teleport here' }));
    this.bigGo.addEventListener('click', () => this.teleportBig());
    this.bigNav = h('button', { class: 'wd-btn wd-btn-primary', type: 'button', disabled: true }, svg(NAV_ICON), h('span', { text: 'Navigate here' }));
    this.bigNav.addEventListener('click', () => this.navigateBig());
    this.bigEnd = h('button', { class: 'wd-btn wd-btn-ghost wd-btn-end', type: 'button', hidden: true }, svg(ICONS.close), h('span', { text: 'End navigation' }));
    this.bigEnd.addEventListener('click', () => this.endNavigation());
    this.bigFit = h('button', { class: 'wd-btn wd-btn-ghost', type: 'button', hidden: true, title: 'Show the whole route' }, svg(ROUTE_ICON), h('span', { text: 'Route' }));
    this.bigFit.addEventListener('click', () => this.fitRoute());
    const center = h('button', { class: 'wd-btn wd-btn-ghost', type: 'button' }, svg(ICONS.locate), h('span', { text: 'Centre on car' }));
    center.addEventListener('click', () => this.centreBig());
    const bigClose = h('button', { class: 'wd-iconbtn', type: 'button', 'aria-label': 'Close map (M)' }, svg(ICONS.close));
    bigClose.addEventListener('click', () => this.toggleBigMap(false));
    this.bigEl = h(
      'div',
      { class: 'wd-layer wd-big' },
      h(
        'div',
        { class: 'wd-big-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Map' },
        h('header', { class: 'wd-sheet-head' }, h('span', { class: 'wd-head-ico' }, svg(ICONS.map)), h('h2', { class: 'wd-sheet-title', text: 'Map' }), bigClose),
        h('div', { class: 'wd-big-map' }, this.bigMap.el),
        h('footer', { class: 'wd-big-foot' }, this.bigPinTxt, h('span', { class: 'wd-grow' }), this.bigEnd, this.bigFit, center, this.bigGo, this.bigNav),
      ),
    );
    this.bigEl.addEventListener('pointerdown', (e) => {
      if (e.target === this.bigEl) this.toggleBigMap(false);
    });
    this.bigEl.hidden = true;

    this.toastsEl = h('div', { class: 'wd-toasts', 'aria-live': 'polite' });
    this.attrEl = h('div', { class: 'wd-attr' });
    // phones: the credits sit collapsed to one line; a tap shows them in full (links stay usable once open)
    this.attrEl.addEventListener('click', (e) => {
      if (!this.root.classList.contains('wd-touch')) return;
      const open = this.attrEl.classList.contains('is-open');
      if (!open && e.target instanceof HTMLAnchorElement) e.preventDefault();
      this.attrEl.classList.toggle('is-open', !open);
    });

    root.append(this.hud.el, this.cruise.el, this.startEl, this.pauseEl, this.bigEl, this.modalEl, this.loadingEl, this.toastsEl, this.attrEl);
    this.applySettings();

    window.addEventListener('keydown', this.onKeyCapture, true);
    root.addEventListener('keydown', this.isolateTyping);
    root.addEventListener('keyup', this.isolateTyping);
  }

  // ───────────────────────── public API ─────────────────────────

  get paused(): boolean {
    return this.menuOpen || this.mapOpen || this.modalOpen;
  }

  // ───── taxi career (contracts in src/taxi/types.ts) ─────

  /** Taxi HUD; called every frame with an object mutated in place (null hides it). */
  setTaxi(state: TaxiHudState | null): void {
    if (state) this.currency = state.currency;
    this.taxiHud.update(state, performance.now());
    this.syncTxClass(!!state && state.phase !== 'off');
  }

  /** Examiner strip while the driving test runs (null hides it). */
  setExam(state: ExamHudState | null): void {
    this.examStrip.update(state, performance.now());
    const ex = !this.examStrip.el.hidden;
    if (ex !== this.examOn) {
      this.examOn = ex;
      this.hud.el.classList.toggle('is-exam', ex);
    }
    if (state && state.active) this.syncTxClass(true);
  }

  /** Modal before the first drive: explain the test; "Start the test" / "Skip". */
  showExamIntro(onStart: () => void, onSkip: () => void): void {
    const close = (fn: () => void) => () => {
      this.closeModal();
      fn();
    };
    this.openModal('Your taxi licence: driving test', examIntroBody(close(onStart), close(onSkip)), null, 'intro');
  }

  /** Result sheet of the driving test; "Start working" → onClose. */
  showExamResult(result: ExamResult, onClose: () => void): void {
    const done = () => {
      this.closeModal();
      onClose();
    };
    this.openModal(result.passed ? 'Driving test passed' : 'Driving test result', examResultBody(result, done), done, 'result');
  }

  /** Flight school: offer one free lesson with an instructor; "Start the lesson (free)" / "Not now". */
  showLessonIntro(onStart: () => void, onSkip: () => void): void {
    const close = (fn: () => void) => () => {
      this.closeModal();
      fn();
    };
    this.openModal('Flight school', lessonIntroBody(close(onStart), close(onSkip)), close(onSkip), 'intro', 'plane');
  }

  /** Result of the flight lesson: "Back to the apron" → onClose (also Esc), optional "Fly the lesson again" → onRetry. */
  showLessonResult(result: ExamResult, onClose: () => void, onRetry?: () => void): void {
    const done = () => {
      this.closeModal();
      onClose();
    };
    const retry = onRetry
      ? () => {
          this.closeModal();
          onRetry();
        }
      : undefined;
    this.openModal(result.passed ? 'Flight lesson passed' : 'Flight lesson result', lessonResultBody(result, done, retry), done, 'result', 'plane');
  }

  /** Career data: pause-menu panel, fast-travel list, start-screen chips. */
  setCareer(profile: CareerProfile): void {
    // called often: only react to real changes (keeps focus / scroll in the open panel)
    const key = JSON.stringify(profile);
    if (key === this.careerKey) return;
    this.careerKey = key;
    this.career = profile;
    this.startPicker.setVisited(profile.visited);
    this.pausePicker?.setVisited(profile.visited);
    this.careerItem.hidden = false;
    if (this.menuOpen && this.pauseView === 'career') this.renderCareer();
  }

  /** Garage / shop contents (called every ~2 s and after purchases; diffed by content). */
  setGarage(view: GarageView, actions: { buy(id: string): void; select(id: string): void }): void {
    this.garage.update(view, actions);
  }

  // ───── flying (contracts in src/flight/types.ts) ─────

  /** Flight instruments (every frame, state mutated in place); null shows the driving cluster again. */
  setFlight(state: FlightHudState | null): void {
    this.flight.update(state, this.settings.units);
    const on = !!state;
    if (on !== this.flightOn) {
      this.flightOn = on;
      this.hud.el.classList.toggle('is-flight', on);
    }
  }

  /** Modal flight planner; onPick(iata) or onPick(null) when cancelled. */
  showFlightPlanner(from: { lat: number; lon: number; iata: string }, onPick: (iata: string | null) => void): void {
    this.planner?.dispose();
    let finished = false;
    const done = (iata: string | null) => {
      if (finished) return;
      finished = true;
      this.closeModal();
      this.planner?.dispose();
      this.planner = null;
      onPick(iata);
    };
    const p = new FlightPlanner(from, this.settings.units !== 'mph', done);
    this.planner = p;
    this.openModal('Flight plan — where to?', p.el, () => done(null), 'planner');
    requestAnimationFrame(() => this.planner === p && p.focus());
  }

  /** Full-screen en-route view while the cruise is fast-forwarded (null hides it). */
  setCruise(state: CruiseState | null): void {
    this.cruise.update(state);
  }

  /** Contextual on-foot prompt, e.g. 'F — get in' ('' hides it). Called every frame. */
  setPrompt(text: string): void {
    if (text === this.promptText) return;
    this.promptText = text;
    if (!text) {
      this.promptEl.hidden = true;
      return;
    }
    // "F — get in" → key cap + label
    const m = /^\s*([A-Za-z0-9]{1,6})\s*[—–:-]\s*(.+)$/.exec(text) ?? /^Press\s+([A-Za-z0-9]{1,6})\s+to\s+(.+)$/i.exec(text);
    const key = m ? m[1].toUpperCase() : '';
    const label = m ? m[2] : text;
    this.promptKey.textContent = key;
    this.promptKey.hidden = !key;
    this.promptLabel.textContent = label.charAt(0).toUpperCase() + label.slice(1);
    this.promptEl.hidden = false;
  }

  private syncTxClass(on: boolean): void {
    const v = on || this.examStrip.el.hidden === false;
    if (v === this.txOn) return;
    this.txOn = v;
    this.hud.el.classList.toggle('is-taxi', v);
    this.root.classList.toggle('wd-taxi-on', v);
  }

  private buildPrompt(): void {
    this.promptKey = h('span', { class: 'wd-prompt-key' });
    this.promptLabel = h('span', { class: 'wd-prompt-label' });
    const tap = h('span', { class: 'wd-prompt-tap', text: 'Tap' });
    this.promptEl = h('button', { class: 'wd-prompt', type: 'button', hidden: true, tabindex: -1 }, this.promptKey, tap, this.promptLabel);
    this.promptEl.addEventListener('click', () => this.cb.onPromptAction?.());
    this.hud.el.append(this.promptEl);
  }

  private buildModal(): void {
    this.modalTitle = h('h2', { class: 'wd-sheet-title', id: 'wd-modal-title' });
    this.modalBody = h('div', { class: 'wd-sheet-body' });
    this.modalSheet = h(
      'div',
      { class: 'wd-sheet wd-modal-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wd-modal-title' },
      h('header', { class: 'wd-sheet-head' }, (this.modalIcon = h('span', { class: 'wd-head-ico' })), this.modalTitle),
      this.modalBody,
    );
    this.modalEl = h('div', { class: 'wd-layer wd-pause wd-modal' }, this.modalSheet);
    this.modalEl.hidden = true;
  }

  private openModal(title: string, body: HTMLElement, onEsc: (() => void) | null, kind: string, icon: 'taxi' | 'plane' = 'taxi'): void {
    if (this.modalIcon.dataset.icon !== icon) {
      this.modalIcon.dataset.icon = icon;
      this.modalIcon.replaceChildren(icon === 'plane' ? h('span', { class: 'wd-lplate wd-lplate-fly', html: PLANE_ICON }) : taxiSign('wd-taxisign-xs'));
    }
    if (this.mapOpen) this.closeBig(false);
    if (this.menuOpen) {
      this.menuOpen = false;
      this.pauseEl.hidden = true;
    }
    this.restoreFocus = document.activeElement instanceof HTMLElement && !this.root.contains(document.activeElement) ? document.activeElement : null;
    this.modalTitle.textContent = title;
    this.modalBody.replaceChildren(body);
    this.modalSheet.dataset.kind = kind;
    this.modalEsc = onEsc;
    this.modalOpen = true;
    this.modalEl.hidden = false;
    this.emitPause();
    requestAnimationFrame(() => {
      if (!this.modalOpen) return;
      const f = focusables(this.modalSheet);
      (f.find((x) => x.classList.contains('wd-btn-primary')) ?? f[0])?.focus();
    });
  }

  private closeModal(): void {
    if (!this.modalOpen) return;
    this.modalOpen = false;
    this.modalEsc = null;
    this.modalEl.hidden = true;
    this.modalBody.replaceChildren();
    this.blurInside();
    this.emitPause();
  }

  private careerItem!: HTMLButtonElement;

  private renderCareer(): void {
    this.pauseViews.career.replaceChildren(
      careerBody(this.career, this.currency, (v) => {
        this.setPaused(false);
        this.cb.onTeleport({ lat: v.lat, lon: v.lon, name: v.name });
      }),
    );
  }

  showStartMenu(initial: Place): void {
    this.startPicker.setPlace(initial, 15);
    this.showHud(false);
    this.closeOverlaysForStart();
    this.startOn = true;
    this.startEl.hidden = false;
    this.startPicker.refresh();
    this.syncStartTrans();
    requestAnimationFrame(() => {
      if (!this.startEl.hidden && !this.loadingOn) this.startPicker.focusSearch();
    });
  }

  showLoading(progress: number, label: string): void {
    const p = Math.max(0, Math.min(1, progress || 0));
    if (!this.loadingOn) {
      // a scene reload (teleport, car delivery) ends any open menu
      if (this.menuOpen) {
        this.menuOpen = false;
        this.pauseEl.hidden = true;
        this.emitPause();
      }
      this.loadingOn = true;
      this.loadingEl.hidden = false;
      this.blurInside();
    }
    const q = Math.round(p * 1000);
    if (q !== this.loadShown) {
      this.loadShown = q;
      this.loadBar.style.transform = `scaleX(${p})`;
      this.loadPct.textContent = `${Math.round(p * 100)} %`;
      this.loadingEl.setAttribute('aria-valuenow', String(Math.round(p * 100)));
    }
    if (this.loadLabel.textContent !== label) this.loadLabel.textContent = label;
  }

  hideLoading(): void {
    this.loadingOn = false;
    this.loadingEl.hidden = true;
    this.loadShown = -1;
  }

  showHud(on: boolean): void {
    this.hudOn = on;
    if (on) {
      this.startOn = false;
      this.startEl.hidden = true;
    }
    this.hud.el.hidden = !on;
    if (!on && this.mapOpen) this.toggleBigMap(false);
  }

  setPaused(paused: boolean): void {
    if (paused === this.menuOpen) return;
    if (paused && (this.startOn || this.modalOpen)) return;
    if (paused && this.mapOpen) this.closeBig(false);
    this.menuOpen = paused;
    if (paused) {
      this.restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.pauseEl.hidden = false;
      this.setPauseView('main');
    } else {
      this.pauseEl.hidden = true;
      this.blurInside();
    }
    this.emitPause();
  }

  togglePause(): void {
    const now = performance.now();
    // the same Esc keypress was already handled by our own key listener
    if (now - this.lastEsc < 80) return;
    this.lastToggle = now;
    if (this.startOn || this.modalOpen) return;
    if (this.mapOpen) {
      this.toggleBigMap(false);
      return;
    }
    if (this.menuOpen && this.pauseView !== 'main') {
      // typing in the location search must not close the menu (P key)
      if (isEditable(document.activeElement)) return;
      this.setPauseView('main');
      return;
    }
    this.setPaused(!this.menuOpen);
  }

  /** Open/close the big north-up map (also bound to the M key). */
  toggleBigMap(open?: boolean): void {
    const want = open ?? !this.mapOpen;
    if (want === this.mapOpen) return;
    if (want) {
      if (!this.hudOn || this.startOn || this.loadingOn || this.modalOpen) return;
      if (this.menuOpen) {
        this.menuOpen = false;
        this.pauseEl.hidden = true;
      }
      this.mapOpen = true;
      this.bigEl.hidden = false;
      this.bigPin = null;
      this.bigMap.markers = this.bigMarkers();
      this.bigGo.disabled = true;
      this.bigNav.disabled = true;
      this.bigPinTxt.textContent = 'Click the map to choose a point';
      if (Number.isFinite(this.carLat)) this.bigMap.setView(this.carLat, this.carLon, 15);
      this.bigMap.requestDraw();
      requestAnimationFrame(() => this.bigMap.focus());
      this.emitPause();
    } else {
      this.closeBig(true);
    }
  }

  update(frame: HudFrame, dt: number): void {
    this.carLat = frame.lat;
    this.carLon = frame.lon;
    const c = this.bigCar;
    const mx = lonToMercX(frame.lon);
    const my = latToMercY(frame.lat);
    const changed = Math.abs(mx - c.mx) > 1e-9 || Math.abs(my - c.my) > 1e-9 || Math.abs(frame.headingDeg - c.heading) > 0.5;
    c.mx = mx;
    c.my = my;
    c.heading = frame.headingDeg;
    if (this.mapOpen && changed) this.bigMap.requestDraw();
    if (this.hudOn) this.hud.update(frame, dt);
  }

  toast(text: string, ms = 2600, kind: 'info' | 'warn' = 'info'): void {
    // the same message again while it is still visible: refresh it (with a ×n counter) instead of stacking duplicates
    for (const t of this.toastList) {
      if (t.text === text && t.kind === kind && !t.out) {
        t.count++;
        t.countEl.textContent = `×${t.count}`;
        t.countEl.hidden = false;
        t.el.classList.remove('is-bump');
        void t.el.offsetWidth;
        t.el.classList.add('is-bump');
        this.scheduleToast(t, ms);
        return;
      }
    }
    const countEl = h('span', { class: 'wd-toast-n', hidden: true });
    const el = h(
      'div',
      { class: `wd-toast is-${kind}`, role: kind === 'warn' ? 'alert' : 'status' },
      kind === 'warn' ? h('span', { class: 'wd-toast-ico', 'aria-hidden': 'true', text: '!' }) : null,
      h('span', { class: 'wd-toast-t', text }),
      countEl,
    );
    const t = { el, text, kind, count: 1, countEl, timer: 0, out: false };
    this.toastList.push(t);
    this.toastsEl.append(el);
    // at most 3 on screen: the oldest goes first
    while (this.toastList.length > 3) this.dropToast(this.toastList[0], true);
    requestAnimationFrame(() => el.classList.add('is-in'));
    this.scheduleToast(t, ms);
  }

  private toastList: { el: HTMLElement; text: string; kind: string; count: number; countEl: HTMLElement; timer: number; out: boolean }[] = [];

  private scheduleToast(t: UI['toastList'][number], ms: number): void {
    clearTimeout(t.timer);
    t.timer = window.setTimeout(() => this.dropToast(t, false), ms);
  }

  private dropToast(t: UI['toastList'][number], now: boolean): void {
    clearTimeout(t.timer);
    const i = this.toastList.indexOf(t);
    if (i >= 0) this.toastList.splice(i, 1);
    t.out = true;
    if (now) {
      t.el.remove();
      return;
    }
    t.el.classList.remove('is-in');
    t.el.classList.add('is-out');
    window.setTimeout(() => t.el.remove(), 350);
  }

  setAttribution(html: string): void {
    this.attrBase = html;
    this.renderAttribution();
  }

  // ───── navigation (see src/nav) ─────

  /** true while a route is shown */
  get navigating(): boolean {
    return this.navRoute !== null;
  }

  /** Route polyline (null = none) + destination, from the Navigator. */
  setRoute(route: { lat: number; lon: number }[] | null, destination: NavPlace | null): void {
    if (route && route.length >= 2) {
      const m = new Float64Array(route.length * 2);
      for (let i = 0; i < route.length; i++) {
        m[2 * i] = lonToMercX(route[i].lon);
        m[2 * i + 1] = latToMercY(route[i].lat);
      }
      this.navRoute = m;
    } else this.navRoute = null;
    this.navDest = destination && route ? { mx: lonToMercX(destination.lon), my: latToMercY(destination.lat), place: { ...destination } } : null;
    this.navFrom = 0;
    this.hud.minimap.setRoute(this.navRoute, this.navDest);
    this.bigMap.setMarkers(this.bigMarkers());
    const on = !!this.navRoute;
    this.navEndItem.hidden = !on;
    this.navEndSub.textContent = this.navDest ? `Stop the route to ${this.navDest.place.name}` : 'Stop route guidance';
    this.bigEnd.hidden = !on;
    this.bigFit.hidden = !on;
    if (!on) this.setGuidance(null);
    this.renderAttribution();
  }

  /** Guidance for the HUD card (null = not navigating). */
  setGuidance(g: NavGuidance | null): void {
    this.navCard.update(g, this.settings.units);
    this.hud.el.classList.toggle('is-nav', this.navCard.visible);
    if (g && g.progressIndex !== undefined) {
      this.hud.minimap.setProgress(g.progressIndex);
      const q = Math.floor(g.progressIndex);
      if (q !== this.navFrom) {
        this.navFrom = q;
        if (this.mapOpen) this.bigMap.setMarkers(this.bigMarkers());
      }
    }
  }

  /** Open the pause menu on the "Navigate to…" search (also the G key). */
  openNavigate(): void {
    if (!this.hudOn || this.startOn || this.loadingOn || this.modalOpen) return;
    if (this.mapOpen) this.closeBig(false);
    if (!this.menuOpen) this.setPaused(true);
    this.setPauseView('navigate');
    this.emitPause();
  }

  setSettings(s: Settings): void {
    this.settings = validateSettings(s);
    this.applySettings();
  }

  /** Extra: show/hide the small fps readout (default: shown). */
  setFpsVisible(on: boolean): void {
    this.hud.setFpsVisible(on);
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyCapture, true);
    window.removeEventListener('pointerdown', this.onFirstTouch, true);
    this.root.removeEventListener('keydown', this.isolateTyping);
    this.root.removeEventListener('keyup', this.isolateTyping);
    this.hud.dispose();
    this.startPicker.dispose();
    this.pausePicker?.dispose();
    this.navPicker?.dispose();
    this.bigMap.dispose();
    for (const el of [this.startEl, this.pauseEl, this.bigEl, this.loadingEl, this.toastsEl, this.attrEl]) el.remove();
    this.root.classList.remove('wd-root', 'wd-touch');
  }

  // ───────────────────────── internals ─────────────────────────

  private onFirstTouch = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    this.root.classList.add('wd-touch');
    window.removeEventListener('pointerdown', this.onFirstTouch, true);
  };

  private emitPause(): void {
    const p = this.paused;
    this.root.classList.toggle('wd-layer-open', p);
    if (p !== this.wasPaused) {
      this.wasPaused = p;
      this.cb.onPauseChange(p);
    }
  }

  private blurInside(): void {
    const a = document.activeElement;
    if (a instanceof HTMLElement && this.root.contains(a)) a.blur();
    if (this.restoreFocus && !this.root.contains(this.restoreFocus) && document.contains(this.restoreFocus)) {
      try {
        this.restoreFocus.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    this.restoreFocus = null;
  }

  private closeOverlaysForStart(): void {
    if (this.mapOpen) this.closeBig(false);
    if (this.modalOpen) {
      this.modalOpen = false;
      this.modalEl.hidden = true;
    }
    if (this.menuOpen) {
      this.menuOpen = false;
      this.pauseEl.hidden = true;
    }
    this.emitPause();
  }

  private closeBig(emit: boolean): void {
    if (!this.mapOpen) return;
    this.mapOpen = false;
    this.bigEl.hidden = true;
    this.blurInside();
    if (emit) this.emitPause();
  }

  private setBigPin(lat: number, lon: number): void {
    this.bigPin = { mx: lonToMercX(lon), my: latToMercY(lat), lat, lon };
    this.bigMap.setMarkers(this.bigMarkers());
    this.bigPinTxt.textContent = fmtCoord(lat, lon, 5);
    this.bigGo.disabled = false;
    this.bigNav.disabled = false;
  }

  private centreBig(): void {
    if (Number.isFinite(this.carLat)) this.bigMap.setView(this.carLat, this.carLon);
  }

  private teleportBig(): void {
    const p = this.bigPin;
    if (!p) return;
    this.closeBig(true);
    this.cb.onTeleport({ lat: p.lat, lon: p.lon, name: `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}` });
  }

  private navigateBig(): void {
    const p = this.bigPin;
    if (!p) return;
    this.closeBig(true);
    this.cb.onNavigate?.({ lat: p.lat, lon: p.lon, name: 'Dropped pin' });
  }

  private endNavigation(): void {
    if (this.mapOpen) this.closeBig(true);
    if (this.menuOpen) this.setPaused(false);
    this.cb.onNavigate?.(null);
  }

  private bigMarkers(): MapMarkers {
    return {
      car: this.bigCar,
      pin: this.bigPin,
      route: this.navRoute,
      routeFrom: this.navFrom,
      dest: this.navDest,
    };
  }

  private fitRoute(): void {
    const r = this.navRoute;
    if (!r) return;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < r.length; i += 2) {
      x0 = Math.min(x0, r[i]);
      x1 = Math.max(x1, r[i]);
      y0 = Math.min(y0, r[i + 1]);
      y1 = Math.max(y1, r[i + 1]);
    }
    const c = this.bigCar;
    if (Number.isFinite(this.carLat)) {
      x0 = Math.min(x0, c.mx);
      x1 = Math.max(x1, c.mx);
      y0 = Math.min(y0, c.my);
      y1 = Math.max(y1, c.my);
    }
    this.bigMap.fitMerc(x0, y0, x1, y1, 48);
  }

  private renderAttribution(): void {
    const extra = this.navRoute ? ROUTING_ATTRIBUTION : '';
    this.attrEl.innerHTML = this.attrBase && extra ? `${this.attrBase} · ${extra}` : this.attrBase || extra;
  }

  private drive(): void {
    if (!this.startOn) return;
    const place = this.startPicker.place;
    this.startOn = false;
    this.startEl.hidden = true;
    this.blurInside();
    this.cb.onStart(place);
  }

  private change = <K extends keyof Settings>(key: K, value: Settings[K]): void => {
    if (this.settings[key] === value) return;
    this.settings = { ...this.settings, [key]: value };
    saveSettings(this.settings);
    this.applySettings();
    this.cb.onSettingsChange({ ...this.settings }, key);
  };

  private applySettings(): void {
    for (const p of this.settingsPanels) p.set(this.settings);
    this.hud.applySettings(this.settings);
    this.syncStartTrans();
  }

  private syncStartTrans(): void {
    for (const i of this.startTrans) i.checked = i.value === this.settings.transmission;
  }

  // ───── start screen ─────

  private buildStart(): HTMLElement {
    const go = h('button', { class: 'wd-btn wd-btn-drive', type: 'button' }, h('span', { text: 'Drive' }), svg(ICONS.play));
    go.addEventListener('click', () => this.drive());

    const trans = h('div', { class: 'wd-trans', role: 'radiogroup', 'aria-label': 'Gearbox' });
    for (const t of TRANSMISSIONS) {
      const id = `wd-st-${t.value}`;
      const inp = h('input', { type: 'radio', name: 'wd-start-trans', id, value: t.value, class: 'wd-trans-in' });
      inp.addEventListener('change', () => inp.checked && this.change('transmission', t.value));
      this.startTrans.push(inp);
      trans.append(
        h(
          'label',
          { class: 'wd-trans-opt', for: id },
          inp,
          h('span', { class: 'wd-trans-dot', 'aria-hidden': 'true' }),
          h('span', { class: 'wd-trans-text' }, h('span', { class: 'wd-trans-t', text: t.title }), h('span', { class: 'wd-trans-n', text: t.note })),
          h('span', { class: 'wd-trans-badge', 'aria-hidden': 'true', html: shiftPattern(t.value) }),
        ),
      );
    }

    const el = h(
      'div',
      { class: 'wd-layer wd-start', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wd-title' },
      h(
        'div',
        { class: 'wd-start-inner' },
        h(
          'header',
          { class: 'wd-brand' },
          taxiSign('wd-taxisign-lg'),
          h(
            'div',
            null,
            h('h1', { id: 'wd-title', class: 'wd-title', html: 'Taxi&nbsp;<span>Worldwide</span>' }),
            h('p', { class: 'wd-pitch', text: 'Pick any place on Earth, pass the driving test, then earn your stars as a taxi driver — real streets, real traffic, a proper manual gearbox.' }),
          ),
        ),
        h(
          'div',
          { class: 'wd-start-grid' },
          h('section', { class: 'wd-panel wd-panel-where', 'aria-labelledby': 'wd-where' }, h('h2', { class: 'wd-panel-title', id: 'wd-where' }, h('span', { class: 'wd-step', text: '1' }), 'Where do you want to drive?'), this.startPicker.el),
          h(
            'section',
            { class: 'wd-panel wd-panel-how', 'aria-labelledby': 'wd-how' },
            h('h2', { class: 'wd-panel-title', id: 'wd-how' }, h('span', { class: 'wd-step', text: '2' }), 'Gearbox'),
            trans,
            go,
            h('p', { class: 'wd-enter-hint', html: 'or press <kbd>Enter</kbd>' }),
            h('div', { class: 'wd-summary-wrap' }, h('h3', { class: 'wd-mini-title', text: 'Controls' }), controlsSummary()),
          ),
        ),
      ),
    );
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.defaultPrevented) return;
      const t = e.target as HTMLElement;
      if (t instanceof HTMLButtonElement || isEditable(t) || t instanceof HTMLCanvasElement) return;
      if (t instanceof HTMLInputElement && t.type === 'radio') {
        e.preventDefault();
        this.drive();
        return;
      }
      e.preventDefault();
      this.drive();
    });
    return el;
  }

  // ───── pause menu ─────

  private buildPauseMain(): HTMLElement {
    const item = (id: string, icon: string, label: string, sub: string, fn: () => void, primary = false) => {
      const b = h('button', { class: 'wd-menu-item' + (primary ? ' is-primary' : ''), type: 'button', 'data-item': id }, svg(icon), h('span', { class: 'wd-menu-text' }, h('span', { class: 'wd-menu-t', text: label }), sub ? h('span', { class: 'wd-menu-s', text: sub }) : null));
      b.addEventListener('click', fn);
      return b;
    };
    this.navEndItem = item('end-nav', FLAG_ICON, 'End navigation', 'Stop route guidance', () => this.endNavigation());
    this.navEndItem.classList.add('is-nav-end');
    this.navEndSub = this.navEndItem.querySelector('.wd-menu-s')!;
    this.navEndItem.hidden = true;
    const devBtn = h('button', { class: 'wd-menu-dev', type: 'button', 'data-item': 'dev-console', text: 'Dev console' });
    devBtn.addEventListener('click', () => {
      this.setPaused(false);
      this.cb.onDevConsole?.();
    });
    return h(
      'div',
      { class: 'wd-view wd-view-main' },
      item('resume', ICONS.play, 'Resume', '', () => this.setPaused(false), true),
      item('reset', ICONS.reset, 'Reset car', 'Put the car back on the nearest road', () => {
        this.setPaused(false);
        this.cb.onResetCar();
      }),
      item('navigate', NAV_ICON, 'Navigate to…', 'Turn-by-turn directions to any address or place (G)', () => this.setPauseView('navigate')),
      this.navEndItem,
      item('location', ICONS.globe, 'Change location', 'Search anywhere on Earth, coordinates or presets', () => this.setPauseView('location')),
      item('garage', GARAGE_ICON, 'Garage', 'Buy faster cars, upgrades and aircraft', () => this.setPauseView('garage')),
      (this.careerItem = item('career', ICONS.target, 'Career', 'Rating, earnings and fast travel to your cities', () => this.setPauseView('career'))),
      item('map', ICONS.map, 'Map', 'Navigate or teleport by clicking the map (M)', () => this.toggleBigMap(true)),
      item('settings', ICONS.gear, 'Settings', 'Gearbox, imagery, time of day, sound…', () => this.setPauseView('settings')),
      item('controls', ICONS.keyboard, 'Controls', 'Keyboard and gamepad', () => this.setPauseView('controls')),
      this.cb.onFlightSchool
        ? item('flight-school', PLANE_ICON, 'Flight school', 'A free lesson with an instructor: take-off to landing', () => {
            this.setPaused(false);
            this.cb.onFlightSchool?.();
          })
        : null,
      this.cb.onDevConsole ? devBtn : null,
    );
  }

  private buildSettingsView(): HTMLElement {
    const p = new SettingsPanel(this.change);
    this.settingsPanels.push(p);
    p.set(this.settings);
    return h('div', { class: 'wd-view' }, p.el);
  }

  private ensurePausePicker(): void {
    if (this.pausePicker) return;
    const init = Number.isFinite(this.carLat) ? { lat: this.carLat, lon: this.carLon, name: 'Current position' } : this.startPicker.place;
    this.pausePicker = new LocationPicker({ initial: init, idPrefix: 'wd-pp', onSubmit: () => this.teleportPicker() });
    const go = h('button', { class: 'wd-btn wd-btn-primary wd-btn-wide', type: 'button' }, svg(ICONS.target), h('span', { text: 'Teleport there' }));
    go.addEventListener('click', () => this.teleportPicker());
    this.pauseViews.location.append(this.pausePicker.el, h('div', { class: 'wd-loc-actions' }, go));
  }

  private ensureNavPicker(): void {
    if (this.navPicker) return;
    const init = Number.isFinite(this.carLat) ? { lat: this.carLat, lon: this.carLon, name: 'Dropped pin' } : { ...this.startPicker.place, name: 'Dropped pin' };
    this.navPicker = new LocationPicker({
      initial: init,
      idPrefix: 'wd-np',
      onSubmit: () => this.navigatePicker(),
      hint: 'Drag to fine-tune · the route ends on the nearest road',
      mapLabel: 'Destination preview. Drag the map to fine-tune the destination; plus and minus zoom.',
    });
    const go = h('button', { class: 'wd-btn wd-btn-primary wd-btn-wide', type: 'button' }, svg(NAV_ICON), h('span', { text: 'Start navigation' }));
    go.addEventListener('click', () => this.navigatePicker());
    this.pauseViews.navigate.append(this.navPicker.el, h('div', { class: 'wd-loc-actions' }, go));
  }

  private navigatePicker(): void {
    if (!this.navPicker || !this.menuOpen) return;
    const place = this.navPicker.place;
    if (!place.name || /^Pin -?\d/.test(place.name) || place.name === 'Current position') place.name = 'Dropped pin';
    this.setPaused(false);
    this.cb.onNavigate?.(place);
  }

  private teleportPicker(): void {
    if (!this.pausePicker || !this.menuOpen) return;
    const place = this.pausePicker.place;
    this.setPaused(false);
    this.cb.onTeleport(place);
  }

  private setPauseView(v: PauseView): void {
    this.pauseView = v;
    if (v === 'location') {
      const fresh = !this.pausePicker;
      this.ensurePausePicker();
      if (!fresh && Number.isFinite(this.carLat)) {
        // keep any previous choice, but start near the car on first open
      } else if (fresh && Number.isFinite(this.carLat)) {
        this.pausePicker!.setPlace({ lat: this.carLat, lon: this.carLon, name: 'Current position' }, 14);
      }
    }
    if (v === 'navigate') this.ensureNavPicker();
    if (v === 'career') this.renderCareer();
    if (v === 'garage' && !this.pauseViews.garage.firstChild) this.pauseViews.garage.append(this.garage.el);
    for (const k of Object.keys(this.pauseViews) as PauseView[]) this.pauseViews[k].hidden = k !== v;
    this.pauseTitle.textContent = { main: 'Paused', settings: 'Settings', controls: 'Controls', location: 'Change location', navigate: 'Navigate to', career: 'Career', garage: 'Garage' }[v];
    this.pauseBack.hidden = v === 'main';
    this.pauseSheet.classList.toggle('is-wide', v !== 'main');
    this.pauseSheet.dataset.view = v;
    requestAnimationFrame(() => {
      if (v === 'location') {
        this.pausePicker?.refresh();
        this.pausePicker?.focusSearch();
      } else if (v === 'garage') {
        this.garage.focusFirst();
      } else if (v === 'navigate') {
        this.navPicker?.refresh();
        this.navPicker?.focusSearch();
      } else {
        const f = focusables(this.pauseViews[v]);
        (f[0] ?? this.pauseBack).focus();
      }
    });
  }

  // ───── keyboard ─────

  private topLayer(): HTMLElement | null {
    if (this.loadingOn) return null;
    if (this.modalOpen) return this.modalSheet;
    if (this.mapOpen) return this.bigEl;
    if (this.menuOpen) return this.pauseSheet;
    if (this.startOn) return this.startEl;
    return null;
  }

  private onKeyCapture = (e: KeyboardEvent): void => {
    // typing in a field that is not ours (e.g. an in-game dev console): no hotkeys, no focus trap, no Esc handling
    if (isEditable(e.target) && !this.root.contains(e.target as Node)) return;
    if (e.key === 'Escape') {
      // let an open search-result list close itself first
      const t = e.target;
      if (t instanceof HTMLInputElement && t.getAttribute('aria-expanded') === 'true') return;
      if (performance.now() - this.lastToggle < 80) return;
      let used = true;
      if (this.modalOpen) this.modalEsc?.(); // the intro has no Esc: a choice is required
      else if (this.mapOpen) this.toggleBigMap(false);
      else if (this.menuOpen && this.pauseView !== 'main') this.setPauseView('main');
      else if (this.menuOpen) this.setPaused(false);
      else used = false;
      if (used) {
        this.lastEsc = performance.now();
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    if (this.modalOpen && (e.code === 'KeyM' || e.code === 'KeyG')) return;
    if (e.code === 'KeyM' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditable(e.target)) {
      if (this.mapOpen || (this.hudOn && !this.startOn && !this.loadingOn)) this.toggleBigMap();
      return;
    }
    if (e.code === 'KeyG' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditable(e.target)) {
      // in the air G is the flight plan, not the sat-nav
      if (this.flightOn && this.cb.onFlightPlan) {
        if (this.hudOn && !this.startOn && !this.loadingOn && !this.menuOpen) {
          e.preventDefault();
          this.cb.onFlightPlan();
        }
        return;
      }
      if (this.hudOn && !this.startOn && !this.loadingOn && !(this.menuOpen && this.pauseView === 'navigate')) {
        e.preventDefault();
        this.openNavigate();
      }
      return;
    }
    if (e.key === 'Tab') {
      const layer = this.topLayer();
      if (!layer) return;
      const f = focusables(layer);
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && (i <= 0)) {
        e.preventDefault();
        f[f.length - 1].focus();
      } else if (!e.shiftKey && (i === f.length - 1 || i < 0)) {
        e.preventDefault();
        f[0].focus();
      }
    }
  };

  /** Keys typed into UI fields must not drive the car (stops bubbling to window listeners). */
  private isolateTyping = (e: KeyboardEvent): void => {
    if (isEditable(e.target) && e.key !== 'Escape') e.stopPropagation();
  };
}

/** Tiny gear-lever glyph per transmission mode. */
function shiftPattern(m: string): string {
  if (m === 'automatic')
    return '<svg viewBox="0 0 28 40" width="22" height="32"><g fill="currentColor" font-size="8" font-weight="700" font-family="system-ui,sans-serif" text-anchor="middle"><text x="14" y="9">P</text><text x="14" y="18">R</text><text x="14" y="27">N</text><text x="14" y="37" fill="#38bdf8">D</text></g></svg>';
  const clutch = m === 'manual';
  return `<svg viewBox="0 0 40 40" width="32" height="32" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M8 8v24M20 8v24M32 8v24M8 20h24"/><circle cx="8" cy="8" r="3" fill="#38bdf8" stroke="none"/>${clutch ? '<rect x="25" y="1" width="14" height="9" rx="2" fill="#ff7a1a" stroke="none"/><text x="32" y="8.3" font-size="7" font-weight="800" fill="#111" stroke="none" text-anchor="middle" font-family="system-ui,sans-serif">C</text>' : ''}</svg>`;
}
