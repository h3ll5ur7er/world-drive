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
const sharedCache = new Map<string, Shared>();

/** Vertex index of the first vertex of internal skirt line k (1..N/B-1); dir 0 = vertical line i=k·B (j=0..N), 1 = horizontal j=k·B (i=0..N). */
export function innerLineBase(N: number, B: number, dir: 0 | 1, k: number): number {
  const V = N + 1;
  return V * V + 4 * V + (dir * (N / B - 1) + (k - 1)) * V;
}

function shared(N: number, B = 0): Shared {
  const key = `${N}/${B}`;
  let s = sharedCache.get(key);
  if (s) return s;
  const V = N + 1;
  const nGrid = V * V;
  const nLines = B ? 2 * (N / B - 1) : 0;
  const nVerts = nGrid + 4 * V + nLines * V;
  const uv = new Float32Array(nVerts * 2);
  for (let l = 0; l < nLines; l++) {
    const dir = l < nLines / 2 ? 0 : 1, k = (l % (nLines / 2)) + 1;
    for (let q = 0; q <= N; q++) {
      const i = dir === 0 ? k * B : q, j = dir === 0 ? q : k * B;
      const o = (nGrid + 4 * V + l * V + q) * 2;
      uv[o] = i / N;
      uv[o + 1] = j / N;
    }
  }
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
  sharedCache.set(key, s);
  return s;
}

const sharedIndices = new WeakSet<THREE.BufferAttribute>();

/** The shared full-resolution index buffer for grid size N. */
export function gridIndex(N: number): THREE.BufferAttribute {
  return shared(N).index;
}

/**
 * `skirt`: depth in m, or per skirt vertex (4·(N+1), edges N,S,W,E in vertex order).
 * `block` > 0 adds internal skirt lines every `block` cells (vertices only; see innerLineBase) with depths
 * `innerSkirt` (one per line vertex, lines in innerLineBase order) — used by the near chunks' per-block LOD.
 */
export function buildGridGeometry(
  N: number,
  size: number,
  hb: Float32Array | Float64Array,
  skirt: number | Float32Array,
  block = 0,
  innerSkirt?: Float32Array,
): THREE.BufferGeometry {
  const V = N + 1, B = N + 3;
  const nGrid = V * V;
  const nLines = block ? 2 * (N / block - 1) : 0;
  const nVerts = nGrid + 4 * V + nLines * V;
  const pos = new Float32Array(nVerts * 3);
  const nor = new Float32Array(nVerts * 3);
  const cell = size / N, half = size / 2, inv2c = 1 / (2 * cell);
  let minY = Infinity, maxY = -Infinity, maxSkirt = 0;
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
      const sd = typeof skirt === 'number' ? skirt : skirt[e * V + k];
      if (sd > maxSkirt) maxSkirt = sd;
      pos[o + 1] = pos[g + 1] - sd;
      pos[o + 2] = pos[g + 2];
      nor[o] = nor[g];
      nor[o + 1] = nor[g + 1];
      nor[o + 2] = nor[g + 2];
    }
  for (let l = 0; l < nLines; l++) {
    const dir = l < nLines / 2 ? 0 : 1, k = (l % (nLines / 2)) + 1;
    for (let q = 0; q <= N; q++) {
      const i = dir === 0 ? k * block : q, j = dir === 0 ? q : k * block;
      const g = (j * V + i) * 3, o = (nGrid + 4 * V + l * V + q) * 3;
      const sd = innerSkirt ? innerSkirt[l * V + q] : 1;
      if (sd > maxSkirt) maxSkirt = sd;
      pos[o] = pos[g];
      pos[o + 1] = pos[g + 1] - sd;
      pos[o + 2] = pos[g + 2];
      nor[o] = nor[g];
      nor[o + 1] = nor[g + 1];
      nor[o + 2] = nor[g + 2];
    }
  }
  const s = shared(N, block);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  geo.setAttribute('uv', s.uv);
  geo.setIndex(s.index);
  geo.boundingBox = new THREE.Box3(new THREE.Vector3(-half, minY - maxSkirt, -half), new THREE.Vector3(half, maxY, half));
  geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
  return geo;
}

/** Dispose a grid geometry without deleting the shared index / uv GPU buffers (a private index is freed). */
export function disposeGridGeometry(geo: THREE.BufferGeometry): void {
  if (geo.index && sharedIndices.has(geo.index)) geo.setIndex(null);
  geo.deleteAttribute('uv');
  geo.dispose();
}
