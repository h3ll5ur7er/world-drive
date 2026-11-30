/**
 * GPU imagery textures with immutable storage that are filled tile by tile
 * (texSubImage2D via renderer.copyTextureToTexture), so streaming a 256² tile
 * never re-uploads the whole texture. Mipmaps are regenerated on the GPU once
 * per texture per frame.
 */
import * as THREE from 'three';
import { TILE_PX } from './imagery';

/** sRGB bytes used where imagery is missing (muted grass/grey). */
export const NEUTRAL_RGB: [number, number, number] = [104, 110, 88];

export class StorageTexture {
  /** live instance count (diagnostics) */
  static live = 0;
  readonly texture: THREE.DataTexture;
  readonly size: number;
  /** true once anything has been copied into it */
  painted = false;

  constructor(size: number, anisotropy: number, repeat = false) {
    this.size = size;
    const t = new THREE.DataTexture(null, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.colorSpace = THREE.SRGBColorSpace;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    t.anisotropy = anisotropy;
    t.flipY = false;
    t.unpackAlignment = 4;
    // allocate storage only (no CPU data); content arrives via copies
    t.source.dataReady = false;
    t.needsUpdate = true;
    this.texture = t;
    StorageTexture.live++;
  }

  /** GPU bytes incl. mip chain */
  get bytes(): number {
    return Math.round((this.size * this.size * 4 * 4) / 3);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    StorageTexture.live--;
    this.texture.dispose();
  }
  private disposed = false;
}

interface Upload {
  dst: StorageTexture;
  src: ImageBitmap | null; // null = neutral fill of a TILE_PX block
  x: number;
  y: number;
  done?: () => void;
  /** regenerate mipmaps after this copy (if it is the last one into dst in its batch) */
  mips: boolean;
}

export class Uploader {
  private q: Upload[] = [];
  private holder = new THREE.Texture();
  private neutral: THREE.DataTexture;
  private pos = new THREE.Vector2();
  private renderer: THREE.WebGLRenderer;
  /** copies performed (stats) */
  copies = 0;

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;
    const data = new Uint8Array(TILE_PX * TILE_PX * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = NEUTRAL_RGB[0];
      data[i + 1] = NEUTRAL_RGB[1];
      data[i + 2] = NEUTRAL_RGB[2];
      data[i + 3] = 255;
    }
    this.neutral = new THREE.DataTexture(data, TILE_PX, TILE_PX, THREE.RGBAFormat, THREE.UnsignedByteType);
  }

  get pending(): number {
    return this.q.length;
  }

  /** Queue a copy of `src` (any size) to (x,y) of dst; the bitmap is closed after the copy. */
  push(dst: StorageTexture, src: ImageBitmap, x: number, y: number, done?: () => void, mips = true): void {
    this.q.push({ dst, src, x, y, done, mips });
  }

  /** Queue a neutral fill of the rectangle (multiples of TILE_PX). */
  fillNeutral(dst: StorageTexture, x: number, y: number, w: number, h: number, done?: () => void): void {
    for (let j = 0; j < h; j += TILE_PX)
      for (let i = 0; i < w; i += TILE_PX) this.q.push({ dst, src: null, x: x + i, y: y + j, done: i + TILE_PX >= w && j + TILE_PX >= h ? done : undefined, mips: true });
  }

  /** Drop queued uploads into a texture that is about to be disposed. */
  drop(dst: StorageTexture): void {
    let w = 0;
    for (let r = 0; r < this.q.length; r++) {
      const u = this.q[r];
      if (u.dst === dst) u.src?.close();
      else this.q[w++] = u;
    }
    this.q.length = w;
  }

  /** Blit mip level 1 of `src` into level 0 of `dst` (dst.size must be src.size/2). */
  downsample(src: StorageTexture, dst: StorageTexture): void {
    this.renderer.copyTextureToTexture(src.texture, dst.texture, null, null, 1, 0);
    dst.painted = true;
  }

  /** Immediately execute every queued copy into `dst` (e.g. before reading it back on the GPU). */
  flushInto(dst: StorageTexture): void {
    const mine: Upload[] = [];
    let w = 0;
    for (let r = 0; r < this.q.length; r++) {
      const u = this.q[r];
      if (u.dst === dst) mine.push(u);
      else this.q[w++] = u;
    }
    this.q.length = w;
    this.run(mine);
  }

  /** Execute up to `budget` queued copies (call once per frame), stopping early after `maxMs`. */
  flush(budget: number, maxMs = 4): void {
    const t0 = performance.now();
    while (budget > 0 && this.q.length) {
      // copies into the same texture are batched (one mip regeneration)
      const n = Math.min(budget, this.q.length, 4);
      this.run(this.q.splice(0, n));
      budget -= n;
      if (performance.now() - t0 > maxMs) break;
    }
  }

  private run(batch: Upload[]): void {
    for (let i = 0; i < batch.length; i++) {
      const u = batch[i];
      // regenerate mips only on the last copy into each texture in this batch
      let last = true;
      for (let k = i + 1; k < batch.length; k++) if (batch[k].dst === u.dst) { last = false; break; }
      const tex = u.dst.texture;
      tex.mipmapsAutoUpdate = last && u.mips;
      this.pos.set(u.x, u.y);
      if (u.src) {
        this.holder.image = u.src;
        this.renderer.copyTextureToTexture(this.holder, tex, null, this.pos);
        u.src.close();
        this.holder.image = null;
      } else {
        this.renderer.copyTextureToTexture(this.neutral, tex, null, this.pos);
      }
      tex.mipmapsAutoUpdate = true;
      u.dst.painted = true;
      this.copies++;
      u.done?.();
    }
  }

  dispose(): void {
    for (const u of this.q) u.src?.close();
    this.q.length = 0;
    this.neutral.dispose();
    this.holder.dispose();
  }
}
