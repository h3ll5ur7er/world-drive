/**
 * Pilot input while the aircraft is piloted: keyboard, standard-mapping gamepad and an on-screen
 * touch layout (thumb stick, throttle slider, buttons) drawn inside the game's overlay element.
 * The game's InputManager keeps running; keys it owns (Esc/P pause, C camera — see Aircraft,
 * M map, F enter/exit, G/J/K) are never consumed here.
 *
 * Keyboard: S / ↓ = pull (nose up), W / ↑ = push, A D / ← → = roll, Q E = rudder / nose-wheel steering,
 * Shift or R = more throttle, V = less (Ctrl is avoided: Ctrl+W closes the browser tab),
 * Home / End = full / idle, B = wheel brakes (hold), Space = parking brake, [ ] = flaps up / down,
 * 0–3 = flap notch, X = gear, Z = autopilot hold, I = engines start / stop.
 * Gamepad: left stick pitch / roll (stick back = pull), right stick Y throttle up / down,
 * LT / RT rudder, A brakes, B parking brake, X gear, D-pad ↑ ↓ flaps, LB autopilot hold, Start engines,
 * Y camera (handled by Aircraft).
 */

export interface PilotInputState {
  /** smoothed −1..1: + = pull / roll right / yaw right */
  pitch: number;
  roll: number;
  yaw: number;
  /** throttle change rate this frame, −1..1 of full range per second */
  throttleRate: number;
  /** absolute throttle lever from the touch slider (NaN = none) */
  throttleSet: number;
  brake: number;
  // one-shot events (true for the frame they happen)
  flapsUp: boolean;
  flapsDown: boolean;
  /** flap notch picked directly (−1 = none) */
  flapsSet: number;
  gearToggle: boolean;
  parkingBrakeToggle: boolean;
  autopilotToggle: boolean;
  engineToggle: boolean;
  cameraCycle: boolean;
  exit: boolean;
}

export function makePilotInputState(): PilotInputState {
  return {
    pitch: 0,
    roll: 0,
    yaw: 0,
    throttleRate: 0,
    throttleSet: NaN,
    brake: 0,
    flapsUp: false,
    flapsDown: false,
    flapsSet: -1,
    gearToggle: false,
    parkingBrakeToggle: false,
    autopilotToggle: false,
    engineToggle: false,
    cameraCycle: false,
    exit: false,
  };
}

/** An injectable input source (tests, harness scripts, replays): fills the raw (unsmoothed) state. */
export interface PilotInputSource {
  read(out: PilotInputState, dt: number): void;
}

/** what the touch overlay shows */
export interface TouchStatus {
  throttle: number;
  flaps: number;
  gearDown: boolean;
  autopilot: boolean;
  parkingBrake: boolean;
  engines: boolean;
}

const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const USED_KEYS = new Set([
  'KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyQ', 'KeyE', 'ShiftLeft', 'ShiftRight',
  'KeyR', 'KeyV', 'Home', 'End', 'KeyB', 'Space', 'BracketLeft', 'BracketRight', 'Digit0', 'Digit1', 'Digit2', 'Digit3',
  'KeyX', 'KeyZ', 'KeyI', 'PageUp', 'PageDown',
]);

export class PilotInput {
  readonly state = makePilotInputState();
  private readonly raw = makePilotInputState();
  source: PilotInputSource | null = null;
  /** touch stick: drag down = pull (true) or drag up = pull */
  touchDownIsPull = true;
  private enabled = false;
  private readonly keys = new Set<string>();
  private readonly pressed: string[] = [];
  private padPrev: boolean[] = [];
  private touch: TouchLayout | null = null;
  private touchWanted: boolean | 'auto' = 'auto';
  private exitButton = false;

  constructor(private readonly overlay: HTMLElement | null) {}

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!this.keys.has(e.code) && !e.repeat) this.pressed.push(e.code);
    this.keys.add(e.code);
    if (USED_KEYS.has(e.code) && (e.code.startsWith('Arrow') || e.code === 'Space')) e.preventDefault();
  };
  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.code);
  };
  private onBlur = () => {
    this.keys.clear();
  };
  private onFirstTouch = () => {
    if (this.touchWanted === 'auto' && this.enabled) this.ensureTouch();
  };

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    if (typeof window === 'undefined') return;
    if (on) {
      window.addEventListener('keydown', this.onKeyDown);
      window.addEventListener('keyup', this.onKeyUp);
      window.addEventListener('blur', this.onBlur);
      window.addEventListener('touchstart', this.onFirstTouch, { passive: true });
      const coarse = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;
      if (this.touchWanted === true || (this.touchWanted === 'auto' && (coarse || navigator.maxTouchPoints > 0))) this.ensureTouch();
    } else {
      window.removeEventListener('keydown', this.onKeyDown);
      window.removeEventListener('keyup', this.onKeyUp);
      window.removeEventListener('blur', this.onBlur);
      window.removeEventListener('touchstart', this.onFirstTouch);
      this.keys.clear();
      this.pressed.length = 0;
    }
    this.touch?.setVisible(on);
    const s = this.state;
    s.pitch = s.roll = s.yaw = s.brake = 0;
  }

  /** force the touch layout on / off, or 'auto' (shown on touch devices) */
  setTouch(mode: boolean | 'auto'): void {
    this.touchWanted = mode;
    if (mode === true && this.enabled) this.ensureTouch();
    if (mode === false && this.touch) {
      this.touch.dispose();
      this.touch = null;
    }
  }
  setExitButton(on: boolean): void {
    this.exitButton = on;
    this.touch?.setExit(on);
  }
  get touchActive(): boolean {
    return this.touch !== null;
  }
  private ensureTouch(): void {
    if (this.touch || !this.overlay || typeof document === 'undefined') return;
    this.touch = new TouchLayout(this.overlay);
    this.touch.setExit(this.exitButton);
    this.touch.setVisible(this.enabled);
  }

  /** read all devices → smoothed state (reused object) */
  read(dt: number, status: TouchStatus): PilotInputState {
    const r = this.raw;
    r.pitch = r.roll = r.yaw = r.throttleRate = r.brake = 0;
    r.throttleSet = NaN;
    r.flapsUp = r.flapsDown = r.gearToggle = r.parkingBrakeToggle = r.autopilotToggle = r.engineToggle = r.cameraCycle = r.exit = false;
    r.flapsSet = -1;
    let analog = false;
    if (this.source) {
      this.source.read(r, dt);
      analog = true;
    } else if (this.enabled) {
      // keyboard
      const k = this.keys;
      r.pitch = (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0) - (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0);
      r.roll = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
      r.yaw = (k.has('KeyE') ? 1 : 0) - (k.has('KeyQ') ? 1 : 0);
      r.throttleRate = (k.has('ShiftLeft') || k.has('ShiftRight') || k.has('KeyR') || k.has('PageUp') ? 0.5 : 0) - (k.has('KeyV') || k.has('PageDown') ? 0.5 : 0);
      r.brake = k.has('KeyB') ? 1 : 0;
      for (const c of this.pressed) {
        if (c === 'BracketLeft') r.flapsUp = true;
        else if (c === 'BracketRight') r.flapsDown = true;
        else if (c === 'Digit0') r.flapsSet = 0;
        else if (c === 'Digit1') r.flapsSet = 1;
        else if (c === 'Digit2') r.flapsSet = 2;
        else if (c === 'Digit3') r.flapsSet = 3;
        else if (c === 'KeyX') r.gearToggle = true;
        else if (c === 'KeyZ') r.autopilotToggle = true;
        else if (c === 'KeyI') r.engineToggle = true;
        else if (c === 'Space') r.parkingBrakeToggle = true;
        else if (c === 'Home') r.throttleSet = 1;
        else if (c === 'End') r.throttleSet = 0;
      }
      // gamepad
      const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : [];
      for (const gp of pads) {
        if (!gp || !gp.connected || gp.mapping !== 'standard') continue;
        const ax = (i: number) => {
          const v = gp.axes[i] ?? 0;
          return Math.abs(v) < 0.12 ? 0 : (v - Math.sign(v) * 0.12) / 0.88;
        };
        const bt = (i: number) => gp.buttons[i]?.value ?? 0;
        const edge = (i: number) => {
          const d = (gp.buttons[i]?.pressed ?? false) as boolean;
          const was = this.padPrev[i] ?? false;
          this.padPrev[i] = d;
          return d && !was;
        };
        const lx = ax(0);
        const ly = ax(1);
        if (lx !== 0 || ly !== 0) {
          r.roll = lx;
          r.pitch = ly; // stick back (down, +y) = pull
          analog = true;
        }
        const rud = bt(7) - bt(6);
        if (Math.abs(rud) > 0.05) r.yaw = rud;
        const ry = ax(3);
        if (ry !== 0) r.throttleRate = -ry * 0.6;
        if (bt(0) > 0.5) r.brake = 1;
        if (edge(1)) r.parkingBrakeToggle = true;
        if (edge(2)) r.gearToggle = true;
        if (edge(12)) r.flapsUp = true;
        if (edge(13)) r.flapsDown = true;
        if (edge(4)) r.autopilotToggle = true;
        if (edge(9)) r.engineToggle = true;
        if (edge(3)) r.cameraCycle = true;
        break;
      }
      if (this.touch) {
        if (this.touch.apply(r, this.touchDownIsPull)) analog = true;
        this.touch.show(status);
      }
    }
    this.pressed.length = 0;

    // smoothing: digital inputs ramp, analog ones pass with a light filter
    const s = this.state;
    const ramp = (cur: number, target: number, up: number, down: number) => {
      const rate = Math.abs(target) > Math.abs(cur) && Math.sign(target) !== -Math.sign(cur) ? up : down;
      const d = target - cur;
      const step = rate * dt;
      return Math.abs(d) <= step ? target : cur + Math.sign(d) * step;
    };
    if (analog) {
      const a = 1 - Math.exp(-dt * 25);
      s.pitch += (r.pitch - s.pitch) * a;
      s.roll += (r.roll - s.roll) * a;
    } else {
      s.pitch = ramp(s.pitch, r.pitch, 2.5, 6);
      s.roll = ramp(s.roll, r.roll, 3.5, 7);
    }
    s.yaw = ramp(s.yaw, r.yaw, 4, 6);
    s.brake = r.brake;
    s.throttleRate = r.throttleRate;
    s.throttleSet = r.throttleSet;
    s.flapsUp = r.flapsUp;
    s.flapsDown = r.flapsDown;
    s.flapsSet = r.flapsSet;
    s.gearToggle = r.gearToggle;
    s.parkingBrakeToggle = r.parkingBrakeToggle;
    s.autopilotToggle = r.autopilotToggle;
    s.engineToggle = r.engineToggle;
    s.cameraCycle = r.cameraCycle;
    s.exit = r.exit;
    s.pitch = clamp(s.pitch, -1, 1);
    s.roll = clamp(s.roll, -1, 1);
    s.yaw = clamp(s.yaw, -1, 1);
    return s;
  }

  dispose(): void {
    this.setEnabled(false);
    this.touch?.dispose();
    this.touch = null;
  }
}

// ───────────────────────────── touch layout ─────────────────────────────

const BTN_BG = 'rgba(20,20,20,0.45)';
const BTN_BG_DOWN = 'rgba(255,255,255,0.35)';
const BTN_BORDER = '2px solid rgba(255,255,255,0.5)';

/**
 * Left: floating thumb stick (pitch / roll). Right edge: throttle slider. Next to it: BRAKE / P-BRK,
 * FLAPS − / +, GEAR / HOLD (autopilot), engines ⏻ / camera, and EXIT when the game wants one.
 * Same visual language as the driving overlay (translucent dark, white border, rounded).
 */
class TouchLayout {
  private readonly root: HTMLDivElement;
  private readonly base: HTMLDivElement;
  private readonly knob: HTMLDivElement;
  private readonly thrFill: HTMLDivElement;
  private readonly thrHandle: HTMLDivElement;
  private readonly thrLabel: HTMLDivElement;
  private readonly thrTrack: HTMLDivElement;
  private readonly btns: Record<string, HTMLDivElement> = {};
  private readonly exitBtn: HTMLDivElement;
  private stickId = -1;
  private sx0 = 0;
  private sy0 = 0;
  private sx = 0;
  private sy = 0;
  private thrId = -1;
  private thrValue = NaN;
  private brake = false;
  private ev = { flapsUp: false, flapsDown: false, gear: false, ap: false, eng: false, cam: false, pbrk: false, exit: false };
  private shown: Record<string, string> = {};

  constructor(parent: HTMLElement) {
    const root = (this.root = document.createElement('div'));
    root.className = 'wd-flight-touch';
    Object.assign(root.style, {
      position: 'fixed', left: '0', top: '0', right: '0', bottom: '0', zIndex: '21', pointerEvents: 'none',
      userSelect: 'none', touchAction: 'none', font: '600 14px system-ui, sans-serif', color: '#fff',
    } as Partial<CSSStyleDeclaration>);

    // ── stick ──
    const zone = this.el(root, { position: 'absolute', left: '0', bottom: '0', width: '44%', height: '78%', pointerEvents: 'auto' });
    zone.className = 'wd-ft-zone';
    const base = (this.base = this.el(zone, {
      position: 'absolute', left: '32px', bottom: '32px', width: '132px', height: '132px', borderRadius: '50%',
      background: 'rgba(20,20,20,0.3)', border: BTN_BORDER, boxSizing: 'border-box',
    }));
    // cross hair hints
    this.el(base, { position: 'absolute', left: '50%', top: '10%', bottom: '10%', width: '1px', background: 'rgba(255,255,255,0.25)' });
    this.el(base, { position: 'absolute', top: '50%', left: '10%', right: '10%', height: '1px', background: 'rgba(255,255,255,0.25)' });
    const knob = (this.knob = this.el(base, {
      position: 'absolute', left: '50%', top: '50%', width: '60px', height: '60px', margin: '-30px 0 0 -30px', borderRadius: '50%',
      background: 'rgba(255,255,255,0.22)', border: '2px solid rgba(255,255,255,0.6)', boxSizing: 'border-box',
    }));
    void knob;
    const R = 62;
    zone.addEventListener('pointerdown', (e) => {
      this.stickId = e.pointerId;
      zone.setPointerCapture(e.pointerId);
      const zr = zone.getBoundingClientRect();
      // float the stick base to where the thumb went down
      const cx = clamp(e.clientX - zr.left, 70, zr.width - 70);
      const cy = clamp(e.clientY - zr.top, 70, zr.height - 70);
      this.base.style.left = `${cx - 66}px`;
      this.base.style.bottom = `${zr.height - cy - 66}px`;
      this.sx0 = zr.left + cx;
      this.sy0 = zr.top + cy;
      this.moveStick(e.clientX, e.clientY, R);
    });
    zone.addEventListener('pointermove', (e) => {
      if (e.pointerId === this.stickId) this.moveStick(e.clientX, e.clientY, R);
    });
    const endStick = (e: PointerEvent) => {
      if (e.pointerId !== this.stickId) return;
      this.stickId = -1;
      this.sx = this.sy = 0;
      this.knob.style.transform = '';
      this.base.style.left = '32px';
      this.base.style.bottom = '32px';
    };
    zone.addEventListener('pointerup', endStick);
    zone.addEventListener('pointercancel', endStick);

    // ── throttle slider ──
    const track = (this.thrTrack = this.el(root, {
      position: 'absolute', right: '12px', bottom: '16px', width: '62px', height: 'min(62vh, 270px)', borderRadius: '12px',
      background: BTN_BG, border: BTN_BORDER, boxSizing: 'border-box', pointerEvents: 'auto', overflow: 'hidden',
    }));
    track.className = 'wd-ft-thr';
    this.thrFill = this.el(track, { position: 'absolute', left: '0', right: '0', bottom: '0', height: '0%', background: 'rgba(247,198,0,0.45)' });
    this.thrHandle = this.el(track, {
      position: 'absolute', left: '4px', right: '4px', height: '22px', bottom: '0%', marginBottom: '-11px', borderRadius: '8px',
      background: 'rgba(255,255,255,0.85)', boxShadow: '0 1px 3px rgba(0,0,0,0.5)',
    });
    this.thrLabel = this.el(track, { position: 'absolute', left: '0', right: '0', top: '6px', textAlign: 'center', fontSize: '12px', textShadow: '0 1px 2px #000' });
    const setThr = (e: PointerEvent) => {
      const r = track.getBoundingClientRect();
      this.thrValue = clamp((r.bottom - 12 - e.clientY) / (r.height - 24), 0, 1);
    };
    track.addEventListener('pointerdown', (e) => {
      this.thrId = e.pointerId;
      track.setPointerCapture(e.pointerId);
      setThr(e);
    });
    track.addEventListener('pointermove', (e) => {
      if (e.pointerId === this.thrId) setThr(e);
    });
    const endThr = (e: PointerEvent) => {
      if (e.pointerId === this.thrId) this.thrId = -1;
    };
    track.addEventListener('pointerup', endThr);
    track.addEventListener('pointercancel', endThr);

    // ── buttons ──
    const W = 58;
    const Hb = 50;
    const gap = 8;
    const x0 = 86;
    const col = (i: number) => `${x0 + i * (W + gap)}px`;
    const row = (j: number) => `${16 + j * (Hb + gap)}px`;
    const btn = (id: string, label: string, c: number, r: number, on: (down: boolean) => void, w = W) => {
      const b = this.el(root, {
        position: 'absolute', right: col(c), bottom: row(r), width: `${w}px`, height: `${Hb}px`, display: 'flex',
        alignItems: 'center', justifyContent: 'center', textAlign: 'center', lineHeight: '1.05', fontSize: '12px',
        background: BTN_BG, border: BTN_BORDER, borderRadius: '12px', boxSizing: 'border-box', pointerEvents: 'auto',
      });
      b.textContent = label;
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        b.setPointerCapture(e.pointerId);
        b.style.background = BTN_BG_DOWN;
        on(true);
      });
      const up = () => {
        b.style.background = BTN_BG;
        on(false);
      };
      b.addEventListener('pointerup', up);
      b.addEventListener('pointercancel', up);
      b.className = `wd-ft wd-ft-${id}`; // class hook for the phone layouts in src/ui/style.css
      this.btns[id] = b;
      return b;
    };
    btn('brake', 'BRAKE', 1, 0, (d) => (this.brake = d));
    btn('pbrk', 'P-BRK', 0, 0, (d) => d && (this.ev.pbrk = true));
    btn('flapsUp', 'FLAP −', 1, 1, (d) => d && (this.ev.flapsUp = true));
    btn('flapsDown', 'FLAP +', 0, 1, (d) => d && (this.ev.flapsDown = true));
    btn('gear', 'GEAR', 1, 2, (d) => d && (this.ev.gear = true));
    btn('ap', 'HOLD', 0, 2, (d) => d && (this.ev.ap = true));
    btn('eng', '⏻ ENG', 1, 3, (d) => d && (this.ev.eng = true));
    btn('cam', '🎥', 0, 3, (d) => d && (this.ev.cam = true));
    this.exitBtn = btn('exit', '🚪 EXIT', 0, 4, (d) => d && (this.ev.exit = true), W * 2 + gap);
    this.exitBtn.style.display = 'none';
    parent.appendChild(root);
  }

  private moveStick(x: number, y: number, R: number) {
    let dx = (x - this.sx0) / R;
    let dy = (y - this.sy0) / R;
    const m = Math.hypot(dx, dy);
    if (m > 1) {
      dx /= m;
      dy /= m;
    }
    this.sx = dx;
    this.sy = dy;
    this.knob.style.transform = `translate(${dx * R}px, ${dy * R}px)`;
  }

  private el(parent: HTMLElement, css: Partial<CSSStyleDeclaration>): HTMLDivElement {
    const e = document.createElement('div');
    Object.assign(e.style, css);
    parent.appendChild(e);
    return e;
  }

  setExit(on: boolean): void {
    this.exitBtn.style.display = on ? 'flex' : 'none';
  }
  setVisible(on: boolean): void {
    this.root.style.display = on ? '' : 'none';
    if (!on) {
      this.stickId = this.thrId = -1;
      this.sx = this.sy = 0;
      this.brake = false;
      this.knob.style.transform = '';
    }
  }

  /** merge into the raw state; returns true if the stick is held (analog) */
  apply(r: PilotInputState, downIsPull: boolean): boolean {
    let analog = false;
    if (this.stickId >= 0) {
      // a little expo for fine control around the centre
      const ex = (v: number) => v * (0.45 + 0.55 * Math.abs(v));
      r.roll = ex(this.sx);
      r.pitch = ex(downIsPull ? this.sy : -this.sy);
      analog = true;
    }
    if (!Number.isNaN(this.thrValue)) {
      r.throttleSet = this.thrValue;
      if (this.thrId < 0) this.thrValue = NaN;
    }
    if (this.brake) r.brake = 1;
    const e = this.ev;
    if (e.flapsUp) r.flapsUp = true;
    if (e.flapsDown) r.flapsDown = true;
    if (e.gear) r.gearToggle = true;
    if (e.ap) r.autopilotToggle = true;
    if (e.eng) r.engineToggle = true;
    if (e.cam) r.cameraCycle = true;
    if (e.pbrk) r.parkingBrakeToggle = true;
    if (e.exit) r.exit = true;
    e.flapsUp = e.flapsDown = e.gear = e.ap = e.eng = e.cam = e.pbrk = e.exit = false;
    return analog;
  }

  /** reflect the aircraft state (only touches the DOM when something changed) */
  show(st: TouchStatus): void {
    const pct = Math.round(st.throttle * 100);
    this.set('thr', `${pct}`, () => {
      this.thrFill.style.height = `${pct}%`;
      this.thrHandle.style.bottom = `calc(12px + (100% - 24px) * ${st.throttle.toFixed(3)})`;
      this.thrLabel.textContent = `THR\n${pct}%`;
      this.thrLabel.style.whiteSpace = 'pre';
    });
    this.set('flaps', `${st.flaps}`, () => {
      this.btns.flapsDown.textContent = `FLAP +\n${st.flaps}`;
      this.btns.flapsDown.style.whiteSpace = 'pre';
    });
    const mark = (id: string, on: boolean, color: string) =>
      this.set(id, on ? '1' : '0', () => {
        this.btns[id].style.borderColor = on ? color : 'rgba(255,255,255,0.5)';
        this.btns[id].style.color = on ? color : '#fff';
      });
    mark('gear', st.gearDown, '#4cff6a');
    mark('ap', st.autopilot, '#5cc8ff');
    mark('pbrk', st.parkingBrake, '#ff6060');
    mark('eng', st.engines, '#4cff6a');
  }
  private set(key: string, val: string, fn: () => void) {
    if (this.shown[key] === val) return;
    this.shown[key] = val;
    fn();
  }

  dispose(): void {
    this.root.remove();
  }
}
