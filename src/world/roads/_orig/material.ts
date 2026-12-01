/**
 * Road materials: one MeshStandardMaterial program shared by all road layers
 * (layers differ only in polygonOffset). Lane markings are computed
 * analytically in the fragment shader from per-vertex (lateral, along)
 * coordinates with fwidth() anti-aliasing, so they stay crisp at any
 * distance / angle without textures. Asphalt variation comes from a small
 * procedural tileable noise texture sampled in world space.
 */
import * as THREE from 'three';

/** 0: junction fills + skirts (no offset), 1: paths/tracks/rail, then per priority 2..5: [junction pieces, ribbons] */
export const N_LAYERS = 10;

let grainTex: THREE.Texture | null = null;
let layerMats: THREE.MeshStandardMaterial[] | null = null;
let structMat: THREE.MeshStandardMaterial | null = null;

/** Tileable value noise in [0,1], `cells` lattice cells across `size` pixels. */
function valueNoise(size: number, cells: number, seed: number): Float32Array {
  const lat = new Float32Array(cells * cells);
  let s = seed >>> 0;
  for (let i = 0; i < lat.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    lat[i] = s / 4294967296;
  }
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const fx = (x / size) * cells, fy = (y / size) * cells;
      const i0 = Math.floor(fx), j0 = Math.floor(fy);
      let u = fx - i0, v = fy - j0;
      u = u * u * (3 - 2 * u);
      v = v * v * (3 - 2 * v);
      const i1 = (i0 + 1) % cells, j1 = (j0 + 1) % cells;
      const a = lat[j0 * cells + i0], b = lat[j0 * cells + i1], c = lat[j1 * cells + i0], d = lat[j1 * cells + i1];
      out[y * size + x] = (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
    }
  return out;
}

function makeGrain(): THREE.Texture {
  const S = 256;
  const r1 = valueNoise(S, 128, 11), r2 = valueNoise(S, 64, 12);
  const g1 = valueNoise(S, 16, 21), g2 = valueNoise(S, 32, 22);
  const b1 = valueNoise(S, 4, 31), b2 = valueNoise(S, 8, 32);
  const data = new Uint8Array(S * S * 4);
  let s = 12345;
  for (let i = 0; i < S * S; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const speck = (s >>> 8) / 16777216;
    const r = 0.45 * r1[i] + 0.25 * r2[i] + 0.3 * speck;
    const g = 0.6 * g1[i] + 0.4 * g2[i];
    const b = 0.65 * b1[i] + 0.35 * b2[i];
    data[i * 4] = Math.round(r * 255);
    data[i * 4 + 1] = Math.round(g * 255);
    data[i * 4 + 2] = Math.round(b * 255);
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const VERT_HEAD = /* glsl */ `
attribute vec4 aMark;
attribute vec2 aTrim;
varying vec4 vMark;
varying vec2 vTrim;
varying vec2 vRoadXZ;
`;

const FRAG_HEAD = /* glsl */ `
uniform sampler2D uRoadGrain;
uniform float uRoadDepthBias;
varying vec4 vMark;
varying vec2 vTrim;
varying vec2 vRoadXZ;
float rdLine(float x, float c, float w, float aa) {
  return clamp((w * 0.5 - abs(x - c)) / aa + 0.5, 0.0, 1.0) * min(1.0, w / aa);
}
float rdDash(float a, float period, float on, float aa) {
  float f = mod(a, period);
  float c = clamp((on * 0.5 - abs(f - on * 0.5)) / aa + 0.5, 0.0, 1.0);
  return mix(c, on / period, clamp(aa / period * 2.0 - 0.5, 0.0, 1.0));
}
`;

const FRAG_BODY = /* glsl */ `
  float rdPaint = 0.0;
  float rdWet = 0.0;
  {
    vec2 wp = vRoadXZ;
    float g1 = texture2D(uRoadGrain, wp * 0.23).r;
    float g2 = texture2D(uRoadGrain, wp * 0.041 + 0.31).g;
    float g3 = texture2D(uRoadGrain, wp * 0.0067 + 0.73).b;
    float g4 = texture2D(uRoadGrain, wp * 0.9 + 0.17).r;
    float grain = (g1 - 0.5) * 0.45 + (g4 - 0.5) * 0.35 + (g2 - 0.5) * 0.30 + (g3 - 0.5) * 0.35;
    // occasional darker repair patches / tar seams
    float patchy = smoothstep(0.66, 0.72, g2) * 0.10 + smoothstep(0.72, 0.76, g3) * 0.08;
    diffuseColor.rgb *= (1.0 + grain) * (1.0 - patchy);
    diffuseColor.rgb *= vec3(1.0 + (g3 - 0.5) * 0.05, 1.0, 1.0 - (g3 - 0.5) * 0.05);
    float c = floor(vMark.w + 0.5);
    if (c > 0.5) {
      float lat = vMark.x;
      float along = vMark.y;
      float hw = vMark.z;
      float aw = max(fwidth(lat), 1e-4);
      float aa = max(fwidth(along), 1e-4);
      float centre = mod(c, 4.0);
      float edges = mod(floor(c / 4.0), 2.0);
      float lanes = mod(floor(c / 8.0), 4.0);
      float sleepers = mod(floor(c / 32.0), 2.0);
      float road = floor(c / 64.0);
      float inTrim = step(vTrim.x, along) * step(along, vTrim.y);
      if (road > 0.5) {
        // tyre tracks: slightly darker, smoother bands in each lane
        float lane = lanes > 1.5 ? (2.0 * hw) / lanes : (centre > 0.5 ? hw : 2.0 * hw);
        float q = mod(lat + hw, lane) - lane * 0.5;
        float tr = smoothstep(0.75, 0.35, abs(abs(q) - 0.85));
        rdWet = tr * (0.6 + 0.4 * g2);
        diffuseColor.rgb *= 1.0 - 0.10 * rdWet;
      }
      if (centre > 0.5) {
        float lc = rdLine(lat, 0.0, 0.13, aw);
        if (centre < 1.5) lc *= rdDash(along, 9.0, 3.0, aa);
        rdPaint = max(rdPaint, lc);
      }
      if (edges > 0.5) rdPaint = max(rdPaint, rdLine(abs(lat), hw - 0.32, 0.15, aw));
      if (lanes > 1.5) {
        float lw = (2.0 * hw) / lanes;
        for (int i = 1; i < 4; i++) {
          if (float(i) >= lanes) break;
          rdPaint = max(rdPaint, rdLine(lat, -hw + lw * float(i), 0.15, aw) * rdDash(along, 12.0, 6.0, aa));
        }
      }
      rdPaint *= inTrim * (0.82 + 0.18 * g1);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.78, 0.78, 0.76), rdPaint);
      if (sleepers > 0.5) {
        float sl = rdDash(along, 0.6, 0.26, aa) * (1.0 - smoothstep(1.2, 1.32, abs(lat)));
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.20, 0.15, 0.11), sl * 0.9);
      }
    }
  }
`;

function makeLayerMat(layer: number): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.93,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -0.4 * layer - 0.2,
    polygonOffsetUnits: -1.5 * layer - 1,
  });
  m.name = `road-layer-${layer}`;
  const grain = grainTex!;
  // The game renders with a logarithmic depth buffer (gl_FragDepth is written), which makes
  // polygonOffset ineffective: layer ordering is done with a small relative depth bias instead
  // (pulls the fragment towards the camera by a fraction of its distance).
  const bias = 4e-5 + layer * 2.5e-5;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uRoadGrain = { value: grain };
    sh.uniforms.uRoadDepthBias = { value: bias };
    sh.vertexShader = VERT_HEAD + sh.vertexShader.replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\n vMark = aMark; vTrim = aTrim; vRoadXZ = (modelMatrix * vec4(transformed, 1.0)).xz;',
    );
    sh.fragmentShader = FRAG_HEAD + sh.fragmentShader
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_BODY)
      .replace(
        '#include <logdepthbuf_fragment>',
        '#include <logdepthbuf_fragment>\n#if defined( USE_LOGARITHMIC_DEPTH_BUFFER )\n if (vIsPerspective != 0.0) gl_FragDepth += log2(1.0 - uRoadDepthBias) * logDepthBufFC * 0.5;\n#endif',
      )
      .replace(
        '#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\n roughnessFactor = mix(roughnessFactor, 0.62, max(rdPaint, rdWet * 0.35));',
      );
  };
  m.customProgramCacheKey = () => 'world-drive-road-v1';
  return m;
}

/** Shared materials for road surface layers 0..N_LAYERS-1 (0 = junction fills, lowest). */
export function roadLayerMaterials(): THREE.MeshStandardMaterial[] {
  if (!layerMats) {
    grainTex = makeGrain();
    layerMats = [];
    for (let l = 0; l < N_LAYERS; l++) layerMats.push(makeLayerMat(l));
  }
  return layerMats;
}

/** Shared material for bridge decks, parapets, rails, pillars (vertex coloured). */
export function structureMaterial(): THREE.MeshStandardMaterial {
  if (!structMat) {
    structMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0 });
    structMat.name = 'road-structure';
  }
  return structMat;
}

/** Free the shared materials/textures (only when the whole world is torn down). */
export function disposeRoadMaterials(): void {
  tunnelMat?.dispose();
  tunnelLightMat?.dispose();
  tunnelMat = null;
  tunnelLightMat = null;
  layerMats?.forEach((m) => m.dispose());
  structMat?.dispose();
  grainTex?.dispose();
  layerMats = null;
  structMat = null;
  grainTex = null;
}

let tunnelMat: THREE.MeshStandardMaterial | null = null;
let tunnelLightMat: THREE.MeshBasicMaterial | null = null;

/** Concrete of tunnel tubes / portals (casts shadows so the inside is dark; receives none). */
export function tunnelMaterial(): THREE.MeshStandardMaterial {
  if (!tunnelMat) {
    tunnelMat = new THREE.MeshStandardMaterial({ color: 0x8e8b84, roughness: 0.9, metalness: 0 });
    tunnelMat.name = 'road-tunnel';
  }
  return tunnelMat;
}

/** Emissive ceiling lights. */
export function tunnelLightMaterial(): THREE.MeshBasicMaterial {
  if (!tunnelLightMat) {
    tunnelLightMat = new THREE.MeshBasicMaterial({ color: 0xffe9c4 });
    tunnelLightMat.name = 'road-tunnel-light';
  }
  return tunnelLightMat;
}
