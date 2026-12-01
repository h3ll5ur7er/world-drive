/**
 * Regular-grid terrain geometry (shared by near chunks and far tiles).
 *
 * Vertex (i,j), i,j ∈ [0,N], sits at local x = -S/2 + i·S/N, z = -S/2 + j·S/N
 * (j grows southward, +Z). Each cell (i,j) is split along the a→d diagonal:
 *   a=(i,j) b=(i+1,j) c=(i,j+1) d=(i+1,j+1);  triangles (a,d,b) [fu ≥ fv] and (a,c,d) [fu < fv].
 * `heightAt` implementations must use the same split.
 *
 * After the (N+1)² grid vertices come 4·(N+1) skirt vertices (N, S, W, E edges)
 * hanging `skirt` metres below the edge, wound to face outward.
 */
import * as THREE from 'three';

interface Shared {
  index: THREE.BufferAttribute;
  uv: THREE.BufferAttribute;
}
const sharedCache = new Map<number, Shared>();

function shared(N: number): Shared {
  let s = sharedCache.get(N);
  if (s) return s;
  const V = N + 1;
  const nGrid = V * V;
  const nVerts = nGrid + 4 * V;
  const uv = new Float32Array(nVerts * 2);
  for (let j = 0; j <= N; j++)
    for (let i = 0; i <= N; i++) {
      const k = (j * V + i) * 2;
      uv[k] = i / N;
      uv[k + 1] = j / N;
    }
  // skirts: N (j=0), S (j=N), W (i=0), E (i=N)
  for (let e = 0; e < 4; e++)
    for (let k = 0; k <= N; k++) {
      const i = e === 0 || e === 1 ? k : e === 2 ? 0 : N;
      const j = e === 2 || e === 3 ? k : e === 0 ? 0 : N;
      const o = (nGrid + e * V + k) * 2;
      uv[o] = i / N;
      uv[o + 1] = j / N;
    }
  const idx = new Uint32Array(N * N * 6 + 4 * N * 6);
  let p = 0;
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      const a = j * V + i, b = a + 1, c = a + V, d = c + 1;
      idx[p++] = a; idx[p++] = d; idx[p++] = b;
      idx[p++] = a; idx[p++] = c; idx[p++] = d;
    }
  for (let e = 0; e < 4; e++) {
    const flip = e === 1 || e === 2; // S and W edges need reversed winding to face outward
    for (let k = 0; k < N; k++) {
      const g0 = e === 0 ? k : e === 1 ? N * V + k : e === 2 ? k * V : k * V + N;
      const g1 = e === 0 ? k + 1 : e === 1 ? N * V + k + 1 : e === 2 ? (k + 1) * V : (k + 1) * V + N;
      const s0 = nGrid + e * V + k, s1 = s0 + 1;
      if (!flip) {
        idx[p++] = g0; idx[p++] = g1; idx[p++] = s0;
        idx[p++] = g1; idx[p++] = s1; idx[p++] = s0;
      } else {
        idx[p++] = g0; idx[p++] = s0; idx[p++] = g1;
        idx[p++] = g1; idx[p++] = s0; idx[p++] = s1;
      }
    }
  }
  s = { index: new THREE.BufferAttribute(idx, 1), uv: new THREE.BufferAttribute(uv, 2) };
  sharedIndices.add(s.index);
  sharedCache.set(N, s);
  return s;
}

const lodCache = new Map<string, THREE.BufferAttribute>();
const sharedIndices = new WeakSet<THREE.BufferAttribute>();

/**
 * Coarser index buffer over the SAME vertex layout as `buildGridGeometry(N, …)`: cells of `stride`×`stride`
 * grid vertices (same a→d diagonal split) plus skirts using every `stride`-th skirt vertex. Shared per (N, stride).
 */
export function lodIndex(N: number, stride: number): THREE.BufferAttribute {
  if (stride <= 1) return shared(N).index;
  const key = `${N}/${stride}`;
  let a = lodCache.get(key);
  if (a) return a;
  const V = N + 1, nGrid = V * V, M = N / stride;
  const idx = new Uint32Array(M * M * 6 + 4 * M * 6);
  let p = 0;
  for (let J = 0; J < M; J++)
    for (let I = 0; I < M; I++) {
      const a0 = J * stride * V + I * stride, b = a0 + stride, c = a0 + stride * V, d = c + stride;
      idx[p++] = a0; idx[p++] = d; idx[p++] = b;
      idx[p++] = a0; idx[p++] = c; idx[p++] = d;
    }
  for (let e = 0; e < 4; e++) {
    const flip = e === 1 || e === 2;
    for (let K = 0; K < M; K++) {
      const k0 = K * stride, k1 = k0 + stride;
      const g = (k: number) => (e === 0 ? k : e === 1 ? N * V + k : e === 2 ? k * V : k * V + N);
      const g0 = g(k0), g1 = g(k1), s0 = nGrid + e * V + k0, s1 = nGrid + e * V + k1;
      if (!flip) {
        idx[p++] = g0; idx[p++] = g1; idx[p++] = s0;
        idx[p++] = g1; idx[p++] = s1; idx[p++] = s0;
      } else {
        idx[p++] = g0; idx[p++] = s0; idx[p++] = g1;
        idx[p++] = g1; idx[p++] = s0; idx[p++] = s1;
      }
    }
  }
  a = new THREE.BufferAttribute(idx, 1);
  sharedIndices.add(a);
  lodCache.set(key, a);
  return a;
}

/**
 * @param hb heights with a one-vertex border: (N+3)², element (i+1)+(j+1)(N+3) is vertex (i,j), i,j ∈ [-1,N+1]
 * @param size edge length (m); vertices are local to the tile centre
 */
/** The shared full-resolution index buffer for grid size N. */
export function gridIndex(N: number): THREE.BufferAttribute {
  return shared(N).index;
}

export function buildGridGeometry(N: number, size: number, hb: Float32Array | Float64Array, skirt: number): THREE.BufferGeometry {
  const V = N + 1, B = N + 3;
  const nGrid = V * V;
  const nVerts = nGrid + 4 * V;
  const pos = new Float32Array(nVerts * 3);
  const nor = new Float32Array(nVerts * 3);
  const cell = size / N, half = size / 2, inv2c = 1 / (2 * cell);
  let minY = Infinity, maxY = -Infinity;
  for (let j = 0; j <= N; j++) {
    const z = j === N ? half : -half + j * cell;
    for (let i = 0; i <= N; i++) {
      const x = i === N ? half : -half + i * cell;
      const bi = j + 1, bk = bi * B + i + 1;
      const h = hb[bk];
      const k = (j * V + i) * 3;
      pos[k] = x;
      pos[k + 1] = h;
      pos[k + 2] = z;
      const dx = (hb[bk + 1] - hb[bk - 1]) * inv2c;
      const dz = (hb[bk + B] - hb[bk - B]) * inv2c;
      const l = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
      nor[k] = -dx * l;
      nor[k + 1] = l;
      nor[k + 2] = -dz * l;
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;
    }
  }
  for (let e = 0; e < 4; e++)
    for (let k = 0; k <= N; k++) {
      const i = e === 0 || e === 1 ? k : e === 2 ? 0 : N;
      const j = e === 2 || e === 3 ? k : e === 0 ? 0 : N;
      const g = (j * V + i) * 3, o = (nGrid + e * V + k) * 3;
      pos[o] = pos[g];
      pos[o + 1] = pos[g + 1] - skirt;
      pos[o + 2] = pos[g + 2];
      nor[o] = nor[g];
      nor[o + 1] = nor[g + 1];
      nor[o + 2] = nor[g + 2];
    }
  const s = shared(N);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  geo.setAttribute('uv', s.uv);
  geo.setIndex(s.index);
  geo.boundingBox = new THREE.Box3(new THREE.Vector3(-half, minY - skirt, -half), new THREE.Vector3(half, maxY, half));
  geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
  return geo;
}

/** Dispose a grid geometry without deleting the shared index / uv GPU buffers (a private index is freed). */
export function disposeGridGeometry(geo: THREE.BufferGeometry): void {
  if (geo.index && sharedIndices.has(geo.index)) geo.setIndex(null);
  geo.deleteAttribute('uv');
  geo.dispose();
}
