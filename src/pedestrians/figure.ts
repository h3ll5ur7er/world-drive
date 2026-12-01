/**
 * Instanced low-poly people: one InstancedMesh per body-part type (head,
 * torso, upper arm, forearm, thigh, shin → 6 draw calls, +6 in the shadow
 * pass), posed on the CPU every frame through per-instance matrices.
 *
 * Every part carries up to three per-instance colours (skin / clothes /
 * shoes …) selected per vertex, and optional pieces (long hair, skirt,
 * backpack) that are collapsed in the vertex shader when an instance does not
 * wear them — so a single geometry per part covers all variants.
 *
 * Body space: origin on the ground between the feet, +Y up, facing -Z.
 * Reference person 1.75 m tall (scaled per instance).
 */
import * as THREE from 'three';
import { HIP_DROP, kneeFlex, legDrop, legPose, STANCE, swingAmplitude, THIGH, type LegPose } from './gait';

// ───────────────────────────── geometry ─────────────────────────────

interface Ring {
  y: number;
  rx: number;
  rz: number;
  /** centre offset */
  cx?: number;
  cz?: number;
}

class Builder {
  pos: number[] = [];
  part: number[] = [];
  idx: number[] = [];

  private v(x: number, y: number, z: number, col: number, mask: number): number {
    this.pos.push(x, y, z);
    this.part.push(col, mask);
    return this.pos.length / 3 - 1;
  }

  /** Tapered elliptic tube through `rings` (bottom → top or any order), optional end caps. */
  tube(rings: Ring[], seg: number, col: number, mask = 0, capA = true, capB = true, a0 = 0, a1 = Math.PI * 2): void {
    const closed = a1 - a0 >= Math.PI * 2 - 1e-6;
    const cols = closed ? seg : seg + 1;
    const base = this.pos.length / 3;
    for (const r of rings) {
      for (let i = 0; i < cols; i++) {
        const a = a0 + ((a1 - a0) * i) / seg;
        this.v((r.cx ?? 0) + Math.sin(a) * r.rx, r.y, (r.cz ?? 0) + Math.cos(a) * r.rz, col, mask);
      }
    }
    const asc = rings[rings.length - 1].y > rings[0].y;
    for (let j = 0; j + 1 < rings.length; j++) {
      for (let i = 0; i < seg; i++) {
        const i1 = closed ? (i + 1) % seg : i + 1;
        const p00 = base + j * cols + i;
        const p01 = base + j * cols + i1;
        const p10 = base + (j + 1) * cols + i;
        const p11 = base + (j + 1) * cols + i1;
        if (asc) this.idx.push(p00, p01, p11, p00, p11, p10);
        else this.idx.push(p00, p11, p01, p00, p10, p11);
      }
    }
    if (closed) {
      const cap = (r: Ring, up: boolean) => {
        const b = this.pos.length / 3;
        for (let i = 0; i < seg; i++) {
          const a = a0 + ((a1 - a0) * i) / seg;
          this.v((r.cx ?? 0) + Math.sin(a) * r.rx, r.y, (r.cz ?? 0) + Math.cos(a) * r.rz, col, mask);
        }
        for (let i = 1; i + 1 < seg; i++) {
          if (up) this.idx.push(b, b + i, b + i + 1);
          else this.idx.push(b, b + i + 1, b + i);
        }
      };
      const lo = asc ? rings[0] : rings[rings.length - 1];
      const hi = asc ? rings[rings.length - 1] : rings[0];
      if (capA) cap(lo, false);
      if (capB) cap(hi, true);
    }
  }

  /** Ellipsoid (lat-long), polar angle from the top limited to `thetaMax`, tilted about X by `tilt`. */
  ellipsoid(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, wSeg: number, hSeg: number, col: number, mask = 0, thetaMax = Math.PI, tilt = 0): void {
    const base = this.pos.length / 3;
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    for (let j = 0; j <= hSeg; j++) {
      const th = (thetaMax * j) / hSeg;
      for (let i = 0; i < wSeg; i++) {
        const ph = (Math.PI * 2 * i) / wSeg;
        const x = Math.sin(th) * Math.sin(ph) * rx;
        const y = Math.cos(th) * ry;
        const z = Math.sin(th) * Math.cos(ph) * rz;
        // rotate about X: +tilt moves the top backwards (+Z)
        this.v(cx + x, cy + y * ct - z * st, cz + y * st + z * ct, col, mask);
      }
    }
    for (let j = 0; j < hSeg; j++)
      for (let i = 0; i < wSeg; i++) {
        const i1 = (i + 1) % wSeg;
        const a = base + j * wSeg + i;
        const b = base + j * wSeg + i1;
        const c = base + (j + 1) * wSeg + i;
        const d = base + (j + 1) * wSeg + i1;
        if (j > 0) this.idx.push(a, d, b);
        if (j < hSeg - 1 || thetaMax < Math.PI - 1e-3) this.idx.push(a, c, d);
      }
  }

  /** Axis-aligned box (separate faces, flat normals). */
  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, col: number, mask = 0, taperTop = 1): void {
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const tx = (x: number) => cx + (x - cx) * taperTop;
    const tz = (z: number) => cz + (z - cz) * taperTop;
    const P = [
      [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1],
      [tx(x0), y1, tz(z0)], [tx(x1), y1, tz(z0)], [tx(x1), y1, tz(z1)], [tx(x0), y1, tz(z1)],
    ];
    const faces = [
      [0, 1, 2, 3], // bottom
      [7, 6, 5, 4], // top
      [3, 2, 6, 7], // +z
      [1, 0, 4, 5], // -z
      [0, 3, 7, 4], // -x
      [2, 1, 5, 6], // +x
    ];
    for (const f of faces) {
      const b = this.pos.length / 3;
      for (const k of f) this.v(P[k][0], P[k][1], P[k][2], col, mask);
      this.idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('aPart', new THREE.Float32BufferAttribute(this.part, 2));
    g.setIndex(this.idx);
    g.computeVertexNormals();
    // vertices are not shared between pieces, so normals only smooth within a piece
    return g;
  }
}

/** colour slots */
const A = 0;
const B = 1;
const C = 2;
/** optional-piece masks */
const M1 = 1;
const M2 = 2;

/** Part pivots in reference body space (hip centre is the torso pivot). */
export const SHOULDER_X = 0.2;
export const SHOULDER_Y = 0.5;
export const NECK_Y = 0.53;
export const HIP_X = 0.09;
export const UPPER_ARM = 0.29;

function headGeometry(): THREE.BufferGeometry {
  const b = new Builder();
  // neck (skin)
  b.tube([{ y: -0.02, rx: 0.052, rz: 0.05 }, { y: 0.11, rx: 0.048, rz: 0.046 }], 6, A, 0, false, false);
  // head (skin), slightly forward
  b.ellipsoid(0, 0.18, -0.01, 0.083, 0.108, 0.098, 7, 5, A);
  // nose
  b.box(-0.014, 0.15, -0.118, 0.014, 0.185, -0.098, A, 0, 0.6);
  // hair cap (B), tilted back so it covers the back of the head lower
  b.ellipsoid(0, 0.19, 0.0, 0.09, 0.112, 0.106, 7, 2, B, 0, Math.PI * 0.5, 0.42);
  // long hair (B, optional): back half-tube down to the shoulders
  b.tube(
    [
      { y: 0.2, rx: 0.095, rz: 0.1, cz: 0.0 },
      { y: 0.04, rx: 0.1, rz: 0.085, cz: 0.025 },
      { y: -0.08, rx: 0.11, rz: 0.06, cz: 0.05 },
    ],
    4, B, M1, false, false, -Math.PI * 0.5, Math.PI * 0.5,
  );
  return b.build();
}

function torsoGeometry(): THREE.BufferGeometry {
  const b = new Builder();
  // pelvis / hips (B = trousers / skirt colour)
  b.tube(
    [
      { y: -0.1, rx: 0.15, rz: 0.1 },
      { y: 0.02, rx: 0.165, rz: 0.11 },
      { y: 0.13, rx: 0.152, rz: 0.1 },
    ],
    7, B, 0, true, false,
  );
  // chest (A = top)
  b.tube(
    [
      { y: 0.1, rx: 0.152, rz: 0.1 },
      { y: 0.3, rx: 0.165, rz: 0.112, cz: -0.008 },
      { y: 0.46, rx: 0.19, rz: 0.11 },
      { y: 0.55, rx: 0.13, rz: 0.08 },
    ],
    7, A, 0, false, true,
  );
  // skirt (B, optional)
  b.tube(
    [
      { y: 0.06, rx: 0.17, rz: 0.12 },
      { y: -0.38, rx: 0.25, rz: 0.2 },
    ],
    7, B, M1, true, false,
  );
  // backpack (C, optional) + straps
  b.box(-0.14, 0.13, 0.1, 0.14, 0.49, 0.25, C, M2, 0.85);
  b.box(-0.13, 0.44, -0.1, -0.08, 0.5, 0.1, C, M2);
  b.box(0.08, 0.44, -0.1, 0.13, 0.5, 0.1, C, M2);
  return b.build();
}

function upperArmGeometry(): THREE.BufferGeometry {
  const b = new Builder();
  b.tube([{ y: 0.035, rx: 0.052, rz: 0.055 }, { y: -0.15, rx: 0.048, rz: 0.05 }, { y: -0.3, rx: 0.04, rz: 0.042 }], 6, A);
  return b.build();
}

function forearmGeometry(): THREE.BufferGeometry {
  const b = new Builder();
  // forearm (A = sleeve or skin)
  b.tube([{ y: 0.01, rx: 0.04, rz: 0.042 }, { y: -0.25, rx: 0.032, rz: 0.034 }], 6, A);
  // hand (B = skin): flat, palm facing the body
  b.box(-0.018, -0.34, -0.035, 0.018, -0.245, 0.035, B, 0, 0.8);
  return b.build();
}

function thighGeometry(): THREE.BufferGeometry {
  const b = new Builder();
  b.tube([{ y: 0.05, rx: 0.085, rz: 0.09 }, { y: -0.2, rx: 0.075, rz: 0.08 }, { y: -0.45, rx: 0.056, rz: 0.06 }], 6, A);
  return b.build();
}

function shinGeometry(): THREE.BufferGeometry {
  const b = new Builder();
  // shin (A = trousers / skin)
  b.tube([{ y: 0.02, rx: 0.056, rz: 0.06, cz: 0.005 }, { y: -0.18, rx: 0.05, rz: 0.058, cz: 0.012 }, { y: -0.4, rx: 0.038, rz: 0.04 }], 6, A, 0, false, true);
  // shoe (B): ankle + foot, sole at -0.47
  b.box(-0.045, -0.47, -0.17, 0.045, -0.39, 0.06, B, 0, 0.82);
  return b.build();
}

// ───────────────────────────── material ─────────────────────────────

const VERT_DECL = /* glsl */ `
attribute vec2 aPart;
attribute vec3 aColA;
attribute vec3 aColB;
attribute vec3 aColC;
attribute vec2 aMask;
varying vec3 vPedCol;
`;
const MASK_VERTEX = /* glsl */ `
float pedKeep = aPart.y < 0.5 ? 1.0 : (aPart.y < 1.5 ? aMask.x : aMask.y);
vec3 transformed = vec3( position ) * pedKeep;
`;

function patchMaterial(m: THREE.Material, uNight: { value: number }, color: boolean): void {
  m.onBeforeCompile = (sh) => {
    if (color) sh.uniforms.uPedNight = uNight;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_DECL}`)
      .replace('#include <begin_vertex>', MASK_VERTEX);
    if (color) {
      sh.vertexShader = sh.vertexShader.replace(
        '#include <color_vertex>',
        '#include <color_vertex>\nvPedCol = aPart.x < 0.5 ? aColA : (aPart.x < 1.5 ? aColB : aColC);',
      );
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vPedCol;\nuniform float uPedNight;')
        .replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( diffuse * vPedCol, opacity );')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vPedCol * uPedNight;');
    }
  };
  m.customProgramCacheKey = () => (color ? 'ped-color' : 'ped-depth');
}

// ───────────────────────────── appearance ─────────────────────────────

const hex = (h: number) => new THREE.Color().setHex(h, THREE.SRGBColorSpace);
const SKIN = [0xf3d3bd, 0xeac0a0, 0xe0ac86, 0xc98e66, 0xa86f4b, 0x8a5636, 0x6b3f27, 0x4e2d1c].map(hex);
const HAIR = [0x1c1612, 0x2e2119, 0x4a3324, 0x6b4a2f, 0x9a7444, 0xc9a66b, 0x8c3d1f, 0x9b9590, 0xd8d4cf, 0x241c18].map(hex);
const TOPS = [
  0x2a3a5c, 0x8f1f24, 0xe8e6e0, 0x6c6f73, 0x2f5d3a, 0xd9a72b, 0x1a1a1c, 0x7aa6cf, 0xc8b496, 0xd77a9a, 0xd8662a, 0x3f7f86,
  0x5b3f74, 0xf0d9a8, 0x8a8f3a, 0xb3363f, 0x34495e, 0xeeeeee,
].map(hex);
const BOTTOMS = [0x2c3e5c, 0x3b5578, 0x1d1d20, 0x55575c, 0xb7a27a, 0x5a4130, 0x23263a, 0x6e6a60, 0x7c2b2b].map(hex);
const SHOES = [0xeeeeea, 0x1c1c1c, 0x4d3424, 0x7a7a7a, 0x2b3550, 0xb22a2a].map(hex);
const PACKS = [0x1f2a3a, 0x8a2020, 0x2d4a2d, 0x444448, 0xc9822b, 0x264f8a, 0x5c3a6b].map(hex);

export interface Look {
  skin: THREE.Color;
  hair: THREE.Color;
  top: THREE.Color;
  bottom: THREE.Color;
  shoes: THREE.Color;
  pack: THREE.Color;
  shortSleeves: boolean;
  /** 0 = trousers, 1 = shorts, 2 = skirt */
  legs: 0 | 1 | 2;
  longHair: boolean;
  bald: boolean;
  backpack: boolean;
}

/** deterministic little hash rng */
function seeded(seed: number): () => number {
  // scramble the seed first (nearby / similar seeds must not give similar looks)
  let h = (seed ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  let s = h || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, a: T[]): T => a[Math.floor(r() * a.length) % a.length];

export function lookFromSeed(seed: number, out: Look, warm = 0.5): Look {
  const r = seeded(seed);
  out.skin.copy(pick(r, SKIN));
  const greyish = r() < 0.15;
  out.hair.copy(greyish ? pick(r, HAIR.slice(7, 9)) : pick(r, HAIR.slice(0, 7)));
  out.top.copy(pick(r, TOPS));
  out.bottom.copy(pick(r, BOTTOMS));
  out.shoes.copy(pick(r, SHOES));
  out.pack.copy(pick(r, PACKS));
  out.shortSleeves = r() < 0.15 + 0.5 * warm;
  const lg = r();
  out.legs = lg < 0.14 ? 2 : lg < 0.14 + 0.25 * warm ? 1 : 0;
  out.longHair = r() < (out.legs === 2 ? 0.75 : 0.25);
  out.bald = !out.longHair && r() < 0.08;
  out.backpack = r() < 0.22;
  if (out.legs === 2) out.bottom.copy(pick(r, TOPS));
  // slight per-person variation of the clothing tone
  const v = 0.85 + 0.3 * r();
  out.top.multiplyScalar(v);
  return out;
}

// ───────────────────────────── renderer ─────────────────────────────

/** What the renderer needs to pose one person. */
export interface PoseInput {
  x: number;
  y: number;
  z: number;
  /** compass heading (0 = north/-Z, +π/2 = east) */
  yaw: number;
  /** height scale (1 = 1.75 m) and girth */
  h: number;
  w: number;
  /** gait phase 0..2π, walking blend 0..1, current speed m/s */
  phase: number;
  walk: number;
  speed: number;
  /** head yaw relative to the body (+ = to the right), rad */
  look: number;
  /** seconds (for idle sway) */
  t: number;
  seed: number;
  /** right arm raised and waving (taxi hail), 0..1 */
  wave?: number;
}

const PARTS = ['head', 'torso', 'upperArm', 'forearm', 'thigh', 'shin'] as const;
type PartName = (typeof PARTS)[number];
const PER_PED: Record<PartName, number> = { head: 1, torso: 1, upperArm: 2, forearm: 2, thigh: 2, shin: 2 };

interface PartMesh {
  mesh: THREE.InstancedMesh;
  colA: THREE.InstancedBufferAttribute;
  colB: THREE.InstancedBufferAttribute;
  colC: THREE.InstancedBufferAttribute;
  mask: THREE.InstancedBufferAttribute;
  arr: Float32Array;
  n: number;
}

const M_ROOT = new THREE.Matrix4();
const M_HIP = new THREE.Matrix4();
const M_CHEST = new THREE.Matrix4();
const M_A = new THREE.Matrix4();
const M_B = new THREE.Matrix4();
const M_T = new THREE.Matrix4();
const LEG_L: LegPose = { thigh: 0, knee: 0 };
const LEG_R: LegPose = { thigh: 0, knee: 0 };

/** M = M · R_x(a) (in place) */
function mulRotX(m: THREE.Matrix4, a: number): void {
  const e = m.elements;
  const c = Math.cos(a);
  const s = Math.sin(a);
  for (let i = 4; i < 8; i++) {
    const y = e[i];
    const z = e[i + 4];
    e[i] = y * c + z * s;
    e[i + 4] = z * c - y * s;
  }
}
/** M = M · R_y(a) */
function mulRotY(m: THREE.Matrix4, a: number): void {
  const e = m.elements;
  const c = Math.cos(a);
  const s = Math.sin(a);
  for (let i = 0; i < 4; i++) {
    const x = e[i];
    const z = e[i + 8];
    e[i] = x * c - z * s;
    e[i + 8] = x * s + z * c;
  }
}
/** M = M · R_z(a) */
function mulRotZ(m: THREE.Matrix4, a: number): void {
  const e = m.elements;
  const c = Math.cos(a);
  const s = Math.sin(a);
  for (let i = 0; i < 4; i++) {
    const x = e[i];
    const y = e[i + 4];
    e[i] = x * c + y * s;
    e[i + 4] = y * c - x * s;
  }
}
/** M = M · T(x, y, z) */
function mulTrans(m: THREE.Matrix4, x: number, y: number, z: number): void {
  const e = m.elements;
  e[12] += e[0] * x + e[4] * y + e[8] * z;
  e[13] += e[1] * x + e[5] * y + e[9] * z;
  e[14] += e[2] * x + e[6] * y + e[10] * z;
}
/** write M · S(sx, sy, sz) into arr at offset */
function writeScaled(m: THREE.Matrix4, sx: number, sy: number, sz: number, arr: Float32Array, o: number): void {
  const e = m.elements;
  arr[o] = e[0] * sx;
  arr[o + 1] = e[1] * sx;
  arr[o + 2] = e[2] * sx;
  arr[o + 3] = 0;
  arr[o + 4] = e[4] * sy;
  arr[o + 5] = e[5] * sy;
  arr[o + 6] = e[6] * sy;
  arr[o + 7] = 0;
  arr[o + 8] = e[8] * sz;
  arr[o + 9] = e[9] * sz;
  arr[o + 10] = e[10] * sz;
  arr[o + 11] = 0;
  arr[o + 12] = e[12];
  arr[o + 13] = e[13];
  arr[o + 14] = e[14];
  arr[o + 15] = 1;
}

export class FigureRenderer {
  readonly group = new THREE.Group();
  readonly maxPeds: number;
  private parts: Record<PartName, PartMesh>;
  private material: THREE.MeshLambertMaterial;
  private depth: THREE.MeshDepthMaterial;
  private uNight = { value: 0 };
  private used = 0;
  private look: Look = {
    skin: new THREE.Color(),
    hair: new THREE.Color(),
    top: new THREE.Color(),
    bottom: new THREE.Color(),
    shoes: new THREE.Color(),
    pack: new THREE.Color(),
    shortSleeves: false,
    legs: 0,
    longHair: false,
    bald: false,
    backpack: false,
  };

  constructor(maxPeds: number, shadows: boolean) {
    this.maxPeds = maxPeds;
    this.group.name = 'pedestrians';
    this.material = new THREE.MeshLambertMaterial({ color: 0xffffff });
    patchMaterial(this.material, this.uNight, true);
    this.depth = new THREE.MeshDepthMaterial();
    patchMaterial(this.depth, this.uNight, false);
    const geoms: Record<PartName, () => THREE.BufferGeometry> = {
      head: headGeometry,
      torso: torsoGeometry,
      upperArm: upperArmGeometry,
      forearm: forearmGeometry,
      thigh: thighGeometry,
      shin: shinGeometry,
    };
    const parts = {} as Record<PartName, PartMesh>;
    for (const name of PARTS) {
      const g = geoms[name]();
      const n = maxPeds * PER_PED[name];
      const mk = (k: number) => {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(n * k), k);
        return a;
      };
      const colA = mk(3);
      const colB = mk(3);
      const colC = mk(3);
      const mask = mk(2);
      g.setAttribute('aColA', colA);
      g.setAttribute('aColB', colB);
      g.setAttribute('aColC', colC);
      g.setAttribute('aMask', mask);
      const mesh = new THREE.InstancedMesh(g, this.material, n);
      mesh.name = `ped-${name}`;
      mesh.frustumCulled = false;
      mesh.castShadow = shadows;
      mesh.receiveShadow = true;
      mesh.customDepthMaterial = this.depth;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      const arr = mesh.instanceMatrix.array as Float32Array;
      arr.fill(0);
      parts[name] = { mesh, colA, colB, colC, mask, arr, n: PER_PED[name] };
      this.group.add(mesh);
    }
    this.parts = parts;
  }

  /** Triangles of one fully dressed person (all optional pieces). */
  get trianglesPerPerson(): number {
    let t = 0;
    for (const name of PARTS) t += (this.parts[name].mesh.geometry.index!.count / 3) * PER_PED[name];
    return t;
  }

  setNight(on: boolean): void {
    this.uNight.value = on ? 0.06 : 0;
  }

  /** Colours / optional pieces for the person in `slot` (call when it spawns). */
  setLook(slot: number, seed: number, warm: number): void {
    const L = lookFromSeed(seed, this.look, warm);
    const set = (p: PartMesh, a: THREE.Color, b: THREE.Color, c: THREE.Color, m1: number, m2: number) => {
      for (let k = 0; k < p.n; k++) {
        const i = slot * p.n + k;
        p.colA.setXYZ(i, a.r, a.g, a.b);
        p.colB.setXYZ(i, b.r, b.g, b.b);
        p.colC.setXYZ(i, c.r, c.g, c.b);
        p.mask.setXY(i, m1, m2);
      }
      p.colA.needsUpdate = p.colB.needsUpdate = p.colC.needsUpdate = p.mask.needsUpdate = true;
    };
    const P = this.parts;
    const hair = L.bald ? L.skin : L.hair;
    set(P.head, L.skin, hair, hair, L.longHair ? 1 : 0, 0);
    set(P.torso, L.top, L.bottom, L.pack, L.legs === 2 ? 1 : 0, L.backpack ? 1 : 0);
    set(P.upperArm, L.top, L.top, L.top, 0, 0);
    set(P.forearm, L.shortSleeves ? L.skin : L.top, L.skin, L.skin, 0, 0);
    set(P.thigh, L.legs === 0 || L.legs === 1 ? L.bottom : L.skin, L.bottom, L.bottom, 0, 0);
    set(P.shin, L.legs === 0 ? L.bottom : L.skin, L.shoes, L.shoes, 0, 0);
  }

  /** Begin a frame: `used` = highest slot index in use + 1. */
  begin(used: number): void {
    this.used = Math.min(used, this.maxPeds);
  }

  hide(slot: number): void {
    for (const name of PARTS) {
      const p = this.parts[name];
      const o = slot * p.n * 16;
      p.arr.fill(0, o, o + p.n * 16);
    }
  }

  /** Pose one person (walk cycle / idle) into its instance slots. */
  pose(slot: number, q: PoseInput): void {
    const h = q.h;
    const sx = q.w * h;
    const sy = h;
    const walk = q.walk;
    const v = q.speed > 0.6 ? q.speed : 0.6;
    const u = q.phase / (Math.PI * 2);
    const amp = swingAmplitude(v, h) * walk;
    const kf = kneeFlex(v) * walk;
    legPose(u, amp, kf, LEG_L);
    legPose(u + 0.5, amp, kf, LEG_R);
    // idle: weight shift onto one leg, the other knee relaxed
    const idle = 1 - walk;
    const shift = Math.sin(q.t * 0.55 + (q.seed % 97)) * idle;
    if (idle > 0) {
      LEG_L.knee += 0.12 * idle * Math.max(0, shift);
      LEG_R.knee += 0.12 * idle * Math.max(0, -shift);
      LEG_L.thigh += 0.05 * idle * Math.max(0, shift);
      LEG_R.thigh += 0.05 * idle * Math.max(0, -shift);
    }
    const dropL = legDrop(LEG_L, h);
    const dropR = legDrop(LEG_R, h);
    const hipY = (dropL > dropR ? dropL : dropR) + HIP_DROP * h;
    const cyc = Math.PI * 2 * u;
    const sway = (-0.018 * Math.cos(cyc - Math.PI * 2 * STANCE * 0.5) * walk + 0.025 * shift) * h;
    const lean = -(0.03 + 0.025 * v) * walk;
    const twist = 0.07 * Math.sin(cyc) * walk;

    // root: position, heading (compass → rotation about Y by -yaw)
    M_ROOT.makeTranslation(q.x, q.y, q.z);
    mulRotY(M_ROOT, -q.yaw);
    // hips
    M_HIP.copy(M_ROOT);
    mulTrans(M_HIP, sway, hipY, 0);
    mulRotZ(M_HIP, 0.04 * shift);
    // chest
    M_CHEST.copy(M_HIP);
    mulRotX(M_CHEST, lean);
    mulRotY(M_CHEST, twist);
    const P = this.parts;
    writeScaled(M_CHEST, sx, sy, sx, P.torso.arr, slot * 16);

    // head
    M_A.copy(M_CHEST);
    mulTrans(M_A, 0, NECK_Y * sy, 0);
    mulRotY(M_A, -twist - q.look);
    mulRotX(M_A, -lean * 0.6 + 0.04 * idle);
    const hs = 0.55 + 0.45 * h;
    writeScaled(M_A, hs * (0.6 + 0.4 * q.w), hs, hs * (0.6 + 0.4 * q.w), P.head.arr, slot * 16);

    // arms: swing opposite to the same-side leg
    for (let side = 0; side < 2; side++) {
      const sgn = side === 0 ? -1 : 1; // left = -X
      const leg = side === 0 ? LEG_L : LEG_R;
      const wv = side === 1 ? (q.wave ?? 0) : 0;
      const swing = -0.75 * leg.thigh * (1 - wv);
      const idleSwing = 0.03 * Math.sin(q.t * 0.8 + side * 2 + (q.seed % 13)) * idle;
      M_A.copy(M_CHEST);
      mulTrans(M_A, sgn * SHOULDER_X * sx, SHOULDER_Y * sy, 0);
      // hailing: upper arm raised up and out
      mulRotZ(M_A, sgn * (0.07 + 0.04 * q.w + wv * 2.45));
      mulRotX(M_A, swing + idleSwing + wv * 0.25);
      writeScaled(M_A, sx, sy, sx, P.upperArm.arr, (slot * 2 + side) * 16);
      mulTrans(M_A, 0, -UPPER_ARM * sy, 0);
      if (wv > 0) mulRotZ(M_A, sgn * wv * (0.25 + 0.4 * Math.sin(q.t * 8 + (q.seed % 7))));
      mulRotX(M_A, (0.18 + 0.45 * Math.max(0, swing) + 0.25 * walk * (v > 2 ? 1 : v / 2)) * (1 - wv) + wv * 0.3);
      writeScaled(M_A, sx, sy, sx, P.forearm.arr, (slot * 2 + side) * 16);
    }
    // legs
    for (let side = 0; side < 2; side++) {
      const sgn = side === 0 ? -1 : 1;
      const leg = side === 0 ? LEG_L : LEG_R;
      M_B.copy(M_HIP);
      mulTrans(M_B, sgn * HIP_X * sx, -HIP_DROP * sy, 0);
      mulRotX(M_B, leg.thigh);
      writeScaled(M_B, sx, sy, sx, P.thigh.arr, (slot * 2 + side) * 16);
      mulTrans(M_B, 0, -THIGH * sy, 0);
      mulRotX(M_B, -leg.knee);
      writeScaled(M_B, sx, sy, sx, P.shin.arr, (slot * 2 + side) * 16);
    }
    void M_T;
  }

  /** Upload this frame's matrices. */
  end(): void {
    for (const name of PARTS) {
      const p = this.parts[name];
      p.mesh.count = this.used * p.n;
      if (this.used > 0) {
        p.mesh.instanceMatrix.clearUpdateRanges();
        p.mesh.instanceMatrix.addUpdateRange(0, this.used * p.n * 16);
        p.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const name of PARTS) {
      const p = this.parts[name];
      p.mesh.geometry.dispose();
      p.mesh.dispose();
    }
    this.material.dispose();
    this.depth.dispose();
  }
}
