/**
 * Time-sliced work: long build passes are written as generators that `yield` (a label) at cheap
 * checkpoints. `drain` runs one to completion synchronously; `runSliced` runs it in slices of about
 * `budgetMs` of work and gives the browser a frame between slices. Both execute exactly the same
 * code in the same order, so the results are identical.
 */
export type Work<T = void> = Generator<string, T, void>;

/** run to completion (synchronous) */
export function drain<T>(g: Work<T>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

export interface SliceStats {
  /** number of slices, longest slice (ms) and the label of the checkpoint that ended it, total work ms, wall ms */
  slices: number;
  maxMs: number;
  maxLabel: string;
  /** longest stretch between two checkpoints (ms) and the label ending it */
  maxGapMs: number;
  maxGapLabel: string;
  workMs: number;
  wallMs: number;
  /** (diagnostics) if set: every stretch between checkpoints longer than 10 ms, [ms, label] */
  gaps?: [number, string][];
}

const now = () => performance.now();

/** let the browser render a frame (rAF when visible, else a macrotask; a microtask outside a browser) */
function yieldFrame(): Promise<void> {
  const g = globalThis as { requestAnimationFrame?: (cb: () => void) => number; document?: { visibilityState?: string }; setTimeout?: (cb: () => void, ms: number) => unknown };
  if (typeof g.requestAnimationFrame === 'function' && g.document && g.document.visibilityState !== 'hidden')
    return new Promise((res) => g.requestAnimationFrame!(() => res()));
  if (g.document && typeof g.setTimeout === 'function') return new Promise((res) => g.setTimeout!(res, 0));
  return Promise.resolve();
}

/** run in slices of ≈ budgetMs of work, awaiting a frame between slices */
export async function runSliced<T>(g: Work<T>, budgetMs = 8, stats?: SliceStats): Promise<T> {
  const t0 = now();
  let s0 = t0, last = t0;
  for (;;) {
    const r = g.next();
    const t = now();
    if (stats) {
      const lab = r.done ? 'done' : r.value;
      if (t - last > stats.maxGapMs) { stats.maxGapMs = t - last; stats.maxGapLabel = lab; }
      if (stats.gaps && t - last > 10) stats.gaps.push([+(t - last).toFixed(1), lab]);
    }
    last = t;
    if (r.done) {
      if (stats) finish(stats, t - s0, 'done', t0, t);
      return r.value;
    }
    if (t - s0 >= budgetMs) {
      if (stats) finish(stats, t - s0, r.value, t0, t);
      await yieldFrame();
      s0 = last = now();
    }
  }
}

function finish(st: SliceStats, ms: number, label: string, t0: number, t: number): void {
  st.slices++;
  st.workMs += ms;
  if (ms > st.maxMs) { st.maxMs = ms; st.maxLabel = label; }
  st.wallMs = t - t0;
}

export function newSliceStats(): SliceStats {
  return { slices: 0, maxMs: 0, maxLabel: '', maxGapMs: 0, maxGapLabel: '', workMs: 0, wallMs: 0 };
}
