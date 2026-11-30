/** Small geometry helpers shared by the car builders. */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/** Collects geometries per material key and merges them at the end (one draw call per key). */
export class Bucket {
  private map = new Map<string, THREE.BufferGeometry[]>();
  add(key: string, g: THREE.BufferGeometry, m?: THREE.Matrix4): void {
    if (m) g.applyMatrix4(m);
    let l = this.map.get(key);
    if (!l) this.map.set(key, (l = []));
    l.push(g);
  }
  keys(): string[] {
    return [...this.map.keys()];
  }
  build(key: string): THREE.BufferGeometry | null {
    const l = this.map.get(key);
    if (!l || !l.length) return null;
    const g = mergeAll(l);
    for (const x of l) x.dispose();
    this.map.delete(key);
    return g;
  }
}

/** Normalise attributes (position, normal, uv[, color]) and merge into one non-indexed geometry. */
export function mergeAll(list: THREE.BufferGeometry[], withColor = false): THREE.BufferGeometry {
  const norm = list.map((g0) => {
    let g = g0.index ? g0.toNonIndexed() : g0.clone();
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const n = g.getAttribute('position').count;
    if (!g.getAttribute('uv')) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    if (withColor && !g.getAttribute('color')) {
      const c = new Float32Array(n * 3).fill(1);
      g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    }
    for (const name of Object.keys(g.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'uv' && !(withColor && name === 'color')) g.deleteAttribute(name);
    }
    g.morphAttributes = {};
    g.clearGroups();
    return g;
  });
  const merged = mergeGeometries(norm, false);
  for (const g of norm) g.dispose();
  if (!merged) throw new Error('mergeAll: incompatible geometries');
  merged.computeBoundingSphere();
  return merged;
}

/** Flip the triangle winding (and normals) of an indexed or non-indexed geometry in place. */
export function flipWinding(g: THREE.BufferGeometry): void {
  const idx = g.index;
  if (idx) {
    const a = idx.array as Uint32Array | Uint16Array;
    for (let i = 0; i < a.length; i += 3) {
      const t = a[i + 1];
      a[i + 1] = a[i + 2];
      a[i + 2] = t;
    }
    idx.needsUpdate = true;
  } else {
    for (const name of Object.keys(g.attributes)) {
      const at = g.getAttribute(name) as THREE.BufferAttribute;
      const s = at.itemSize;
      const arr = at.array as Float32Array;
      for (let i = 0; i < at.count; i += 3) {
        for (let k = 0; k < s; k++) {
          const t = arr[(i + 1) * s + k];
          arr[(i + 1) * s + k] = arr[(i + 2) * s + k];
          arr[(i + 2) * s + k] = t;
        }
      }
    }
  }
  const n = g.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (n) {
    const arr = n.array as Float32Array;
    for (let i = 0; i < arr.length; i++) arr[i] = -arr[i];
  }
}

/** Average normal of a geometry (unnormalised sum direction). */
export function avgNormal(g: THREE.BufferGeometry, out = new THREE.Vector3()): THREE.Vector3 {
  const n = g.getAttribute('normal');
  out.set(0, 0, 0);
  for (let i = 0; i < n.count; i++) out.x += n.getX(i), out.y += n.getY(i), out.z += n.getZ(i);
  return out.normalize();
}

/** Indexed grid geometry from a (nu+1)×(nv+1) position array. */
export function gridGeometry(pos: Float32Array, uv: Float32Array, nu: number, nv: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  const idx: number[] = [];
  const W = nu + 1;
  for (let j = 0; j < nv; j++)
    for (let i = 0; i < nu; i++) {
      const a = j * W + i;
      const b = a + 1;
      const c = a + W;
      const d = c + 1;
      idx.push(a, b, d, a, d, c);
    }
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Rounded rectangle outline (u,v) polygon, centred. */
export function roundedRect(w: number, h: number, r: number, seg = 4): [number, number][] {
  const pts: [number, number][] = [];
  const hw = w / 2;
  const hh = h / 2;
  r = Math.min(r, hw, hh);
  const corners: [number, number, number][] = [
    [hw - r, hh - r, 0],
    [-hw + r, hh - r, Math.PI / 2],
    [-hw + r, -hh + r, Math.PI],
    [hw - r, -hh + r, (3 * Math.PI) / 2],
  ];
  for (const [cx, cy, a0] of corners)
    for (let i = 0; i <= seg; i++) {
      const a = a0 + (i / seg) * (Math.PI / 2);
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
  return pts;
}

export function shapeFrom(pts: [number, number][]): THREE.Shape {
  const s = new THREE.Shape();
  pts.forEach(([x, y], i) => (i ? s.lineTo(x, y) : s.moveTo(x, y)));
  s.closePath();
  return s;
}

/** Ribbon of quads with given width along a polyline in the XZ plane at height y (e.g. for decals). */
export function translate(g: THREE.BufferGeometry, x: number, y: number, z: number): THREE.BufferGeometry {
  g.translate(x, y, z);
  return g;
}
