/**
 * Procedural canvas textures for buildings (created once, shared by all chunks).
 *
 * Facade atlas: 8 styles (columns) × 2 rows (top = upper floors, bottom =
 * ground floor). Each tile is one "bay" (window axis) × one storey. Channels
 * are data, not colour: R = glass mask, G = luminance multiplier for the
 * wall colour (frames, sills, shadows; inside glass = reflection brightness),
 * B = accent mask (shutters / doors), tinted per building in the shader.
 */
import * as THREE from 'three';

export const FACADE_STYLES = 8;
export const enum FacadeStyle {
  Swiss = 0,
  Modern = 1,
  Office = 2,
  OldTown = 3,
  Plain = 4,
  Industrial = 5,
  Chalet = 6,
  Shed = 7,
}

const T = 128; // tile size in px

function canvas(w: number, h: number): [HTMLCanvasElement | OffscreenCanvas, CanvasRenderingContext2D] {
  const c: HTMLCanvasElement | OffscreenCanvas =
    typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : new OffscreenCanvas(w, h);
  return [c, c.getContext('2d') as CanvasRenderingContext2D];
}

/** rgb from channel values 0..1 */
const ch = (r: number, g: number, b: number) => `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;

let facadeTex: THREE.Texture | null = null;
let roofTex: THREE.Texture | null = null;

export function getFacadeTexture(): THREE.Texture {
  if (facadeTex) return facadeTex;
  const [cv, g] = canvas(T * FACADE_STYLES, T * 2);
  let seed = 99;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  // tile-local drawing helpers: (u,v) in metres-ish units of a 1×1 tile, v up from storey floor
  const tile = (col: number, row: number, draw: (r: (u0: number, v0: number, u1: number, v1: number, c: string) => void) => void) => {
    const ox = col * T;
    const oy = row * T;
    const rect = (u0: number, v0: number, u1: number, v1: number, c: string) => {
      g.fillStyle = c;
      g.fillRect(ox + u0 * T, oy + (1 - v1) * T, (u1 - u0) * T, (v1 - v0) * T);
    };
    // plaster base with faint noise
    for (let y = 0; y < T; y += 4)
      for (let x = 0; x < T; x += 4) {
        g.fillStyle = ch(0, 0.9 + rnd() * 0.06, 0);
        g.fillRect(ox + x, oy + y, 4, 4);
      }
    draw(rect);
  };
  // glass: R=1, G = reflection brightness gradient (lighter at the top)
  const glass = (r: (u0: number, v0: number, u1: number, v1: number, c: string) => void, u0: number, v0: number, u1: number, v1: number, mullions = true) => {
    const steps = 6;
    for (let s = 0; s < steps; s++) {
      const a = v0 + ((v1 - v0) * s) / steps;
      const b = v0 + ((v1 - v0) * (s + 1)) / steps;
      r(u0, a, u1, b, ch(1, 0.35 + (0.55 * s) / steps, 0));
    }
    if (mullions) {
      const um = (u0 + u1) / 2;
      r(um - 0.012, v0, um + 0.012, v1, ch(0, 0.95, 0));
      const vm = v0 + (v1 - v0) * 0.68;
      r(u0, vm - 0.012, u1, vm + 0.012, ch(0, 0.95, 0));
    }
  };
  const frame = (r: (u0: number, v0: number, u1: number, v1: number, c: string) => void, u0: number, v0: number, u1: number, v1: number, w = 0.025, lum = 0.98) => {
    r(u0 - w, v0 - w, u1 + w, v1 + w, ch(0, lum, 0));
  };
  const sill = (r: (u0: number, v0: number, u1: number, v1: number, c: string) => void, u0: number, u1: number, v: number) => {
    r(u0 - 0.04, v - 0.035, u1 + 0.04, v, ch(0, 0.62, 0));
  };
  const storeyLine = (r: (u0: number, v0: number, u1: number, v1: number, c: string) => void, lum = 0.82) => r(0, 0, 1, 0.025, ch(0, lum, 0));

  // 0 Swiss: window with shutters
  for (const row of [0, 1]) {
    tile(FacadeStyle.Swiss, row, (r) => {
      const u0 = 0.36, u1 = 0.64, v0 = row ? 0.3 : 0.28, v1 = row ? 0.78 : 0.76;
      frame(r, u0, v0, u1, v1, 0.02, 1);
      glass(r, u0, v0, u1, v1);
      r(u0 - 0.15, v0, u0 - 0.025, v1, ch(0, 0.85, 1)); // shutters
      r(u1 + 0.025, v0, u1 + 0.15, v1, ch(0, 0.85, 1));
      for (let k = 1; k < 8; k++) {
        const v = v0 + ((v1 - v0) * k) / 8;
        r(u0 - 0.15, v - 0.006, u0 - 0.025, v + 0.006, ch(0, 0.6, 1));
        r(u1 + 0.025, v - 0.006, u1 + 0.15, v + 0.006, ch(0, 0.6, 1));
      }
      sill(r, u0, u1, v0);
      if (row === 1) r(0, 0, 1, 0.06, ch(0, 0.7, 0)); // plinth
    });
  }
  // 1 Modern: big windows, balcony band
  tile(FacadeStyle.Modern, 0, (r) => {
    frame(r, 0.18, 0.22, 0.82, 0.86, 0.02, 0.75);
    glass(r, 0.18, 0.22, 0.82, 0.86);
    r(0, 0, 1, 0.08, ch(0, 0.7, 0));
    r(0.1, 0.08, 0.9, 0.2, ch(0, 0.55, 0)); // railing
  });
  tile(FacadeStyle.Modern, 1, (r) => {
    glass(r, 0.08, 0.06, 0.92, 0.86);
    r(0, 0.86, 1, 0.92, ch(0, 0.7, 0));
  });
  // 2 Office: ribbon windows
  tile(FacadeStyle.Office, 0, (r) => {
    r(0, 0.2, 1, 0.84, ch(0, 0.5, 0));
    glass(r, 0, 0.24, 1, 0.82, false);
    r(0.49, 0.24, 0.51, 0.82, ch(0, 0.45, 0));
    storeyLine(r, 0.75);
  });
  tile(FacadeStyle.Office, 1, (r) => {
    glass(r, 0.02, 0.04, 0.98, 0.9, false);
    r(0, 0.9, 1, 1, ch(0, 0.6, 0));
    r(0.49, 0.04, 0.51, 0.9, ch(0, 0.4, 0));
  });
  // 3 Old town: tall narrow windows; ground floor arcade
  tile(FacadeStyle.OldTown, 0, (r) => {
    const u0 = 0.37, u1 = 0.63, v0 = 0.24, v1 = 0.86;
    frame(r, u0, v0, u1, v1, 0.04, 0.78);
    glass(r, u0, v0, u1, v1);
    r(u0 - 0.06, v1 + 0.04, u1 + 0.06, v1 + 0.08, ch(0, 0.7, 0));
    sill(r, u0, u1, v0);
    storeyLine(r, 0.85);
  });
  tile(FacadeStyle.OldTown, 1, (r) => {
    // arcade: dark opening with a round-ish top, shop window deep inside
    r(0.08, 0, 0.92, 0.72, ch(0, 0.18, 0));
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI;
      const w = Math.sin(a) * 0.42;
      r(0.5 - w, 0.72, 0.5 + w, 0.72 + 0.12 * Math.sin(((k + 0.5) / 10) * Math.PI), ch(0, 0.18, 0));
    }
    glass(r, 0.2, 0.08, 0.8, 0.6, false);
    r(0, 0, 0.08, 1, ch(0, 0.82, 0));
    r(0.92, 0, 1, 1, ch(0, 0.82, 0));
  });
  // 4 Plain (gables, blank walls): small vent on the upper row
  tile(FacadeStyle.Plain, 0, (r) => {
    r(0.46, 0.5, 0.54, 0.6, ch(0, 0.55, 0));
  });
  tile(FacadeStyle.Plain, 1, (r) => {
    r(0, 0, 1, 0.07, ch(0, 0.72, 0));
  });
  // 5 Industrial: vertical panels, high ribbon window
  for (const row of [0, 1]) {
    tile(FacadeStyle.Industrial, row, (r) => {
      for (let k = 0; k < 8; k++) r(k / 8, 0, k / 8 + 0.012, 1, ch(0, 0.72, 0));
      if (row === 0) glass(r, 0.05, 0.62, 0.95, 0.84, false);
      else {
        r(0.15, 0, 0.85, 0.75, ch(0, 0.75, 1)); // roller door
        for (let k = 1; k < 14; k++) r(0.15, (k * 0.75) / 14, 0.85, (k * 0.75) / 14 + 0.008, ch(0, 0.55, 1));
      }
    });
  }
  // 6 Chalet: horizontal boards + shuttered window
  for (const row of [0, 1]) {
    tile(FacadeStyle.Chalet, row, (r) => {
      for (let k = 0; k < 16; k++) r(0, k / 16, 1, k / 16 + 0.012, ch(0, 0.68, 0));
      const u0 = 0.36, u1 = 0.64, v0 = 0.3, v1 = 0.75;
      frame(r, u0, v0, u1, v1, 0.03, 1.0);
      glass(r, u0, v0, u1, v1);
      r(u0 - 0.15, v0, u0 - 0.03, v1, ch(0, 0.9, 1));
      r(u1 + 0.03, v0, u1 + 0.15, v1, ch(0, 0.9, 1));
    });
  }
  // 7 Shed / garage
  tile(FacadeStyle.Shed, 0, (r) => {
    r(0.4, 0.45, 0.6, 0.62, ch(1, 0.5, 0));
  });
  tile(FacadeStyle.Shed, 1, (r) => {
    r(0.12, 0, 0.88, 0.78, ch(0, 0.8, 1));
    for (let k = 1; k < 6; k++) r(0.12, (k * 0.78) / 6, 0.88, (k * 0.78) / 6 + 0.01, ch(0, 0.55, 1));
  });

  const tex = new THREE.CanvasTexture(cv as HTMLCanvasElement);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  tex.generateMipmaps = true;
  facadeTex = tex;
  return tex;
}

/** Roof tile rows (grey-scale multiplier). u along the eaves, v up the slope, 1 unit = 1 m / 3. */
export function getRoofTexture(): THREE.Texture {
  if (roofTex) return roofTex;
  const S = 128;
  const [cv, g] = canvas(S, S);
  let seed = 7;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  g.fillStyle = 'rgb(225,225,225)';
  g.fillRect(0, 0, S, S);
  const rows = 8;
  const cols = 6;
  for (let j = 0; j < rows; j++) {
    const y = (j * S) / rows;
    const off = j % 2 ? S / cols / 2 : 0;
    for (let i = -1; i < cols; i++) {
      const x = off + (i * S) / cols;
      const l = 200 + rnd() * 50;
      g.fillStyle = `rgb(${l},${l},${l})`;
      g.fillRect(x + 1, y + 1, S / cols - 2, S / rows - 2);
    }
    // shadow under each row
    g.fillStyle = 'rgb(120,120,120)';
    g.fillRect(0, y + S / rows - 3, S, 3);
  }
  const tex = new THREE.CanvasTexture(cv as HTMLCanvasElement);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.anisotropy = 4;
  roofTex = tex;
  return tex;
}

export function disposeBuildingTextures(): void {
  facadeTex?.dispose();
  roofTex?.dispose();
  facadeTex = roofTex = null;
}
