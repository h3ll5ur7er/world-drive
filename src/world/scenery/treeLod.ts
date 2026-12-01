/**
 * Tree level of detail for one chunk.
 *
 *   near  (< LOD.near):  full species meshes (InstancedMesh ×3), cast shadows
 *   mid   (< LOD.mid):   one 18-triangle morphing shape, one draw call
 *   far   (< LOD.far):   one camera-facing impostor quad per tree, one draw call,
 *                        shrinking to nothing between fadeStart and far
 *
 * Instances are sorted into a 24×24 grid of cells (~70 m). When the camera
 * has moved a few metres, each LOD's buffer is refilled with the cells whose
 * distance range overlaps that LOD's band (with slack so refills are rare).
 * The exact per-tree switch happens in the vertex shaders: each LOD collapses
 * the instances outside its band, so a tree swaps representation at exactly
 * the same distance in both meshes (no gaps, no doubles, no cell-sized pops).
 */
import * as THREE from 'three';
import type { Quality } from '../../core/types';
import { SKY_UNIFORMS } from '../environment/skyState';
import { LOD, TREE_UNIFORMS, type LodDistances } from './lodState';
import { FOLIAGE_HEX, TRUNK, getTreeGeometries, getTreeMaterial } from './treeGeometry';

const G = 24; // cells per chunk axis
const NEAR_CAP = 1500; // max near instances per species per chunk
const MOVE_EPS = 4; // m of camera movement before re-evaluating
const SLACK = 10; // m: buffers cover their band ± this (≥ MOVE_EPS)

interface Bounds {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

export class TreeLod {
  readonly group = new THREE.Group();
  readonly count: number;
  private cx: number;
  private cz: number;
  /** sorted per cell: x, y, z (chunk-local), rot */
  private pos: Float32Array;
  /** H, W, species, tint seed */
  private dim: Float32Array;
  private cellStart: Int32Array;
  private cellBox: Float32Array; // per cell: minX, maxX, minY, maxY, minZ, maxZ (local)

  private near: THREE.InstancedMesh[] = [];
  private nearCap: number[] = [];
  private mid: THREE.Mesh;
  private far: THREE.Mesh;
  private midMember: Uint8Array;
  private farMember: Uint8Array;

  private lastX = Infinity;
  private lastY = Infinity;
  private lastZ = Infinity;
  private lastQ: LodDistances | null = null;

  constructor(b: Bounds, inst: Float32Array, quality: Quality) {
    const n = inst.length / 7;
    this.count = n;
    this.cx = (b.minX + b.maxX) / 2;
    this.cz = (b.minZ + b.maxZ) / 2;
    const cw = (b.maxX - b.minX) / G;
    const ch = (b.maxZ - b.minZ) / G;

    // ── counting sort by cell ──
    const cellOf = new Int32Array(n);
    const counts = new Int32Array(G * G + 1);
    for (let i = 0; i < n; i++) {
      const ci = Math.min(G - 1, Math.max(0, Math.floor((inst[i * 7] - b.minX) / cw)));
      const cj = Math.min(G - 1, Math.max(0, Math.floor((inst[i * 7 + 2] - b.minZ) / ch)));
      cellOf[i] = cj * G + ci;
      counts[cellOf[i] + 1]++;
    }
    for (let c = 0; c < G * G; c++) counts[c + 1] += counts[c];
    this.cellStart = counts.slice();
    const fill = counts.slice();
    this.pos = new Float32Array(n * 4);
    this.dim = new Float32Array(n * 4);
    this.cellBox = new Float32Array(G * G * 6);
    for (let c = 0; c < G * G; c++) {
      const ci = c % G;
      const cj = (c / G) | 0;
      const o = c * 6;
      this.cellBox[o] = b.minX + ci * cw - this.cx;
      this.cellBox[o + 1] = b.minX + (ci + 1) * cw - this.cx;
      this.cellBox[o + 2] = Infinity;
      this.cellBox[o + 3] = -Infinity;
      this.cellBox[o + 4] = b.minZ + cj * ch - this.cz;
      this.cellBox[o + 5] = b.minZ + (cj + 1) * ch - this.cz;
    }
    const spCount = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const k = fill[cellOf[i]]++;
      const s = i * 7;
      const r = inst[s + 6];
      this.pos[k * 4] = inst[s] - this.cx;
      this.pos[k * 4 + 1] = inst[s + 1];
      this.pos[k * 4 + 2] = inst[s + 2] - this.cz;
      this.pos[k * 4 + 3] = (r % 1) * Math.PI * 2 + Math.floor(r) * 0.001;
      this.dim[k * 4] = inst[s + 3];
      this.dim[k * 4 + 1] = inst[s + 4];
      this.dim[k * 4 + 2] = inst[s + 5];
      this.dim[k * 4 + 3] = Math.floor(r);
      spCount[inst[s + 5]]++;
      const o = cellOf[i] * 6;
      const y = inst[s + 1];
      if (y < this.cellBox[o + 2]) this.cellBox[o + 2] = y;
      if (y > this.cellBox[o + 3]) this.cellBox[o + 3] = y;
    }

    // ── near: full meshes ──
    const geos = getTreeGeometries();
    const mat = getTreeMaterial();
    for (let sp = 0; sp < 3; sp++) {
      const cap = Math.max(1, Math.min(spCount[sp], NEAR_CAP));
      const im = new THREE.InstancedMesh(geos[sp], mat, cap);
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      im.instanceColor.setUsage(THREE.DynamicDrawUsage);
      im.count = 0;
      im.visible = false;
      im.name = `trees-near-${sp}`;
      im.position.set(this.cx, 0, this.cz);
      im.castShadow = LOD[quality].treeShadows;
      im.receiveShadow = true;
      im.matrixAutoUpdate = false;
      im.updateMatrix();
      this.near.push(im);
      this.nearCap.push(spCount[sp] > 0 ? cap : 0);
      this.group.add(im);
    }

    // ── mid + far: one instanced draw each ──
    this.mid = this.makeInstanced(getMidGeometry(), getMidMaterial(), 'trees-mid');
    this.far = this.makeInstanced(getFarGeometry(), getFarMaterial(), 'trees-far');
    this.midMember = new Uint8Array(G * G);
    this.farMember = new Uint8Array(G * G);
  }

  private makeInstanced(base: THREE.BufferGeometry, mat: THREE.Material, name: string): THREE.Mesh {
    const g = new THREE.InstancedBufferGeometry();
    for (const k of Object.keys(base.attributes)) g.setAttribute(k, base.attributes[k]);
    const n = Math.max(1, this.count);
    const ip = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
    const id = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
    ip.setUsage(THREE.DynamicDrawUsage);
    id.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', ip);
    g.setAttribute('iDim', id);
    g.instanceCount = 0;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1);
    g.boundingBox = new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    const m = new THREE.Mesh(g, mat);
    m.name = name;
    m.position.set(this.cx, 0, this.cz);
    m.castShadow = false;
    m.receiveShadow = false;
    m.visible = false;
    m.matrixAutoUpdate = false;
    m.updateMatrix();
    this.group.add(m);
    return m;
  }

  /** min / max 3D distance from the local camera point to a cell's box */
  private cellDist(c: number, lx: number, ly: number, lz: number, out: Float32Array): void {
    const o = c * 6;
    const B = this.cellBox;
    const dx = Math.max(B[o] - lx, 0, lx - B[o + 1]);
    const dy = Math.max(B[o + 2] - ly, 0, ly - B[o + 3]);
    const dz = Math.max(B[o + 4] - lz, 0, lz - B[o + 5]);
    out[0] = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const fx = Math.max(Math.abs(lx - B[o]), Math.abs(lx - B[o + 1]));
    const fy = Math.max(Math.abs(ly - B[o + 2]), Math.abs(ly - B[o + 3])) + 40; // + tree height
    const fz = Math.max(Math.abs(lz - B[o + 4]), Math.abs(lz - B[o + 5]));
    out[1] = Math.sqrt(fx * fx + fy * fy + fz * fz);
  }

  private dd = new Float32Array(2);

  update(cam: THREE.Vector3, q: LodDistances): void {
    if (this.count === 0) return;
    const lx = cam.x - this.cx;
    const ly = cam.y;
    const lz = cam.z - this.cz;
    const mdx = lx - this.lastX, mdy = ly - this.lastY, mdz = lz - this.lastZ;
    if (q === this.lastQ && mdx * mdx + mdy * mdy + mdz * mdz < MOVE_EPS * MOVE_EPS) return;
    const qChanged = q !== this.lastQ;
    this.lastX = lx;
    this.lastY = ly;
    this.lastZ = lz;
    this.lastQ = q;
    if (qChanged) for (const im of this.near) im.castShadow = q.treeShadows;

    const dd = this.dd;
    const NC = G * G;
    // ── near: exact per-instance selection (small) ──
    const nr = q.near + SLACK;
    const nr2 = nr * nr;
    const nCount = [0, 0, 0];
    const P = this.pos, D = this.dim;
    for (let c = 0; c < NC; c++) {
      const s0 = this.cellStart[c], s1 = this.cellStart[c + 1];
      if (s0 === s1) continue;
      this.cellDist(c, lx, ly, lz, dd);
      if (dd[0] > nr) continue;
      for (let k = s0; k < s1; k++) {
        const x = P[k * 4] - lx, y = P[k * 4 + 1] - ly, z = P[k * 4 + 2] - lz;
        if (x * x + y * y + z * z > nr2) continue;
        const sp = D[k * 4 + 2];
        const im = this.near[sp];
        const j = nCount[sp];
        if (j >= this.nearCap[sp]) continue;
        nCount[sp] = j + 1;
        // matrix: rotation about Y, scale (W, H, W), translation
        const rot = P[k * 4 + 3], H = D[k * 4], W = D[k * 4 + 1];
        const cs = Math.cos(rot), sn = Math.sin(rot);
        const m = im.instanceMatrix.array as Float32Array;
        const o = j * 16;
        m[o] = cs * W; m[o + 1] = 0; m[o + 2] = -sn * W; m[o + 3] = 0;
        m[o + 4] = 0; m[o + 5] = H; m[o + 6] = 0; m[o + 7] = 0;
        m[o + 8] = sn * W; m[o + 9] = 0; m[o + 10] = cs * W; m[o + 11] = 0;
        m[o + 12] = P[k * 4]; m[o + 13] = P[k * 4 + 1]; m[o + 14] = P[k * 4 + 2]; m[o + 15] = 1;
        const seed = D[k * 4 + 3];
        const v = (seed % 97) / 97, v2 = (seed % 31) / 31;
        const col = im.instanceColor!.array as Float32Array;
        col[j * 3] = 0.82 + v * 0.36;
        col[j * 3 + 1] = 0.85 + v2 * 0.28;
        col[j * 3 + 2] = 0.8 + v * 0.2;
      }
    }
    for (let sp = 0; sp < 3; sp++) {
      const im = this.near[sp];
      const cnt = nCount[sp];
      im.count = cnt;
      im.visible = cnt > 0;
      if (cnt > 0) {
        im.instanceMatrix.clearUpdateRanges();
        im.instanceMatrix.addUpdateRange(0, cnt * 16);
        im.instanceMatrix.needsUpdate = true;
        im.instanceColor!.clearUpdateRanges();
        im.instanceColor!.addUpdateRange(0, cnt * 3);
        im.instanceColor!.needsUpdate = true;
        im.computeBoundingSphere();
      }
    }

    // ── mid / far: per-cell membership with slack ──
    this.refreshBand(this.mid, this.midMember, lx, ly, lz, q.near - SLACK, q.mid + SLACK, q.near - 25, q.mid + 30);
    this.refreshBand(this.far, this.farMember, lx, ly, lz, q.mid - SLACK, q.far + SLACK, q.mid - 25, q.far + 40);
  }

  /**
   * Keep `member` covering every cell that overlaps [lo, hi]; when it no
   * longer does (or holds cells far outside), refill it with the looser band
   * [loLoose, hiLoose] and rewrite the instance buffer.
   */
  private refreshBand(mesh: THREE.Mesh, member: Uint8Array, lx: number, ly: number, lz: number, lo: number, hi: number, loLoose: number, hiLoose: number): void {
    const dd = this.dd;
    const NC = G * G;
    let stale = false;
    for (let c = 0; c < NC && !stale; c++) {
      if (this.cellStart[c] === this.cellStart[c + 1]) continue;
      this.cellDist(c, lx, ly, lz, dd);
      const need = dd[0] <= hi && dd[1] >= lo;
      if (need && !member[c]) stale = true;
      else if (!need && member[c] && (dd[0] > hiLoose + 60 || dd[1] < loLoose - 60)) stale = true;
    }
    if (!stale) return;
    const g = mesh.geometry as THREE.InstancedBufferGeometry;
    const ip = g.getAttribute('iPos') as THREE.InstancedBufferAttribute;
    const id = g.getAttribute('iDim') as THREE.InstancedBufferAttribute;
    const pa = ip.array as Float32Array;
    const da = id.array as Float32Array;
    let n = 0;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let c = 0; c < NC; c++) {
      const s0 = this.cellStart[c], s1 = this.cellStart[c + 1];
      member[c] = 0;
      if (s0 === s1) continue;
      this.cellDist(c, lx, ly, lz, dd);
      if (!(dd[0] <= hiLoose && dd[1] >= loLoose)) continue;
      member[c] = 1;
      pa.set(this.pos.subarray(s0 * 4, s1 * 4), n * 4);
      da.set(this.dim.subarray(s0 * 4, s1 * 4), n * 4);
      n += s1 - s0;
      const o = c * 6, B = this.cellBox;
      if (B[o] < x0) x0 = B[o];
      if (B[o + 1] > x1) x1 = B[o + 1];
      if (B[o + 2] < y0) y0 = B[o + 2];
      if (B[o + 3] > y1) y1 = B[o + 3];
      if (B[o + 4] < z0) z0 = B[o + 4];
      if (B[o + 5] > z1) z1 = B[o + 5];
    }
    g.instanceCount = n;
    mesh.visible = n > 0;
    if (n > 0) {
      ip.clearUpdateRanges();
      ip.addUpdateRange(0, n * 4);
      ip.needsUpdate = true;
      id.clearUpdateRanges();
      id.addUpdateRange(0, n * 4);
      id.needsUpdate = true;
      y1 += 35; // tree height
      g.boundingBox!.min.set(x0 - 10, y0, z0 - 10);
      g.boundingBox!.max.set(x1 + 10, y1, z1 + 10);
      g.boundingBox!.getBoundingSphere(g.boundingSphere!);
    }
  }

  /** triangles that would be submitted right now (all LODs, before frustum culling) */
  submittedTriangles(): number {
    let t = 0;
    const geos = getTreeGeometries();
    for (let sp = 0; sp < 3; sp++) if (this.near[sp].visible) t += this.near[sp].count * (geos[sp].getAttribute('position').count / 3);
    for (const m of [this.mid, this.far]) {
      const g = m.geometry as THREE.InstancedBufferGeometry;
      if (m.visible) t += g.instanceCount * (g.getAttribute('position').count / 3);
    }
    return t;
  }

  dispose(): void {
    for (const im of this.near) im.dispose();
    this.mid.geometry.dispose();
    this.far.geometry.dispose();
    this.group.clear();
  }
}

// ───────────────────────────── shared mid / far resources ─────────────────────────────

let midGeo: THREE.BufferGeometry | null = null;
let farGeo: THREE.BufferGeometry | null = null;
let midMat: THREE.ShaderMaterial | null = null;
let farMat: THREE.ShaderMaterial | null = null;
let atlas: THREE.Texture | null = null;

/**
 * crown profile per species (fractions of H; radii as fractions of W), matching the near meshes:
 * bottom apex y, lower ring y + radius, upper ring y + radius, top apex y
 */
const SHAPES = [
  { yB: 0.1, y1: 0.13, r1: 0.24, y2: 0.55, r2: 0.135, yT: 1.0 }, // conifer: slightly concave cone
  { yB: 0.36, y1: 0.5, r1: 0.34, y2: 0.8, r2: 0.29, yT: 0.98 }, // broadleaf: rounded crown
  { yB: 0.18, y1: 0.38, r1: 0.11, y2: 0.78, r2: 0.1, yT: 1.0 }, // poplar: column
];
const shapeVec = (k: number) => {
  const s = SHAPES[k];
  return `mat2x3(${s.yB}, ${s.y1}, ${s.r1}, ${s.y2}, ${s.r2}, ${s.yT})`;
};

/**
 * Mid LOD base geometry: a 4-sided crown with two rings offset by 45°
 * (bottom fan 4 + band 8 + top fan 4 = 16 triangles; 8-sided silhouette) and
 * a camera-facing trunk quad (2 triangles). Attributes: position = (ring dir
 * x, height fraction for the trunk, ring dir z), aPart = 0 bottom apex,
 * 1 lower ring, 2 upper ring, 3 top apex, 4 trunk.
 */
function getMidGeometry(): THREE.BufferGeometry {
  if (midGeo) return midGeo;
  const pos: number[] = [];
  const part: number[] = [];
  const S = 4;
  const ring = (k: number, off: number): [number, number] => {
    const a = ((k + off) / S) * Math.PI * 2;
    return [Math.cos(a), Math.sin(a)];
  };
  // shape for winding checks (broadleaf proportions)
  const P = (p: number, dx: number, dz: number): THREE.Vector3 => {
    const sh = SHAPES[1];
    if (p === 0) return new THREE.Vector3(0, sh.yB, 0);
    if (p === 3) return new THREE.Vector3(0, sh.yT, 0);
    if (p === 1) return new THREE.Vector3(dx * sh.r1, sh.y1, dz * sh.r1);
    return new THREE.Vector3(dx * sh.r2, sh.y2, dz * sh.r2);
  };
  type V = [number, number, number];
  const tri = (a: V, b: V, c: V) => {
    const A = P(a[0], a[1], a[2]), B = P(b[0], b[1], b[2]), C = P(c[0], c[1], c[2]);
    const nrm = B.clone().sub(A).cross(C.clone().sub(A));
    const cen = A.clone().add(B).add(C).multiplyScalar(1 / 3);
    const out = new THREE.Vector3(cen.x, cen.y - 0.66, cen.z); // from a point on the axis inside the crown
    const list = nrm.dot(out) >= 0 ? [a, b, c] : [a, c, b];
    for (const v of list) {
      pos.push(v[1], 0, v[2]);
      part.push(v[0]);
    }
  };
  for (let k = 0; k < S; k++) {
    const [ax, az] = ring(k, 0);
    const [bx, bz] = ring(k + 1, 0);
    const [cx, cz] = ring(k, 0.5);
    const [dx, dz] = ring(k - 1, 0.5);
    tri([1, ax, az], [1, bx, bz], [0, 0, 0]); // bottom fan
    tri([2, cx, cz], [2, dx, dz], [3, 0, 0]); // top fan (upper ring k-½ .. k+½)
    tri([1, ax, az], [1, bx, bz], [2, cx, cz]); // band
    tri([1, ax, az], [2, cx, cz], [2, dx, dz]);
  }
  // trunk quad (x = side −1/1, y = height fraction 0/1); faces the camera in the shader
  const tq = [
    [-1, 0], [1, 0], [1, 1],
    [-1, 0], [1, 1], [-1, 1],
  ];
  for (const [sx, hy] of tq) {
    pos.push(sx, hy, 0);
    part.push(4);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
  midGeo = g;
  return g;
}

function getFarGeometry(): THREE.BufferGeometry {
  if (farGeo) return farGeo;
  const g = new THREE.BufferGeometry();
  // camera-facing quad: x = side (−0.5..0.5), y = 0..1
  g.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
  farGeo = g;
  return g;
}

const COMMON_PARS = /* glsl */ `
uniform vec3 uTreeCam;
uniform vec4 uTreeLod;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyZenith;
uniform vec3 uSkyHorizon;
attribute vec4 iPos;
attribute vec4 iDim;
`;

const LIGHT_FN = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyZenith;
uniform vec3 uSkyHorizon;
vec3 treeAmbient() {
  vec3 amb = mix(uSkyHorizon, uSkyZenith, 0.35);
  float l = dot(amb, vec3(0.2126, 0.7152, 0.0722));
  return mix(amb, vec3(l), 0.6) * 0.5;
}
`;

const MID_VS = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
${COMMON_PARS}
uniform vec3 uFoliage[3];
uniform vec3 uTrunk;
attribute float aPart;
varying vec3 vWorld;
varying vec3 vCol;
void main() {
  vec3 base = (modelMatrix * vec4(iPos.xyz, 1.0)).xyz;
  float d = distance(base, uTreeCam);
  float keep = step(uTreeLod.x, d) * step(d, uTreeLod.y);
  float sp = iDim.z;
  mat2x3 S = sp < 0.5 ? ${shapeVec(0)} : sp < 1.5 ? ${shapeVec(1)} : ${shapeVec(2)};
  // S[0] = (yB, y1, r1), S[1] = (y2, r2, yT)
  float H = iDim.x, W = iDim.y;
  float cr = cos(iPos.w), sr = sin(iPos.w);
  vec3 local;
  vec3 col;
  if (aPart > 3.5) {
    // trunk quad facing the camera
    vec3 tc = uTreeCam - base;
    vec2 r2 = normalize(vec2(tc.z, -tc.x) + 1e-5);
    float hw = 0.035 * W;
    local = vec3(r2.x, 0.0, r2.y) * position.x * hw + vec3(0.0, position.y * (S[0].x + 0.06) * H, 0.0);
    col = uTrunk;
  } else {
    float y = aPart < 0.5 ? S[0].x : aPart < 1.5 ? S[0].y : aPart < 2.5 ? S[1].x : S[1].z;
    float r = aPart < 0.5 ? 0.0 : aPart < 1.5 ? S[0].z : aPart < 2.5 ? S[1].y : 0.0;
    vec2 dir = vec2(position.x * cr + position.z * sr, -position.x * sr + position.z * cr);
    local = vec3(dir.x * r * W, y * H, dir.y * r * W);
    float shade = aPart < 0.5 ? 0.55 : aPart < 1.5 ? 0.78 : aPart < 2.5 ? 0.98 : 1.1;
    vec3 f = sp < 0.5 ? uFoliage[0] : sp < 1.5 ? uFoliage[1] : uFoliage[2];
    float seed = iDim.w;
    float v = mod(seed, 97.0) / 97.0, v2 = mod(seed, 31.0) / 31.0;
    col = f * shade * vec3(0.82 + v * 0.36, 0.85 + v2 * 0.28, 0.8 + v * 0.2);
  }
  local *= keep;
  vec4 wp = vec4(base + local, 1.0);
  vWorld = wp.xyz;
  vCol = col;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}
`;

const MID_FS = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
${LIGHT_FN}
varying vec3 vWorld;
varying vec3 vCol;
void main() {
  #include <logdepthbuf_fragment>
  vec3 n = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  vec3 c = vCol * (uSunColor * max(dot(n, uSunDir), 0.0) * RECIPROCAL_PI + treeAmbient());
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

const FAR_VS = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
${COMMON_PARS}
varying vec2 vUv;
varying float vTint;
void main() {
  vec3 base = (modelMatrix * vec4(iPos.xyz, 1.0)).xyz;
  float d = distance(base, uTreeCam);
  float s = step(uTreeLod.y, d) * (1.0 - smoothstep(uTreeLod.w, uTreeLod.z, d));
  float sp = iDim.z;
  float H = iDim.x, W = iDim.y;
  float wf = sp < 0.5 ? 0.5 : sp < 1.5 ? 0.72 : 0.24;
  vec3 tc = uTreeCam - base;
  vec2 r2 = normalize(vec2(tc.z, -tc.x) + 1e-5);
  vec3 wp = base + (vec3(r2.x, 0.0, r2.y) * position.x * W * wf + vec3(0.0, position.y * H, 0.0)) * s;
  vUv = vec2((sp + position.x + 0.5) / 3.0, position.y);
  vTint = 0.9 + 0.2 * (mod(iDim.w, 97.0) / 97.0);
  vec4 mvPosition = viewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}
`;

const FAR_FS = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
${LIGHT_FN}
uniform sampler2D uAtlas;
varying vec2 vUv;
varying float vTint;
void main() {
  #include <logdepthbuf_fragment>
  vec4 t = texture2D(uAtlas, vUv);
  if (t.a < 0.45) discard;
  // impostor: half-lit average of a crown (sun from any side)
  vec3 c = t.rgb * vTint * (uSunColor * max(uSunDir.y, 0.0) * 0.55 * RECIPROCAL_PI + uSunColor * 0.12 * RECIPROCAL_PI + treeAmbient());
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

function lodUniforms(): Record<string, THREE.IUniform> {
  return {
    ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    uTreeCam: TREE_UNIFORMS.uTreeCam,
    uTreeLod: TREE_UNIFORMS.uTreeLod,
    uSunDir: SKY_UNIFORMS.uSunDir,
    uSunColor: SKY_UNIFORMS.uSunColor,
    uSkyZenith: SKY_UNIFORMS.uSkyZenith,
    uSkyHorizon: SKY_UNIFORMS.uSkyHorizon,
  };
}

function getMidMaterial(): THREE.ShaderMaterial {
  if (midMat) return midMat;
  midMat = new THREE.ShaderMaterial({
    name: 'trees-mid',
    uniforms: {
      ...lodUniforms(),
      uFoliage: { value: FOLIAGE_HEX.map((h) => new THREE.Color(h)) },
      uTrunk: { value: new THREE.Color().setRGB(TRUNK[0], TRUNK[1], TRUNK[2]) },
    },
    vertexShader: MID_VS,
    fragmentShader: MID_FS,
    fog: true,
  });
  return midMat;
}

/** Procedural impostor atlas: 3 species side by side (sRGB, alpha cut-out). */
function getAtlas(): THREE.Texture {
  if (atlas) return atlas;
  const TW = 64, TH = 128;
  const cv = document.createElement('canvas');
  cv.width = TW * 4; // 3 used + 1 spare column keeps a power of two
  cv.height = TH;
  const g = cv.getContext('2d')!;
  let seed = 3;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const hex = (h: number, k: number) => {
    const r = Math.min(255, ((h >> 16) & 255) * k), gg = Math.min(255, ((h >> 8) & 255) * k), b = Math.min(255, (h & 255) * k);
    return `rgb(${r | 0},${gg | 0},${b | 0})`;
  };
  const trunkHex = 0x4a3c30;
  // canvas y down: v = 1 - y/TH
  const Y = (v: number) => (1 - v) * TH;
  for (let sp = 0; sp < 3; sp++) {
    const ox = sp * TW;
    const sh = SHAPES[sp];
    g.fillStyle = hex(trunkHex, 0.6);
    g.fillRect(ox + TW * 0.47, Y(sh.yB + 0.08), TW * 0.06, Y(0) - Y(sh.yB + 0.08));
    const f = FOLIAGE_HEX[sp];
    if (sp === 0) {
      // stacked tiers
      const tiers: [number, number, number][] = [
        [0.12, 0.6, 0.5],
        [0.38, 0.82, 0.38],
        [0.64, 1.0, 0.24],
      ];
      for (const [y0, y1, hw] of tiers) {
        g.fillStyle = hex(f, 0.85);
        g.beginPath();
        g.moveTo(ox + TW * (0.5 - hw), Y(y0));
        g.lineTo(ox + TW * (0.5 + hw), Y(y0));
        g.lineTo(ox + TW * 0.5, Y(y1));
        g.closePath();
        g.fill();
        // lit side
        g.fillStyle = hex(f, 1.15);
        g.beginPath();
        g.moveTo(ox + TW * 0.5, Y(y0));
        g.lineTo(ox + TW * (0.5 + hw), Y(y0));
        g.lineTo(ox + TW * 0.5, Y(y1));
        g.closePath();
        g.fill();
      }
    } else {
      const cy = (sh.yB + sh.yT) / 2;
      const ry = (sh.yT - sh.yB) / 2;
      for (let k = 0; k < 26; k++) {
        const a = rnd() * Math.PI * 2;
        const rr = Math.sqrt(rnd()) * 0.75;
        const px = 0.5 + Math.cos(a) * rr * 0.36;
        const py = cy + Math.sin(a) * rr * ry * 0.8;
        const rad = (0.12 + rnd() * 0.1) * TW;
        g.fillStyle = hex(f, 0.75 + (py - sh.yB) * 0.6 + (px - 0.5) * 0.5);
        g.beginPath();
        g.ellipse(ox + px * TW, Y(py), rad, rad * (sp === 2 ? 2.2 : 1.1) * (TH / TW) * 0.5, 0, 0, Math.PI * 2);
        g.fill();
      }
    }
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  atlas = t;
  return t;
}

function getFarMaterial(): THREE.ShaderMaterial {
  if (farMat) return farMat;
  // uv.x of the atlas: 3 of 4 columns used
  farMat = new THREE.ShaderMaterial({
    name: 'trees-far',
    uniforms: { ...lodUniforms(), uAtlas: { value: getAtlas() } },
    vertexShader: FAR_VS.replace('vUv = vec2((sp + position.x + 0.5) / 3.0, position.y);', 'vUv = vec2((sp + position.x + 0.5) / 4.0, position.y);'),
    fragmentShader: FAR_FS,
    fog: true,
    side: THREE.DoubleSide,
  });
  return farMat;
}

export function disposeTreeLodShared(): void {
  midGeo?.dispose();
  farGeo?.dispose();
  midMat?.dispose();
  farMat?.dispose();
  atlas?.dispose();
  midGeo = farGeo = null;
  midMat = farMat = null;
  atlas = null;
}
