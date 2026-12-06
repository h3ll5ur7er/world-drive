/**
 * Input: keyboard (per BINDINGS), Gamepad API (standard mapping + best-effort
 * wheels/pedals), mouse free-look (right/middle-button drag) and simple
 * on-screen touch controls → one DriveInput per rendered frame.
 *
 * Level fields (throttle, brake, clutch, handbrake, steer, horn, lookBack,
 * lookX/Y) reflect the current state. Edge fields (shiftUp, shiftDown,
 * gearSelect, toggleEngine, indicator*, hazard, toggleLights, cycleCamera,
 * reset, cycleTransmission, pause) are true for exactly one poll per physical
 * press; key auto-repeat is ignored.
 */
import type { DriveInput } from '../core/types';
import { BINDINGS, type Action } from './bindings';
import {
  findWheelProfile,
  looksLikeWheel,
  PedalCalibration,
  shapeStick,
  STANDARD_AXES,
  STANDARD_BUTTONS,
  type WheelProfile,
} from './devices';

export { BINDINGS } from './bindings';

type EdgeAction =
  | 'shiftUp' | 'shiftDown' | 'toggleEngine' | 'indicatorLeft' | 'indicatorRight' | 'hazard'
  | 'toggleLights' | 'cycleCamera' | 'reset' | 'cycleTransmission' | 'enterExit' | 'pause';

const EDGE_ACTIONS: EdgeAction[] = [
  'shiftUp', 'shiftDown', 'toggleEngine', 'indicatorLeft', 'indicatorRight', 'hazard',
  'toggleLights', 'cycleCamera', 'reset', 'cycleTransmission', 'enterExit', 'pause',
];

const GEAR_ACTIONS: Partial<Record<Action, number>> = {
  gear1: 1, gear2: 2, gear3: 3, gear4: 4, gear5: 5, gear6: 6, gearR: -1, gearN: 0,
};

/** Kind of device that produced `steer` (read by the vehicle to pick the steering path). */
export type SteerDevice = 'keyboard' | 'stick' | 'wheel';
/** What the player controls: the car, or the driver on foot (changes the touch layout / stick mapping). */
export type InputMode = 'drive' | 'foot';
export interface DriveInputExt extends DriveInput {
  steerDevice: SteerDevice;
}

function neutral(): DriveInputExt {
  return {
    steerDevice: 'keyboard',
    throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, steerAnalog: false,
    shiftUp: false, shiftDown: false, gearSelect: null, toggleEngine: false,
    indicatorLeft: false, indicatorRight: false, hazard: false, toggleLights: false,
    horn: false, cycleCamera: false, reset: false, cycleTransmission: false, enterExit: false,
    lookBack: false, lookX: 0, lookY: 0, pause: false,
  };
}

function isEditable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

export class InputManager {
  private readonly out: DriveInputExt = neutral();
  private readonly target: HTMLElement | Window;
  private readonly keyTarget: Window;
  private enabled = true;

  // keyboard
  private readonly codeToActions = new Map<string, Action[]>();
  private readonly heldCodes = new Set<string>();
  private readonly edges = new Set<Action>();
  private kbSteerTime = -1;

  // gamepad
  private padIndex = -1;
  private readonly padPrev: boolean[] = [];
  private padActiveAt = -1e9;
  private kbActiveAt = 0;
  private now = 0;
  private readonly cal = new PedalCalibration();
  private wheel: WheelProfile | null = null;
  private wheelId = '';
  private readonly padButtonActions: { action: Action; button: number }[] = [];

  // mouse look
  private lookDragging = false;
  private lookAccX = 0;
  private lookAccY = 0;
  private lastPX = 0;
  private lastPY = 0;

  // touch
  private touchUi: TouchControls | null = null;
  private mode: InputMode = 'drive';
  private touchHidden = false;
  /** device that steered in the last poll */
  get steerDevice(): SteerDevice {
    return this.out.steerDevice;
  }

  private readonly onKeyDown = (e: KeyboardEvent) => this.key(e, true);
  private readonly onKeyUp = (e: KeyboardEvent) => this.key(e, false);
  private readonly onBlur = () => this.heldCodes.clear();
  private readonly onVis = () => {
    if (document.visibilityState !== 'visible') this.heldCodes.clear();
  };
  private readonly onPointerDown = (e: PointerEvent) => {
    if (!this.enabled) return;
    if (e.pointerType === 'touch') {
      this.ensureTouchUi();
      return;
    }
    if (e.button === 2 || e.button === 1) {
      this.lookDragging = true;
      this.lastPX = e.clientX;
      this.lastPY = e.clientY;
      if (e.button === 1) e.preventDefault();
    }
  };
  private readonly onPointerMove = (e: PointerEvent) => {
    if (!this.lookDragging) return;
    this.lookAccX += e.clientX - this.lastPX;
    this.lookAccY += e.clientY - this.lastPY;
    this.lastPX = e.clientX;
    this.lastPY = e.clientY;
  };
  private readonly onPointerUp = (e: PointerEvent) => {
    if (e.button === 2 || e.button === 1) this.lookDragging = false;
  };
  private readonly onContextMenu = (e: Event) => {
    if (this.enabled) e.preventDefault();
  };
  private readonly onTouchStart = () => {
    if (this.enabled) this.ensureTouchUi();
  };

  constructor(target: HTMLElement | Window) {
    this.target = target;
    this.keyTarget = (target as HTMLElement).ownerDocument?.defaultView ?? (target as Window);
    for (const b of BINDINGS) {
      for (const code of b.keys) {
        const list = this.codeToActions.get(code) ?? [];
        list.push(b.action);
        this.codeToActions.set(code, list);
      }
      const btn = STANDARD_BUTTONS[b.gamepad];
      if (btn !== undefined && b.action !== 'throttle' && b.action !== 'brake') this.padButtonActions.push({ action: b.action, button: btn });
    }
    const kt = this.keyTarget;
    kt.addEventListener('keydown', this.onKeyDown, { passive: false });
    kt.addEventListener('keyup', this.onKeyUp, { passive: false });
    kt.addEventListener('blur', this.onBlur);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVis);
    const t = target as HTMLElement;
    t.addEventListener('pointerdown', this.onPointerDown as EventListener);
    kt.addEventListener('pointermove', this.onPointerMove as EventListener);
    kt.addEventListener('pointerup', this.onPointerUp as EventListener);
    t.addEventListener('contextmenu', this.onContextMenu);
    t.addEventListener('touchstart', this.onTouchStart, { passive: true });
  }

  /** true if a gamepad/wheel is currently driving the analogue axes */
  get usingGamepad(): boolean {
    return this.padActiveAt > this.kbActiveAt;
  }

  /**
   * 'foot' while the driver walks: the left stick (gamepad) and the touch joystick also give forward /
   * backward (throttle / brake), the touch overlay shows a 2-D joystick, a camera drag zone and the
   * get-in button instead of the pedals. 'drive' (default) is the normal car layout.
   */
  setMode(mode: InputMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.touchUi?.setMode(mode);
  }

  get inputMode(): InputMode {
    return this.mode;
  }

  /**
   * Hide the touch overlay while another control scheme has the screen (flying), without
   * switching off keyboard / gamepad actions such as pause or get-out.
   */
  setTouchHidden(hidden: boolean): void {
    if (hidden === this.touchHidden) return;
    this.touchHidden = hidden;
    this.touchUi?.setVisible(this.enabled && !hidden);
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      this.heldCodes.clear();
      this.edges.clear();
      this.lookDragging = false;
    }
    this.touchUi?.setVisible(on && !this.touchHidden);
  }

  dispose(): void {
    const kt = this.keyTarget;
    kt.removeEventListener('keydown', this.onKeyDown);
    kt.removeEventListener('keyup', this.onKeyUp);
    kt.removeEventListener('blur', this.onBlur);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVis);
    const t = this.target as HTMLElement;
    t.removeEventListener('pointerdown', this.onPointerDown as EventListener);
    kt.removeEventListener('pointermove', this.onPointerMove as EventListener);
    kt.removeEventListener('pointerup', this.onPointerUp as EventListener);
    t.removeEventListener('contextmenu', this.onContextMenu);
    t.removeEventListener('touchstart', this.onTouchStart);
    this.touchUi?.dispose();
    this.touchUi = null;
  }

  private key(e: KeyboardEvent, down: boolean): void {
    if (!this.enabled) {
      if (!down) this.heldCodes.delete(e.code);
      return;
    }
    if (isEditable(e.target)) return;
    const actions = this.codeToActions.get(e.code);
    if (!actions) return;
    // don't swallow browser shortcuts (Ctrl+R, Cmd+L, ...)
    if (e.ctrlKey || e.metaKey || e.altKey) {
      if (!down) this.heldCodes.delete(e.code);
      return;
    }
    e.preventDefault();
    if (down) {
      if (!e.repeat && !this.heldCodes.has(e.code)) for (const a of actions) this.edges.add(a);
      this.heldCodes.add(e.code);
    } else this.heldCodes.delete(e.code);
  }

  private held(action: Action): boolean {
    for (const b of BINDINGS) {
      if (b.action !== action) continue;
      for (const k of b.keys) if (this.heldCodes.has(k)) return true;
    }
    return false;
  }

  /** read keyboard/gamepad/touch state → DriveInput for this frame. Returns a reused object. */
  poll(dt: number): DriveInputExt {
    const o = this.out;
    this.now += dt;
    if (!this.enabled) {
      Object.assign(o, NEUTRAL);
      this.edges.clear();
      return o;
    }
    // ── keyboard ──
    const kThr = this.held('throttle') ? 1 : 0;
    const kBrk = this.held('brake') ? 1 : 0;
    const kL = this.held('steerLeft') ? 1 : 0;
    const kR = this.held('steerRight') ? 1 : 0;
    const kClutch = this.held('clutch') ? 1 : 0;
    const kHb = this.held('handbrake') ? 1 : 0;
    if (kThr || kBrk || kL || kR || kClutch || kHb) this.kbActiveAt = this.now;
    if (kL || kR) this.kbSteerTime = this.now;
    o.throttle = kThr;
    o.brake = kBrk;
    o.clutch = kClutch;
    o.handbrake = kHb;
    o.steer = kR - kL;
    o.steerAnalog = false;
    o.steerDevice = 'keyboard';
    o.horn = this.held('horn');
    o.lookBack = this.held('lookBack');
    for (const a of EDGE_ACTIONS) o[a] = this.edges.has(a);
    o.gearSelect = null;
    for (const a of this.edges) {
      const g = GEAR_ACTIONS[a];
      if (g !== undefined) o.gearSelect = g;
    }
    this.edges.clear();

    // ── gamepad / wheel ──
    this.pollGamepad(o);

    // ── touch ──
    if (this.touchUi) this.touchUi.apply(o);

    // ── mouse look ──
    if (this.lookDragging) {
      o.lookX = clamp(this.lookAccX / 300, -1, 1);
      o.lookY = clamp(this.lookAccY / 200, -1, 1);
    } else {
      const k = Math.exp(-dt * 6);
      this.lookAccX *= k;
      this.lookAccY *= k;
      if (Math.abs(this.lookAccX) < 1) this.lookAccX = 0;
      if (Math.abs(this.lookAccY) < 1) this.lookAccY = 0;
      if (!this.usingGamepad || (o.lookX === 0 && o.lookY === 0)) {
        o.lookX = Math.abs(o.lookX) > Math.abs(this.lookAccX / 300) ? o.lookX : clamp(this.lookAccX / 300, -1, 1);
        o.lookY = Math.abs(o.lookY) > Math.abs(this.lookAccY / 200) ? o.lookY : clamp(this.lookAccY / 200, -1, 1);
      }
    }
    return o;
  }

  private pollGamepad(o: DriveInputExt): void {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (!nav || typeof nav.getGamepads !== 'function') return;
    const pads = nav.getGamepads();
    let gp: Gamepad | null = null;
    if (this.padIndex >= 0) gp = pads[this.padIndex] ?? null;
    if (!gp || !gp.connected) {
      gp = null;
      this.padIndex = -1;
      for (const p of pads) {
        if (p && p.connected && (p.mapping === 'standard' || looksLikeWheel(p) || p.axes.length >= 2)) {
          gp = p;
          this.padIndex = p.index;
          this.padPrev.length = 0;
          break;
        }
      }
    }
    if (!gp) {
      o.lookX = 0;
      o.lookY = 0;
      return;
    }
    const pressed = (i: number) => {
      const b = gp!.buttons[i];
      return !!b && (b.pressed || b.value > 0.5);
    };
    const edge = (i: number) => {
      const p = pressed(i);
      const was = this.padPrev[i] ?? false;
      return p && !was;
    };
    let active = false;
    let steer = 0, thr = 0, brk = 0, clutch = 0;
    if (gp.mapping === 'standard' && !looksLikeWheel(gp)) {
      this.wheel = null;
      steer = shapeStick(gp.axes[STANDARD_AXES.leftX] ?? 0, 0.1, 1.4);
      thr = gp.buttons[STANDARD_BUTTONS.RT]?.value ?? 0;
      brk = gp.buttons[STANDARD_BUTTONS.LT]?.value ?? 0;
      thr = thr < 0.03 ? 0 : thr;
      brk = brk < 0.03 ? 0 : brk;
      const lx = shapeStick(gp.axes[STANDARD_AXES.rightX] ?? 0, 0.15, 1.2);
      const ly = shapeStick(gp.axes[STANDARD_AXES.rightY] ?? 0, 0.15, 1.2);
      o.lookX = lx;
      o.lookY = ly;
      if (this.mode === 'foot') {
        // on foot the left stick is a 2-D move stick: up = forward
        const sy = shapeStick(gp.axes[STANDARD_AXES.leftY] ?? 0, 0.1, 1.4);
        if (sy < 0) thr = Math.max(thr, -sy);
        else if (sy > 0) brk = Math.max(brk, sy);
      }
      for (const { action, button } of this.padButtonActions) {
        if (action === 'clutch') {
          if (pressed(button)) clutch = 1;
          continue;
        }
        if (action === 'handbrake') {
          if (pressed(button)) o.handbrake = Math.max(o.handbrake, 1);
          continue;
        }
        if (action === 'horn') {
          if (pressed(button)) o.horn = true;
          continue;
        }
        if (action === 'lookBack') {
          if (pressed(button)) o.lookBack = true;
          continue;
        }
        if (edge(button)) {
          const g = GEAR_ACTIONS[action];
          if (g !== undefined) o.gearSelect = g;
          else if ((EDGE_ACTIONS as string[]).includes(action)) o[action as EdgeAction] = true;
        }
      }
      active = Math.abs(steer) > 0 || thr > 0 || brk > 0 || lx !== 0 || ly !== 0;
      for (let i = 0; i < gp.buttons.length; i++) if (pressed(i)) active = true;
    } else {
      // steering wheel / pedals (non-standard mapping)
      if (!this.wheel || this.wheelId !== gp.id) {
        this.wheel = findWheelProfile(gp);
        this.wheelId = gp.id;
        this.cal.reset();
      }
      const w = this.wheel;
      steer = clamp(gp.axes[w.steer] ?? 0, -1, 1);
      if (Math.abs(steer) < 0.01) steer = 0;
      let ta = w.throttle, ba = w.brake, ca = w.clutch;
      if (ta === -2) {
        const guess = this.cal.guessPedals(gp, w.steer);
        ta = guess[0] ?? -1;
        ba = guess[1] ?? -1;
        ca = guess[2] ?? -1;
      }
      thr = ta >= 0 ? this.cal.value(ta, gp.axes[ta]) : 0;
      brk = ba >= 0 ? this.cal.value(ba, gp.axes[ba]) : 0;
      clutch = ca >= 0 ? this.cal.value(ca, gp.axes[ca]) : 0;
      if (edge(w.shiftUp)) o.shiftUp = true;
      if (edge(w.shiftDown)) o.shiftDown = true;
      o.lookX = 0;
      o.lookY = 0;
      active = Math.abs(steer) > 0.02 || thr > 0 || brk > 0;
    }
    for (let i = 0; i < gp.buttons.length; i++) this.padPrev[i] = pressed(i);
    if (active) this.padActiveAt = this.now;

    o.throttle = Math.max(o.throttle, thr);
    o.brake = Math.max(o.brake, brk);
    o.clutch = Math.max(o.clutch, clutch);
    // keyboard steering wins while a steer key is held; otherwise the pad steers
    const kbSteering = this.kbSteerTime === this.now;
    if (!kbSteering && (steer !== 0 || this.usingGamepad)) {
      o.steer = steer;
      o.steerAnalog = true;
      o.steerDevice = this.wheel ? 'wheel' : 'stick';
    }
  }

  private ensureTouchUi(): void {
    if (this.touchUi || typeof document === 'undefined') return;
    const host = (this.target as HTMLElement).ownerDocument ? (this.target as HTMLElement) : document.body;
    this.touchUi = new TouchControls(host.parentElement ?? document.body);
    this.touchUi.setMode(this.mode);
    this.touchUi.setVisible(this.enabled && !this.touchHidden);
  }
}

const NEUTRAL = neutral();

function clamp(x: number, a: number, b: number): number {
  return x < a ? a : x > b ? b : x;
}


/**
 * Minimal on-screen controls for phones/tablets, created lazily on the first touch in their own container.
 * Drive layout: drag anywhere in the left zone to steer (horizontal offset from where the finger went
 * down), GAS / BRAKE pedals bottom-right, gear +/−, ignition and handbrake buttons, and the door button
 * (get out). Foot layout: the left zone is a 2-D thumb joystick (up = walk forward, full deflection =
 * run), dragging on the right half orbits the camera, and the door button (get in) sits bottom-right.
 */
class TouchControls {
  private readonly root: HTMLDivElement;
  private readonly knob: HTMLDivElement;
  private readonly driveButtons: HTMLDivElement[] = [];
  private readonly lookZone: HTMLDivElement;
  private readonly door: HTMLDivElement;
  private mode: InputMode = 'drive';
  private steer = 0;
  private move = 0;
  private steerId = -1;
  private steerX0 = 0;
  private steerY0 = 0;
  private lookId = -1;
  private lookX0 = 0;
  private lookY0 = 0;
  private lookX = 0;
  private lookY = 0;
  private gas = 0;
  private brake = 0;
  private hb = 0;
  private up = false;
  private down = false;
  private engine = false;
  private enterExit = false;

  constructor(parent: HTMLElement) {
    const root = (this.root = document.createElement('div'));
    root.className = 'wd-touch-controls';
    Object.assign(root.style, {
      position: 'fixed', left: '0', right: '0', bottom: '0', height: '45%', zIndex: '20',
      pointerEvents: 'none', userSelect: 'none', touchAction: 'none', font: '600 14px system-ui, sans-serif',
    } as CSSStyleDeclaration);

    // right half: camera drag (foot layout only; added first so the buttons stay on top)
    const look = (this.lookZone = this.el('div', { position: 'absolute', right: '0', bottom: '0', width: '50%', height: '100%', pointerEvents: 'auto', display: 'none' }));
    look.addEventListener('pointerdown', (e) => {
      this.lookId = e.pointerId;
      this.lookX0 = e.clientX - this.lookX * window.innerWidth * 0.3;
      this.lookY0 = e.clientY - this.lookY * window.innerHeight * 0.3;
      look.setPointerCapture(e.pointerId);
    });
    look.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.lookId) return;
      this.lookX = clamp((e.clientX - this.lookX0) / (window.innerWidth * 0.3), -1, 1);
      this.lookY = clamp((e.clientY - this.lookY0) / (window.innerHeight * 0.3), -1, 1);
    });
    const endLook = (e: PointerEvent) => {
      if (e.pointerId === this.lookId) this.lookId = -1;
    };
    look.addEventListener('pointerup', endLook);
    look.addEventListener('pointercancel', endLook);
    root.appendChild(look);

    const zone = this.el('div', { position: 'absolute', left: '0', bottom: '0', width: '50%', height: '100%', pointerEvents: 'auto' });
    zone.className = 'wd-tc-zone';
    const knob = (this.knob = this.el('div', {
      position: 'absolute', left: '50%', bottom: '18%', width: '64px', height: '64px', marginLeft: '-32px', borderRadius: '50%',
      background: 'rgba(255,255,255,0.18)', border: '2px solid rgba(255,255,255,0.45)',
    }));
    zone.appendChild(knob);
    zone.addEventListener('pointerdown', (e) => {
      this.steerId = e.pointerId;
      this.steerX0 = e.clientX;
      this.steerY0 = e.clientY;
      zone.setPointerCapture(e.pointerId);
    });
    zone.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.steerId) return;
      const r = window.innerWidth * 0.18;
      let x = (e.clientX - this.steerX0) / r;
      let y = this.mode === 'foot' ? -(e.clientY - this.steerY0) / Math.min(r, window.innerHeight * 0.2) : 0;
      const m = Math.hypot(x, y);
      if (m > 1) {
        x /= m;
        y /= m;
      }
      this.steer = x;
      this.move = y;
      knob.style.transform = `translate(${x * 60}px, ${-y * 60}px)`;
    });
    const endSteer = (e: PointerEvent) => {
      if (e.pointerId !== this.steerId) return;
      this.steerId = -1;
      this.steer = this.move = 0;
      knob.style.transform = '';
    };
    zone.addEventListener('pointerup', endSteer);
    zone.addEventListener('pointercancel', endSteer);
    root.appendChild(zone);

    const btn = (label: string, css: Partial<CSSStyleDeclaration>, on: (down: boolean) => void) => {
      const b = this.el('div', {
        position: 'absolute', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff',
        background: 'rgba(20,20,20,0.45)', border: '2px solid rgba(255,255,255,0.5)', borderRadius: '12px', pointerEvents: 'auto',
        ...css,
      });
      b.textContent = label;
      b.addEventListener('pointerdown', (e) => {
        b.setPointerCapture(e.pointerId);
        b.style.background = 'rgba(255,255,255,0.35)';
        on(true);
      });
      const up = () => {
        b.style.background = 'rgba(20,20,20,0.45)';
        on(false);
      };
      b.addEventListener('pointerup', up);
      b.addEventListener('pointercancel', up);
      root.appendChild(b);
      return b;
    };
    this.driveButtons.push(
      btn('GAS', { right: '16px', bottom: '16px', width: '72px', height: '120px' }, (d) => (this.gas = d ? 1 : 0)),
      btn('BRAKE', { right: '104px', bottom: '16px', width: '88px', height: '80px' }, (d) => (this.brake = d ? 1 : 0)),
      btn('HB', { right: '204px', bottom: '16px', width: '56px', height: '56px' }, (d) => (this.hb = d ? 1 : 0)),
      btn('+', { right: '16px', bottom: '150px', width: '56px', height: '48px' }, (d) => d && (this.up = true)),
      btn('−', { right: '80px', bottom: '150px', width: '56px', height: '48px' }, (d) => d && (this.down = true)),
      btn('⏻', { right: '144px', bottom: '150px', width: '48px', height: '48px' }, (d) => d && (this.engine = true)),
    );
    // class hooks: phone layouts (src/ui/style.css) re-pack these buttons for small screens
    ['gas', 'brake', 'hb', 'up', 'down', 'eng'].forEach((n, i) => (this.driveButtons[i].className = `wd-tc wd-tc-${n}`));
    // door: left of the ignition button in the car, bottom-right corner on foot
    this.door = btn('🚪 EXIT', { right: '200px', bottom: '150px', width: '72px', height: '48px', fontSize: '12px' }, (d) => d && (this.enterExit = true));
    this.door.className = 'wd-tc wd-touch-door';
    root.dataset.mode = this.mode;
    parent.appendChild(root);
  }

  private el(tag: string, css: Partial<CSSStyleDeclaration>): HTMLDivElement {
    const e = document.createElement(tag) as HTMLDivElement;
    Object.assign(e.style, css);
    return e;
  }

  setMode(mode: InputMode): void {
    this.mode = mode;
    this.root.dataset.mode = mode;
    const foot = mode === 'foot';
    for (const b of this.driveButtons) b.style.display = foot ? 'none' : 'flex';
    this.lookZone.style.display = foot ? '' : 'none';
    Object.assign(this.door.style, foot
      ? { right: '16px', bottom: '16px', width: '96px', height: '64px', fontSize: '14px' }
      : { right: '200px', bottom: '150px', width: '72px', height: '48px', fontSize: '12px' });
    this.door.textContent = foot ? '🚕 GET IN' : '🚪 EXIT';
    this.gas = this.brake = this.hb = 0;
    this.steer = this.move = 0;
    this.lookX = this.lookY = 0;
    this.lookId = -1;
    this.knob.style.transform = '';
  }

  setVisible(on: boolean): void {
    this.root.style.display = on ? '' : 'none';
    if (!on) this.gas = this.brake = this.hb = this.steer = this.move = this.lookX = this.lookY = 0;
  }

  apply(o: DriveInputExt): void {
    o.throttle = Math.max(o.throttle, this.gas);
    o.brake = Math.max(o.brake, this.brake);
    o.handbrake = Math.max(o.handbrake, this.hb);
    if (this.steerId >= 0) {
      o.steer = this.steer;
      o.steerAnalog = true;
      o.steerDevice = 'stick';
      if (this.mode === 'foot') {
        if (this.move > 0) o.throttle = Math.max(o.throttle, this.move);
        else o.brake = Math.max(o.brake, -this.move);
      }
    }
    if (this.mode === 'foot') {
      // camera drag: held while touching, springs back after release
      if (this.lookId < 0) {
        this.lookX *= 0.88;
        this.lookY *= 0.88;
        if (Math.abs(this.lookX) < 0.01) this.lookX = 0;
        if (Math.abs(this.lookY) < 0.01) this.lookY = 0;
      }
      if (this.lookX !== 0 || this.lookY !== 0) {
        o.lookX = this.lookX;
        o.lookY = this.lookY;
      }
    }
    if (this.up) o.shiftUp = true;
    if (this.down) o.shiftDown = true;
    if (this.engine) o.toggleEngine = true;
    if (this.enterExit) o.enterExit = true;
    this.up = this.down = this.engine = this.enterExit = false;
  }

  dispose(): void {
    this.root.remove();
  }
}
