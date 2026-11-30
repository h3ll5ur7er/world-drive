import { describe, expect, test } from 'vitest';
import { InputManager } from './index';
import { PedalCalibration, shapeStick } from './devices';

class FakeWin extends EventTarget {}

function key(t: EventTarget, type: 'keydown' | 'keyup', code: string, opts: { repeat?: boolean; target?: unknown } = {}) {
  const e = new Event(type, { cancelable: true });
  Object.defineProperty(e, 'code', { value: code });
  Object.defineProperty(e, 'repeat', { value: !!opts.repeat });
  for (const k of ['ctrlKey', 'metaKey', 'altKey']) Object.defineProperty(e, k, { value: false });
  if (opts.target) Object.defineProperty(e, 'target', { value: opts.target });
  t.dispatchEvent(e);
  return e;
}

describe('InputManager (keyboard)', () => {
  test('levels, edges, repeat suppression, gear keys, preventDefault, enable/disable', () => {
    const w = new FakeWin();
    const im = new InputManager(w as unknown as Window);
    key(w, 'keydown', 'KeyW');
    let o = im.poll(1 / 60);
    expect(o.throttle).toBe(1);
    expect(o.steerAnalog).toBe(false);

    const e = key(w, 'keydown', 'KeyE');
    expect(e.defaultPrevented).toBe(true);
    o = im.poll(1 / 60);
    expect(o.shiftUp).toBe(true);
    key(w, 'keydown', 'KeyE', { repeat: true });
    o = im.poll(1 / 60);
    expect(o.shiftUp).toBe(false);
    key(w, 'keyup', 'KeyE');

    key(w, 'keydown', 'Digit3');
    expect(im.poll(1 / 60).gearSelect).toBe(3);
    expect(im.poll(1 / 60).gearSelect).toBe(null);
    key(w, 'keydown', 'KeyR');
    expect(im.poll(1 / 60).gearSelect).toBe(-1);

    key(w, 'keydown', 'KeyA');
    o = im.poll(1 / 60);
    expect(o.steer).toBe(-1);
    key(w, 'keydown', 'KeyD');
    expect(im.poll(1 / 60).steer).toBe(0);
    key(w, 'keyup', 'KeyA');
    expect(im.poll(1 / 60).steer).toBe(1);

    expect(key(w, 'keydown', 'Space').defaultPrevented).toBe(true);
    expect(im.poll(1 / 60).handbrake).toBe(1);
    key(w, 'keydown', 'ShiftLeft');
    expect(im.poll(1 / 60).clutch).toBe(1);
    key(w, 'keydown', 'KeyH');
    expect(im.poll(1 / 60).horn).toBe(true);

    // typing into a text field does not drive the car
    const ev = key(w, 'keydown', 'KeyI', { target: { tagName: 'INPUT' } });
    expect(ev.defaultPrevented).toBe(false);
    expect(im.poll(1 / 60).toggleEngine).toBe(false);

    im.setEnabled(false);
    o = im.poll(1 / 60);
    expect(o.throttle).toBe(0);
    expect(o.handbrake).toBe(0);
    expect(key(w, 'keydown', 'Space').defaultPrevented).toBe(false);
    im.setEnabled(true);
    expect(im.poll(1 / 60).throttle).toBe(0); // keys were released while disabled
    im.dispose();
  });
});

describe('device helpers', () => {
  test('stick shaping keeps sign and range, has a dead-zone', () => {
    expect(shapeStick(0.05)).toBe(0);
    expect(shapeStick(1)).toBe(1);
    expect(shapeStick(-1)).toBe(-1);
    expect(shapeStick(0.5)).toBeGreaterThan(0);
    expect(shapeStick(0.5)).toBeLessThan(0.5);
  });
  test('pedal calibration learns the rest position', () => {
    const c = new PedalCalibration();
    expect(c.value(2, 1)).toBe(0); // rests at +1
    expect(c.value(2, -1)).toBeCloseTo(1, 2);
    expect(c.value(2, 0)).toBeGreaterThan(0.4);
    expect(c.value(3, -1)).toBe(0); // rests at -1
    expect(c.value(3, 1)).toBeCloseTo(1, 2);
  });
});
