import { describe, expect, it } from 'vitest';
import { DevConsole } from './console';

describe('dev console', () => {
  const make = () => {
    const c = new DevConsole();
    let cash = 0;
    c.register(
      { name: 'money', args: '<amount>', help: 'Add cash.', run: (a) => `cash ${(cash += Number(a[0]))}` },
      {
        name: 'boom',
        args: '',
        help: 'Fails.',
        run: () => {
          throw new Error('nope');
        },
      },
      { name: 'later', args: '', help: 'Async.', run: async () => 'done' },
    );
    return c;
  };

  it('runs commands with arguments, case-insensitively', async () => {
    const c = make();
    expect(await c.exec('money 500')).toBe('cash 500');
    expect(await c.exec('  MONEY   250 ')).toBe('cash 750');
    expect(await c.exec('later')).toBe('done');
    expect(await c.exec('')).toBe('');
  });

  it('reports unknown commands and errors as text', async () => {
    const c = make();
    expect(await c.exec('fly me')).toMatch(/^! Unknown command "fly"/);
    expect(await c.exec('boom')).toBe('! nope');
  });

  it('help lists every command and explains one', async () => {
    const c = make();
    const all = await c.exec('help');
    for (const n of ['help', 'money <amount>', 'boom', 'later']) expect(all).toContain(n);
    expect(await c.exec('help money')).toBe('money <amount> — Add cash.');
  });

  it('installs cheat() and cheats.<name>() for the browser console', async () => {
    const c = make();
    const g: Record<string, unknown> = {};
    const log = console.log;
    console.log = () => {};
    try {
      c.installGlobals(g);
      expect(await (g.cheat as (l: string) => Promise<string>)('money 5')).toBe('cash 5');
      const cheats = g.cheats as Record<string, (...a: unknown[]) => Promise<string>>;
      expect(await cheats.money(10)).toBe('cash 15');
      expect(Object.keys(cheats)).toContain('money');
    } finally {
      console.log = log;
    }
  });
});
