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

export const DETAIL_N = 8; // detail patch is DETAIL_N × DETAIL_N imagery tiles
export const MASK_N = 64; // near-chunk coverage mask, MASK_N² chunks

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
}

/** Effective earth radius incl. standard atmospheric refraction (k = 0.13). */
const R_EFF = 6371000 / (1 - 0.13);

export function makeTerrainUniforms(): TerrainUniforms {
  return {
    uFlatten: { value: 0.55 },
    uAlbedo: { value: 1.12 },
    uSat: { value: 1.12 },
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

export function makeNearMaterial(u: TerrainUniforms): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, color: 0xffffff });
  m.onBeforeCompile = (shader) => {
    patchCommon(shader, u);
    shader.uniforms.uDetailOn = u.uDetailOn;
    shader.uniforms.uDetailMap = u.uDetailMap;
    shader.uniforms.uDetailValid = u.uDetailValid;
    shader.uniforms.uDetailOrigin = u.uDetailOrigin;
    shader.uniforms.uDetailMod = u.uDetailMod;
    shader.uniforms.uDetailTile = u.uDetailTile;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vTerrXZ;')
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
  }
  terrCol.rgb = terrainGrade(terrCol.rgb);
  diffuseColor *= terrCol;
#endif`,
      );
  };
  m.customProgramCacheKey = () => 'wd-terrain-near-v1';
  return m;
}

export function makeFarMaterial(u: TerrainUniforms): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, color: 0xffffff });
  m.onBeforeCompile = (shader) => {
    patchCommon(shader, u);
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
float terrMask(vec2 p) {
  ivec2 ip = ivec2(floor(p));
  if (ip.x < 0 || ip.y < 0 || ip.x >= ${MASK_N} || ip.y >= ${MASK_N}) return 0.0;
  return texelFetch(uMask, ip, 0).r;
}`,
      )
      .replace(
        '#include <project_vertex>',
        `{
  vec4 tw = modelMatrix * vec4(transformed, 1.0);
  vec2 mc = (tw.xz - uMaskOrigin) / uChunkSize;
  const float E = 0.01;
  float inside = terrMask(mc + vec2(-E, -E)) * terrMask(mc + vec2(E, -E)) * terrMask(mc + vec2(-E, E)) * terrMask(mc + vec2(E, E));
  vec2 d = tw.xz - cameraPosition.xz;
  transformed.y -= dot(d, d) * uCurv + inside * 400.0;
}
#include <project_vertex>`,
      );
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      `#ifdef USE_MAP
  vec4 terrCol = texture2D(map, vMapUv);
  terrCol.rgb = terrainGrade(terrCol.rgb);
  diffuseColor *= terrCol;
#endif`,
    );
  };
  m.customProgramCacheKey = () => 'wd-terrain-far-v1';
  return m;
}
