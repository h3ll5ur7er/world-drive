/**
 * Procedural aircraft visuals generated from an AircraftSpec: lofted fuselage with a canvas livery
 * (taxi chequers, windows, windscreen, door, registration), tapered / swept / dihedral wings with
 * moving flaps and ailerons, T- or conventional tail with elevator and rudder, wing nacelles with
 * spinning propellers (+ blur disc) or rear-mounted jet pods, retractable tricycle gear, nav /
 * strobe / beacon / landing lights and a simple cockpit interior (glare shield, panel, yokes).
 *
 * `buildAircraftVisual(spec)` returns a static group (shop / hangar preview);
 * `AircraftVisual` keeps handles for animating it from the flight model.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { AircraftSpec } from './specs';

const TAU = Math.PI * 2;

// ───────────────────────────── fuselage profile ─────────────────────────────

/** fuselage cross-section at z: top / bottom y and half width */
export function fuselageSection(spec: AircraftSpec, z: number, out: { top: number; bottom: number; hw: number }) {
  const f = spec.fuselage;
  const y = f.y;
  const H2 = f.height / 2;
  const W2 = f.width / 2;
  if (z <= f.noseEnd) {
    const t = Math.max(0, Math.min(1, (z - f.z0) / (f.noseEnd - f.z0)));
    const tipY = y - f.height * 0.12;
    const e = (k: number) => 1 - Math.pow(1 - t, k);
    const longNose = spec.kind === 'jet' ? 1 : 0;
    out.top = tipY + (y + H2 - tipY) * Math.pow(e(1.7 + longNose * 0.2), 0.9);
    out.bottom = tipY + (y - H2 - tipY) * Math.pow(e(2.4), 0.8);
    out.hw = W2 * Math.pow(e(2.2), 0.85);
  } else if (z >= f.tailStart) {
    const t = Math.max(0, Math.min(1, (z - f.tailStart) / (f.z1 - f.tailStart)));
    const endTop = y + f.tailUp + 0.12;
    const endBot = y + f.tailUp - 0.12;
    out.top = y + H2 - (y + H2 - endTop) * Math.pow(t, 1.7);
    out.bottom = y - H2 + (endBot - (y - H2)) * Math.pow(t, 1.05);
    out.hw = W2 * (1 - 0.9 * Math.pow(t, 1.35));
  } else {
    out.top = y + H2;
    out.bottom = y - H2;
    out.hw = W2;
  }
  return out;
}

const SE = 2.4; // superellipse exponent of the cross-section
function sectionPoint(theta: number, top: number, bottom: number, hw: number, out: THREE.Vector3, z: number) {
  const s = Math.sin(theta);
  const c = Math.cos(theta);
  const cy = (top + bottom) / 2;
  const b = (top - bottom) / 2;
  out.set(hw * Math.sign(s) * Math.pow(Math.abs(s), 2 / SE), cy - b * Math.sign(c) * Math.pow(Math.abs(c), 2 / SE), z);
  return out;
}

function fuselageGeometry(spec: AircraftSpec): THREE.BufferGeometry {
  const f = spec.fuselage;
  const NZ = 56;
  const NT = 36;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const sec = { top: 0, bottom: 0, hw: 0 };
  const p = new THREE.Vector3();
  for (let i = 0; i <= NZ; i++) {
    // denser rings at the nose and tail
    const u = i / NZ;
    const w = 0.5 - 0.5 * Math.cos(u * Math.PI);
    const t = 0.45 * u + 0.55 * w;
    const z = f.z0 + (f.z1 - f.z0) * t;
    fuselageSection(spec, z, sec);
    for (let j = 0; j <= NT; j++) {
      const th = (j / NT) * TAU;
      sectionPoint(th, sec.top, sec.bottom, i === 0 ? 0.001 : sec.hw, p, z);
      pos.push(p.x, p.y, p.z);
      uv.push(t, j / NT);
    }
  }
  const row = NT + 1;
  for (let i = 0; i < NZ; i++) {
    for (let j = 0; j < NT; j++) {
      const a = i * row + j;
      const b = a + row;
      idx.push(a, a + 1, b, b, a + 1, b + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// ───────────────────────────── livery texture ─────────────────────────────

function liveryTexture(spec: AircraftSpec): THREE.Texture | null {
  if (typeof document === 'undefined') return null;
  const W = 2048;
  const Hh = 512;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = Hh;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  const f = spec.fuselage;
  const L = f.z1 - f.z0;
  // the loft uses a non-uniform z(t) mapping: invert it numerically
  const zToU = (z: number) => {
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 30; k++) {
      const m = (lo + hi) / 2;
      const w = 0.5 - 0.5 * Math.cos(m * Math.PI);
      const zz = f.z0 + L * (0.45 * m + 0.55 * w);
      if (zz < z) lo = m;
      else hi = m;
    }
    return ((lo + hi) / 2) * W;
  };
  const per = Math.PI * (f.width + f.height) * 0.5; // cabin perimeter
  const vOf = (theta: number) => (theta / TAU) * Hh;
  const arc = (m: number) => (m / per) * TAU; // metres around → radians
  const lv = spec.livery;
  ctx.fillStyle = lv.base;
  ctx.fillRect(0, 0, W, Hh);
  // belly
  ctx.fillStyle = lv.second;
  const belly = arc(0.55);
  ctx.fillRect(0, 0, W, vOf(belly));
  ctx.fillRect(0, vOf(TAU - belly), W, Hh);
  const rr = (x: number, y: number, w: number, h: number, r: number) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  };
  // both sides: theta measured from the bottom via the right side
  const sides = [(t: number) => t, (t: number) => TAU - t];
  const zA = f.noseEnd + 0.2;
  const zB = f.tailStart + (f.z1 - f.tailStart) * 0.45;
  // chequer band / stripe below the windows
  const sq = 0.16;
  for (const side of sides) {
    const t0 = Math.PI / 2 - arc(0.06);
    if (lv.chequerRows > 0) {
      for (let r = 0; r < lv.chequerRows; r++) {
        let k = 0;
        for (let z = zA; z < zB; z += sq, k++) {
          const ta = side(t0 - arc(sq * r));
          const tb = side(t0 - arc(sq * (r + 1)));
          ctx.fillStyle = (k + r) % 2 ? lv.trim : lv.base;
          const x0 = zToU(z);
          const x1 = zToU(Math.min(zB, z + sq));
          ctx.fillRect(x0, Math.min(vOf(ta), vOf(tb)), x1 - x0 + 0.5, Math.abs(vOf(ta) - vOf(tb)) + 0.5);
        }
      }
      // thin trim lines above and below the band
      ctx.fillStyle = lv.trim;
      for (const tt of [t0 + arc(0.02), t0 - arc(sq * lv.chequerRows + 0.02)]) {
        const v = vOf(side(tt));
        ctx.fillRect(zToU(zA), v - 2, zToU(zB) - zToU(zA), 4);
      }
    } else {
      ctx.fillStyle = lv.trim;
      const v = vOf(side(t0));
      ctx.fillRect(zToU(zA), v - 10, zToU(zB) - zToU(zA), 20);
    }
  }
  // cabin windows
  const winH = 0.36;
  const winW = spec.kind === 'jet' ? 0.34 : 0.42;
  for (const side of sides) {
    for (let i = 0; i < f.windows; i++) {
      const z = f.windowZ + i * f.windowStep;
      const tc = side(Math.PI / 2 + arc(0.22));
      const x0 = zToU(z - winW / 2);
      const x1 = zToU(z + winW / 2);
      const hh = (arc(winH) / TAU) * Hh;
      const v = vOf(tc);
      ctx.fillStyle = '#16202b';
      rr(x0, v - hh / 2, x1 - x0, hh, Math.min(hh, x1 - x0) * 0.42);
      ctx.fill();
      ctx.fillStyle = 'rgba(160,200,230,0.35)';
      rr(x0 + 3, v - hh / 2 + 3, (x1 - x0) * 0.45, hh * 0.35, 4);
      ctx.fill();
    }
  }
  // windscreen and cockpit side windows
  const ws = f.windscreenZ;
  ctx.fillStyle = '#121a24';
  ctx.beginPath();
  const wsLen = spec.kind === 'jet' ? 0.95 : 0.8;
  const top0 = Math.PI;
  ctx.moveTo(zToU(ws), vOf(top0 - arc(0.55)));
  ctx.lineTo(zToU(ws + wsLen), vOf(top0 - arc(0.42)));
  ctx.lineTo(zToU(ws + wsLen), vOf(top0 + arc(0.42)));
  ctx.lineTo(zToU(ws), vOf(top0 + arc(0.55)));
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = lv.base;
  ctx.fillRect(zToU(ws), vOf(top0) - 3, zToU(ws + wsLen) - zToU(ws), 6); // centre post
  for (const side of sides) {
    ctx.fillStyle = '#121a24';
    ctx.beginPath();
    const a = side(Math.PI - arc(0.62));
    const b = side(Math.PI / 2 + arc(0.36));
    ctx.moveTo(zToU(ws + 0.08), vOf(a));
    ctx.lineTo(zToU(ws + wsLen + 0.7), vOf(a));
    ctx.lineTo(zToU(ws + wsLen + 0.55), vOf(b));
    ctx.lineTo(zToU(ws + 0.35), vOf(b));
    ctx.closePath();
    ctx.fill();
  }
  // nose cone tip
  ctx.fillStyle = lv.trim;
  ctx.fillRect(0, 0, zToU(f.z0 + 0.35), Hh);
  // door outline on the left
  {
    const tc = TAU - Math.PI / 2 - arc(0.05);
    const hh = (arc(1.25) / TAU) * Hh;
    const x0 = zToU(f.doorZ - 0.36);
    const x1 = zToU(f.doorZ + 0.36);
    ctx.strokeStyle = 'rgba(0,0,0,0.65)';
    ctx.lineWidth = 3;
    rr(x0, vOf(tc) - hh / 2, x1 - x0, hh, 10);
    ctx.stroke();
  }
  // registration on the rear fuselage (left side upright; right side rotated 180°)
  ctx.font = 'bold 34px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = lv.trim;
  const zr = f.tailStart + (f.z1 - f.tailStart) * 0.12;
  ctx.fillText(lv.registration, zToU(zr), vOf(TAU - Math.PI / 2 - arc(-0.15)));
  ctx.save();
  ctx.translate(zToU(zr), vOf(Math.PI / 2 + arc(-0.15)));
  ctx.rotate(Math.PI);
  ctx.fillText(lv.registration, 0, 0);
  ctx.restore();
  const t = new THREE.CanvasTexture(cv);
  t.flipY = false;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

// ───────────────────────────── lifting surfaces ─────────────────────────────

interface Planform {
  root: THREE.Vector3; // leading edge at the root
  tip: THREE.Vector3;
  rootChord: number;
  tipChord: number;
  thickness: number;
  /** thickness direction (y for horizontal surfaces, x for the fin) */
  up: THREE.Vector3;
}
function naca(x: number): number {
  return 5 * (0.2969 * Math.sqrt(Math.max(x, 0)) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
}
/** surface patch between span fractions s0..s1 and chord fractions c0..c1 (closed, with end caps) */
function surfacePatch(pf: Planform, s0: number, s1: number, c0: number, c1: number, color: THREE.Color, nc = 7): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const le = new THREE.Vector3();
  const loopN = nc * 2;
  const stations = [s0, s1];
  for (const s of stations) {
    le.lerpVectors(pf.root, pf.tip, s);
    const ch = pf.rootChord + (pf.tipChord - pf.rootChord) * s;
    for (let k = 0; k < loopN; k++) {
      const top = k < nc;
      const i = top ? k : loopN - 1 - k;
      const cu = c0 + ((c1 - c0) * (1 - Math.cos((i / (nc - 1)) * Math.PI))) / 2;
      const th = naca(cu) * pf.thickness * ch * 0.5 * (top ? 1 : -1) + (top ? 0.002 : -0.002);
      pos.push(le.x + pf.up.x * th, le.y + pf.up.y * th, le.z + cu * ch + pf.up.z * th);
      col.push(color.r, color.g, color.b);
    }
  }
  for (let k = 0; k < loopN; k++) {
    const a = k;
    const b = (k + 1) % loopN;
    idx.push(a, b, loopN + a, loopN + a, b, loopN + b);
  }
  // caps
  for (const base of [0, loopN]) {
    for (let k = 1; k < loopN - 1; k++) idx.push(base, base + k, base + k + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}
function mirrorX(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const m = g.clone();
  m.scale(-1, 1, 1);
  const ix = m.getIndex()!;
  for (let i = 0; i < ix.count; i += 3) {
    const a = ix.getX(i + 1);
    ix.setX(i + 1, ix.getX(i + 2));
    ix.setX(i + 2, a);
  }
  m.computeVertexNormals();
  return m;
}
/** leading-edge point / chord of a planform at span fraction s */
function hingeLine(pf: Planform, s: number, c: number, out: THREE.Vector3): THREE.Vector3 {
  out.lerpVectors(pf.root, pf.tip, s);
  out.z += c * (pf.rootChord + (pf.tipChord - pf.rootChord) * s);
  return out;
}

/** a hinged control surface: pivot on the hinge line (local X along it), the mesh rotates about local X */
function hinged(geo: THREE.BufferGeometry, a: THREE.Vector3, b: THREE.Vector3, mat: THREE.Material): { pivot: THREE.Object3D; mesh: THREE.Mesh } {
  const pivot = new THREE.Object3D();
  pivot.position.copy(a);
  const dir = new THREE.Vector3().subVectors(b, a).normalize();
  pivot.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir);
  const inv = pivot.quaternion.clone().invert();
  geo.translate(-a.x, -a.y, -a.z);
  geo.applyQuaternion(inv);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  pivot.add(mesh);
  return { pivot, mesh };
}

function colored(g: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
  const ng = g.index ? g : g;
  ng.deleteAttribute('uv');
  const n = ng.getAttribute('position').count;
  const c = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    c[i * 3] = color.r;
    c[i * 3 + 1] = color.g;
    c[i * 3 + 2] = color.b;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(c, 3));
  if (!ng.getAttribute('normal')) ng.computeVertexNormals();
  return ng;
}

// ───────────────────────────── the visual ─────────────────────────────

export class AircraftVisual {
  readonly group = new THREE.Group();
  /** cockpit interior: show only in the cockpit camera */
  readonly cockpit = new THREE.Group();
  /** pilot eye, aircraft local */
  readonly eye = new THREE.Vector3();
  private readonly props: THREE.Object3D[] = [];
  private readonly propBlades: THREE.Mesh[] = [];
  private discMat: THREE.MeshBasicMaterial | null = null;
  private readonly flaps: THREE.Object3D[] = [];
  private readonly ailerons: THREE.Object3D[] = [];
  private elevator: THREE.Object3D | null = null;
  private rudder: THREE.Object3D | null = null;
  private readonly gearPivots: THREE.Object3D[] = []; // nose, left, right
  private readonly wheelSlides: THREE.Object3D[] = [];
  private readonly wheelSpins: THREE.Object3D[] = [];
  private readonly noseFork: THREE.Object3D;
  private readonly strobeMat: THREE.MeshBasicMaterial;
  private readonly beaconMat: THREE.MeshBasicMaterial;
  private readonly landingMat: THREE.MeshBasicMaterial;
  private readonly disposables: { dispose(): void }[] = [];
  private propAngle = 0;
  private t = 0;

  constructor(readonly spec: AircraftSpec) {
    const s = spec;
    const f = s.fuselage;
    const lv = s.livery;
    const cBase = new THREE.Color(lv.base);
    const cTrim = new THREE.Color(lv.trim);
    const cSecond = new THREE.Color(lv.second);
    const cMetal = new THREE.Color('#9aa0a6');
    const cDark = new THREE.Color('#202224');
    const keep = <T extends { dispose(): void }>(x: T): T => {
      this.disposables.push(x);
      return x;
    };

    // materials
    const tex = liveryTexture(s);
    if (tex) keep(tex);
    const fusMat = keep(new THREE.MeshStandardMaterial({ color: tex ? 0xffffff : cBase, map: tex, roughness: 0.38, metalness: 0.1 }));
    const surfMat = keep(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.08, side: THREE.DoubleSide }));
    const tyreMat = keep(new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.9 }));
    const bladeMat = keep(new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.6, side: THREE.DoubleSide }));
    const glassMat = keep(new THREE.MeshStandardMaterial({ color: 0x0c1218, roughness: 0.15, metalness: 0.4 }));

    // fuselage
    const fus = new THREE.Mesh(keep(fuselageGeometry(s)), fusMat);
    fus.castShadow = true;
    this.group.add(fus);

    const parts: THREE.BufferGeometry[] = []; // static vertex-coloured parts merged into one mesh
    const sec = { top: 0, bottom: 0, hw: 0 };

    // ── wing ──
    const w = s.wing;
    const half = s.span / 2;
    const rootX = f.width * 0.42;
    const wingPf: Planform = {
      root: new THREE.Vector3(rootX, w.y, w.z),
      tip: new THREE.Vector3(half, w.y + Math.tan(w.dihedral) * (half - rootX), w.z + Math.tan(w.sweep) * (half - rootX)),
      rootChord: w.rootChord,
      tipChord: w.tipChord,
      thickness: w.thickness,
      up: new THREE.Vector3(0, 1, 0),
    };
    const HINGE = 0.76;
    const fe = w.flapEnd;
    const wingTipCol = cTrim;
    const right: THREE.BufferGeometry[] = [];
    right.push(surfacePatch(wingPf, 0, 0.93, 0, HINGE, cBase, 9));
    right.push(surfacePatch(wingPf, 0.93, 1, 0, 1, wingTipCol, 9));
    right.push(surfacePatch(wingPf, fe, fe + 0.025, HINGE, 1, cBase, 5));
    // wing root fairing chord stub inside the fuselage
    const stubPf: Planform = { ...wingPf, root: new THREE.Vector3(0, w.y, w.z - 0.05), tip: wingPf.root.clone(), tipChord: w.rootChord, rootChord: w.rootChord * 1.05 };
    right.push(surfacePatch(stubPf, 0, 1, 0, 1, cBase, 7));
    if (w.winglet > 0) {
      const tipLE = wingPf.tip.clone();
      const wl: Planform = {
        root: tipLE,
        tip: tipLE.clone().add(new THREE.Vector3(0.12, w.winglet, w.tipChord * 0.55)),
        rootChord: w.tipChord,
        tipChord: w.tipChord * 0.45,
        thickness: 0.1,
        up: new THREE.Vector3(1, 0, 0),
      };
      right.push(surfacePatch(wl, 0, 1, 0, 1, cTrim, 6));
    }
    for (const g of right) {
      parts.push(g, mirrorX(g));
    }
    // flaps and ailerons (hinged)
    const hA = new THREE.Vector3();
    const hB = new THREE.Vector3();
    const mk = (s0: number, s1: number, list: THREE.Object3D[], col: THREE.Color) => {
      for (const side of [1, -1]) {
        let g = surfacePatch(wingPf, s0, s1, HINGE, 1, col, 5);
        hingeLine(wingPf, s0, HINGE, hA);
        hingeLine(wingPf, s1, HINGE, hB);
        if (side < 0) {
          g = mirrorX(g);
          hA.x = -hA.x;
          hB.x = -hB.x;
        }
        keep(g);
        const { pivot } = side > 0 ? hinged(g, hA.clone(), hB.clone(), surfMat) : hinged(g, hB.clone(), hA.clone(), surfMat);
        (pivot.userData as { side: number }).side = side;
        list.push(pivot);
        this.group.add(pivot);
      }
    };
    mk(0, fe, this.flaps, cBase);
    mk(fe + 0.025, 0.93, this.ailerons, cBase);

    // ── tail ──
    const t = s.tail;
    fuselageSection(s, t.finZ + t.finRootChord * 0.3, sec);
    const finRootY = sec.top - 0.08;
    const finPf: Planform = {
      root: new THREE.Vector3(0, finRootY, t.finZ),
      tip: new THREE.Vector3(0, finRootY + t.finHeight, t.finZ + Math.tan(t.finSweep) * t.finHeight),
      rootChord: t.finRootChord,
      tipChord: t.finTipChord,
      thickness: 0.12,
      up: new THREE.Vector3(1, 0, 0),
    };
    const RH = 0.7;
    parts.push(surfacePatch(finPf, 0, 1, 0, RH, cBase, 8));
    parts.push(surfacePatch(finPf, 0, 0.14, RH, 1, cBase, 4));
    // fin cap stripe in trim
    parts.push(surfacePatch(finPf, 0.86, 1, 0, RH, cTrim, 8));
    // dorsal fillet
    const dors: Planform = {
      root: new THREE.Vector3(0, finRootY - 0.02, t.finZ - t.finRootChord * 0.9),
      tip: new THREE.Vector3(0, finRootY + t.finHeight * 0.18, t.finZ + 0.1),
      rootChord: t.finRootChord * 0.9,
      tipChord: t.finRootChord * 0.4,
      thickness: 0.1,
      up: new THREE.Vector3(1, 0, 0),
    };
    parts.push(surfacePatch(dors, 0, 1, 0, 1, cBase, 6));
    {
      const g = keep(surfacePatch(finPf, 0.14, 1, RH, 1, cBase, 4));
      hingeLine(finPf, 0.14, RH, hA);
      hingeLine(finPf, 1, RH, hB);
      const { pivot } = hinged(g, hA.clone(), hB.clone(), surfMat);
      this.rudder = pivot;
      this.group.add(pivot);
    }
    let stabY: number;
    let stabZ: number;
    if (t.kind === 'T') {
      stabY = finPf.tip.y - 0.02;
      stabZ = finPf.tip.z + t.finTipChord * 0.05;
    } else {
      fuselageSection(s, f.z1 - t.stabRootChord * 1.1, sec);
      stabY = (sec.top + sec.bottom) / 2 + 0.05;
      stabZ = f.z1 - t.stabRootChord * 1.25;
    }
    const sh = t.stabSpan / 2;
    const stabPf: Planform = {
      root: new THREE.Vector3(0, stabY, stabZ),
      tip: new THREE.Vector3(sh, stabY + Math.tan(t.stabDihedral) * sh, stabZ + Math.tan(t.stabSweep) * sh),
      rootChord: t.stabRootChord,
      tipChord: t.stabTipChord,
      thickness: 0.11,
      up: new THREE.Vector3(0, 1, 0),
    };
    const EH = 0.68;
    const st = surfacePatch(stabPf, 0, 1, 0, EH, cBase, 7);
    parts.push(st, mirrorX(st));
    const stTip = surfacePatch(stabPf, 0.9, 1, EH, 1, cTrim, 4);
    parts.push(stTip, mirrorX(stTip));
    {
      const gR = surfacePatch(stabPf, 0.02, 0.9, EH, 1, cBase, 4);
      const gL = mirrorX(gR);
      const g = keep(mergeGeometries([gR, gL])!);
      gR.dispose();
      gL.dispose();
      hingeLine(stabPf, 0, EH, hA);
      hB.copy(hA);
      hA.x = -1;
      hB.x = 1;
      const { pivot } = hinged(g, hA.clone(), hB.clone(), surfMat);
      this.elevator = pivot;
      this.group.add(pivot);
    }

    // ── engines ──
    const e = s.engines;
    const nacCol = e.mount === 'wing' ? (s.kind === 'turboprop' ? cBase : cBase) : cBase;
    const nacProfile = (len: number, r: number, jet: boolean): THREE.Vector2[] => {
      const pts: THREE.Vector2[] = [];
      const N = 14;
      for (let i = 0; i <= N; i++) {
        const u = i / N;
        let rr: number;
        if (jet) rr = r * (u < 0.12 ? 0.86 + 0.14 * Math.sin((u / 0.12) * Math.PI * 0.5) : u > 0.7 ? 1 - 0.3 * ((u - 0.7) / 0.3) ** 1.4 : 1);
        else rr = r * (u < 0.2 ? 0.72 + 0.28 * Math.sin((u / 0.2) * Math.PI * 0.5) : u > 0.5 ? 1 - 0.78 * ((u - 0.5) / 0.5) ** 1.6 : 1);
        pts.push(new THREE.Vector2(Math.max(rr, 0.02), u * len));
      }
      if (jet) pts.unshift(new THREE.Vector2(r * 0.7, 0.02));
      return pts;
    };
    for (const side of [-1, 1]) {
      const x = side * e.x;
      const jet = e.mount === 'rear';
      const lg = new THREE.LatheGeometry(nacProfile(e.length, e.radius, jet), 20);
      lg.rotateX(Math.PI / 2); // lathe axis y → z
      lg.translate(x, e.y, e.z);
      parts.push(colored(lg, nacCol));
      if (jet) {
        // intake / exhaust dark discs, pylon
        const ci = new THREE.CircleGeometry(e.radius * 0.84, 18);
        ci.rotateY(Math.PI); // facing −z
        ci.translate(x, e.y, e.z + 0.12);
        parts.push(colored(ci, cDark));
        const ce = new THREE.CircleGeometry(e.radius * 0.6, 18);
        ce.translate(x, e.y, e.z + e.length - 0.05);
        parts.push(colored(ce, cDark));
        fuselageSection(s, e.z + e.length * 0.45, sec);
        const py: Planform = {
          root: new THREE.Vector3(Math.sign(x) * sec.hw * 0.7, e.y - 0.05, e.z + e.length * 0.25),
          tip: new THREE.Vector3(x - Math.sign(x) * e.radius * 0.8, e.y, e.z + e.length * 0.3),
          rootChord: e.length * 0.5,
          tipChord: e.length * 0.42,
          thickness: 0.14,
          up: new THREE.Vector3(0, 1, 0),
        };
        parts.push(surfacePatch(py, 0, 1, 0, 1, cBase, 6));
        // trim ring at the intake
        const ring = new THREE.TorusGeometry(e.radius * 0.93, 0.05, 6, 20);
        ring.translate(x, e.y, e.z + 0.05);
        parts.push(colored(ring, cTrim));
      } else {
        // spinner
        const sp = new THREE.LatheGeometry(
          [0, 0.25, 0.5, 0.75, 1].map((u) => new THREE.Vector2(Math.max(0.01, e.radius * 0.62 * Math.sqrt(u)), (u - 1) * e.radius * 1.3)),
          14,
        );
        sp.rotateX(Math.PI / 2);
        sp.translate(x, e.y, e.z + 0.02);
        parts.push(colored(sp, cTrim));
        // propeller
        const prop = new THREE.Group();
        prop.position.set(x, e.y, e.z - 0.12);
        const blades: THREE.BufferGeometry[] = [];
        for (let b = 0; b < e.blades; b++) {
          const bg = new THREE.BoxGeometry(0.16, e.propRadius, 0.035);
          bg.translate(0, e.propRadius / 2 + 0.1, 0);
          bg.rotateY(0.35);
          bg.rotateZ((b / e.blades) * TAU);
          blades.push(bg);
        }
        const pg = keep(mergeGeometries(blades)!);
        for (const b of blades) b.dispose();
        const pm = new THREE.Mesh(pg, bladeMat);
        pm.castShadow = true;
        prop.add(pm);
        this.propBlades.push(pm);
        this.props.push(prop);
        prop.userData.side = side;
        this.group.add(prop);
      }
    }
    if (e.mount === 'wing') {
      const dm = keep(new THREE.MeshBasicMaterial({ color: 0x2a2a2a, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
      this.discMat = dm;
      const dg = keep(new THREE.RingGeometry(e.radius * 0.5, e.propRadius + 0.1, 32, 1));
      for (const p of this.props) {
        const d = new THREE.Mesh(dg, dm);
        d.renderOrder = 2;
        p.add(d);
      }
    }

    // ── landing gear ──
    const g = s.gear;
    const strutMat = keep(new THREE.MeshStandardMaterial({ color: cMetal, roughness: 0.35, metalness: 0.7 }));
    const addLeg = (x: number, z: number, pivotY: number, wheelR: number, twin: boolean, nose: boolean) => {
      const pivot = new THREE.Object3D();
      pivot.position.set(x, pivotY, z);
      const wheelCY = -g.height + wheelR - pivotY;
      const slide = new THREE.Object3D();
      pivot.add(slide);
      const fork = new THREE.Object3D();
      slide.add(fork);
      const strutLen = -wheelCY;
      const strut = new THREE.Mesh(keep(new THREE.CylinderGeometry(0.05, 0.06, strutLen + 0.2, 8)), strutMat);
      strut.position.y = wheelCY / 2 + 0.1;
      strut.castShadow = true;
      pivot.add(strut);
      const spin = new THREE.Object3D();
      spin.position.y = wheelCY;
      fork.add(spin);
      const wg = keep(new THREE.CylinderGeometry(wheelR, wheelR, wheelR * 0.7, 16));
      wg.rotateZ(Math.PI / 2);
      const hubG = keep(new THREE.CylinderGeometry(wheelR * 0.5, wheelR * 0.5, wheelR * 0.74, 10));
      hubG.rotateZ(Math.PI / 2);
      for (const dx of twin ? [-wheelR * 0.42, wheelR * 0.42] : [0]) {
        const wm = new THREE.Mesh(wg, tyreMat);
        wm.position.x = dx;
        wm.castShadow = true;
        spin.add(wm);
        const hm = new THREE.Mesh(hubG, strutMat);
        hm.position.x = dx;
        spin.add(hm);
      }
      // lower strut (slides with compression)
      const low = new THREE.Mesh(keep(new THREE.CylinderGeometry(0.04, 0.04, 0.5, 6)), strutMat);
      low.position.y = wheelCY + 0.28;
      fork.add(low);
      this.group.add(pivot);
      this.gearPivots.push(pivot);
      this.wheelSlides.push(slide);
      this.wheelSpins.push(spin);
      return { pivot, fork, nose };
    };
    fuselageSection(s, g.noseZ, sec);
    const noseLeg = addLeg(0, g.noseZ, sec.bottom + 0.15, g.noseWheelR, s.kind !== 'piston', true);
    this.noseFork = noseLeg.fork;
    const mainPivotY = e.mount === 'wing' ? e.y - e.radius * 0.4 : w.y - 0.05;
    addLeg(-g.mainX, g.mainZ, mainPivotY, g.mainWheelR, s.kind === 'jet', false);
    addLeg(g.mainX, g.mainZ, mainPivotY, g.mainWheelR, s.kind === 'jet', false);

    // ── lights ──
    const lightGeo = keep(new THREE.SphereGeometry(0.07, 8, 6));
    const red = keep(new THREE.MeshBasicMaterial({ color: 0xff2020 }));
    const green = keep(new THREE.MeshBasicMaterial({ color: 0x20ff40 }));
    const white = keep(new THREE.MeshBasicMaterial({ color: 0xffffff }));
    this.strobeMat = keep(new THREE.MeshBasicMaterial({ color: 0xffffff }));
    this.beaconMat = keep(new THREE.MeshBasicMaterial({ color: 0xff3010 }));
    this.landingMat = keep(new THREE.MeshBasicMaterial({ color: 0xfff4d0 }));
    const tipL = wingPf.tip.clone().setX(-half - 0.03).add(new THREE.Vector3(0, 0.02, 0.1));
    const tipR = wingPf.tip.clone().setX(half + 0.03).add(new THREE.Vector3(0, 0.02, 0.1));
    const addLight = (m: THREE.Material, p: THREE.Vector3, scale = 1) => {
      const l = new THREE.Mesh(lightGeo, m);
      l.position.copy(p);
      l.scale.setScalar(scale);
      this.group.add(l);
      return l;
    };
    addLight(red, tipL);
    addLight(green, tipR);
    addLight(this.strobeMat, tipL.clone().add(new THREE.Vector3(0, 0, 0.35)), 0.8);
    addLight(this.strobeMat, tipR.clone().add(new THREE.Vector3(0, 0, 0.35)), 0.8);
    addLight(white, new THREE.Vector3(0, f.y + f.tailUp, f.z1 + 0.04));
    addLight(this.beaconMat, new THREE.Vector3(0, (fuselageSection(s, 0, sec).top) + 0.06, 0.4), 1.1);
    addLight(this.beaconMat, new THREE.Vector3(0, fuselageSection(s, 0.8, sec).bottom - 0.05, 0.8), 1.1);
    // landing lights: in the wing leading edges near the root
    const llA = new THREE.Vector3();
    for (const sx of [-1, 1]) {
      hingeLine(wingPf, 0.32, 0.0, llA);
      llA.x *= sx;
      llA.z -= 0.02;
      addLight(this.landingMat, llA, 1.4);
    }

    // merge the static vertex-coloured parts
    const merged = keep(mergeGeometries(parts)!);
    for (const p of parts) p.dispose();
    const surf = new THREE.Mesh(merged, surfMat);
    surf.castShadow = true;
    this.group.add(surf);

    // ── cockpit interior ──
    const ws = f.windscreenZ;
    fuselageSection(s, ws + 0.9, sec);
    const cabTop = sec.top;
    const cabBot = sec.bottom;
    const hw = sec.hw;
    this.eye.set(-hw * 0.45, cabTop - 0.3, ws + 1.35);
    const panelMat = keep(new THREE.MeshStandardMaterial({ color: 0x2b2d30, roughness: 0.85 }));
    const trimMat = keep(new THREE.MeshStandardMaterial({ color: 0x6a6d70, roughness: 0.8 }));
    const screenMat = keep(new THREE.MeshBasicMaterial({ color: 0x123a5c }));
    const box = (w2: number, h2: number, d2: number, x: number, y: number, z: number, m: THREE.Material, rx = 0) => {
      const b = new THREE.Mesh(keep(new THREE.BoxGeometry(w2, h2, d2)), m);
      b.position.set(x, y, z);
      b.rotation.x = rx;
      this.cockpit.add(b);
      return b;
    };
    const shieldY = this.eye.y - 0.17;
    const panelZ = ws + 0.5;
    // glare shield, instrument panel (tilted back a little), screens, pedestal
    box(hw * 1.92, 0.04, 0.34, 0, shieldY, panelZ - 0.12, panelMat);
    box(hw * 1.9, 0.36, 0.06, 0, shieldY - 0.2, panelZ, panelMat, 0.12);
    for (const [x, w2] of [[-hw * 0.45, hw * 0.62], [hw * 0.45, hw * 0.62], [0, hw * 0.3]] as const) {
      box(w2, 0.17, 0.01, x, shieldY - 0.17, panelZ + 0.036, screenMat, 0.12);
    }
    box(hw * 0.36, 0.22, 0.55, 0, shieldY - 0.48, panelZ + 0.35, panelMat);
    for (const sx of [-1, 1]) {
      // side walls up to the sill
      const sill = this.eye.y - 0.22;
      box(0.04, sill - cabBot, 2.4, sx * (hw - 0.08), (sill + cabBot) / 2, ws + 1.5, trimMat);
      // yokes
      box(0.3, 0.04, 0.04, sx * hw * 0.45, shieldY - 0.3, panelZ + 0.3, glassMat);
      box(0.035, 0.035, 0.3, sx * hw * 0.45, shieldY - 0.3, panelZ + 0.15, glassMat);
      // seats
      box(hw * 0.62, 0.75, 0.12, sx * hw * 0.45, this.eye.y - 0.3, this.eye.z + 0.4, panelMat);
    }
    box(hw * 1.9, 0.04, 1.6, 0, cabTop - 0.08, ws + 1.75, trimMat); // headliner
    // windscreen frame: top bar and posts from the glare shield up to it
    const topY = cabTop - 0.1;
    const topZ = ws + 0.72;
    box(hw * 1.8, 0.07, 0.1, 0, topY, topZ, panelMat);
    for (const sx of [0, -0.88, 0.88]) {
      const y0 = shieldY + 0.02;
      const z0 = panelZ - 0.28;
      const dy = topY - y0;
      const dz = topZ - z0;
      box(sx === 0 ? 0.035 : 0.06, Math.hypot(dy, dz), 0.04, sx * hw, (y0 + topY) / 2, (z0 + topZ) / 2, panelMat, Math.atan2(dz, dy));
    }
    this.cockpit.visible = false;
    this.group.add(this.cockpit);

    this.group.traverse((o) => {
      o.matrixAutoUpdate = true;
    });
    this.update(0, { gear: 1, flaps: 0, elevator: 0, aileron: 0, rudder: 0, steer: 0, rpm: 0, comp: [0, 0, 0], spin: [0, 0, 0], lights: false });
  }

  /** animate from the flight model's state */
  update(
    dt: number,
    st: { gear: number; flaps: number; elevator: number; aileron: number; rudder: number; steer: number; rpm: number; comp: number[]; spin: number[]; lights: boolean },
  ): void {
    this.t += dt;
    const s = this.spec;
    // control surfaces (radians of deflection)
    for (const fl of this.flaps) fl.children[0].rotation.x = st.flaps * 0.6;
    for (const a of this.ailerons) a.children[0].rotation.x = (a.userData as { side: number }).side * st.aileron * 0.35;
    if (this.elevator) this.elevator.children[0].rotation.x = -st.elevator * 0.4;
    if (this.rudder) this.rudder.children[0].rotation.x = -st.rudder * 0.4;
    // propellers
    const rps = st.rpm * (s.kind === 'piston' ? 40 : 28);
    this.propAngle = (this.propAngle + rps * TAU * dt) % TAU;
    for (const p of this.props) p.rotation.z = this.propAngle * ((p.userData as { side: number }).side > 0 ? 1 : -1);
    if (this.discMat) {
      const fast = Math.min(1, Math.max(0, (st.rpm - 0.15) / 0.35));
      this.discMat.opacity = 0.32 * fast;
      for (const b of this.propBlades) b.visible = fast < 0.8;
    }
    // gear: 0 = up, 1 = down
    const gpos = Math.max(0, Math.min(1, st.gear));
    const ang = (1 - gpos) * 1.62;
    const g = s.gear;
    for (let i = 0; i < 3; i++) {
      const piv = this.gearPivots[i];
      if (i === 0 || g.retract === 'forward') {
        piv.rotation.set(i === 0 ? ang : ang, 0, 0);
      } else piv.rotation.set(0, 0, (i === 1 ? -1 : 1) * -ang);
      piv.visible = gpos > 0.03;
      this.wheelSlides[i].position.y = Math.min(st.comp[i] ?? 0, g.travel);
      this.wheelSpins[i].rotation.x = -(st.spin[i] ?? 0);
    }
    this.noseFork.rotation.y = -st.steer;
    // lights
    const strobe = this.t % 1.2 < 0.06 || (this.t % 1.2 > 0.16 && this.t % 1.2 < 0.22);
    this.strobeMat.color.setHex(st.lights && strobe ? 0xffffff : 0x666666);
    this.beaconMat.color.setHex(st.lights && this.t % 1.0 < 0.12 ? 0xff3010 : 0x4a1008);
    this.landingMat.color.setHex(st.lights ? 0xfff4d0 : 0x8a8270);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.group.removeFromParent();
  }
}

/** a static aircraft model for previews (shop / hangar): gear down, everything still */
export function buildAircraftVisual(spec: AircraftSpec): THREE.Group {
  const v = new AircraftVisual(spec);
  v.group.userData.dispose = () => v.dispose();
  return v.group;
}
