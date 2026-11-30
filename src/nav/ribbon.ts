/**
 * In-world guidance: a semi-transparent blue band with animated chevrons that
 * follows the route on the road ahead (one draw call), plus a tall translucent
 * beacon at the destination (one draw call).
 *
 * The band is sampled at absolute multiples of STEP metres along the route so
 * that it does not swim as the car advances; it is rebuilt when the car moved
 * one step (or periodically, to pick up freshly streamed ground) and smoothed
 * across polyline corners with a small moving average.
 */
import * as THREE from 'three';
import { makeGroundHit, type GroundSampler } from '../core/types';
import type { Route, RouteTracker } from './route';

const STEP = 2;
const MAX_SAMPLES = 220;
const HALF_W = 1.1;
const LIFT = 0.16;
const BEHIND = 4;
const SMOOTH = 2; // ± taps of the moving average
const PAD = SMOOTH + 1;

const RIBBON_VS = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
attribute vec2 aUv;
attribute float aAlpha;
varying vec2 vUv;
varying float vAlpha;
varying float vDist;
void main() {
  vUv = aUv;
  vAlpha = aAlpha;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
  #include <logdepthbuf_vertex>
}
`;

const RIBBON_FS = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_fragment>
uniform float uTime;
uniform vec3 uColor;
uniform vec3 uChevron;
uniform float uOpacity;
varying vec2 vUv;
varying float vAlpha;
varying float vDist;
void main() {
  #include <logdepthbuf_fragment>
  float ax = abs(vUv.x * 2.0 - 1.0);
  float edge = smoothstep(0.74, 0.86, ax) * (1.0 - smoothstep(0.95, 1.0, ax));
  // forward-pointing chevrons every 5 m, moving forward
  float c = fract(vUv.y / 5.0 + ax * 0.32 - uTime * 1.3);
  float chev = smoothstep(0.0, 0.05, c) * (1.0 - smoothstep(0.17, 0.24, c)) * (1.0 - smoothstep(0.66, 0.8, ax));
  chev *= 1.0 - smoothstep(90.0, 220.0, vDist);
  float a = 0.26 + 0.42 * edge + 0.5 * chev;
  vec3 col = mix(uColor, uChevron, clamp(chev * 0.9 + edge * 0.25, 0.0, 1.0));
  gl_FragColor = vec4(col, a * vAlpha * uOpacity);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const BEACON_VS = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
varying float vH;
varying float vRim;
void main() {
  vec3 base = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  float d = distance(base, cameraPosition);
  // stay visible from far away: widen and heighten with distance
  float s = clamp(d / 140.0, 1.0, 14.0);
  vec3 p = vec3(position.x * s, position.y * (1.0 + d / 1200.0), position.z * s);
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vec3 n = normalize(mat3(modelMatrix) * normal);
  vec3 v = normalize(cameraPosition - wp.xyz);
  vRim = abs(dot(normalize(n.xz), normalize(v.xz)));
  vH = uv.y;
  gl_Position = projectionMatrix * viewMatrix * wp;
  #include <logdepthbuf_vertex>
}
`;

const BEACON_FS = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_fragment>
uniform float uTime;
uniform vec3 uColor;
uniform float uOpacity;
varying float vH;
varying float vRim;
void main() {
  #include <logdepthbuf_fragment>
  float fade = pow(1.0 - vH, 1.6);
  float core = 0.25 + 0.75 * vRim * vRim;
  float rings = smoothstep(0.82, 1.0, fract(vH * 7.0 - uTime * 0.6)) * 0.6;
  float a = (core * 0.55 + rings * core) * fade * (0.85 + 0.15 * sin(uTime * 3.0));
  gl_FragColor = vec4(uColor * (1.0 + rings), a * uOpacity);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class RouteRibbon {
  readonly mesh: THREE.Mesh;
  readonly beacon: THREE.Mesh;
  private geo: THREE.BufferGeometry;
  private pos: Float32Array;
  private uv: Float32Array;
  private alpha: Float32Array;
  private posAttr: THREE.BufferAttribute;
  private uvAttr: THREE.BufferAttribute;
  private alphaAttr: THREE.BufferAttribute;
  private mat: THREE.ShaderMaterial;
  private beaconMat: THREE.ShaderMaterial;
  // scratch (no per-frame allocation)
  private rx = new Float64Array(MAX_SAMPLES + 2 * PAD);
  private rz = new Float64Array(MAX_SAMPLES + 2 * PAD);
  private sx = new Float64Array(MAX_SAMPLES);
  private sz = new Float64Array(MAX_SAMPLES);
  private sy = new Float64Array(MAX_SAMPLES);
  private ok = new Uint8Array(MAX_SAMPLES);
  private hit = makeGroundHit();

  private route: Route | null = null;
  private lastStart = NaN;
  private lastCount = 0;
  private rebuildTimer = 0;
  private time = 0;
  private destX = 0;
  private destZ = 0;
  private hasDest = false;
  private beaconTimer = 0;
  private opacity = 0;
  private target = 0;

  constructor(
    private scene: THREE.Scene,
    private ground: GroundSampler,
  ) {
    this.geo = new THREE.BufferGeometry();
    this.pos = new Float32Array(MAX_SAMPLES * 2 * 3);
    this.uv = new Float32Array(MAX_SAMPLES * 2 * 2);
    this.alpha = new Float32Array(MAX_SAMPLES * 2);
    this.posAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.uvAttr = new THREE.BufferAttribute(this.uv, 2).setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr = new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', this.posAttr);
    this.geo.setAttribute('aUv', this.uvAttr);
    this.geo.setAttribute('aAlpha', this.alphaAttr);
    const idx = new Uint16Array((MAX_SAMPLES - 1) * 6);
    for (let i = 0; i < MAX_SAMPLES - 1; i++) {
      const a = 2 * i;
      idx.set([a, a + 1, a + 2, a + 1, a + 3, a + 2], i * 6);
    }
    this.geo.setIndex(new THREE.BufferAttribute(idx, 1));
    this.geo.setDrawRange(0, 0);
    this.mat = new THREE.ShaderMaterial({
      vertexShader: RIBBON_VS,
      fragmentShader: RIBBON_FS,
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(0x1d7cf2) },
        uChevron: { value: new THREE.Color(0xe6f4ff) },
        uOpacity: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.name = 'nav-ribbon';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.visible = false;

    const bg = new THREE.CylinderGeometry(1.4, 1.4, 70, 20, 1, true);
    bg.translate(0, 35, 0);
    this.beaconMat = new THREE.ShaderMaterial({
      vertexShader: BEACON_VS,
      fragmentShader: BEACON_FS,
      uniforms: { uTime: { value: 0 }, uColor: { value: new THREE.Color(0xff6a3d) }, uOpacity: { value: 1 } },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.beacon = new THREE.Mesh(bg, this.beaconMat);
    this.beacon.name = 'nav-beacon';
    this.beacon.frustumCulled = false;
    this.beacon.renderOrder = 6;
    this.beacon.visible = false;
    scene.add(this.mesh, this.beacon);
  }

  setRoute(route: Route | null): void {
    this.route = route;
    this.lastStart = NaN;
    this.target = route ? 1 : 0;
    if (!route) {
      this.mesh.visible = false;
      this.geo.setDrawRange(0, 0);
    }
  }

  setDestination(x: number, z: number, on: boolean): void {
    this.destX = x;
    this.destZ = z;
    this.hasDest = on;
    this.beaconTimer = 0;
    if (!on) this.beacon.visible = false;
  }

  /** Fade the band out (e.g. after arrival) without dropping the route. */
  setBandVisible(on: boolean): void {
    this.target = on && this.route ? 1 : 0;
  }

  update(tr: RouteTracker, carX: number, carY: number, carZ: number, speed: number, dt: number): void {
    this.time += dt;
    this.mat.uniforms.uTime.value = this.time % 1000;
    this.beaconMat.uniforms.uTime.value = this.time % 1000;
    this.opacity += (this.target - this.opacity) * Math.min(1, dt * 3);
    this.mat.uniforms.uOpacity.value = this.opacity;

    const r = this.route;
    if (r) {
      const start = Math.floor((tr.along - BEHIND) / STEP) * STEP;
      const len = Math.min((MAX_SAMPLES - 1) * STEP, 260 + Math.abs(speed) * 5);
      const count = Math.max(0, Math.min(MAX_SAMPLES, Math.floor((Math.min(r.distance, start + len) - start) / STEP) + 1));
      this.rebuildTimer -= dt;
      if (start !== this.lastStart || this.rebuildTimer <= 0 || Math.abs(count - this.lastCount) > 4) {
        this.rebuildTimer = 0.5;
        this.lastStart = start;
        this.lastCount = count;
        this.build(r, tr.seg, start, count, tr.along, carY);
      }
      this.mesh.visible = this.opacity > 0.01 && count > 1;
    } else this.mesh.visible = false;

    // destination beacon
    if (this.hasDest) {
      this.beaconTimer -= dt;
      if (this.beaconTimer <= 0) {
        this.beaconTimer = 1;
        const dx = this.destX - carX;
        const dz = this.destZ - carZ;
        const near = dx * dx + dz * dz < 6000 * 6000;
        const loaded = near && this.ground.sample(this.destX, this.destZ, this.hit);
        this.beacon.visible = loaded;
        if (loaded) this.beacon.position.set(this.destX, this.hit.height, this.destZ);
      }
    }
  }

  private build(r: Route, seg: number, start: number, count: number, carAlong: number, carY: number): void {
    if (count < 2) {
      this.geo.setDrawRange(0, 0);
      return;
    }
    const X = r.x;
    const Z = r.z;
    const C = r.cum;
    const n = r.length;
    // raw samples at start + (k - PAD) * STEP, k = 0 .. count + 2·PAD - 1
    let i = Math.min(seg, n - 2);
    const first = start - PAD * STEP;
    while (i > 0 && C[i] > first) i--;
    const total = count + 2 * PAD;
    for (let k = 0; k < total; k++) {
      const s = Math.max(0, Math.min(r.distance, first + k * STEP));
      while (i < n - 2 && C[i + 1] < s) i++;
      const l = C[i + 1] - C[i];
      const t = l > 1e-6 ? Math.max(0, Math.min(1, (s - C[i]) / l)) : 0;
      this.rx[k] = X[i] + (X[i + 1] - X[i]) * t;
      this.rz[k] = Z[i] + (Z[i + 1] - Z[i]) * t;
    }
    // moving average → rounded corners
    const w = 1 / (2 * SMOOTH + 1);
    for (let k = 0; k < count; k++) {
      let ax = 0;
      let az = 0;
      for (let j = -SMOOTH; j <= SMOOTH; j++) {
        ax += this.rx[k + PAD + j];
        az += this.rz[k + PAD + j];
      }
      // the very last samples (route end) keep their exact position
      const s = start + k * STEP;
      if (s > r.distance - STEP * SMOOTH) {
        ax = this.rx[k + PAD] / w;
        az = this.rz[k + PAD] / w;
      }
      this.sx[k] = ax * w;
      this.sz[k] = az * w;
    }
    // heights: follow the surface the car is on (bridges / underpasses) via yHint chaining
    let hint = carY + 0.3;
    const hit = this.hit;
    for (let k = 0; k < count; k++) {
      const got = this.ground.sample(this.sx[k], this.sz[k], hit, hint);
      this.ok[k] = got ? 1 : 0;
      if (got) {
        this.sy[k] = hit.height + LIFT;
        hint = hit.height + 0.6;
      } else this.sy[k] = k > 0 ? this.sy[k - 1] : carY - 0.4;
    }
    // vertices relative to the first sample (keeps float32 precise)
    const ox = this.sx[0];
    const oy = this.sy[0];
    const oz = this.sz[0];
    this.mesh.position.set(ox, oy, oz);
    this.mesh.updateMatrix();
    this.mesh.updateMatrixWorld(true);
    const P = this.pos;
    const U = this.uv;
    const A = this.alpha;
    const endFade = Math.min(30, (count - 1) * STEP * 0.3);
    const routeEnd = r.distance;
    // along-coordinate for the chevrons relative to a 1000 m block (multiple of the 5 m period,
    // so the pattern is continuous when the block changes, and precise in float32)
    const vBase = Math.floor(start / 1000) * 1000;
    for (let k = 0; k < count; k++) {
      const kp = Math.max(0, k - 1);
      const kn = Math.min(count - 1, k + 1);
      let tx = this.sx[kn] - this.sx[kp];
      let tz = this.sz[kn] - this.sz[kp];
      const tl = Math.hypot(tx, tz);
      if (tl > 1e-6) {
        tx /= tl;
        tz /= tl;
      } else {
        tx = 0;
        tz = -1;
      }
      // right-hand normal in the XZ plane (+X east, +Z south): (−tz, tx)
      const nx = -tz * HALF_W;
      const nz = tx * HALF_W;
      const x = this.sx[k] - ox;
      const y = this.sy[k] - oy;
      const z = this.sz[k] - oz;
      const o = k * 6;
      P[o] = x - nx;
      P[o + 1] = y;
      P[o + 2] = z - nz;
      P[o + 3] = x + nx;
      P[o + 4] = y;
      P[o + 5] = z + nz;
      const s = start + k * STEP;
      const v = s - vBase;
      const u = k * 4;
      U[u] = 0;
      U[u + 1] = v;
      U[u + 2] = 1;
      U[u + 3] = v;
      // fade in from behind the car, out towards the far end; hide unloaded ground
      let a = Math.min(1, Math.max(0, (s - (carAlong - BEHIND)) / (BEHIND + 2)));
      const distToEnd = (count - 1 - k) * STEP;
      if (s + STEP < routeEnd - 1) a *= Math.min(1, distToEnd / endFade);
      const okHere = this.ok[k] && this.ok[kp] && this.ok[kn];
      if (!okHere) a = 0;
      A[k * 2] = a;
      A[k * 2 + 1] = a;
    }
    this.posAttr.needsUpdate = true;
    this.uvAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
    this.posAttr.clearUpdateRanges();
    this.posAttr.addUpdateRange(0, count * 6);
    this.uvAttr.clearUpdateRanges();
    this.uvAttr.addUpdateRange(0, count * 4);
    this.alphaAttr.clearUpdateRanges();
    this.alphaAttr.addUpdateRange(0, count * 2);
    this.geo.setDrawRange(0, (count - 1) * 6);
  }

  dispose(): void {
    this.scene.remove(this.mesh, this.beacon);
    this.geo.dispose();
    this.mat.dispose();
    this.beacon.geometry.dispose();
    this.beaconMat.dispose();
  }
}
