/**
 * Driving HUD. Built once; update() only touches the DOM when a displayed value
 * actually changes (text, class or transform), gauges redraw on noticeable change.
 */
import type { CarSpec, Settings, TransmissionMode } from '../core/types';
import { h, svg, ICONS, lPlate } from './dom';
import { Gauge } from './gauge';
import { Minimap } from './minimap';
import { WALK_ICON } from './taxiPanels';
import type { HudFrame } from './index';

const MODE_LABEL: Record<TransmissionMode, string> = {
  manual: 'MANUAL',
  'manual-autoclutch': 'AUTO-CLUTCH',
  automatic: 'AUTOMATIC',
};

const PPD = 2.4; // compass px per degree

class Flag {
  private v: boolean | null = null;
  constructor(private el: Element, private cls: string) {}
  set(on: boolean): void {
    if (on === this.v) return;
    this.v = on;
    this.el.classList.toggle(this.cls, on);
  }
}

class Text {
  private v: string | number | null = null;
  constructor(readonly el: HTMLElement) {}
  set(s: string | number): void {
    if (s === this.v) return;
    this.v = s;
    this.el.textContent = typeof s === 'number' ? String(s) : s;
  }
}

class Bar {
  private v = -1;
  constructor(private el: HTMLElement, private axis: 'X' | 'Y') {}
  set(x: number): void {
    const q = Math.round(Math.max(0, Math.min(1, x)) * 100);
    if (q === this.v) return;
    this.v = q;
    this.el.style.transform = `scale${this.axis}(${q / 100})`;
  }
}

export class Hud {
  readonly el: HTMLDivElement;
  readonly minimap: Minimap;
  private speedo: Gauge;
  private tacho: Gauge;
  private spec: CarSpec | null = null;
  private units: Settings['units'] = 'kmh';

  private speedTxt: Text;
  private unitTxt: Text;
  private gearTxt: Text;
  private gearSub: Text;
  private modeTxt: Text;
  private roadTxt: Text;
  private placeTxt: Text;
  private fpsTxt: Text;
  private hintTxt: Text;
  private hintBox: Flag;
  private hintRow: HTMLElement;

  private indL: Flag;
  private indR: Flag;
  private ttLights: Flag;
  private ttHand: Flag;
  private ttEngine: Flag;
  private ttBrake: Flag;
  private ttStall: Flag;
  private gearRev: Flag;
  private gearN: Flag;
  private redline: Flag;

  private pThrottle: Bar;
  private pBrake: Bar;
  private pClutch: Bar;
  private pHand: Bar;
  private wheelEl: HTMLElement;
  private steerDot: HTMLElement;
  private wheelDeg = NaN;
  private steerQ = NaN;

  private tape: HTMLElement;
  private tapeShown = NaN;
  private headTxt: Text;

  private inputsEl: HTMLElement;
  private foot!: Flag;
  // speed-limit roundel
  private limitEl: HTMLElement;
  private limitNum: Text;
  private limitShown = -1;
  private over: Flag;
  private overNum: Flag;
  private fpsAcc = 0;
  private fpsT = 0;

  constructor(onPause: () => void, onMap: () => void) {
    // ── gauges
    this.speedo = new Gauge({ max: 220, majorStep: 20, minorStep: 10, labelDiv: 1, epsilon: 0.25, caption: 'km/h' });
    this.tacho = new Gauge({ max: 8000, majorStep: 1000, minorStep: 500, labelDiv: 1000, redFrom: 6500, epsilon: 12, caption: '×1000 rpm' });

    const speedNum = h('span', { class: 'wd-speed-num', text: '0' });
    const speedUnit = h('span', { class: 'wd-speed-unit', text: 'km/h' });
    this.speedTxt = new Text(speedNum);
    this.unitTxt = new Text(speedUnit);
    const gearMain = h('span', { class: 'wd-gear-main', text: 'N' });
    const gearSub = h('span', { class: 'wd-gear-sub' });
    const mode = h('span', { class: 'wd-mode' });
    this.gearTxt = new Text(gearMain);
    this.gearSub = new Text(gearSub);
    this.modeTxt = new Text(mode);
    const gearBox = h('div', { class: 'wd-gear', 'aria-label': 'Gear' }, h('span', { class: 'wd-gear-row' }, gearMain, gearSub), mode);
    this.gearRev = new Flag(gearBox, 'is-rev');
    this.gearN = new Flag(gearBox, 'is-n');

    const dialSpeed = h('div', { class: 'wd-dial' }, this.speedo.canvas, h('div', { class: 'wd-dial-c' }, speedNum, speedUnit));
    this.overNum = new Flag(dialSpeed, 'is-over');
    const limNum = h('span', { class: 'wd-limit-n' });
    this.limitNum = new Text(limNum);
    this.limitEl = h('div', { class: 'wd-limit', role: 'img', 'aria-label': 'Speed limit unknown' }, limNum);
    this.over = new Flag(this.limitEl, 'is-over');
    const dialRpm = h('div', { class: 'wd-dial' }, this.tacho.canvas, h('div', { class: 'wd-dial-c' }, gearBox));
    this.redline = new Flag(dialRpm, 'is-red');

    // ── indicators + tell-tales
    const arrowL = svg(ICONS.arrowL, 'wd-ind wd-ind-l');
    const arrowR = svg(ICONS.arrowR, 'wd-ind wd-ind-r');
    this.indL = new Flag(arrowL, 'is-on');
    this.indR = new Flag(arrowR, 'is-on');
    const tLights = svg(ICONS.headlight, 'wd-tt wd-tt-green');
    const tHand = svg(ICONS.handbrake, 'wd-tt wd-tt-red');
    const tBrake = svg(ICONS.brake, 'wd-tt wd-tt-red');
    const tEngine = svg(ICONS.engine, 'wd-tt wd-tt-amber');
    const tStall = h('span', { class: 'wd-stall', text: 'STALLED' });
    tLights.title = 'Headlights';
    tHand.title = 'Handbrake';
    tBrake.title = 'Brake';
    tEngine.title = 'Engine off';
    this.ttLights = new Flag(tLights, 'is-on');
    this.ttHand = new Flag(tHand, 'is-on');
    this.ttBrake = new Flag(tBrake, 'is-on');
    this.ttEngine = new Flag(tEngine, 'is-on');
    this.ttStall = new Flag(tStall, 'is-on');

    // ── inputs
    const bar = (cls: string, label: string) => {
      const fill = h('span', { class: 'wd-pedal-fill' });
      const el = h('div', { class: 'wd-pedal ' + cls, title: label }, h('span', { class: 'wd-pedal-track' }, fill), h('span', { class: 'wd-pedal-l', text: label[0] }));
      return { el, fill };
    };
    const pc = bar('is-clutch', 'Clutch');
    const pb = bar('is-brake', 'Brake');
    const pt = bar('is-throttle', 'Throttle');
    const hbFill = h('span', { class: 'wd-hb-fill' });
    this.pClutch = new Bar(pc.fill, 'Y');
    this.pBrake = new Bar(pb.fill, 'Y');
    this.pThrottle = new Bar(pt.fill, 'Y');
    this.pHand = new Bar(hbFill, 'X');
    this.wheelEl = svg(ICONS.wheel, 'wd-wheel');
    this.steerDot = h('span', { class: 'wd-steer-dot' });
    this.inputsEl = h(
      'div',
      { class: 'wd-inputs', 'aria-hidden': 'true' },
      h('div', { class: 'wd-pedals' }, pc.el, pb.el, pt.el),
      h('div', { class: 'wd-steer' }, this.wheelEl, h('span', { class: 'wd-steer-track' }, this.steerDot)),
      h('div', { class: 'wd-hb', title: 'Handbrake' }, h('span', { class: 'wd-hb-l', text: 'HB' }), h('span', { class: 'wd-hb-track' }, hbFill)),
    );

    const cluster = h(
      'div',
      { class: 'wd-cluster' },
      h('div', { class: 'wd-tt-row' }, arrowL, h('span', { class: 'wd-tt-mid' }, tLights, tBrake, tHand, tEngine, tStall), arrowR),
      h('div', { class: 'wd-dials' }, h('div', { class: 'wd-limit-slot' }, this.limitEl), dialSpeed, dialRpm),
    );

    // ── compass tape
    this.tape = h('div', { class: 'wd-tape' });
    const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    for (let d = -180; d <= 540; d += 15) {
      const n = ((d % 360) + 360) % 360;
      const major = n % 45 === 0;
      const t = h('span', { class: 'wd-tick' + (major ? ' is-major' : '') + (n === 0 ? ' is-n' : '') });
      t.style.left = `${(d + 180) * PPD}px`;
      if (major) t.append(h('b', { text: names[n / 45] }));
      else if (n % 30 === 0) t.append(h('i', { text: String(n) }));
      this.tape.append(t);
    }
    const headNum = h('span', { class: 'wd-head-num', text: '000°' });
    this.headTxt = new Text(headNum);
    const road = h('div', { class: 'wd-road' });
    const place = h('div', { class: 'wd-place' });
    this.roadTxt = new Text(road);
    this.placeTxt = new Text(place);
    const top = h(
      'div',
      { class: 'wd-top' },
      h('div', { class: 'wd-compass', 'aria-hidden': 'true' }, h('div', { class: 'wd-tape-win' }, this.tape), h('span', { class: 'wd-compass-mark' })),
      h('div', { class: 'wd-loc' }, headNum, road, place),
    );

    // ── corner buttons
    const pauseBtn = h('button', { class: 'wd-hbtn wd-pause-btn', type: 'button', 'aria-label': 'Pause menu', title: 'Pause (Esc)' }, svg(ICONS.pause));
    pauseBtn.addEventListener('click', onPause);
    const fps = h('span', { class: 'wd-fps' });
    this.fpsTxt = new Text(fps);

    // ── hint
    const hint = h('span', { class: 'wd-hint-t' });
    this.hintTxt = new Text(hint);
    this.hintRow = h('div', { class: 'wd-hint', role: 'status', 'aria-live': 'polite' }, lPlate('wd-lplate-sm'), hint);
    this.hintBox = new Flag(this.hintRow, 'is-on');

    this.minimap = new Minimap(onMap);

    this.el = h(
      'div',
      { class: 'wd-hud' },
      h('div', { class: 'wd-tl' }, pauseBtn, fps),
      // portrait phones only (CSS): a short-lived nudge towards landscape, never blocks anything
      h('div', { class: 'wd-rotate', 'aria-hidden': 'true' }, h('span', { class: 'wd-rotate-ico', text: '⟲' }), h('span', { text: 'Rotate your phone for a wider view' })),
      top,
      this.hintRow,
      h('div', { class: 'wd-bl' }, this.minimap.el),
      h(
        'div',
        { class: 'wd-br' },
        this.inputsEl,
        cluster,
        h('div', { class: 'wd-walk', role: 'status' }, svg(WALK_ICON), h('span', { class: 'wd-walk-t' }, h('b', { text: 'On foot' }), h('span', { text: 'Walk back to the taxi to drive' }))),
      ),
    );
    this.foot = new Flag(this.el, 'is-foot');
  }

  applySettings(s: Settings): void {
    if (s.units !== this.units) {
      this.units = s.units;
      this.speedo.setOptions(s.units === 'mph' ? { max: 140, majorStep: 20, minorStep: 10, caption: 'mph' } : { max: 220, majorStep: 20, minorStep: 10, caption: 'km/h' });
    }
    this.unitTxt.set(s.units === 'mph' ? 'mph' : 'km/h');
    this.minimap.el.hidden = !s.showMinimap;
    this.inputsEl.hidden = !s.showInputs;
    this.minimapOn = s.showMinimap;
  }
  private minimapOn = true;

  setFpsVisible(on: boolean): void {
    this.fpsTxt.el.hidden = !on;
  }

  private setSpec(spec: CarSpec): void {
    this.spec = spec;
    const maxK = Math.ceil((spec.redlineRpm + 800) / 1000);
    this.tacho.setOptions({ max: maxK * 1000, redFrom: spec.redlineRpm });
  }

  update(f: HudFrame, dt: number): void {
    const t = f.tel;
    const onFoot = !!f.onFoot;
    this.foot.set(onFoot);
    if (onFoot) {
      this.updateCommon(f, dt, t.speed);
      return;
    }
    if (t.spec !== this.spec) this.setSpec(t.spec);

    // speed
    const k = this.units === 'mph' ? 2.236936 : 3.6;
    const spd = Math.abs(t.speed) * k;
    this.speedo.set(spd);
    this.speedTxt.set(Math.round(spd < 0.6 ? 0 : spd));

    // speed limit (posted value in the user's units, rounded to 5)
    const lim = f.speedLimit && f.speedLimit > 0 ? Math.round((f.speedLimit * k) / 5) * 5 : 0;
    if (lim !== this.limitShown) {
      const prev = this.limitShown;
      this.limitShown = lim;
      this.limitEl.classList.toggle('is-on', lim > 0);
      if (lim > 0) {
        this.limitNum.set(LIMITS[Math.min(LIMITS.length - 1, lim / 5)]);
        this.limitNum.el.classList.toggle('is-3', lim >= 100);
        this.limitEl.setAttribute('aria-label', `Speed limit ${lim} ${this.units === 'mph' ? 'mph' : 'km/h'}`);
        // pop when the limit changes (not on the very first value)
        if (prev > 0 && typeof this.limitEl.animate === 'function')
          this.limitEl.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.28)' }, { transform: 'scale(1)' }], { duration: 420, easing: 'cubic-bezier(.3,1.6,.5,1)' });
      }
    }
    const over = lim > 0 && !!f.speeding;
    this.over.set(over);
    this.overNum.set(over);

    // rpm
    this.tacho.set(t.engineRunning || t.rpm > 1 ? t.rpm : 0);
    this.redline.set(t.rpm >= t.spec.redlineRpm - 50);

    // gear
    const g = t.gear;
    const auto = t.transmission === 'automatic';
    if (g < 0) {
      this.gearTxt.set('R');
      this.gearSub.set('');
    } else if (g === 0) {
      this.gearTxt.set('N');
      this.gearSub.set('');
    } else if (auto) {
      this.gearTxt.set('D');
      this.gearSub.set(g);
    } else {
      this.gearTxt.set(g);
      this.gearSub.set('');
    }
    this.gearRev.set(g < 0);
    this.gearN.set(g === 0);
    this.modeTxt.set(MODE_LABEL[t.transmission]);

    // lights
    const lit = t.indicatorLit;
    const ind = t.indicators;
    this.indL.set(lit && (ind === 'left' || ind === 'hazard'));
    this.indR.set(lit && (ind === 'right' || ind === 'hazard'));
    this.ttLights.set(t.headlights);
    this.ttHand.set(t.handbrake > 0.05);
    this.ttBrake.set(t.brake > 0.05);
    this.ttEngine.set(!t.engineRunning);
    this.ttStall.set(t.stalled);

    // inputs
    if (!this.inputsEl.hidden) {
      this.pThrottle.set(t.throttle);
      this.pBrake.set(t.brake);
      this.pClutch.set(t.clutch);
      this.pHand.set(t.handbrake);
      const deg = Math.round(((t.steer * t.spec.steeringWheelLock) / 2) * (180 / Math.PI));
      if (deg !== this.wheelDeg) {
        this.wheelDeg = deg;
        this.wheelEl.style.transform = `rotate(${deg}deg)`;
      }
      const sq = Math.round(t.steer * 100);
      if (sq !== this.steerQ) {
        this.steerQ = sq;
        this.steerDot.style.transform = `translateX(${sq * 0.5}%)`;
      }
    }

    this.updateCommon(f, dt, t.speed);
  }

  private updateCommon(f: HudFrame, dt: number, speed: number): void {
    // compass
    const hd = ((f.headingDeg % 360) + 360) % 360;
    if (!(Math.abs(hd - this.tapeShown) < 0.1)) {
      this.tapeShown = hd;
      this.tape.style.transform = `translateX(${-(hd + 180) * PPD}px)`;
    }
    this.headTxt.set(HEADINGS[Math.round(hd) % 360]);
    this.roadTxt.set(f.roadName);
    this.placeTxt.set(f.placeName);

    // hint
    this.hintTxt.set(f.hint);
    this.hintBox.set(f.hint !== '');

    // fps (smoothed, 2 Hz text update)
    this.fpsAcc += f.fps * dt;
    this.fpsT += dt;
    if (this.fpsT >= 0.5) {
      this.fpsTxt.set(FPS[Math.min(240, Math.round(this.fpsAcc / this.fpsT))]);
      this.fpsAcc = 0;
      this.fpsT = 0;
    }

    if (this.minimapOn) this.minimap.update(f.lat, f.lon, hd, speed, dt);
  }

  dispose(): void {
    this.speedo.dispose();
    this.tacho.dispose();
    this.minimap.dispose();
    this.el.remove();
  }
}

// pre-built strings so per-frame updates never allocate
const CARD = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const HEADINGS: string[] = [];
for (let i = 0; i < 360; i++) HEADINGS.push(`${CARD[Math.round(i / 45) % 8]} ${String(i).padStart(3, '0')}°`);
const LIMITS: string[] = [];
for (let i = 0; i <= 60; i++) LIMITS.push(String(i * 5));
const FPS: string[] = [];
for (let i = 0; i <= 240; i++) FPS.push(`${i} fps`);
