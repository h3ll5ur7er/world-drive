import { afterEach, describe, expect, test, vi } from 'vitest';
import { InputManager } from './index';

class FakeWin extends EventTarget {}

function key(t: EventTarget, type: 'keydown' | 'keyup', code: string) {
  const e = new Event(type, { cancelable: true });
  Object.defineProperty(e, 'code', { value: code });
  Object.defineProperty(e, 'repeat', { value: false });
  for (const k of ['ctrlKey', 'metaKey', 'altKey']) Object.defineProperty(e, k, { value: false });
  t.dispatchEvent(e);
}

function pad(axes: number[], pressed: number[] = []): Gamepad {
  const buttons = Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i), touched: false, value: pressed.includes(i) ? 1 : 0 }));
  return { id: 'Xbox Controller', index: 0, connected: true, mapping: 'standard', axes, buttons, timestamp: 0 } as unknown as Gamepad;
}

afterEach(() => vi.unstubAllGlobals());

describe('InputManager: get out / on foot', () => {
  test('F produces one enterExit edge per press', () => {
    const w = new FakeWin();
    const im = new InputManager(w as unknown as Window);
    key(w, 'keydown', 'KeyF');
    expect(im.poll(1 / 60).enterExit).toBe(true);
    expect(im.poll(1 / 60).enterExit).toBe(false);
    key(w, 'keyup', 'KeyF');
    key(w, 'keydown', 'KeyF');
    expect(im.poll(1 / 60).enterExit).toBe(true);
    im.dispose();
  });

  test('gamepad RB → enterExit (edge); on foot the left stick also walks forward / back', () => {
    let gp = pad([0, 0, 0, 0]);
    vi.stubGlobal('navigator', { getGamepads: () => [gp] });
    const w = new FakeWin();
    const im = new InputManager(w as unknown as Window);
    expect(im.poll(1 / 60).enterExit).toBe(false);
    gp = pad([0, 0, 0, 0], [5]);
    expect(im.poll(1 / 60).enterExit).toBe(true);
    expect(im.poll(1 / 60).enterExit).toBe(false); // still held
    gp = pad([0, -1, 0, 0]);
    let o = im.poll(1 / 60);
    expect(o.throttle).toBe(0); // driving: the stick only steers
    im.setMode('foot');
    expect(im.inputMode).toBe('foot');
    o = im.poll(1 / 60);
    expect(o.throttle).toBe(1);
    expect(o.steerAnalog).toBe(true);
    gp = pad([0.5, 1, 0, 0]);
    o = im.poll(1 / 60);
    expect(o.brake).toBe(1);
    expect(o.throttle).toBe(0);
    expect(o.steer).toBeGreaterThan(0);
    im.setMode('drive');
    expect(im.poll(1 / 60).brake).toBe(0);
    im.dispose();
  });
});
