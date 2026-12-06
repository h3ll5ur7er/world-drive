/**
 * Dev cheat console for play-testing: a small command line inside the game (works on a phone, too) and the
 * same commands in the browser's dev console (`cheat('money 50000')`, `cheats.money(50000)`, `cheats.help()`).
 *
 * The console knows nothing about the game: the game registers commands (name, usage, what it does, a function).
 */

export interface CheatCommand {
  name: string;
  /** argument synopsis, e.g. '<amount>' ('' for none) */
  args: string;
  help: string;
  /** shown as a one-tap button in the in-game console (the line that is run, e.g. 'money 100000') */
  quick?: { label: string; line: string }[];
  run(args: string[]): string | Promise<string>;
}

const STYLE = `
.devc{position:fixed;left:50%;top:max(8px,env(safe-area-inset-top));transform:translateX(-50%);z-index:10000;width:min(560px,calc(100vw - 16px));
  max-height:calc(100vh - 16px);display:none;flex-direction:column;gap:6px;padding:10px;border-radius:10px;
  background:rgba(12,16,22,.94);border:1px solid rgba(255,255,255,.18);color:#e8edf2;font:13px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  box-shadow:0 8px 30px rgba(0,0,0,.5);pointer-events:auto}
.devc.open{display:flex}
.devc-head{display:flex;align-items:center;justify-content:space-between;font-weight:700;letter-spacing:.04em;color:#ffd54a}
.devc-close{all:unset;cursor:pointer;padding:2px 10px;border-radius:6px;font-size:18px;line-height:1;color:#e8edf2}
.devc-close:hover{background:rgba(255,255,255,.12)}
.devc-log{overflow:auto;max-height:min(34vh,220px);white-space:pre-wrap;word-break:break-word;background:rgba(0,0,0,.35);border-radius:6px;padding:6px 8px;min-height:2.6em}
.devc-log .in{color:#8fb7ff}.devc-log .err{color:#ff8f8f}
.devc-row{display:flex;gap:6px}
.devc-in{flex:1;min-width:0;background:#05080c;color:#e8edf2;border:1px solid rgba(255,255,255,.25);border-radius:6px;padding:8px;font:inherit;font-size:16px}
.devc-run{all:unset;cursor:pointer;padding:0 14px;border-radius:6px;background:#ffd54a;color:#111;font-weight:700;text-align:center}
.devc-quick{display:flex;flex-wrap:wrap;gap:6px;overflow:auto;max-height:min(30vh,150px)}
.devc-quick button{all:unset;cursor:pointer;padding:7px 10px;border-radius:6px;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.14);font-size:12px}
.devc-quick button:hover{background:rgba(255,255,255,.2)}
@media (max-height:420px){.devc{gap:5px;padding:8px}.devc-log{max-height:17vh;min-height:1.5em}.devc-quick{max-height:42vh}.devc-in{padding:6px 8px}}
`;

export class DevConsole {
  private readonly commands = new Map<string, CheatCommand>();
  private root: HTMLDivElement | null = null;
  private log: HTMLDivElement | null = null;
  private input: HTMLInputElement | null = null;
  private quick: HTMLDivElement | null = null;
  private readonly history: string[] = [];
  private historyAt = 0;
  private open_ = false;
  /** called when the console opens / closes (the game stops reading the keyboard while it is open) */
  onToggle: ((open: boolean) => void) | null = null;

  constructor() {
    this.register({
      name: 'help',
      args: '[command]',
      help: 'List the commands, or explain one.',
      run: (a) => this.helpText(a[0]),
    });
  }

  register(...cmds: CheatCommand[]): void {
    for (const c of cmds) this.commands.set(c.name.toLowerCase(), c);
    if (this.quick) this.fillQuick();
  }

  get isOpen(): boolean {
    return this.open_;
  }

  helpText(name?: string): string {
    if (name) {
      const c = this.commands.get(name.toLowerCase());
      return c ? `${c.name}${c.args ? ' ' + c.args : ''} — ${c.help}` : `No such command: ${name}`;
    }
    const list = [...this.commands.values()];
    const w = Math.max(...list.map((c) => (c.name + ' ' + c.args).trim().length));
    return list.map((c) => `${(c.name + ' ' + c.args).trim().padEnd(w)}  ${c.help}`).join('\n');
  }

  /** Run one command line. Never throws: errors come back as text starting with '!'. */
  async exec(line: string): Promise<string> {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '';
    const c = this.commands.get(parts[0].toLowerCase());
    if (!c) return `! Unknown command "${parts[0]}" — try: help`;
    try {
      return (await c.run(parts.slice(1))) || 'ok';
    } catch (err) {
      return `! ${(err as Error).message || String(err)}`;
    }
  }

  /** `cheat('…')` and `cheats.<name>(…)` on the given global object (the browser's dev console). */
  installGlobals(target: Record<string, unknown>): void {
    const run = (line: string): Promise<string> =>
      this.exec(line).then((out) => {
        this.print(line, out);
        console.log(out);
        return out;
      });
    target.cheat = (line: unknown) => (typeof line === 'string' && line.trim() ? run(line) : run('help'));
    target.cheats = new Proxy(
      {},
      {
        get: (_t, key) => (typeof key === 'string' ? (...a: unknown[]) => run([key, ...a.map(String)].join(' ')) : undefined),
        ownKeys: () => [...this.commands.keys()],
        getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
      },
    );
  }

  toggle(): void {
    if (this.open_) this.close();
    else this.open();
  }

  open(): void {
    if (this.open_) return;
    this.build();
    this.open_ = true;
    this.root!.classList.add('open');
    this.onToggle?.(true);
    // not on touch devices: the on-screen keyboard would cover the quick buttons
    if (!matchMedia('(pointer: coarse)').matches) this.input!.focus();
  }

  close(): void {
    if (!this.open_) return;
    this.open_ = false;
    this.root?.classList.remove('open');
    this.input?.blur();
    this.onToggle?.(false);
  }

  private print(line: string, out: string): void {
    const log = this.log;
    if (!log) return;
    const a = document.createElement('div');
    a.className = 'in';
    a.textContent = '> ' + line;
    const b = document.createElement('div');
    if (out.startsWith('!')) b.className = 'err';
    b.textContent = out;
    log.append(a, b);
    while (log.childElementCount > 80) log.firstElementChild!.remove();
    log.scrollTop = log.scrollHeight;
  }

  private async submit(line: string): Promise<void> {
    line = line.trim();
    if (!line) return;
    if (this.history[this.history.length - 1] !== line) this.history.push(line);
    this.historyAt = this.history.length;
    const out = await this.exec(line);
    this.print(line, out);
  }

  private fillQuick(): void {
    const q = this.quick;
    if (!q) return;
    q.textContent = '';
    for (const c of this.commands.values()) {
      for (const k of c.quick ?? []) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = k.label;
        b.title = k.line;
        b.addEventListener('click', () => void this.submit(k.line));
        q.appendChild(b);
      }
    }
  }

  private build(): void {
    if (this.root) return;
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.appendChild(style);
    const root = document.createElement('div');
    root.className = 'devc';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Dev console');
    const head = document.createElement('div');
    head.className = 'devc-head';
    const title = document.createElement('span');
    title.textContent = 'DEV CONSOLE — type "help"';
    const close = document.createElement('button');
    close.className = 'devc-close';
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => this.close());
    head.append(title, close);
    const log = document.createElement('div');
    log.className = 'devc-log';
    const row = document.createElement('div');
    row.className = 'devc-row';
    const input = document.createElement('input');
    input.className = 'devc-in';
    input.type = 'text';
    input.placeholder = 'money 50000';
    input.autocapitalize = 'off';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('enterkeyhint', 'go');
    const go = document.createElement('button');
    go.className = 'devc-run';
    go.type = 'button';
    go.textContent = 'Run';
    const run = (): void => {
      const v = input.value;
      input.value = '';
      void this.submit(v);
    };
    go.addEventListener('click', run);
    // keys typed here must not drive the car
    const swallow = (e: KeyboardEvent): void => e.stopPropagation();
    input.addEventListener('keyup', swallow);
    input.addEventListener('keypress', swallow);
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        run();
      } else if (e.key === 'Escape' || e.code === 'Backquote') {
        e.preventDefault();
        this.close();
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        this.historyAt = Math.max(0, Math.min(this.history.length, this.historyAt + (e.key === 'ArrowUp' ? -1 : 1)));
        input.value = this.history[this.historyAt] ?? '';
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const v = input.value.trim().toLowerCase();
        const hit = v && !v.includes(' ') ? [...this.commands.keys()].filter((k) => k.startsWith(v)) : [];
        if (hit.length === 1) input.value = hit[0] + ' ';
      }
    });
    row.append(input, go);
    const quick = document.createElement('div');
    quick.className = 'devc-quick';
    root.append(head, log, row, quick);
    // touches on the console must not reach the game's touch controls / camera drag
    for (const ev of ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'click', 'wheel'] as const) {
      root.addEventListener(ev, (e) => e.stopPropagation());
    }
    document.body.appendChild(root);
    this.root = root;
    this.log = log;
    this.input = input;
    this.quick = quick;
    this.fillQuick();
    log.textContent = 'Cheats for play-testing. They change your saved career.\n';
  }
}
