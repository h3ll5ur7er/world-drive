/**
 * Score sheet of the driving exam: per-item deductions, serious faults, the
 * final 0–100 score, pass/fail and the initial taxi-driver rating.
 */
import type { ExamItem, ExamResult } from '../taxi/types';

export type ItemKey = 'rules' | 'speed' | 'safety' | 'signals' | 'smooth' | 'route' | 'control' | 'estop' | 'parking' | 'finish';

interface ItemDef {
  key: ItemKey;
  label: string;
  max: number;
  /** set piece: only counted once it was actually tested */
  setPiece: boolean;
}

/** The score table (maxima add up to 100 when every set piece was tested). */
export const ITEMS: readonly ItemDef[] = [
  { key: 'rules', label: 'Traffic rules', max: 20, setPiece: false },
  { key: 'safety', label: 'Collisions', max: 15, setPiece: false },
  { key: 'speed', label: 'Speed discipline', max: 12, setPiece: false },
  { key: 'signals', label: 'Indicating', max: 10, setPiece: false },
  { key: 'smooth', label: 'Smooth driving', max: 8, setPiece: false },
  { key: 'route', label: 'Following the route', max: 8, setPiece: false },
  { key: 'control', label: 'Car control', max: 5, setPiece: false },
  { key: 'estop', label: 'Emergency stop', max: 8, setPiece: true },
  { key: 'parking', label: 'Parking', max: 10, setPiece: true },
  { key: 'finish', label: 'Final stop', max: 4, setPiece: true },
];

/** Pass mark (score) — also needs fewer than two serious faults. */
export const PASS_SCORE = 70;

/** Initial taxi rating for an exam result: fail 2.0–2.5, bare pass 3.0, excellent 4.2 (never 5). */
export function ratingFor(score: number, passed: boolean): number {
  const c = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const r = passed ? 3 + 1.2 * c((score - PASS_SCORE) / (100 - PASS_SCORE)) : 2 + 0.5 * c((score - 40) / (PASS_SCORE - 40));
  return Math.round(r * 10) / 10;
}

export class ExamScore {
  private lost = new Map<ItemKey, number>();
  private awarded = new Map<ItemKey, number>();
  private notes = new Map<ItemKey, Map<string, number>>();
  private custom = new Map<ItemKey, string>();
  serious = 0;
  minor = 0;
  /** a dangerous action (hard crash): immediate fail */
  dangerous = false;

  get faults(): number {
    return this.serious + this.minor;
  }

  /** Deduct `points` from item `key`; `label` is counted for the item's note. */
  fault(key: ItemKey, points: number, label: string, serious = false): void {
    this.lost.set(key, (this.lost.get(key) ?? 0) + points);
    if (serious) this.serious++;
    else this.minor++;
    let m = this.notes.get(key);
    if (!m) this.notes.set(key, (m = new Map()));
    const l = serious ? `${label} (serious)` : label;
    m.set(l, (m.get(l) ?? 0) + 1);
  }

  /** Deduct points without counting a fault (e.g. continuous speeding time). */
  deduct(key: ItemKey, points: number): void {
    this.lost.set(key, (this.lost.get(key) ?? 0) + points);
  }

  /** Points of a tested set piece (0..max) with the examiner's note. */
  award(key: ItemKey, points: number, note: string): void {
    const def = ITEMS.find((d) => d.key === key)!;
    this.awarded.set(key, Math.max(0, Math.min(def.max, points)));
    this.custom.set(key, note);
  }

  tested(key: ItemKey): boolean {
    return this.awarded.has(key);
  }

  /** Points currently lost on `key` (tests / debugging). */
  lostOn(key: ItemKey): number {
    return this.lost.get(key) ?? 0;
  }

  items(): ExamItem[] {
    const out: ExamItem[] = [];
    for (const d of ITEMS) {
      if (d.setPiece && !this.awarded.has(d.key)) continue;
      const base = d.setPiece ? this.awarded.get(d.key)! : d.max;
      const score = Math.max(0, Math.round((base - (this.lost.get(d.key) ?? 0)) * 10) / 10);
      let note = this.custom.get(d.key) ?? '';
      const m = this.notes.get(d.key);
      if (m) {
        const parts: string[] = [];
        for (const [l, n] of m) parts.push(n > 1 ? `${l} ×${n}` : l);
        note = note ? `${note}; ${parts.join(', ')}` : parts.join(', ');
      }
      if (!note) note = score >= d.max ? 'Good' : '';
      out.push({ label: d.label, score, max: d.max, note });
    }
    return out;
  }

  result(): ExamResult {
    const items = this.items();
    let s = 0, m = 0;
    for (const it of items) {
      s += it.score;
      m += it.max;
    }
    const score = m > 0 ? Math.round((s / m) * 100) : 0;
    const passed = !this.dangerous && this.serious < 2 && score >= PASS_SCORE;
    const rating = ratingFor(score, passed);
    return { score, passed, rating, items, verdict: this.verdict(score, passed) };
  }

  private verdict(score: number, passed: boolean): string {
    if (this.dangerous) return 'I had to stop the test: that collision was dangerous. Take some practice drives and try again.';
    if (!passed) {
      if (this.serious >= 2) return `That's not a pass, I'm afraid — ${this.serious} serious faults. You can still start driving a taxi, but passengers will be watching you closely.`;
      return `Not quite there (${score} points, ${PASS_SCORE} needed). You can still start driving a taxi with a modest rating — passengers will help you build it up.`;
    }
    if (score >= 92) return 'Excellent drive — calm, safe and precise. Welcome to the taxi business!';
    if (score >= 82) return 'A good, safe drive with only small slips. Congratulations — you have passed.';
    return 'You have passed. A few things to work on, but your passengers are in safe hands.';
  }
}
