/**
 * Body construction: lofted shell (paint / glass / trim), underbody + wheel
 * wells, interior shell, and surface-conforming patches (lamps, grille,
 * plates, seams, handles) projected onto the analytic body surface.
 */
import * as THREE from 'three';
import { BodyShape, HALF, SEG } from './shape';
import { Bucket, flipWinding, gridGeometry, roundedRect } from './geom';
import { PLATE_UV } from './textures';

type Key = string;
type Proj = (u: number, v: number, out: THREE.Vector3) => void;

export interface BodyBuild {
  bucket: Bucket;
  /** interior shell (vertex coloured) */
  inner: THREE.BufferGeometry;
  /** world-local positions of lamp centres for light sources */
  headlightPos: THREE.Vector3[];
}

const V = new THREE.Vector3();

export function buildBody(shape: BodyShape): BodyBuild {
  const bucket = new Bucket();
  const { inner } = loft(shape, bucket);
  underbody(shape, bucket);
  const headlightPos = patches(shape, bucket);
  return { bucket, inner, headlightPos };
}

// ───────────────────────────── loft ─────────────────────────────

function classify(shape: BodyShape, seg: number, d: number): Key {
  const lm = shape.lm;
  if (seg <= SEG.roof1) {
    const frit = seg === SEG.roof1;
    if (d > lm.wsBase && d < lm.wsTop) return frit || d > lm.wsTop - 0.035 ? 'black' : 'glass';
    if (d > lm.wsBase - 0.08 && d <= lm.wsBase) return 'black';
    if (d > lm.rwTop && d < lm.rwBot) return frit || d < lm.rwTop + 0.025 ? 'black' : 'glass';
    return 'paint';
  }
  if (seg >= SEG.side0 && seg <= SEG.side1) {
    if (d < lm.wsBase || d > lm.sg3) return 'paint';
    if (d < lm.sg0) return 'black';
    if (d > lm.sg1 && d < lm.sg2) return 'black';
    if (d > lm.qDiv && d < lm.qDiv + 0.035) return 'black';
    if (seg === SEG.side0 || seg === SEG.side1) return 'black';
    return 'glass';
  }
  return 'paint';
}

function loft(shape: BodyShape, bucket: Bucket): { inner: THREE.BufferGeometry } {
  const ds = shape.stations();
  const S = ds.length;
  const N = 2 * HALF - 1;
  const pos = new Float32Array(S * N * 3);
  const gY = shape.groundY;
  const zF = shape.zFront;
  const h = new Float64Array(HALF * 2);
  for (let s = 0; s < S; s++) {
    shape.half(ds[s], h);
    for (let j = 0; j < N; j++) {
      const left = j < HALF - 1;
      const hk = left ? HALF - 1 - j : j - (HALF - 1);
      const o = (s * N + j) * 3;
      pos[o] = (left ? -1 : 1) * h[hk * 2];
      pos[o + 1] = h[hk * 2 + 1] + gY;
      pos[o + 2] = zF + ds[s];
    }
  }
  const tris: number[] = [];
  const keys: Key[] = [];
  const segOf = (j: number) => (j >= HALF - 1 ? j - (HALF - 1) : HALF - 2 - j);
  for (let s = 0; s < S - 1; s++) {
    const dm = (ds[s] + ds[s + 1]) / 2;
    for (let j = 0; j < N - 1; j++) {
      const a = s * N + j;
      const b = (s + 1) * N + j;
      tris.push(a, b, a + 1, a + 1, b, b + 1);
      keys.push(classify(shape, segOf(j), dm));
    }
  }
  const full = new THREE.BufferGeometry();
  full.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  full.setIndex(tris);
  full.computeVertexNormals();
  // orientation: the roof normal must point up
  const mid = Math.floor(S / 2) * N + (HALF - 1);
  if (full.getAttribute('normal').getY(mid) < 0) {
    flipWinding(full);
    full.computeVertexNormals();
  }
  const nrm = full.getAttribute('normal').array as Float32Array;
  const idx = full.index!.array as Uint32Array | Uint16Array;
  const uv = new Float32Array(S * N * 2);
  for (let s = 0; s < S; s++)
    for (let j = 0; j < N; j++) {
      uv[(s * N + j) * 2] = ds[s] / shape.L;
      uv[(s * N + j) * 2 + 1] = j / (N - 1);
    }
  // split per material into non-indexed geometries
  const perKey = new Map<Key, number[]>();
  for (let q = 0; q < keys.length; q++) {
    let l = perKey.get(keys[q]);
    if (!l) perKey.set(keys[q], (l = []));
    for (let k = 0; k < 6; k++) l.push(idx[q * 6 + k]);
  }
  for (const [key, list] of perKey) bucket.add(key, extract(pos, nrm, uv, list));

  // interior shell: inward offset of the non-glass cabin quads, facing inwards
  const lm = shape.lm;
  const ins: number[] = [];
  for (let s = 0; s < S - 1; s++) {
    const dm = (ds[s] + ds[s + 1]) / 2;
    if (dm < lm.cabin0 || dm > lm.cabin1) continue;
    for (let j = 0; j < N - 1; j++) {
      const q = s * (N - 1) + j;
      if (keys[q] === 'glass') continue;
      for (let k = 0; k < 6; k++) ins.push(idx[q * 6 + k]);
    }
  }
  const ipos = new Float32Array(pos.length);
  const icol = new Float32Array(pos.length);
  const off = 0.028;
  for (let v = 0; v < S * N; v++) {
    ipos[v * 3] = pos[v * 3] - nrm[v * 3] * off;
    ipos[v * 3 + 1] = pos[v * 3 + 1] - nrm[v * 3 + 1] * off;
    ipos[v * 3 + 2] = pos[v * 3 + 2] - nrm[v * 3 + 2] * off;
    const j = v % N;
    const hk = j < HALF - 1 ? HALF - 1 - j : j - (HALF - 1);
    const c = hk <= SEG.corner1 ? 0.45 : hk <= SEG.side1 + 1 ? 0.16 : 0.06;
    icol[v * 3] = c;
    icol[v * 3 + 1] = c;
    icol[v * 3 + 2] = c * 1.04;
  }
  const inner = extract(ipos, nrm, uv, ins, icol);
  flipWinding(inner);
  return { inner };
}

function extract(pos: Float32Array, nrm: Float32Array, uv: Float32Array, list: number[], col?: Float32Array): THREE.BufferGeometry {
  const n = list.length;
  const p = new Float32Array(n * 3);
  const nn = new Float32Array(n * 3);
  const u = new Float32Array(n * 2);
  const c = col ? new Float32Array(n * 3) : null;
  for (let i = 0; i < n; i++) {
    const v = list[i];
    p[i * 3] = pos[v * 3];
    p[i * 3 + 1] = pos[v * 3 + 1];
    p[i * 3 + 2] = pos[v * 3 + 2];
    nn[i * 3] = nrm[v * 3];
    nn[i * 3 + 1] = nrm[v * 3 + 1];
    nn[i * 3 + 2] = nrm[v * 3 + 2];
    u[i * 2] = uv[v * 2];
    u[i * 2 + 1] = uv[v * 2 + 1];
    if (c && col) {
      c[i * 3] = col[v * 3];
      c[i * 3 + 1] = col[v * 3 + 1];
      c[i * 3 + 2] = col[v * 3 + 2];
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(p, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nn, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(u, 2));
  if (c) g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

function underbody(shape: BodyShape, bucket: Bucket) {
  const ds = shape.stations();
  const S = ds.length;
  const N = 7;
  const pos = new Float32Array(S * N * 3);
  const h = new Float64Array(HALF * 2);
  const u = new Float64Array(6);
  for (let s = 0; s < S; s++) {
    const d = ds[s];
    shape.half(d, h);
    shape.under(d, u, h);
    const ring: [number, number][] = [
      [h[(HALF - 1) * 2], h[(HALF - 1) * 2 + 1]],
      [u[0], u[1]],
      [u[2], u[3]],
      [0, u[5]],
    ];
    const full = [ring[0], ring[1], ring[2], ring[3], ring[2], ring[1], ring[0]];
    for (let j = 0; j < N; j++) {
      const o = (s * N + j) * 3;
      pos[o] = (j < 3 ? -1 : 1) * full[j][0];
      pos[o + 1] = full[j][1] + shape.groundY;
      pos[o + 2] = shape.zFront + d;
    }
  }
  const idx: number[] = [];
  const isPaint: boolean[] = [];
  for (let s = 0; s < S - 1; s++) {
    const dm = (ds[s] + ds[s + 1]) / 2;
    const end = shape.ehF(dm) < 0.999;
    for (let j = 0; j < N - 1; j++) {
      const a = s * N + j;
      const b = (s + 1) * N + j;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
      isPaint.push(end);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  const mid = Math.floor(S / 2) * N + 3;
  if (g.getAttribute('normal').getY(mid) > 0) {
    flipWinding(g);
    g.computeVertexNormals();
  }
  const ii = g.index!.array;
  const nrm = g.getAttribute('normal').array as Float32Array;
  const uv = new Float32Array((pos.length / 3) * 2);
  const lp: number[] = [];
  const lu: number[] = [];
  for (let q = 0; q < isPaint.length; q++) for (let k = 0; k < 6; k++) (isPaint[q] ? lp : lu).push(ii[q * 6 + k]);
  bucket.add('under', extract(pos, nrm, uv, lu));
  bucket.add('paint', extract(pos, nrm, uv, lp));
}

// ───────────────────────────── patches ─────────────────────────────

interface PatchOpts {
  nu?: number;
  nv?: number;
  offset?: number;
  bump?: (su: number, sv: number) => number;
  expect: THREE.Vector3;
  /** uv rect [u0, v0, u1, v1] the patch maps to (default full) */
  uv?: [number, number, number, number];
  flipU?: boolean;
}

function spanAt(outline: [number, number][], v: number): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const [ui, vi] = outline[i];
    const [uj, vj] = outline[j];
    if (vi > v === vj > v) continue;
    const u = ui + ((uj - ui) * (v - vi)) / (vj - vi);
    lo = Math.min(lo, u);
    hi = Math.max(hi, u);
  }
  return lo <= hi ? [lo, hi] : null;
}

function patch(proj: Proj, outline: [number, number][], o: PatchOpts): THREE.BufferGeometry {
  const nu = o.nu ?? 12;
  const nv = o.nv ?? 6;
  let umin = Infinity, umax = -Infinity, vmin = Infinity, vmax = -Infinity;
  for (const [u, v] of outline) {
    umin = Math.min(umin, u); umax = Math.max(umax, u);
    vmin = Math.min(vmin, v); vmax = Math.max(vmax, v);
  }
  const W = nu + 1;
  const pos = new Float32Array(W * (nv + 1) * 3);
  const uv = new Float32Array(W * (nv + 1) * 2);
  const [r0, s0, r1, s1] = o.uv ?? [0, 0, 1, 1];
  const eps = (vmax - vmin) * 1e-4;
  for (let j = 0; j <= nv; j++) {
    const v = Math.min(vmax - eps, Math.max(vmin + eps, vmin + ((vmax - vmin) * j) / nv));
    const sp = spanAt(outline, v) ?? [umin, umin];
    for (let i = 0; i <= nu; i++) {
      const u = sp[0] + ((sp[1] - sp[0]) * i) / nu;
      proj(u, v, V);
      const k = j * W + i;
      pos[k * 3] = V.x;
      pos[k * 3 + 1] = V.y;
      pos[k * 3 + 2] = V.z;
      let su = (u - umin) / (umax - umin);
      if (o.flipU) su = 1 - su;
      uv[k * 2] = r0 + (r1 - r0) * su;
      uv[k * 2 + 1] = s0 + (s1 - s0) * ((v - vmin) / (vmax - vmin));
    }
  }
  const g = gridGeometry(pos, uv, nu, nv);
  orient(g, o.expect);
  // offset along the normal (+ bump)
  const n = g.getAttribute('normal');
  const p = g.getAttribute('position');
  for (let j = 0; j <= nv; j++)
    for (let i = 0; i <= nu; i++) {
      const k = j * W + i;
      const off = (o.offset ?? 0.003) + (o.bump ? o.bump(i / nu, j / nv) : 0);
      p.setXYZ(k, p.getX(k) + n.getX(k) * off, p.getY(k) + n.getY(k) * off, p.getZ(k) + n.getZ(k) * off);
    }
  if (o.bump) {
    g.computeVertexNormals();
    orient(g, o.expect);
  }
  return g;
}

function orient(g: THREE.BufferGeometry, expect: THREE.Vector3) {
  const n = g.getAttribute('normal');
  let dot = 0;
  for (let i = 0; i < n.count; i++) dot += n.getX(i) * expect.x + n.getY(i) * expect.y + n.getZ(i) * expect.z;
  if (dot < 0) flipWinding(g);
}

/** strip of width w along a polyline in projection space */
function strip(proj: Proj, line: [number, number][], w: number, expect: THREE.Vector3, offset = 0.0015): THREE.BufferGeometry {
  const n = line.length;
  const pos = new Float32Array(n * 2 * 3);
  const uv = new Float32Array(n * 2 * 2);
  for (let i = 0; i < n; i++) {
    const a = line[Math.max(0, i - 1)];
    const b = line[Math.min(n - 1, i + 1)];
    let tu = b[0] - a[0];
    let tv = b[1] - a[1];
    const l = Math.hypot(tu, tv) || 1;
    tu /= l;
    tv /= l;
    for (let s = 0; s < 2; s++) {
      const sg = s ? 0.5 : -0.5;
      proj(line[i][0] - tv * w * sg, line[i][1] + tu * w * sg, V);
      const k = i * 2 + s;
      pos[k * 3] = V.x;
      pos[k * 3 + 1] = V.y;
      pos[k * 3 + 2] = V.z;
      uv[k * 2] = s;
      uv[k * 2 + 1] = i / (n - 1);
    }
  }
  const g = gridGeometry(pos, uv, 1, n - 1);
  orient(g, expect);
  const nn = g.getAttribute('normal');
  const p = g.getAttribute('position');
  for (let k = 0; k < p.count; k++)
    p.setXYZ(k, p.getX(k) + nn.getX(k) * offset, p.getY(k) + nn.getY(k) * offset, p.getZ(k) + nn.getZ(k) * offset);
  return g;
}

const FWD = new THREE.Vector3(0, 0, -1);
const BACK = new THREE.Vector3(0, 0, 1);
const UP = new THREE.Vector3(0, 1, 0);
const RIGHT = new THREE.Vector3(1, 0, 0);
const LEFT = new THREE.Vector3(-1, 0, 0);

function patches(shape: BodyShape, b: Bucket): THREE.Vector3[] {
  const sW = shape.sW;
  const sH = shape.sH;
  const sL = shape.sL;
  const gY = shape.groundY;
  const zF = shape.zFront;
  const front: Proj = (x, Y, out) => void out.set(x, Y + gY, zF + shape.frontD(x, Y));
  const rear: Proj = (x, Y, out) => void out.set(x, Y + gY, zF + shape.rearD(x, Y));
  const side = (sg: number): Proj => (d, Y, out) => {
    let x = shape.outerX(d, Y);
    if (!isFinite(x)) x = 0;
    out.set(sg * x, Y + gY, zF + d);
  };
  const top: Proj = (x, d, out) => {
    let y = shape.topY(d, x);
    if (!isFinite(y)) y = 0;
    out.set(x, y + gY, zF + d);
  };
  const S = (pts: [number, number][], su: number, sv: number): [number, number][] => pts.map(([u, v]) => [u * su, v * sv]);
  const mirrorU = (pts: [number, number][]): [number, number][] => pts.map(([u, v]) => [-u, v]);
  const pair = (key: Key | [Key, Key], proj: Proj, pts: [number, number][], o: PatchOpts) => {
    const [kr, kl] = Array.isArray(key) ? key : [key, key];
    b.add(kr, patch(proj, pts, o));
    b.add(kl, patch(proj, mirrorU(pts), { ...o, flipU: !o.flipU }));
  };

  // ── front ──
  const head = S([[0.36, 0.632], [0.62, 0.615], [0.8, 0.622], [0.845, 0.675], [0.825, 0.748], [0.62, 0.762], [0.38, 0.766], [0.355, 0.74]], sW, sH);
  pair('head', front, head, { expect: FWD, nu: 16, nv: 6, offset: 0.004, flipU: true });
  const indF = S([[0.66, 0.62], [0.8, 0.626], [0.832, 0.66], [0.68, 0.645]], sW, sH);
  pair(['indR', 'indL'], front, indF, { expect: FWD, nu: 8, nv: 2, offset: 0.0055, flipU: true });
  const grille = S([[-0.352, 0.665], [0.352, 0.665], [0.352, 0.755], [-0.352, 0.755]], sW, sH);
  b.add('grille', patch(front, grille, { expect: FWD, nu: 16, nv: 3, offset: 0.004, flipU: true }));
  const intake = S([[-0.52, 0.29], [0.52, 0.29], [0.5, 0.4], [0.4, 0.465], [-0.4, 0.465], [-0.5, 0.4]], sW, sH);
  b.add('intake', patch(front, intake, { expect: FWD, nu: 16, nv: 4, offset: 0.004 }));
  // front bumper lower lip (black) and corner intakes
  const lip = S([[-0.7, 0.262], [0.7, 0.262], [0.62, 0.285], [-0.62, 0.285]], sW, sH);
  b.add('black', patch(front, lip, { expect: FWD, nu: 16, nv: 1, offset: 0.003 }));
  const fog = S([[0.56, 0.32], [0.72, 0.33], [0.74, 0.41], [0.6, 0.42]], sW, sH);
  pair('intake', front, fog, { expect: FWD, nu: 6, nv: 3, offset: 0.004 });
  const fpl = S(roundedRect(0.3, 0.08, 0.008).map(([u, v]) => [u, v + 0.505]), sW, sH);
  b.add('plate', patch(front, fpl, { expect: FWD, nu: 8, nv: 2, offset: 0.012, uv: PLATE_UV.front, flipU: true }));
  const fplBack = S(roundedRect(0.32, 0.095, 0.01).map(([u, v]) => [u, v + 0.505]), sW, sH);
  b.add('black', patch(front, fplBack, { expect: FWD, nu: 8, nv: 2, offset: 0.008 }));

  // ── rear ──
  const tail = S([[0.38, 0.815], [0.62, 0.805], [0.84, 0.81], [0.862, 0.875], [0.82, 0.94], [0.55, 0.948], [0.38, 0.945]], sW, sH);
  pair('tail', rear, tail, { expect: BACK, nu: 16, nv: 5, offset: 0.004 });
  const brake = S([[0.42, 0.875], [0.71, 0.87], [0.71, 0.91], [0.42, 0.915]], sW, sH);
  pair('brake', rear, brake, { expect: BACK, nu: 8, nv: 2, offset: 0.0055 });
  const indR = S([[0.73, 0.885], [0.83, 0.88], [0.83, 0.905], [0.73, 0.91]], sW, sH);
  pair(['indR', 'indL'], rear, indR, { expect: BACK, nu: 6, nv: 2, offset: 0.0055 });
  const rev = S([[0.62, 0.825], [0.8, 0.822], [0.8, 0.848], [0.62, 0.852]], sW, sH);
  pair('reverse', rear, rev, { expect: BACK, nu: 6, nv: 2, offset: 0.0055 });
  const rpl = S(roundedRect(0.52, 0.11, 0.01).map(([u, v]) => [u, v + 0.635]), sW, sH);
  b.add('plate', patch(rear, rpl, { expect: BACK, nu: 10, nv: 2, offset: 0.006, uv: PLATE_UV.rear }));
  const diff = S([[-0.7, 0.32], [0.7, 0.32], [0.66, 0.41], [-0.66, 0.41]], sW, sH);
  b.add('black', patch(rear, diff, { expect: BACK, nu: 16, nv: 3, offset: 0.003 }));
  const refl = S([[0.68, 0.43], [0.8, 0.43], [0.8, 0.45], [0.68, 0.45]], sW, sH);
  pair('tail', rear, refl, { expect: BACK, nu: 4, nv: 1, offset: 0.003 });
  // bumper shut lines
  {
    const line: [number, number][] = [];
    for (let i = 0; i <= 20; i++) line.push([(-0.84 + (1.68 * i) / 20) * sW, 0.6 * sH]);
    b.add('seam', strip(rear, line, 0.004, BACK, 0.0015));
  }
  // rear emblem (chrome ring)
  const ring: [number, number][] = [];
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    ring.push([Math.cos(a) * 0.05 * sW, 0.775 * sH + Math.sin(a) * 0.05 * sH]);
  }
  b.add('chrome', patch(rear, ring, { expect: BACK, nu: 8, nv: 6, offset: 0.004, bump: (u, v) => 0.004 * Math.sin(Math.PI * u) * Math.sin(Math.PI * v) }));

  // ── side: door seams, handles ──
  const L = (d: number) => d * sL;
  const H = (y: number) => y * sH;
  for (const sg of [1, -1]) {
    const exp = sg > 0 ? RIGHT : LEFT;
    const pr = side(sg);
    const yb = (d: number) => shape.yBelt(d) - 0.004;
    const seams: [number, number][][] = [];
    // front door front edge
    seams.push([[L(1.235), H(0.24)], [L(1.225), H(0.6)], [L(1.215), yb(L(1.215)) - 0.02]]);
    // B-pillar gap
    seams.push([[L(2.45), H(0.235)], [L(2.452), yb(L(2.45)) - 0.02]]);
    // rear door rear edge: around the arch
    const a = shape.axleD[1];
    const rr = shape.archR + 0.045;
    const arc: [number, number][] = [];
    for (let i = 0; i <= 10; i++) {
      const t = Math.PI - (i / 10) * (Math.PI * 0.52);
      arc.push([a + Math.cos(t) * rr, shape.wheelR + Math.sin(t) * rr]);
    }
    arc.unshift([arc[0][0], H(0.235)]);
    const last = arc[arc.length - 1];
    arc.push([last[0] + 0.03, yb(last[0]) - 0.02]);
    seams.push(arc);
    // door bottoms
    seams.push([[L(1.235), H(0.245)], [L(1.9), H(0.243)], [arc[0][0], H(0.245)]]);
    for (const s of seams) b.add('seam', strip(pr, s, 0.0045, exp));
    // handles
    for (const dc of [L(2.13), L(3.0)]) {
      const hp = S(roundedRect(0.17, 0.032, 0.014), 1, 1).map(([u, v]) => [u + dc, v + shape.yShoulder(dc) - 0.045] as [number, number]);
      b.add('paint', patch(pr, hp, { expect: exp, nu: 10, nv: 4, offset: 0.0, bump: (u, v) => 0.014 * Math.pow(Math.sin(Math.PI * u), 0.4) * Math.pow(Math.sin(Math.PI * v), 0.6) }));
      const rec = S(roundedRect(0.19, 0.045, 0.02), 1, 1).map(([u, v]) => [u + dc, v + shape.yShoulder(dc) - 0.047] as [number, number]);
      b.add('seam', patch(pr, rec, { expect: exp, nu: 8, nv: 2, offset: 0.001 }));
    }
    // side indicator repeater on the front fender
    const rep = S(roundedRect(0.05, 0.016, 0.007), 1, 1).map(([u, v]) => [u + L(1.32), v + H(0.79)] as [number, number]);
    b.add(sg > 0 ? 'indR' : 'indL', patch(pr, rep, { expect: exp, nu: 4, nv: 2, offset: 0.002 }));
    // black side skirt strip
    b.add('black', strip(pr, [[L(1.22), H(0.232)], [L(2.2), H(0.228)], [L(3.03), H(0.232)]], 0.022, exp, 0.002));
  }

  // ── top: wipers, hood shut line, roof fin, rear wiper ──
  const wsB = shape.lm.wsBase;
  const wip = (x0: number, x1: number) => {
    const line: [number, number][] = [];
    for (let i = 0; i <= 8; i++) {
      const t = i / 8;
      line.push([(x0 + (x1 - x0) * t) * sW, wsB + 0.03 + 0.05 * t]);
    }
    return line;
  };
  b.add('black', strip(top, wip(-0.62, 0.02), 0.018, UP, 0.012));
  b.add('black', strip(top, wip(0.06, 0.62), 0.018, UP, 0.012));
  // hood shut line around the bonnet
  const hood: [number, number][] = [];
  for (let i = 0; i <= 14; i++) {
    const t = i / 14;
    const d = L(0.12) + (wsB - 0.1 - L(0.12)) * t;
    hood.push([(shape.hwTop(d) - 0.035) * shape.ew(d), d]);
  }
  for (const sg of [1, -1]) b.add('seam', strip(top, hood.map(([x, d]) => [sg * x, d]), 0.004, UP, 0.0015));
  const hoodF: [number, number][] = [];
  for (let i = 0; i <= 12; i++) {
    const x = (-0.7 + (1.4 * i) / 12) * sW;
    hoodF.push([x, L(0.12) + 0.07 * Math.pow(Math.abs(x) / (0.7 * sW), 4)]);
  }
  b.add('seam', strip(top, hoodF, 0.004, UP, 0.0015));
  // rear wiper
  const rwMid = (shape.lm.rwTop + shape.lm.rwBot) / 2;
  b.add('black', strip(rear, [[0.0, H(1.03)], [-0.32 * sW, H(1.14)]], 0.016, BACK, 0.012));
  void rwMid;
  // roof fin antenna
  {
    const s = new THREE.Shape();
    s.moveTo(0, 0);
    s.lineTo(0.16, 0);
    s.quadraticCurveTo(0.14, 0.05, 0.03, 0.065);
    s.quadraticCurveTo(0.0, 0.05, 0, 0);
    const g = new THREE.ExtrudeGeometry(s, { depth: 0.05, bevelEnabled: true, bevelThickness: 0.008, bevelSize: 0.008, bevelSegments: 2, curveSegments: 6 });
    g.translate(0, 0, -0.025);
    g.rotateY(Math.PI / 2); // shape x → -z ... we want shape x → +z (rearwards)
    const d = L(3.55);
    const y = shape.topY(d, 0) + gY - 0.005;
    g.translate(0, y, zF + d);
    b.add('black', g);
  }

  // headlight light-source positions (centre of the lamps, slightly in front)
  const hy = 0.68 * sH;
  const hx = 0.58 * sW;
  const hz = zF + shape.frontD(hx, hy) - 0.05;
  return [new THREE.Vector3(-hx, hy + gY, hz), new THREE.Vector3(hx, hy + gY, hz)];
}
