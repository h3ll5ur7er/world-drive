import { describe, expect, it } from 'vitest';
import { decodeDemBytes } from './elevation';
import { decodeWebpLossless } from './webpLossless';
// a real elevation tile (Mapterhorn 14/8539/5779: Thun, with the lake in the south-east)
import tileUrl from './fixtures/dem-14-8539-5779.webp?inline';

function bytesOf(dataUrl: string): Uint8Array {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** FNV-1a over the pixel words */
function hash(a: Uint32Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < a.length; i++) {
    h ^= a[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

describe('lossless WebP decoder', () => {
  const bytes = bytesOf(tileUrl);

  it('decodes a real elevation tile bit-exactly', () => {
    const img = decodeWebpLossless(bytes)!;
    expect(img.width).toBe(512);
    expect(img.height).toBe(512);
    // reference: identical to the browser's own decoder on this tile (checked pixel by pixel in dev/webp.html)
    expect(hash(img.argb)).toBe(EXPECTED_HASH);
  });

  it('yields smooth, plausible heights (no decode noise)', () => {
    const dem = decodeDemBytes(bytes)!;
    expect(dem.size).toBe(512);
    let min = Infinity;
    let max = -Infinity;
    let maxStep = 0;
    for (let j = 0; j < 512; j++)
      for (let i = 0; i < 512; i++) {
        const h = dem.data[j * 512 + i];
        if (h < min) min = h;
        if (h > max) max = h;
        if (i) maxStep = Math.max(maxStep, Math.abs(h - dem.data[j * 512 + i - 1]));
      }
    // Thun: lake level ~558 m, hills to the east below 900 m; neighbouring 3.3 m pixels never differ by tens of metres
    expect(min).toBeGreaterThan(540);
    expect(max).toBeLessThan(900);
    expect(maxStep).toBeLessThan(12);
  });

  it('rejects data that is not a lossless WebP', () => {
    expect(decodeWebpLossless(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(decodeWebpLossless(new Uint8Array(64))).toBeNull();
    expect(decodeDemBytes(new TextEncoder().encode('\x89PNG\r\n\x1a\n' + 'x'.repeat(40)))).toBeNull();
  });

  it('throws on a truncated stream instead of returning garbage', () => {
    expect(() => decodeWebpLossless(bytes.slice(0, 4000))).toThrow();
  });
});

const EXPECTED_HASH = 435738981;
