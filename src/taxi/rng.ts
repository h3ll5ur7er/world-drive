/** Small deterministic random helpers (seeded, allocation-free per call). */

/** mulberry32: a fast 32-bit seeded PRNG returning [0,1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mix two integers into a well-spread 32-bit seed. */
export function hashSeed(a: number, b = 0): number {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca77)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function pick<T>(rng: () => number, list: readonly T[]): T {
  return list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
}

/** Pick a key from a weight table (weights need not sum to 1). */
export function pickWeighted<K extends string>(rng: () => number, weights: Readonly<Partial<Record<K, number>>>): K {
  let total = 0;
  for (const k in weights) total += weights[k] ?? 0;
  let r = rng() * total;
  let last: K | null = null;
  for (const k in weights) {
    const w = weights[k] ?? 0;
    if (w <= 0) continue;
    last = k;
    if (r < w) return k;
    r -= w;
  }
  if (last === null) throw new Error('pickWeighted: empty table');
  return last;
}
