/**
 * Terrain materials: MeshStandardMaterial (so fog, shadows, tone mapping and the
 * scene lights all work) patched via onBeforeCompile.
 *
 * Imagery already contains the sun shading of the flight day, so we
 *  - flatten the lighting normal toward world-up by `uFlatten` (keeps a hint of
 *    relief shading from our sun without doubling the baked shading),
 *  - lift albedo slightly (`uAlbedo`) and apply a mild saturation boost (`uSat`),
 *    because orthophotos look hazy/dark when used as physically-based albedo.
 *
 * Near chunks additionally blend the camera-following high-resolution detail
 * patch. Far tiles bend down with the earth curvature and sink underneath
 * loaded near chunks (so near and far never z-fight while near chunks may
 * still be loading anywhere).
 */
import * as THREE from 'three';
import { SKY_UNIFORMS } from '../environment/skyState';

export const DETAIL_N = 8; // detail patch is DETAIL_N × DETAIL_N imagery tiles
export const MASK_N = 64; // near-chunk coverage mask, MASK_N² chunks
/** near-chunk LOD blocks: max blocks per chunk side 12 (N = 384 / 32) → 144 strides in 36 vec4 */
const MAX_BLOCK_VEC4 = 36;
const LOD_BLOCK_GLSL = 32; // = nearChunk LOD_BLOCK
/** depth (m) of the curtains far terrain forms at the edge of loaded near chunks */
const FAR_SINK = 80;
/** albedo (linear) of the open sea on far terrain (only what the lighting sees; the final colour is FAR_SEA_SHADE) */
const FAR_SEA = ['0.014', '0.135', '0.215'];
/** body colours of the water drawn near the player (scenery/water.ts uDeep / uShallow) */
const SEA_DEEP = new THREE.Color(0x0f3f4a);
const SEA_SHALLOW = new THREE.Color(0x2f8a88);
/**
 * Far open water is shaded like the near water (scenery/water.ts, without ripples): body colour lit by the sky, sky
 * reflection growing towards the horizon. So the water around the player and the sea beyond it are one surface
 * from every height and at every time of day.
 */
const FAR_SEA_SHADE = /* glsl */ `#include <opaque_fragment>
{
  float seaK = smoothstep(0.35, 0.65, vSea);
  if (seaK > 0.0) {
    vec3 upV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
    float ndv = max(dot(normalize(vViewPosition), upV), 0.0);
    float fres = min(0.02 + 0.98 * pow(1.0 - ndv, 5.0), 0.85);
    vec3 sky = mix(uSkyHorizon, uSkyZenith, pow(ndv, 0.45));
    vec3 amb = uSkyHorizon * 0.55 + uSkyZenith * 0.45;
    vec3 body = mix(uSeaDeep, uSeaShallow, 0.35) * (amb * 1.1 + uSunColor * max(uSunDir.y, 0.0) * 0.16);
    gl_FragColor.rgb = mix(gl_FragColor.rgb, mix(body, sky, fres), seaK);
  }
}`;

export interface TerrainUniforms {
  uFlatten: THREE.IUniform<number>;
  uAlbedo: THREE.IUniform<number>;
  uSat: THREE.IUniform<number>;
  uDetailOn: THREE.IUniform<number>;
  uDetailMap: THREE.IUniform<THREE.Texture | null>;
  uDetailValid: THREE.IUniform<THREE.Texture | null>;
  uDetailOrigin: THREE.IUniform<THREE.Vector2>;
  uDetailMod: THREE.IUniform<THREE.Vector2>;
  uDetailTile: THREE.IUniform<number>;
  uMask: THREE.IUniform<THREE.Texture | null>;
  uMaskOrigin: THREE.IUniform<THREE.Vector2>;
  uChunkSize: THREE.IUniform<number>;
  uCurv: THREE.IUniform<number>;
  uNoise: THREE.IUniform<THREE.Texture | null>;
  uGrain: THREE.IUniform<number>;
}

/** Tileable fractal value noise (R8, 256²) used as close-range ground grain. */
export function makeGrainTexture(anisotropy: number): THREE.DataTexture {
  const S = 256;
  const out = new Float32Array(S * S);
  let seed = 1234567;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let o = 0, amp = 1, cells = 8; o < 5; o++, amp *= 0.55, cells *= 2) {
    const g = new Float32Array(cells * cells);
    for (let i = 0; i < g.length; i++) g[i] = rnd();
    const k = S / cells;
    for (let y = 0; y < S; y++)
      for (let x = 0; x < S; x++) {
        const gx = x / k, gy = y / k;
        const x0 = Math.floor(gx), y0 = Math.floor(gy);
        let fx = gx - x0, fy = gy - y0;
        fx = fx * fx * (3 - 2 * fx);
        fy = fy * fy * (3 - 2 * fy);
        const x1 = (x0 + 1) % cells, y1 = (y0 + 1) % cells;
        const a = g[y0 * cells + x0], b = g[y0 * cells + x1], c = g[y1 * cells + x0], d = g[y1 * cells + x1];
        out[y * S + x] += amp * ((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy);
      }
  }
  let mn = Infinity, mx = -Infinity;
  for (const v of out) (mn = Math.min(mn, v)), (mx = Math.max(mx, v));
  const data = new Uint8Array(S * S);
  for (let i = 0; i < data.length; i++) data[i] = Math.round(((out[i] - mn) / (mx - mn)) * 255);
  const t = new THREE.DataTexture(data, S, S, THREE.RedFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.anisotropy = anisotropy;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

/** Effective earth radius incl. standard atmospheric refraction (k = 0.13). */
const R_EFF = 6371000 / (1 - 0.13);

export function makeTerrainUniforms(): TerrainUniforms {
  return {
    uFlatten: { value: 0.55 },
    uAlbedo: { value: 1.12 },
    uSat: { value: 1.05 },
    uDetailOn: { value: 0 },
    uDetailMap: { value: null },
    uDetailValid: { value: null },
    uDetailOrigin: { value: new THREE.Vector2() },
    uDetailMod: { value: new THREE.Vector2() },
    uDetailTile: { value: 1 },
    uMask: { value: null },
    uMaskOrigin: { value: new THREE.Vector2() },
    uChunkSize: { value: 1 },
    uCurv: { value: 1 / (2 * R_EFF) },
    uNoise: { value: null },
    uGrain: { value: 0.4 },
  };
}

const COMMON_FRAG = /* glsl */ `
uniform float uFlatten;
uniform float uAlbedo;
uniform float uSat;
vec3 terrainGrade(vec3 c) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return max(mix(vec3(l), c, uSat), 0.0) * uAlbedo;
}
`;

const FLATTEN = /* glsl */ `
#include <normal_fragment_begin>
normal = normalize(mix(normal, normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz), uFlatten));
`;

function patchCommon(shader: THREE.WebGLProgramParametersWithUniforms, u: TerrainUniforms) {
  shader.uniforms.uFlatten = u.uFlatten;
  shader.uniforms.uAlbedo = u.uAlbedo;
  shader.uniforms.uSat = u.uSat;
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\n' + COMMON_FRAG)
    .replace('#include <normal_fragment_begin>', FLATTEN);
}

/**
 * Near-chunk material. Per material (= per chunk) uniforms `userData.blocks` (block strides, 4 per vec4),
 * `userData.nb` (blocks per side) and `userData.gridN` (cells per side) drive the per-block LOD sink: the
 * `lodSink` attribute (normalized uint16 ×65.535 m; x = stride 2, y = stride 4) holds how far to lower a
 * vertex so a coarse block never rises above the full-resolution surface (roads / tunnel lids lie just above).
 */
export function makeNearMaterial(u: TerrainUniforms): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, color: 0xffffff });
  const blocks: THREE.IUniform<THREE.Vector4[]> = { value: Array.from({ length: MAX_BLOCK_VEC4 }, () => new THREE.Vector4(1, 1, 1, 1)) };
  const nb: THREE.IUniform<number> = { value: 1 };
  const gridN: THREE.IUniform<number> = { value: 1 };
  m.userData.blocks = blocks;
  m.userData.nb = nb;
  m.userData.gridN = gridN;
  m.onBeforeCompile = (shader) => {
    patchCommon(shader, u);
    shader.uniforms.uBlocks = blocks;
    shader.uniforms.uNB = nb;
    shader.uniforms.uGridN = gridN;
    shader.uniforms.uDetailOn = u.uDetailOn;
    shader.uniforms.uDetailMap = u.uDetailMap;
    shader.uniforms.uDetailValid = u.uDetailValid;
    shader.uniforms.uDetailOrigin = u.uDetailOrigin;
    shader.uniforms.uDetailMod = u.uDetailMod;
    shader.uniforms.uDetailTile = u.uDetailTile;
    shader.uniforms.uNoise = u.uNoise;
    shader.uniforms.uGrain = u.uGrain;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec2 vTerrXZ;
attribute vec2 lodSink;
uniform vec4 uBlocks[${MAX_BLOCK_VEC4}];
uniform float uNB;
uniform float uGridN;
float terrBlockStride(int bi, int bj) {
  int k = bj * int(uNB) + bi;
  vec4 v = uBlocks[k >> 2];
  int c = k & 3;
  return c == 0 ? v.x : (c == 1 ? v.y : (c == 2 ? v.z : v.w));
}
float terrSinkFor(float st) { return st > 3.0 ? lodSink.y : (st > 1.5 ? lodSink.x : 0.0); }`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
{
  // LOD sink of the coarsest block touching this vertex (keeps coarse blocks below the full-res surface)
  ivec2 ij = ivec2(floor(uv * uGridN + 0.5));
  int nbm = int(uNB) - 1;
  int x0 = clamp((ij.x - 1) / ${LOD_BLOCK_GLSL}, 0, nbm), x1 = clamp(ij.x / ${LOD_BLOCK_GLSL}, 0, nbm);
  int y0 = clamp((ij.y - 1) / ${LOD_BLOCK_GLSL}, 0, nbm), y1 = clamp(ij.y / ${LOD_BLOCK_GLSL}, 0, nbm);
  float sk = max(max(terrSinkFor(terrBlockStride(x0, y0)), terrSinkFor(terrBlockStride(x1, y0))),
                 max(terrSinkFor(terrBlockStride(x0, y1)), terrSinkFor(terrBlockStride(x1, y1))));
  transformed.y -= sk * 65.535;
}`,
      )
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvTerrXZ = (modelMatrix * vec4(transformed, 1.0)).xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec2 vTerrXZ;
uniform float uDetailOn;
uniform sampler2D uDetailMap;
uniform sampler2D uDetailValid;
uniform vec2 uDetailOrigin;
uniform vec2 uDetailMod;
uniform float uDetailTile;
uniform sampler2D uNoise;
uniform float uGrain;
`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
  vec4 terrCol = texture2D(map, vMapUv);
  {
    const float DN = ${DETAIL_N.toFixed(1)};
    vec2 dt = (vTerrXZ - uDetailOrigin) / uDetailTile;
    vec4 dcol = texture2D(uDetailMap, (dt + uDetailMod) / DN);
    float w = 0.0;
    if (uDetailOn > 0.5 && dt.x > 0.0 && dt.y > 0.0 && dt.x < DN && dt.y < DN) {
      vec2 slot = mod(floor(dt) + uDetailMod, DN);
      w = texelFetch(uDetailValid, ivec2(slot), 0).r;
      vec2 e = min(dt, DN - dt);
      w *= smoothstep(0.0, 1.0, min(e.x, e.y));
    }
    terrCol = mix(terrCol, dcol, w);
    // close-range grain so magnified imagery next to the car does not look like a smear
    float gfade = 1.0 - smoothstep(20.0, 80.0, length(vViewPosition));
    if (gfade > 0.0) {
      float g = texture2D(uNoise, vTerrXZ * 0.31).r * 0.55 + texture2D(uNoise, vTerrXZ * 1.37).r * 0.45 - 0.5;
      terrCol.rgb *= 1.0 + g * uGrain * gfade;
    }
  }
  terrCol.rgb = terrainGrade(terrCol.rgb);
  diffuseColor *= terrCol;
#endif`,
      );
  };
  m.customProgramCacheKey = () => 'wd-terrain-near-v4';
  return m;
}

/** Far vertex shader: earth curvature + sink under loaded near chunks (shared by the far material and its overdraw probe). */
function patchFarVertex(shader: THREE.WebGLProgramParametersWithUniforms, u: TerrainUniforms, cell: THREE.IUniform<number>): void {
  shader.uniforms.uCell = cell;
  shader.uniforms.uMask = u.uMask;
  shader.uniforms.uMaskOrigin = u.uMaskOrigin;
  shader.uniforms.uChunkSize = u.uChunkSize;
  shader.uniforms.uCurv = u.uCurv;
  shader.vertexShader = shader.vertexShader
    .replace(
      '#include <common>',
      `#include <common>
uniform sampler2D uMask;
uniform vec2 uMaskOrigin;
uniform float uChunkSize;
uniform float uCurv;
uniform float uCell;
float terrMask(vec2 p) {
  ivec2 ip = ivec2(floor(p));
  if (ip.x < 0 || ip.y < 0 || ip.x >= ${MASK_N} || ip.y >= ${MASK_N}) return 0.0;
  return texelFetch(uMask, ip, 0).r;
}
// same rule as Terrain.sunkAt (CPU): all 4 chunks around the point (±0.01 chunk) are loaded
bool terrSunk(vec2 w) {
  vec2 mc = (w - uMaskOrigin) / uChunkSize;
  const float E = 0.01;
  return terrMask(mc + vec2(-E, -E)) * terrMask(mc + vec2(E, -E)) * terrMask(mc + vec2(-E, E)) * terrMask(mc + vec2(E, E)) > 0.5;
}`,
    )
    .replace(
      '#include <project_vertex>',
      `{
  // Under loaded near chunks: triangles with all three vertices sunk are removed from the index on the CPU.
  // Vertices sunk but still used by boundary triangles are moved (almost) onto the boundary and lowered by
  // FAR_SINK, turning those triangles into short vertical curtains that close any slit between near and far.
  vec4 tw = modelMatrix * vec4(transformed, 1.0);
  if (terrSunk(tw.xz)) {
    float c = uCell;
    float px = terrSunk(tw.xz + vec2(c, 0.0)) ? 0.0 : 1.0;
    float mx = terrSunk(tw.xz - vec2(c, 0.0)) ? 0.0 : 1.0;
    float pz = terrSunk(tw.xz + vec2(0.0, c)) ? 0.0 : 1.0;
    float mz = terrSunk(tw.xz - vec2(0.0, c)) ? 0.0 : 1.0;
    float pp = terrSunk(tw.xz + vec2(c, c)) ? 0.0 : 1.0;
    float mm = terrSunk(tw.xz - vec2(c, c)) ? 0.0 : 1.0;
    vec2 dir = vec2(step(0.5, px + pp) - step(0.5, mx + mm), step(0.5, pz + pp) - step(0.5, mz + mm));
    transformed.xz += dir * c * 0.98;
    transformed.y -= ${FAR_SINK.toFixed(1)};
    tw.xz += dir * c * 0.98;
  }
  vec2 d = tw.xz - cameraPosition.xz;
  transformed.y -= dot(d, d) * uCurv;
}
#include <project_vertex>`,
    );
}

/** Diagnostics: flat additive material with the real far vertex shader, to count rasterised far fragments. */
export function makeFarOverdrawMaterial(u: TerrainUniforms, cell: number): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({
    color: new THREE.Color().setRGB(1 / 255, 1 / 255, 1 / 255, THREE.LinearSRGBColorSpace),
    blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false, transparent: true, fog: false, toneMapped: false,
  });
  const cellU = { value: cell };
  m.onBeforeCompile = (shader) => patchFarVertex(shader, u, cellU);
  m.customProgramCacheKey = () => 'wd-terrain-far-od2';
  return m;
}

/** Far tile material; `cell` = the tile's grid cell size in metres (per material uniform, `userData.cell`). */
export function makeFarMaterial(u: TerrainUniforms, cell: number): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, color: 0xffffff });
  const cellU = { value: cell };
  m.userData.cell = cellU;
  m.onBeforeCompile = (shader) => {
    patchCommon(shader, u);
    patchFarVertex(shader, u, cellU);
    // Open water (level elevation data: sea, lakes; see FarTerrain.buildTile) gets the colour of the water drawn near the player instead of the
    // satellite picture of the sea, which is nearly black: otherwise the nearby sea is a bright square.
    shader.uniforms.uSkyHorizon = SKY_UNIFORMS.uSkyHorizon;
    shader.uniforms.uSkyZenith = SKY_UNIFORMS.uSkyZenith;
    shader.uniforms.uSunColor = SKY_UNIFORMS.uSunColor;
    shader.uniforms.uSunDir = SKY_UNIFORMS.uSunDir;
    shader.uniforms.uSeaDeep = { value: SEA_DEEP };
    shader.uniforms.uSeaShallow = { value: SEA_SHALLOW };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aWater;\nvarying float vSea;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vSea = aWater;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying float vSea;\nuniform vec3 uSkyHorizon;\nuniform vec3 uSkyZenith;\nuniform vec3 uSunColor;\nuniform vec3 uSunDir;\nuniform vec3 uSeaDeep;\nuniform vec3 uSeaShallow;',
      )
      .replace('#include <opaque_fragment>', FAR_SEA_SHADE)
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
  vec4 terrCol = texture2D(map, vMapUv);
  terrCol.rgb = terrainGrade(terrCol.rgb);
  diffuseColor *= terrCol;
#endif
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(${FAR_SEA.join(', ')}), smoothstep(0.35, 0.65, vSea));`,
      );
  };
  m.customProgramCacheKey = () => 'wd-terrain-far-v5';
  return m;
}
