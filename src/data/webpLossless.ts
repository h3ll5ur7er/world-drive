/**
 * Minimal WebP lossless (VP8L) decoder.
 *
 * Why not let the browser decode? Elevation tiles pack a height into the RGB
 * channels of each pixel, and the only way to get decoded pixels back from the
 * browser is a canvas read-back — which privacy protections (Brave "farbling",
 * Safari / Firefox fingerprinting resistance) deliberately perturb by ±1 in
 * random channels. Invisible in a photo; in a Terrarium tile ±1 in red is a
 * ±256 m spike. Decoding the bytes ourselves is exact everywhere.
 *
 * Implements the full bitstream: prefix codes, backward references, colour
 * cache, meta prefix codes and the four transforms.
 * Spec: https://developers.google.com/speed/webp/docs/webp_lossless_bitstream_specification
 */

export interface DecodedImage {
  width: number;
  height: number;
  /** pixels as 0xAARRGGBB */
  argb: Uint32Array;
}

class BitReader {
  private val = 0;
  private bits = 0;
  private pos: number;

  constructor(
    private buf: Uint8Array,
    start: number,
    private end: number,
  ) {
    this.pos = start;
  }

  private fill(): void {
    while (this.bits <= 24 && this.pos < this.end) {
      this.val |= this.buf[this.pos++] << this.bits;
      this.bits += 8;
    }
  }

  /** read n bits (0..24), least significant first */
  read(n: number): number {
    if (n === 0) return 0;
    if (this.bits < n) {
      this.fill();
      if (this.bits < n) throw new Error('webp: unexpected end of data');
    }
    const v = this.val & ((1 << n) - 1);
    this.val >>>= n;
    this.bits -= n;
    return v;
  }

  /** next 8 bits without consuming (zero-padded at the end of the stream) */
  peek8(): number {
    if (this.bits < 8) this.fill();
    return this.val & 255;
  }

  skip(n: number): void {
    if (this.bits < n) throw new Error('webp: unexpected end of data');
    this.val >>>= n;
    this.bits -= n;
  }

  ensure(n: number): boolean {
    if (this.bits < n) this.fill();
    return this.bits >= n;
  }
}

const MAX_LEN = 15;
const ROOT_BITS = 8;

/** Canonical prefix code with an 8-bit lookup table and a bit-by-bit fallback for longer codes. */
class PrefixCode {
  /** the only symbol, if the code has a single symbol (decodes without reading bits); else -1 */
  private single = -1;
  private table = new Int32Array(1 << ROOT_BITS);
  private counts = new Uint16Array(MAX_LEN + 1);
  private symbols: Uint16Array;

  constructor(lengths: Uint8Array, n: number) {
    const counts = this.counts;
    let used = 0;
    let last = 0;
    for (let s = 0; s < n; s++) {
      const l = lengths[s];
      if (l) {
        counts[l]++;
        used++;
        last = s;
      }
    }
    this.symbols = new Uint16Array(used);
    if (used === 0) {
      this.single = 0;
      return;
    }
    if (used === 1) {
      this.single = last;
      return;
    }
    // symbols sorted by (length, symbol)
    const offs = new Uint16Array(MAX_LEN + 2);
    for (let l = 1; l <= MAX_LEN; l++) offs[l + 1] = offs[l] + counts[l];
    const next = offs.slice();
    for (let s = 0; s < n; s++) if (lengths[s]) this.symbols[next[lengths[s]]++] = s;
    // root table for codes up to ROOT_BITS long (index = next bits as read, i.e. bit-reversed code)
    let code = 0;
    let idx = 0;
    for (let l = 1; l <= ROOT_BITS; l++) {
      for (let k = 0; k < counts[l]; k++, idx++, code++) {
        let rev = 0;
        for (let b = 0; b < l; b++) rev |= ((code >> b) & 1) << (l - 1 - b);
        const entry = (l << 16) | this.symbols[idx];
        for (let i = rev; i < 1 << ROOT_BITS; i += 1 << l) this.table[i] = entry;
      }
      code <<= 1;
    }
  }

  decode(br: BitReader): number {
    if (this.single >= 0) return this.single;
    const e = this.table[br.peek8()];
    if (e !== 0) {
      br.skip(e >> 16);
      return e & 0xffff;
    }
    // long code: canonical decode one bit at a time
    const counts = this.counts;
    let code = 0;
    let first = 0;
    let index = 0;
    for (let l = 1; l <= MAX_LEN; l++) {
      code |= br.read(1);
      const count = counts[l];
      if (code - count < first) return this.symbols[index + (code - first)];
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new Error('webp: bad prefix code');
  }
}

const CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

function readPrefixCode(br: BitReader, alphabet: number): PrefixCode {
  const lengths = new Uint8Array(alphabet);
  if (br.read(1)) {
    // simple code: one or two symbols
    const two = br.read(1);
    const first = br.read(br.read(1) ? 8 : 1);
    lengths[first] = 1;
    if (two) lengths[br.read(8)] = 1;
    return new PrefixCode(lengths, alphabet);
  }
  const clLengths = new Uint8Array(19);
  const numCl = 4 + br.read(4);
  for (let i = 0; i < numCl; i++) clLengths[CODE_LENGTH_ORDER[i]] = br.read(3);
  const clCode = new PrefixCode(clLengths, 19);
  let maxSymbol = alphabet;
  if (br.read(1)) {
    const nbits = 2 + 2 * br.read(3);
    maxSymbol = 2 + br.read(nbits);
    if (maxSymbol > alphabet) throw new Error('webp: bad code lengths');
  }
  let prev = 8;
  let s = 0;
  while (s < alphabet) {
    if (maxSymbol-- === 0) break;
    const c = clCode.decode(br);
    if (c < 16) {
      lengths[s++] = c;
      if (c) prev = c;
    } else {
      let repeat: number;
      let value = 0;
      if (c === 16) {
        repeat = 3 + br.read(2);
        value = prev;
      } else if (c === 17) repeat = 3 + br.read(3);
      else repeat = 11 + br.read(7);
      if (s + repeat > alphabet) throw new Error('webp: bad code lengths');
      while (repeat--) lengths[s++] = value;
    }
  }
  return new PrefixCode(lengths, alphabet);
}

/** (dy << 4) | (8 - dx) for the 120 short distance codes */
const CODE_TO_PLANE = [
  0x18, 0x07, 0x17, 0x19, 0x28, 0x06, 0x27, 0x29, 0x16, 0x1a, 0x26, 0x2a, 0x38, 0x05, 0x37, 0x39, 0x15, 0x1b, 0x36,
  0x3a, 0x25, 0x2b, 0x48, 0x04, 0x47, 0x49, 0x14, 0x1c, 0x35, 0x3b, 0x46, 0x4a, 0x24, 0x2c, 0x58, 0x45, 0x4b, 0x34,
  0x3c, 0x03, 0x57, 0x59, 0x13, 0x1d, 0x56, 0x5a, 0x23, 0x2d, 0x44, 0x4c, 0x55, 0x5b, 0x33, 0x3d, 0x68, 0x02, 0x67,
  0x69, 0x12, 0x1e, 0x66, 0x6a, 0x22, 0x2e, 0x54, 0x5c, 0x43, 0x4d, 0x65, 0x6b, 0x32, 0x3e, 0x78, 0x01, 0x77, 0x79,
  0x53, 0x5d, 0x11, 0x1f, 0x64, 0x6c, 0x42, 0x4e, 0x76, 0x7a, 0x21, 0x2f, 0x75, 0x7b, 0x31, 0x3f, 0x63, 0x6d, 0x52,
  0x5e, 0x00, 0x74, 0x7c, 0x41, 0x4f, 0x10, 0x20, 0x62, 0x6e, 0x30, 0x73, 0x7d, 0x51, 0x5f, 0x40, 0x72, 0x7e, 0x61,
  0x6f, 0x50, 0x71, 0x7f, 0x60, 0x70,
];

const subSize = (size: number, bits: number) => (size + (1 << bits) - 1) >> bits;

function copyValue(br: BitReader, prefix: number): number {
  if (prefix < 4) return prefix + 1;
  const extra = (prefix - 2) >> 1;
  const offset = (2 + (prefix & 1)) << extra;
  return offset + br.read(extra) + 1;
}

interface Transform {
  type: number;
  bits: number;
  /** image width this transform applies to */
  width: number;
  data: Uint32Array | null;
}

function decodeImageStream(br: BitReader, xsize: number, ysize: number, level0: boolean): Uint32Array {
  const transforms: Transform[] = [];
  let w = xsize;
  if (level0) {
    let seen = 0;
    while (br.read(1)) {
      const type = br.read(2);
      if (seen & (1 << type)) throw new Error('webp: repeated transform');
      seen |= 1 << type;
      if (type === 0 || type === 1) {
        const bits = br.read(3) + 2;
        const data = decodeImageStream(br, subSize(w, bits), subSize(ysize, bits), false);
        transforms.push({ type, bits, width: w, data });
      } else if (type === 2) {
        transforms.push({ type, bits: 0, width: w, data: null });
      } else {
        const n = br.read(8) + 1;
        const bits = n > 16 ? 0 : n > 4 ? 1 : n > 2 ? 2 : 3;
        const palette = decodeImageStream(br, n, 1, false);
        for (let i = 1; i < n; i++) palette[i] = addPixels(palette[i], palette[i - 1]);
        transforms.push({ type, bits, width: w, data: palette });
        w = subSize(w, bits);
      }
    }
  }

  let cacheBits = 0;
  if (br.read(1)) {
    cacheBits = br.read(4);
    if (cacheBits < 1 || cacheBits > 11) throw new Error('webp: bad colour cache size');
  }
  const cacheSize = cacheBits ? 1 << cacheBits : 0;

  let metaBits = 0;
  let metaW = 0;
  let meta: Uint32Array | null = null;
  let numGroups = 1;
  if (level0 && br.read(1)) {
    metaBits = br.read(3) + 2;
    metaW = subSize(w, metaBits);
    meta = decodeImageStream(br, metaW, subSize(ysize, metaBits), false);
    for (let i = 0; i < meta.length; i++) {
      const g = (meta[i] >>> 8) & 0xffff;
      meta[i] = g;
      if (g >= numGroups) numGroups = g + 1;
    }
  }
  const groups: PrefixCode[][] = [];
  for (let g = 0; g < numGroups; g++) {
    groups.push([
      readPrefixCode(br, 256 + 24 + cacheSize),
      readPrefixCode(br, 256),
      readPrefixCode(br, 256),
      readPrefixCode(br, 256),
      readPrefixCode(br, 40),
    ]);
  }

  const total = w * ysize;
  const pix = new Uint32Array(total);
  const cache = cacheSize ? new Uint32Array(cacheSize) : null;
  const cacheShift = 32 - cacheBits;
  let lastCached = 0;
  let pos = 0;
  let x = 0;
  let y = 0;
  let codes = groups[0];
  while (pos < total) {
    if (meta) codes = groups[meta[(y >> metaBits) * metaW + (x >> metaBits)]];
    const s = codes[0].decode(br);
    if (s < 256) {
      const r = codes[1].decode(br);
      const b = codes[2].decode(br);
      const a = codes[3].decode(br);
      pix[pos++] = ((a << 24) | (r << 16) | (s << 8) | b) >>> 0;
      if (++x >= w) {
        x = 0;
        y++;
      }
    } else if (s < 280) {
      const len = copyValue(br, s - 256);
      const dcode = copyValue(br, codes[4].decode(br));
      let dist: number;
      if (dcode > 120) dist = dcode - 120;
      else {
        const p = CODE_TO_PLANE[dcode - 1];
        dist = (p >> 4) * w + (8 - (p & 15));
        if (dist < 1) dist = 1;
      }
      if (dist > pos || pos + len > total) throw new Error('webp: bad backward reference');
      for (let i = 0; i < len; i++, pos++) pix[pos] = pix[pos - dist];
      x += len;
      while (x >= w) {
        x -= w;
        y++;
      }
    } else {
      if (!cache) throw new Error('webp: colour cache symbol without cache');
      while (lastCached < pos) {
        const c = pix[lastCached++];
        cache[Math.imul(c, 0x1e35a7bd) >>> cacheShift] = c;
      }
      pix[pos++] = cache[s - 280];
      if (++x >= w) {
        x = 0;
        y++;
      }
    }
  }

  let out: Uint32Array = pix;
  for (let t = transforms.length - 1; t >= 0; t--) out = inverseTransform(transforms[t], out, ysize);
  return out;
}

function addPixels(a: number, b: number): number {
  return ((((a & 0xff00ff00) >>> 0) + ((b & 0xff00ff00) >>> 0)) & 0xff00ff00) | (((a & 0x00ff00ff) + (b & 0x00ff00ff)) & 0x00ff00ff);
}

function avg2(a: number, b: number): number {
  return ((((a ^ b) & 0xfefefefe) >>> 1) + ((a & b) >>> 0)) >>> 0;
}

const clip = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);

function select(L: number, T: number, TL: number): number {
  // Manhattan distance of the gradient estimate L + T − TL to L (= |T − TL|) and to T (= |L − TL|)
  let dL = 0;
  let dT = 0;
  for (let sh = 0; sh < 32; sh += 8) {
    const l = (L >>> sh) & 255;
    const t = (T >>> sh) & 255;
    const tl = (TL >>> sh) & 255;
    dL += Math.abs(t - tl);
    dT += Math.abs(l - tl);
  }
  return dL < dT ? L : T;
}

function clampAddSubFull(a: number, b: number, c: number): number {
  let r = 0;
  for (let sh = 0; sh < 32; sh += 8) r |= clip(((a >>> sh) & 255) + ((b >>> sh) & 255) - ((c >>> sh) & 255)) << sh;
  return r >>> 0;
}

function clampAddSubHalf(a: number, b: number): number {
  let r = 0;
  for (let sh = 0; sh < 32; sh += 8) {
    const x = (a >>> sh) & 255;
    const y = (b >>> sh) & 255;
    r |= clip(x + (((x - y) / 2) | 0)) << sh;
  }
  return r >>> 0;
}

function inverseTransform(t: Transform, pix: Uint32Array, h: number): Uint32Array {
  const w = t.width;
  if (t.type === 2) {
    // add green to red and blue
    for (let i = 0; i < pix.length; i++) {
      const p = pix[i];
      const g = (p >>> 8) & 255;
      pix[i] = ((p & 0xff00ff00) | (((p & 0x00ff00ff) + ((g << 16) | g)) & 0x00ff00ff)) >>> 0;
    }
    return pix;
  }
  if (t.type === 0) {
    const data = t.data!;
    const bits = t.bits;
    const tw = subSize(w, bits);
    pix[0] = addPixels(pix[0], 0xff000000);
    for (let x = 1; x < w; x++) pix[x] = addPixels(pix[x], pix[x - 1]);
    for (let y = 1; y < h; y++) {
      const row = y * w;
      pix[row] = addPixels(pix[row], pix[row - w]);
      const trow = (y >> bits) * tw;
      for (let x = 1; x < w; x++) {
        const i = row + x;
        const mode = (data[trow + (x >> bits)] >>> 8) & 15;
        const L = pix[i - 1];
        const T = pix[i - w];
        let pred: number;
        switch (mode) {
          case 1:
            pred = L;
            break;
          case 2:
            pred = T;
            break;
          case 3:
            pred = pix[i - w + 1];
            break;
          case 4:
            pred = pix[i - w - 1];
            break;
          case 5:
            pred = avg2(avg2(L, pix[i - w + 1]), T);
            break;
          case 6:
            pred = avg2(L, pix[i - w - 1]);
            break;
          case 7:
            pred = avg2(L, T);
            break;
          case 8:
            pred = avg2(pix[i - w - 1], T);
            break;
          case 9:
            pred = avg2(T, pix[i - w + 1]);
            break;
          case 10:
            pred = avg2(avg2(L, pix[i - w - 1]), avg2(T, pix[i - w + 1]));
            break;
          case 11:
            pred = select(L, T, pix[i - w - 1]);
            break;
          case 12:
            pred = clampAddSubFull(L, T, pix[i - w - 1]);
            break;
          case 13:
            pred = clampAddSubHalf(avg2(L, T), pix[i - w - 1]);
            break;
          default:
            pred = 0xff000000;
        }
        pix[i] = addPixels(pix[i], pred);
      }
    }
    return pix;
  }
  if (t.type === 1) {
    const data = t.data!;
    const bits = t.bits;
    const tw = subSize(w, bits);
    for (let y = 0; y < h; y++) {
      const trow = (y >> bits) * tw;
      for (let x = 0; x < w; x++) {
        const m = data[trow + (x >> bits)];
        const g2r = (m << 24) >> 24;
        const g2b = (m << 16) >> 24;
        const r2b = (m << 8) >> 24;
        const i = y * w + x;
        const p = pix[i];
        const green = (p << 16) >> 24;
        const red = (((p >>> 16) & 255) + ((g2r * green) >> 5)) & 255;
        const blue = ((p & 255) + ((g2b * green) >> 5) + ((r2b * ((red << 24) >> 24)) >> 5)) & 255;
        pix[i] = ((p & 0xff00ff00) | (red << 16) | blue) >>> 0;
      }
    }
    return pix;
  }
  // colour indexing: expand (possibly bit-packed) indices through the palette
  const palette = t.data!;
  const out = new Uint32Array(w * h);
  const sw = subSize(w, t.bits);
  if (t.bits === 0) {
    for (let i = 0; i < out.length; i++) out[i] = palette[(pix[i] >>> 8) & 255] ?? 0;
    return out;
  }
  const bpp = 8 >> t.bits;
  const mask = (1 << bpp) - 1;
  const perPixel = 1 << t.bits;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const packed = (pix[y * sw + (x >> t.bits)] >>> 8) & 255;
      out[y * w + x] = palette[(packed >> ((x & (perPixel - 1)) * bpp)) & mask] ?? 0;
    }
  }
  return out;
}

/** True if the bytes are a WebP file with a lossless (VP8L) image. */
function findVp8l(bytes: Uint8Array): { start: number; end: number } | null {
  if (bytes.length < 20) return null;
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') return null;
  let p = 12;
  while (p + 8 <= bytes.length) {
    const size = bytes[p + 4] | (bytes[p + 5] << 8) | (bytes[p + 6] << 16) | (bytes[p + 7] << 24);
    if (tag(p) === 'VP8L') return { start: p + 8, end: Math.min(bytes.length, p + 8 + size) };
    p += 8 + size + (size & 1);
  }
  return null;
}

/**
 * Decode a lossless WebP. Returns null if the data is not a lossless WebP
 * (lossy WebP, PNG, …) so the caller can fall back to another decoder; throws
 * on a corrupt stream.
 */
export function decodeWebpLossless(bytes: Uint8Array): DecodedImage | null {
  const chunk = findVp8l(bytes);
  if (!chunk || bytes[chunk.start] !== 0x2f) return null;
  const br = new BitReader(bytes, chunk.start + 1, chunk.end);
  const width = br.read(14) + 1;
  const height = br.read(14) + 1;
  br.read(1); // alpha hint
  if (br.read(3) !== 0) return null; // unknown version
  br.ensure(1);
  return { width, height, argb: decodeImageStream(br, width, height, true) };
}
