/**
 * Airport materials. One MeshStandardMaterial program for all pavement (aprons, taxiways,
 * runways); runway markings (threshold bars, designators, touchdown zone, aiming point,
 * centreline, edge lines) are computed analytically in the fragment shader from per-vertex
 * runway coordinates with fwidth() anti-aliasing. Coplanar overlaps (taxiway over apron,
 * runway over taxiway, longer runway over shorter) are ordered by a per-vertex depth bias:
 * the renderer uses a logarithmic depth buffer, where polygonOffset has no effect.
 * Taxiway centrelines are a separate, alpha-blended strip mesh.
 */
import * as THREE from 'three';

let grainTex: THREE.Texture | null = null;
let paveMat: THREE.MeshStandardMaterial | null = null;
let lineMat: THREE.MeshStandardMaterial | null = null;
let lightMat: THREE.PointsMaterial | null = null;
let lightTex: THREE.Texture | null = null;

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
  const r1 = valueNoise(S, 128, 7), r2 = valueNoise(S, 64, 8);
  const g1 = valueNoise(S, 16, 17), g2 = valueNoise(S, 32, 18);
  const b1 = valueNoise(S, 4, 27), b2 = valueNoise(S, 8, 28);
  const data = new Uint8Array(S * S * 4);
  let s = 4242;
  for (let i = 0; i < S * S; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const speck = (s >>> 8) / 16777216;
    data[i * 4] = Math.round((0.45 * r1[i] + 0.25 * r2[i] + 0.3 * speck) * 255);
    data[i * 4 + 1] = Math.round((0.6 * g1[i] + 0.4 * g2[i]) * 255);
    data[i * 4 + 2] = Math.round((0.65 * b1[i] + 0.35 * b2[i]) * 255);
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

/**
 * Relative depth bias (fraction of the view distance; log depth buffer → polygonOffset is useless).
 * Pavement layers: taxiway 2.5e-4 < apron 3.1e-4 < runways 3.7e-4 (taxiways / aprons / shorter
 * runways are also cut out of runway rectangles at build, so those never overlap); taxiway lines
 * 4.5e-4. Smaller values let the terrain (3 cm below) speckle through at a few hundred metres in
 * the software-rendered harness.
 */
const DEPTH_BIAS = (expr: string) => /* glsl */ `
#include <logdepthbuf_fragment>
#if defined( USE_LOGARITHMIC_DEPTH_BUFFER )
  if (vIsPerspective != 0.0) gl_FragDepth += log2(1.0 - (${expr})) * logDepthBufFC * 0.5;
#endif
`;

const PAVE_VERT_HEAD = /* glsl */ `
attribute vec4 aPave;
attribute vec4 aRw;
varying vec4 vPave;
varying vec4 vRw;
varying vec2 vApXZ;
`;

const PAVE_FRAG_HEAD = /* glsl */ `
uniform sampler2D uApGrain;
varying vec4 vPave;
varying vec4 vRw;
varying vec2 vApXZ;
float apBox(float x, float a, float b, float aa) {
  return clamp(min(x - a, b - x) / aa + 0.5, 0.0, 1.0) * clamp((b - a) / aa, 0.0, 1.0);
}
float apRect(vec2 p, vec4 r, vec2 aa) { return apBox(p.x, r.x, r.z, aa.x) * apBox(p.y, r.y, r.w, aa.y); }
// seven segments (a b c d e f g) + diagonal (R) + centre bar (1)
const int AP_GM[13] = int[13](63, 256, 91, 79, 102, 109, 125, 7, 127, 111, 56, 57, 243);
float apGlyph(float codeF, vec2 p, float W, float H, float t, vec2 aa) {
  int code = int(codeF + 0.5);
  if (code > 12 || p.x < -1.0 || p.y < -1.0 || p.x > W + 1.0 || p.y > H + 1.0) return 0.0;
  int m = AP_GM[code];
  float h2 = H * 0.5;
  float c = 0.0;
  if ((m & 1) != 0) c = max(c, apRect(p, vec4(0.0, H - t, W, H), aa));
  if ((m & 2) != 0) c = max(c, apRect(p, vec4(W - t, h2 - t * 0.5, W, H), aa));
  if ((m & 4) != 0) c = max(c, apRect(p, vec4(W - t, 0.0, W, h2 + t * 0.5), aa));
  if ((m & 8) != 0) c = max(c, apRect(p, vec4(0.0, 0.0, W, t), aa));
  if ((m & 16) != 0) c = max(c, apRect(p, vec4(0.0, 0.0, t, h2 + t * 0.5), aa));
  if ((m & 32) != 0) c = max(c, apRect(p, vec4(0.0, h2 - t * 0.5, t, H), aa));
  if ((m & 64) != 0) c = max(c, apRect(p, vec4(0.0, h2 - t * 0.5, W, h2 + t * 0.5), aa));
  if ((m & 128) != 0) {
    vec2 a = vec2(W * 0.4, h2), b = vec2(W - t * 0.5, t * 0.3);
    vec2 pa = p - a, ba = b - a;
    float k = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    float d = length(pa - ba * k);
    c = max(c, clamp((t * 0.55 - d) / max(aa.x, aa.y) + 0.5, 0.0, 1.0));
  }
  if ((m & 256) != 0) c = max(c, apRect(p, vec4(W * 0.5 - t * 0.5, 0.0, W * 0.5 + t * 0.5, H), aa));
  return c;
}
`;

const PAVE_FRAG_BODY = /* glsl */ `
  float apPaint = 0.0;
  {
    vec2 wp = vApXZ;
    float g1 = texture2D(uApGrain, wp * 0.21).r;
    float g2 = texture2D(uApGrain, wp * 0.037 + 0.31).g;
    float g3 = texture2D(uApGrain, wp * 0.0061 + 0.73).b;
    float g4 = texture2D(uApGrain, wp * 0.83 + 0.17).r;
    float grain = (g1 - 0.5) * 0.35 + (g4 - 0.5) * 0.3 + (g2 - 0.5) * 0.25 + (g3 - 0.5) * 0.3;
    float kind = floor(vPave.x + 0.5);
    float b = vPave.y, s = vPave.z, hw = vPave.w, L = vRw.x;
    float ab = max(fwidth(b), 1e-3), as_ = max(fwidth(s), 1e-3);
    vec2 wa = max(fwidth(wp), vec2(1e-3));
    vec3 base;
    if (kind < 0.5) {
      // apron: concrete slabs (5 m joints)
      base = vec3(0.30, 0.30, 0.285);
      vec2 j = abs(fract(wp / 5.0 + 0.5) - 0.5) * 5.0;
      float joint = max(apBox(j.x, -0.06, 0.06, wa.x), apBox(j.y, -0.06, 0.06, wa.y));
      float near_ = 1.0 - smoothstep(0.25, 0.9, max(wa.x, wa.y));
      base *= 1.0 - 0.28 * joint * near_;
      vec2 slab = floor(wp / 5.0);
      base *= 1.0 + (fract(sin(dot(slab, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) * 0.10 * near_;
    } else if (kind < 1.5) {
      base = vec3(0.105, 0.105, 0.10);
    } else if (kind < 2.5) {
      base = vec3(0.09, 0.09, 0.088);
    } else {
      float ahw = abs(b);
      bool endA = s < L * 0.5;
      float sp = endA ? s : L - s;
      float bp = endA ? b : -b;
      float sc = clamp(hw / 22.5, 0.45, 1.0);
      float gs = clamp(hw / 15.0, 0.6, 1.0);
      base = vec3(0.085, 0.085, 0.083);
      // rubber deposits in the touchdown zones
      float rub = smoothstep(60.0, 180.0, sp) * (1.0 - smoothstep(500.0, 900.0, sp)) * (1.0 - smoothstep(hw * 0.25, hw * 0.6, ahw));
      base *= 1.0 - 0.45 * rub * (0.6 + 0.8 * g2);
      if (ahw > hw) {
        base = vec3(0.17, 0.17, 0.16);
      } else {
        float paint = 0.0;
        if (hw >= 9.0) paint = max(paint, apBox(ahw, hw - 0.9 * sc, hw - 0.05, ab));
        // threshold bars ("piano keys")
        float nps = hw >= 29.0 ? 8.0 : hw >= 22.0 ? 6.0 : hw >= 14.0 ? 4.0 : hw >= 11.0 ? 3.0 : 2.0;
        float ofs = 1.8 * sc;
        float pitch = (hw - 2.0 * ofs) / nps;
        float x = ahw - ofs;
        if (x > 0.0 && x < hw - 2.0 * ofs) {
          float f = mod(x, pitch);
          paint = max(paint, apBox(f, 0.0, pitch * 0.55, ab) * apBox(sp, 6.0, 36.0, as_));
        }
        // designators
        float code = endA ? vRw.y : vRw.z;
        float c0 = mod(code, 16.0), c1 = mod(floor(code / 16.0), 16.0), c2 = floor(code / 256.0);
        float W = 4.2 * gs, H = 9.0 * gs, t = 1.0 * gs, gap = 1.8 * gs;
        float y0 = 36.0 + 12.0 * gs;
        vec2 aa = vec2(ab, as_);
        float zoneEnd = y0;
        if (c2 < 12.5) {
          paint = max(paint, apGlyph(c2, vec2(bp + W * 0.5, sp - y0), W, H, t, aa));
          y0 += H + 6.0 * gs;
        }
        if (c0 < 9.5) {
          paint = max(paint, apGlyph(c0, vec2(bp + gap * 0.5 + W, sp - y0), W, H, t, aa));
          paint = max(paint, apGlyph(c1, vec2(bp - gap * 0.5, sp - y0), W, H, t, aa));
          zoneEnd = y0 + H;
        }
        // aiming point + touchdown zone
        float inner = max(0.4 * hw, 3.0);
        float aim0 = L >= 2400.0 ? 400.0 : L >= 1500.0 ? 300.0 : 250.0;
        float aimL = L >= 2400.0 ? 45.0 : 30.0;
        if (L >= 800.0) paint = max(paint, apBox(ahw, inner, inner + 7.0 * sc, ab) * apBox(sp, aim0, aim0 + aimL, as_));
        if (L >= 1200.0 && sp < L * 0.5 - 30.0) {
          for (int i = 0; i < 6; i++) {
            float s0 = 150.0 * float(i + 1);
            if (s0 + 22.5 > L * 0.5 - 30.0) break;
            if (s0 < aim0 + aimL && s0 + 22.5 > aim0) continue;
            float n = i < 2 ? 3.0 : i < 4 ? 2.0 : 1.0;
            float y = apBox(sp, s0, s0 + 22.5, as_);
            if (y <= 0.0) continue;
            float q = ahw - inner;
            float pitchT = 3.3 * sc;
            if (q > -1.0 && q < n * pitchT) paint = max(paint, y * apBox(mod(q, pitchT), 0.0, 1.8 * sc, ab) * step(q, n * pitchT - 1.0 * sc));
          }
        }
        // centreline
        if (sp > zoneEnd + 12.0) {
          float f = mod(s - 6.0, 50.0);
          paint = max(paint, apBox(ahw, -0.45 * sc - 0.05, 0.45 * sc + 0.05, ab) * apBox(f, 0.0, 30.0, as_));
        }
        apPaint = paint * (0.8 + 0.2 * g1);
      }
    }
    diffuseColor.rgb = base * (1.0 + grain);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.80, 0.80, 0.78), apPaint);
  }
`;

function grain(): THREE.Texture {
  if (!grainTex) grainTex = makeGrain();
  return grainTex;
}

export function pavementMaterial(): THREE.MeshStandardMaterial {
  if (paveMat) return paveMat;
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
  m.name = 'airport-pavement';
  const tex = grain();
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uApGrain = { value: tex };
    sh.vertexShader = PAVE_VERT_HEAD + sh.vertexShader.replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\n vPave = aPave; vRw = aRw; vApXZ = (modelMatrix * vec4(transformed, 1.0)).xz;',
    );
    sh.fragmentShader = PAVE_FRAG_HEAD + sh.fragmentShader
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + PAVE_FRAG_BODY)
      .replace('#include <logdepthbuf_fragment>', DEPTH_BIAS('2.5e-4 + 6.0e-5 * (vPave.x < 0.5 ? 1.0 : vPave.x < 1.5 ? 0.0 : 2.0)'))
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n roughnessFactor = mix(roughnessFactor, 0.6, apPaint);');
  };
  m.customProgramCacheKey = () => 'world-drive-airport-pave-v1';
  paveMat = m;
  return m;
}

export function taxiLineMaterial(): THREE.MeshStandardMaterial {
  if (lineMat) return lineMat;
  const m = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0.85, 0.6, 0.06),
    roughness: 0.6,
    metalness: 0,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
  });
  m.name = 'airport-taxiline';
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = 'attribute float aLine;\nvarying float vLine;\n' + sh.vertexShader.replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\n vLine = aLine;',
    );
    sh.fragmentShader = 'varying float vLine;\n' + sh.fragmentShader
      .replace(
        '#include <color_fragment>',
        '#include <color_fragment>\n { float aw = max(fwidth(vLine), 1e-3); float hwl = 0.18; diffuseColor.a *= clamp((hwl - abs(vLine)) / aw + 0.5, 0.0, 1.0) * clamp(2.0 * hwl / aw, 0.0, 1.0); }',
      )
      .replace('#include <logdepthbuf_fragment>', DEPTH_BIAS('4.5e-4'));
  };
  m.customProgramCacheKey = () => 'world-drive-airport-line-v1';
  lineMat = m;
  return m;
}

/** Runway / threshold lights: additive point sprites, world-sized (1.6 m) but never smaller than 2.5 px. */
export function lightMaterial(): THREE.PointsMaterial {
  if (lightMat) return lightMat;
  const S = 32;
  const data = new Uint8Array(S * S * 4);
  for (let j = 0; j < S; j++)
    for (let i = 0; i < S; i++) {
      const r = Math.hypot(i + 0.5 - S / 2, j + 0.5 - S / 2) / (S / 2);
      const a = Math.max(0, 1 - r) ** 1.6;
      const k = (j * S + i) * 4;
      data[k] = data[k + 1] = data[k + 2] = 255;
      data[k + 3] = Math.round(a * 255);
    }
  lightTex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  lightTex.needsUpdate = true;
  lightTex.magFilter = THREE.LinearFilter;
  lightTex.minFilter = THREE.LinearFilter;
  const m = new THREE.PointsMaterial({
    size: 1.6,
    sizeAttenuation: true,
    vertexColors: true,
    map: lightTex,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
  m.name = 'airport-lights';
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace('#include <logdepthbuf_vertex>', 'gl_PointSize = clamp(gl_PointSize, 2.5, 28.0);\n#include <logdepthbuf_vertex>');
  };
  m.customProgramCacheKey = () => 'world-drive-airport-lights-v1';
  lightMat = m;
  return m;
}

export function disposeAirportMaterials(): void {
  paveMat?.dispose();
  lineMat?.dispose();
  lightMat?.dispose();
  grainTex?.dispose();
  lightTex?.dispose();
  lightTex = null;
  paveMat = lineMat = lightMat = null;
  grainTex = null;
}
