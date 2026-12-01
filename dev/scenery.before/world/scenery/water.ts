/**
 * Water: rasterised mask + carved bed (terrain deformation) + surface meshes
 * that follow the DEM (rivers slope) + a cheap animated shader.
 *
 * All rasters are world-aligned (cell edges at multiples of the cell size), so
 * two adjacent chunks compute identical values along their shared border as
 * long as both have the same OSM polygons and DEM there.
 */
import * as THREE from 'three';
import earcut from 'earcut';
import type { Quality, VectorChunk } from '../../../../src/core/types';
import type { ElevationSource } from '../../../../src/data/elevation';
import { SKY_UNIFORMS } from '../environment/skyState';
import { FloatBuf, GridSpec, clipRingHalfPlane, clipRingRect, distanceField, rasterizePolygon, ringArea } from './util';

export interface WaterChunk {
  readonly group: THREE.Group;
  isWater(x: number, z: number): boolean;
  deform(x: number, z: number, rawH: number): number;
  levelAt(x: number, z: number): number;
  dispose(): void;
}

/** margin around the tile proper covered by the rasters (tile buffer is ~26 m) */
const MARGIN = 40;
/** mask / carve raster cell (m) */
const MASK_CELL = 2;
/** water level raster cell (m) */
const LEVEL_CELL = 8;
/** water surface sits this far below the (filtered) DEM */
const SURFACE_OFFSET = 0.08;
/** carve depth: CARVE_MIN at the shore line growing to CARVE_MAX over CARVE_RAMP metres */
const CARVE_MIN = 0.6;
const CARVE_MAX = 2.2;
const CARVE_RAMP = 10;

export interface WaterStats {
  ms: number;
  triangles: number;
  waterCells: number;
  polygons: number;
  timings?: Record<string, number>;
}

export function buildWater(vc: VectorChunk, elevation: ElevationSource, opts: { quality: Quality }): WaterChunk & { stats: WaterStats } {
  const t0 = performance.now();
  const b = vc.bounds;
  const polys: Float32Array[][] = [];
  for (const a of vc.water) {
    if (a.cls === 'swimming_pool') continue;
    for (const p of a.polygons) polys.push(p);
  }

  const group = new THREE.Group();
  group.name = 'water';

  if (polys.length === 0) {
    return {
      group,
      isWater: () => false,
      deform: (_x, _z, h) => h,
      levelAt: () => -Infinity,
      dispose: () => {},
      stats: { ms: performance.now() - t0, triangles: 0, waterCells: 0, polygons: 0 },
    };
  }

  const tm: Record<string, number> = {};
  let tl = performance.now();
  const lap = (k: string) => {
    const n2 = performance.now();
    tm[k] = n2 - tl;
    tl = n2;
  };
  // ── mask + carve ──
  const grid = new GridSpec(b.minX - MARGIN, b.minZ - MARGIN, b.maxX + MARGIN, b.maxZ + MARGIN, MASK_CELL);
  const n = grid.nx * grid.nz;
  const mask = new Uint8Array(n);
  for (const p of polys) rasterizePolygon(grid, mask, p, 1);
  let waterCells = 0;
  for (let k = 0; k < n; k++) waterCells += mask[k];

  lap('raster');
  const dist = distanceField(grid, { mask, value: 0 }, CARVE_RAMP);
  const carve = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    if (mask[k]) carve[k] = CARVE_MIN + (CARVE_MAX - CARVE_MIN) * Math.min(1, (dist[k] - MASK_CELL) / (CARVE_RAMP - MASK_CELL));
  }

  lap('carve');
  // ── level grid (nodes at multiples of LEVEL_CELL) ──
  const lx0 = Math.floor((b.minX - MARGIN) / LEVEL_CELL) * LEVEL_CELL;
  const lz0 = Math.floor((b.minZ - MARGIN) / LEVEL_CELL) * LEVEL_CELL;
  const lnx = Math.ceil((b.maxX + MARGIN - lx0) / LEVEL_CELL) + 1;
  const lnz = Math.ceil((b.maxZ + MARGIN - lz0) / LEVEL_CELL) + 1;
  const ln = lnx * lnz;
  let lv = new Float32Array(ln).fill(Infinity);
  // a node is "wet" if any water mask cell lies within half a level cell of it
  const wet = new Uint8Array(ln);
  for (let j = 0; j < grid.nz; j++) {
    const zc = grid.z0 + (j + 0.5) * MASK_CELL;
    const nj = Math.round((zc - lz0) / LEVEL_CELL);
    if (nj < 0 || nj >= lnz) continue;
    const row = j * grid.nx;
    for (let i = 0; i < grid.nx; i++) {
      if (!mask[row + i]) continue;
      const ni = Math.round((grid.x0 + (i + 0.5) * MASK_CELL - lx0) / LEVEL_CELL);
      if (ni >= 0 && ni < lnx) wet[nj * lnx + ni] = 1;
    }
  }
  for (let k = 0; k < ln; k++) {
    if (!wet[k]) continue;
    const h = elevation.sampleRaw(lx0 + (k % lnx) * LEVEL_CELL, lz0 + Math.floor(k / lnx) * LEVEL_CELL);
    if (h === h) lv[k] = h;
  }
  // erosion (min filter, radius R nodes) over wet nodes: removes the bank rise of rivers
  const R = 2;
  const tmp = new Float32Array(ln);
  for (let j = 0; j < lnz; j++)
    for (let i = 0; i < lnx; i++) {
      const k = j * lnx + i;
      if (lv[k] === Infinity) {
        tmp[k] = Infinity;
        continue;
      }
      let m = Infinity;
      for (let d = -R; d <= R; d++) {
        const ii = i + d;
        if (ii >= 0 && ii < lnx && lv[k + d] < m) m = lv[k + d];
      }
      tmp[k] = m;
    }
  const er = new Float32Array(ln);
  for (let j = 0; j < lnz; j++)
    for (let i = 0; i < lnx; i++) {
      const k = j * lnx + i;
      if (tmp[k] === Infinity) {
        er[k] = Infinity;
        continue;
      }
      let m = Infinity;
      for (let d = -R; d <= R; d++) {
        const jj = j + d;
        if (jj >= 0 && jj < lnz && tmp[k + d * lnx] < m) m = tmp[k + d * lnx];
      }
      er[k] = m;
    }
  lv = er;
  // dilate defined values outward 2 nodes so bilinear lookups near the shore are defined
  for (let it = 0; it < 2; it++) {
    const src = lv.slice();
    for (let j = 0; j < lnz; j++)
      for (let i = 0; i < lnx; i++) {
        const k = j * lnx + i;
        if (src[k] !== Infinity) continue;
        let m = Infinity;
        for (let dj = -1; dj <= 1; dj++)
          for (let di = -1; di <= 1; di++) {
            const ii = i + di;
            const jj = j + dj;
            if (ii < 0 || jj < 0 || ii >= lnx || jj >= lnz) continue;
            const v = src[jj * lnx + ii];
            if (v < m) m = v;
          }
        lv[k] = m;
      }
  }
  // 3×3 smoothing over defined nodes
  {
    const src = lv.slice();
    for (let j = 0; j < lnz; j++)
      for (let i = 0; i < lnx; i++) {
        const k = j * lnx + i;
        if (src[k] === Infinity) continue;
        let s = 0;
        let c = 0;
        for (let dj = -1; dj <= 1; dj++)
          for (let di = -1; di <= 1; di++) {
            const ii = i + di;
            const jj = j + dj;
            if (ii < 0 || jj < 0 || ii >= lnx || jj >= lnz) continue;
            const v = src[jj * lnx + ii];
            if (v !== Infinity) {
              s += v;
              c++;
            }
          }
        lv[k] = s / c - SURFACE_OFFSET;
      }
  }

  lap('levelFilter');
  /** bilinear level; falls back to the raw DEM when no node is defined */
  const levelRaw = (x: number, z: number): number => {
    const fx = (x - lx0) / LEVEL_CELL;
    const fz = (z - lz0) / LEVEL_CELL;
    let i = Math.floor(fx);
    let j = Math.floor(fz);
    if (i < 0) i = 0;
    if (j < 0) j = 0;
    if (i > lnx - 2) i = lnx - 2;
    if (j > lnz - 2) j = lnz - 2;
    const u = Math.min(1, Math.max(0, fx - i));
    const v = Math.min(1, Math.max(0, fz - j));
    const k = j * lnx + i;
    const a = lv[k];
    const bb = lv[k + 1];
    const c = lv[k + lnx];
    const d = lv[k + lnx + 1];
    let w = 0;
    let s = 0;
    const wa = (1 - u) * (1 - v);
    const wb = u * (1 - v);
    const wc = (1 - u) * v;
    const wd = u * v;
    if (a !== Infinity) (s += a * wa), (w += wa);
    if (bb !== Infinity) (s += bb * wb), (w += wb);
    if (c !== Infinity) (s += c * wc), (w += wc);
    if (d !== Infinity) (s += d * wd), (w += wd);
    if (w > 1e-6) return s / w;
    const h = elevation.sampleRaw(x, z);
    return h === h ? h - SURFACE_OFFSET : 0;
  };

  const isWater = (x: number, z: number): boolean => {
    const k = grid.index(x, z);
    return k >= 0 && mask[k] === 1;
  };

  const { x0: gx0, z0: gz0, nx: gnx, nz: gnz } = grid;
  const deform = (x: number, z: number, rawH: number): number => {
    // bilinear over cell centres
    const fx = (x - gx0) / MASK_CELL - 0.5;
    const fz = (z - gz0) / MASK_CELL - 0.5;
    const i = Math.floor(fx);
    const j = Math.floor(fz);
    if (i < 0 || j < 0 || i >= gnx - 1 || j >= gnz - 1) return rawH;
    const u = fx - i;
    const v = fz - j;
    const k = j * gnx + i;
    const c = (carve[k] * (1 - u) + carve[k + 1] * u) * (1 - v) + (carve[k + gnx] * (1 - u) + carve[k + gnx + 1] * u) * v;
    return c > 0 ? rawH - c : rawH;
  };

  const levelAt = (x: number, z: number): number => (isWater(x, z) ? levelRaw(x, z) : -Infinity);

  // ── surface mesh: clip to the tile proper, triangulate, split along a world grid, drape on the level ──
  const S = opts.quality === 'low' ? 32 : opts.quality === 'medium' ? 24 : 16;
  const cx = (b.minX + b.maxX) / 2;
  const cz = (b.minZ + b.maxZ) / 2;
  const pos = new FloatBuf(1 << 15);
  const emit = (poly: number[]) => {
    // convex polygon (x,z pairs) → fan
    const m = poly.length >> 1;
    if (m < 3) return;
    const y0 = levelRaw(poly[0], poly[1]);
    for (let t = 1; t + 1 < m; t++) {
      const ax = poly[t * 2];
      const az = poly[t * 2 + 1];
      const bx = poly[t * 2 + 2];
      const bz = poly[t * 2 + 3];
      // keep CCW-from-above (normal +Y): in x/z math frame that is negative shoelace
      const cr = (ax - poly[0]) * (bz - poly[1]) - (az - poly[1]) * (bx - poly[0]);
      if (Math.abs(cr) < 1e-6) continue;
      const pa = [poly[0], y0, poly[1]];
      const pb = [ax, levelRaw(ax, az), az];
      const pc = [bx, levelRaw(bx, bz), bz];
      const [p1, p2] = cr < 0 ? [pb, pc] : [pc, pb];
      pos.push3(pa[0] - cx, pa[1], pa[2] - cz);
      pos.push3(p1[0] - cx, p1[1], p1[2] - cz);
      pos.push3(p2[0] - cx, p2[1], p2[2] - cz);
    }
  };
  for (const rings of polys) {
    const flat: number[] = [];
    const holes: number[] = [];
    for (let r = 0; r < rings.length; r++) {
      const c = clipRingRect(rings[r], b.minX, b.minZ, b.maxX, b.maxZ);
      if (c.length < 6 || Math.abs(ringArea(c)) < 1) {
        if (r === 0) break;
        continue;
      }
      if (r > 0) holes.push(flat.length >> 1);
      for (let i = 0; i < c.length; i++) flat.push(c[i]);
    }
    if (flat.length < 6) continue;
    const tri = earcut(flat, holes.length ? holes : null, 2);
    for (let t = 0; t < tri.length; t += 3) {
      const tr = [flat[tri[t] * 2], flat[tri[t] * 2 + 1], flat[tri[t + 1] * 2], flat[tri[t + 1] * 2 + 1], flat[tri[t + 2] * 2], flat[tri[t + 2] * 2 + 1]];
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let q = 0; q < 6; q += 2) {
        minX = Math.min(minX, tr[q]);
        maxX = Math.max(maxX, tr[q]);
        minZ = Math.min(minZ, tr[q + 1]);
        maxZ = Math.max(maxZ, tr[q + 1]);
      }
      const i0 = Math.floor(minX / S);
      const i1 = Math.floor(maxX / S);
      const j0 = Math.floor(minZ / S);
      const j1 = Math.floor(maxZ / S);
      if (i0 === i1 && j0 === j1) {
        emit(tr);
        continue;
      }
      for (let j = j0; j <= j1; j++) {
        // clip to the row first, then to each cell of the row
        let row: number[] = clipRingHalfPlane(tr, 0, 1, -j * S);
        row = clipRingHalfPlane(row, 0, -1, (j + 1) * S);
        if (row.length < 6) continue;
        for (let i = i0; i <= i1; i++) {
          let c = clipRingHalfPlane(row, 1, 0, -i * S);
          c = clipRingHalfPlane(c, -1, 0, (i + 1) * S);
          if (c.length >= 6) emit(c);
        }
      }
    }
  }

  lap('mesh');
  let triangles = 0;
  if (pos.length > 0) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos.array(), 3));
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
    const mesh = new THREE.Mesh(geo, getWaterMaterial());
    mesh.position.set(cx, 0, cz);
    mesh.name = 'water-surface';
    mesh.receiveShadow = false;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
    triangles = pos.length / 9;
  }

  return {
    group,
    isWater,
    deform,
    levelAt,
    dispose() {
      for (const c of group.children) (c as THREE.Mesh).geometry?.dispose();
      group.clear();
    },
    stats: { ms: performance.now() - t0, triangles, waterCells, polygons: polys.length, timings: tm },
  };
}

// ───────────────────────────── material ─────────────────────────────

let waterMaterial: THREE.ShaderMaterial | null = null;
let waterNormalTex: THREE.DataTexture | null = null;

/** Tileable procedural ripple normal map (sum of integer-frequency waves). */
function makeRippleNormals(size = 128): THREE.DataTexture {
  const h = new Float32Array(size * size);
  const waves: [number, number, number, number][] = [];
  let seed = 1234567;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
  for (let w = 0; w < 18; w++) {
    const f = 1 + Math.floor(rnd() * (w < 10 ? 4 : 11));
    const a = rnd() * Math.PI * 2;
    const kx = Math.round(Math.cos(a) * f);
    const ky = Math.round(Math.sin(a) * f);
    if (kx === 0 && ky === 0) continue;
    waves.push([kx, ky, rnd() * Math.PI * 2, 1 / Math.sqrt(kx * kx + ky * ky)]);
  }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (const [kx, ky, ph, amp] of waves) s += Math.sin(((kx * x + ky * y) / size) * Math.PI * 2 + ph) * amp;
      h[y * size + x] = s;
    }
  const data = new Uint8Array(size * size * 4);
  const k = 0.9;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const l = h[y * size + ((x + size - 1) % size)];
      const r = h[y * size + ((x + 1) % size)];
      const d = h[((y + size - 1) % size) * size + x];
      const u = h[((y + 1) % size) * size + x];
      let nx = (l - r) * k;
      let ny = (d - u) * k;
      let nz = 1;
      const len = Math.hypot(nx, ny, nz);
      nx /= len;
      ny /= len;
      nz /= len;
      const p = (y * size + x) * 4;
      data[p] = (nx * 0.5 + 0.5) * 255;
      data[p + 1] = (ny * 0.5 + 0.5) * 255;
      data[p + 2] = (nz * 0.5 + 0.5) * 255;
      data[p + 3] = 255;
    }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const WATER_VS = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
varying vec3 vWorld;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}
`;

const WATER_FS = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
uniform sampler2D uNormalMap;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyZenith;
uniform vec3 uSkyHorizon;
uniform float uTime;
uniform float uNight;
uniform vec3 uDeep;
uniform vec3 uShallow;
varying vec3 vWorld;

vec3 rippleN(vec2 uv) {
  vec3 n = texture2D(uNormalMap, uv).xyz * 2.0 - 1.0;
  return vec3(n.x, n.z, n.y);
}

void main() {
  #include <logdepthbuf_fragment>
  vec3 toCam = cameraPosition - vWorld;
  float dist = length(toCam);
  vec3 V = toCam / dist;
  vec2 p = vWorld.xz;
  float t = uTime;
  vec3 n1 = rippleN(p * 0.021 + t * vec2(0.0061, 0.0037));
  vec3 n2 = rippleN(p * 0.057 - t * vec2(0.0094, -0.0128));
  vec3 n3 = rippleN(p * 0.173 + t * vec2(-0.021, 0.017));
  // fade the high frequencies with distance (anti-shimmer)
  float fade = clamp(1.0 - dist / 900.0, 0.0, 1.0);
  float f3 = clamp(1.0 - dist / 160.0, 0.0, 1.0);
  // flatten the ripples at grazing angles and far away (avoids white streaks / shimmer)
  float strength = 0.32 * mix(0.35, 1.0, clamp(V.y * 3.0, 0.0, 1.0)) * mix(0.4, 1.0, fade);
  vec3 n = vec3(0.0, 1.0, 0.0) + (vec3(n1.x, 0.0, n1.z) * 0.6 + vec3(n2.x, 0.0, n2.z) * 0.4 * fade + vec3(n3.x, 0.0, n3.z) * 0.3 * f3) * strength;
  n = normalize(n);

  float ndv = max(dot(n, V), 0.0);
  float fres = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
  fres = min(fres, 0.85);
  vec3 R = reflect(-V, n);
  R.y = abs(R.y);
  vec3 sky = mix(uSkyHorizon, uSkyZenith, pow(clamp(R.y, 0.0, 1.0), 0.45));
  // glow around the sun in the reflection
  float sd = max(dot(R, uSunDir), 0.0);
  sky += uSunColor * (pow(sd, 12.0) * 0.08);

  // body colour lit by sky ambient + sun
  float sunUp = clamp(uSunDir.y * 3.0 + 0.2, 0.0, 1.0);
  vec3 amb = uSkyHorizon * 0.55 + uSkyZenith * 0.45;
  vec3 body = mix(uDeep, uShallow, 0.35 + 0.2 * n1.x) * (amb * 1.1 + uSunColor * max(uSunDir.y, 0.0) * 0.16);

  vec3 col = mix(body, sky, fres);
  // sun glitter
  float spec = pow(sd, 260.0) * 6.0 + pow(sd, 48.0) * 0.25;
  col += uSunColor * spec * sunUp;

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

/** One material shared by all water chunks (uniforms shared with the Environment). */
export function getWaterMaterial(): THREE.ShaderMaterial {
  if (waterMaterial) return waterMaterial;
  waterNormalTex = makeRippleNormals();
  const fog = THREE.UniformsUtils.clone(THREE.UniformsLib.fog);
  waterMaterial = new THREE.ShaderMaterial({
    name: 'water',
    uniforms: {
      ...fog,
      uNormalMap: { value: waterNormalTex },
      uSunDir: SKY_UNIFORMS.uSunDir,
      uSunColor: SKY_UNIFORMS.uSunColor,
      uSkyZenith: SKY_UNIFORMS.uSkyZenith,
      uSkyHorizon: SKY_UNIFORMS.uSkyHorizon,
      uTime: SKY_UNIFORMS.uTime,
      uNight: SKY_UNIFORMS.uNight,
      uDeep: { value: new THREE.Color(0x0f3f4a) },
      uShallow: { value: new THREE.Color(0x2f8a88) },
    },
    vertexShader: WATER_VS,
    fragmentShader: WATER_FS,
    fog: true,
  });
  return waterMaterial;
}

/** Free the shared water material + texture (call once at shutdown). */
export function disposeWaterShared(): void {
  waterMaterial?.dispose();
  waterNormalTex?.dispose();
  waterMaterial = null;
  waterNormalTex = null;
}
