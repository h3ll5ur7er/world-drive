/**
 * Environment: sky dome, sun/moon light with a single texel-snapped shadow
 * cascade around the focus, hemisphere fill, image-based ambient (PMREM of
 * the sky), exponential-squared fog for aerial perspective, renderer tone
 * mapping / colour space / shadow settings, and stars at night.
 *
 * Writes the shared SKY_UNIFORMS (skyState.ts) that scenery shaders read.
 */
import * as THREE from 'three';
import type { Quality } from '../../core/types';
import { SKY_UNIFORMS } from './skyState';

export { SKY_UNIFORMS };

export interface EnvironmentOptions {
  quality: Quality;
  lat: number;
  lon: number;
  /** day of the year for the sun's declination (default 150 ≈ end of May) */
  dayOfYear?: number;
}

const SHADOW: Record<Quality, { size: number; half: number; radius: number }> = {
  low: { size: 1024, half: 40, radius: 1.5 },
  medium: { size: 2048, half: 55, radius: 2 },
  high: { size: 4096, half: 70, radius: 2.5 },
};

const DEG = Math.PI / 180;

// Sky keyframes by sun altitude (degrees). Colours are sRGB hex, scaled by `k` (linear multiplier).
interface SkyKey {
  alt: number;
  zenith: number;
  horizon: number;
  /** glow colour around the sun near the horizon */
  glow: number;
  k: number;
}
const SKY_KEYS: SkyKey[] = [
  { alt: -18, zenith: 0x02040a, horizon: 0x070b14, glow: 0x000000, k: 1 },
  { alt: -10, zenith: 0x050a1a, horizon: 0x111a2c, glow: 0x0a0a14, k: 1 },
  { alt: -4, zenith: 0x0f1d3c, horizon: 0x4a4256, glow: 0x6a3a30, k: 1 },
  { alt: 0, zenith: 0x24406e, horizon: 0xb0907c, glow: 0xff7a3a, k: 1 },
  { alt: 5, zenith: 0x3a62a0, horizon: 0xd8b49a, glow: 0xffa060, k: 1 },
  { alt: 12, zenith: 0x4a7bc0, horizon: 0xc4d0dc, glow: 0xffd0a0, k: 1 },
  { alt: 30, zenith: 0x3f78c8, horizon: 0xc2d4e6, glow: 0xfff0d8, k: 1 },
  { alt: 90, zenith: 0x3570c8, horizon: 0xbfd2e8, glow: 0xffffff, k: 1 },
];

const SKY_VS = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = p;
}
`;

const SKY_FS = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGlow;
uniform vec3 uGround;
uniform vec3 uDiscColor;
uniform float uNight;
uniform float uDisc;
uniform float uTime;
varying vec3 vDir;

float h13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

void main() {
  vec3 v = normalize(vDir);
  float y = v.y;
  float yc = max(y, 0.0);
  vec3 col = mix(uHorizon, uZenith, pow(yc, 0.42));
  // horizon haze band
  col = mix(col, uHorizon, exp(-yc * 18.0) * 0.5);
  float cs = dot(v, uSunDir);
  float csp = max(cs, 0.0);
  // broad warm glow near the horizon toward the sun + mie halo
  float hz = exp(-yc * 5.0);
  col += uGlow * (pow(csp, 5.0) * 0.55 * hz + pow(csp, 48.0) * 0.35);
  // below the horizon: blend to the ground/fog colour
  col = mix(col, uGround, smoothstep(0.0, -0.06, y));
  // sun disc
  float disc = smoothstep(0.99955, 0.99975, cs) * uDisc * step(-0.01, y);
  col += uDiscColor * disc;
  // stars
  if (uNight > 0.01 && y > 0.0) {
    vec3 sp = v * 220.0;
    vec3 cell = floor(sp);
    float h = h13(cell);
    if (h > 0.9965) {
      vec3 c = cell + 0.5 + (vec3(h13(cell + 1.7), h13(cell + 3.1), h13(cell + 5.3)) - 0.5) * 0.6;
      float d = length(sp - c);
      float tw = 0.75 + 0.25 * sin(uTime * (1.5 + h * 20.0) + h * 100.0);
      float b = smoothstep(0.32, 0.0, d) * (h - 0.9965) / 0.0035 * tw;
      col += vec3(0.9, 0.92, 1.0) * b * 1.6 * uNight * smoothstep(0.0, 0.15, y);
    }
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function lerpHex(a: number, b: number, t: number, out: THREE.Color, tmp: THREE.Color): THREE.Color {
  out.setHex(a);
  tmp.setHex(b);
  return out.lerp(tmp, t);
}

export class Environment {
  readonly sunDirection = new THREE.Vector3(0, 1, 0);
  private _isNight = false;
  get isNight(): boolean {
    return this._isNight;
  }

  private scene: THREE.Scene;
  private renderer: THREE.WebGLRenderer;
  private quality: Quality;
  private lat: number;
  private dayOfYear: number;
  private hours = 14;

  private sun: THREE.DirectionalLight;
  private hemi: THREE.HemisphereLight;
  private fog: THREE.FogExp2;
  private sky: THREE.Mesh;
  private skyMat: THREE.ShaderMaterial;
  private skyUniforms: Record<string, THREE.IUniform>;

  // image based lighting
  private pmrem: THREE.PMREMGenerator;
  private envScene: THREE.Scene;
  private envMat: THREE.ShaderMaterial;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private envDirty = true;
  private envAge = 1e9;

  /** direction the direct light comes from (sun, or moon at night) */
  private lightDir = new THREE.Vector3(0, 1, 0);
  private shadowHalf = 55;
  private tmpV = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();
  private basisX = new THREE.Vector3();
  private basisY = new THREE.Vector3();
  private c1 = new THREE.Color();
  private c2 = new THREE.Color();

  constructor(scene: THREE.Scene, renderer: THREE.WebGLRenderer, opts: EnvironmentOptions) {
    this.scene = scene;
    this.renderer = renderer;
    this.quality = opts.quality;
    this.lat = opts.lat;
    this.dayOfYear = opts.dayOfYear ?? 150;

    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;

    // sky dome (drawn first, no depth)
    this.skyUniforms = {
      uSunDir: SKY_UNIFORMS.uSunDir,
      uZenith: SKY_UNIFORMS.uSkyZenith,
      uHorizon: SKY_UNIFORMS.uSkyHorizon,
      uGlow: { value: new THREE.Color() },
      uGround: { value: new THREE.Color() },
      uDiscColor: { value: new THREE.Color() },
      uNight: SKY_UNIFORMS.uNight,
      uDisc: { value: 1 },
      uTime: SKY_UNIFORMS.uTime,
    };
    this.skyMat = new THREE.ShaderMaterial({
      name: 'sky',
      uniforms: this.skyUniforms,
      vertexShader: SKY_VS,
      fragmentShader: SKY_FS,
      side: THREE.BackSide,
      depthTest: false,
      depthWrite: false,
      fog: false,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), this.skyMat);
    this.sky.name = 'sky';
    this.sky.renderOrder = -1000;
    this.sky.frustumCulled = false;
    this.sky.scale.setScalar(1000);
    scene.add(this.sky);

    // lights
    this.sun = new THREE.DirectionalLight(0xffffff, 3);
    this.sun.name = 'sun';
    this.sun.castShadow = true;
    const sc = this.sun.shadow.camera;
    sc.near = 1;
    sc.far = 1200;
    this.sun.shadow.bias = -0.0003;
    this.sun.shadow.normalBias = 0.04;
    scene.add(this.sun);
    scene.add(this.sun.target);
    this.applyShadowQuality();

    this.hemi = new THREE.HemisphereLight(0xbfd8ff, 0x5a5040, 0.4);
    this.hemi.name = 'hemi';
    scene.add(this.hemi);

    this.fog = new THREE.FogExp2(0xc0d0e0, 1.8e-5);
    scene.fog = this.fog;
    scene.background = null;

    // environment map scene: same sky without the sun disc
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envMat = new THREE.ShaderMaterial({
      name: 'sky-env',
      uniforms: { ...this.skyUniforms, uDisc: { value: 0 } },
      vertexShader: SKY_VS,
      fragmentShader: SKY_FS.replace('#include <tonemapping_fragment>', '').replace('#include <colorspace_fragment>', ''),
      side: THREE.BackSide,
      depthTest: false,
      depthWrite: false,
    });
    this.envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), this.envMat);
    this.envScene.add(envSky);

    this.setTimeOfDay(this.hours);
  }

  private applyShadowQuality() {
    const s = SHADOW[this.quality];
    this.shadowHalf = s.half;
    const sh = this.sun.shadow;
    if (sh.mapSize.x !== s.size) {
      sh.mapSize.set(s.size, s.size);
      if (sh.map) {
        sh.map.dispose();
        (sh as unknown as { map: THREE.WebGLRenderTarget | null }).map = null;
      }
    }
    sh.radius = s.radius;
    const c = sh.camera;
    c.left = -s.half;
    c.right = s.half;
    c.top = s.half;
    c.bottom = -s.half;
    c.updateProjectionMatrix();
  }

  setQuality(q: Quality): void {
    this.quality = q;
    this.applyShadowQuality();
  }

  /** Sun altitude/azimuth for local solar time. Returns altitude in degrees; writes sunDirection. */
  private computeSun(hours: number): number {
    const phi = this.lat * DEG;
    const decl = 23.44 * DEG * Math.sin(((2 * Math.PI) / 365) * (this.dayOfYear - 81));
    const H = (hours - 12) * 15 * DEG;
    const sinAlt = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(H);
    const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
    const az = Math.atan2(-Math.sin(H), Math.tan(decl) * Math.cos(phi) - Math.sin(phi) * Math.cos(H));
    const ca = Math.cos(alt);
    this.sunDirection.set(Math.sin(az) * ca, Math.sin(alt), -Math.cos(az) * ca).normalize();
    return alt / DEG;
  }

  setTimeOfDay(hours: number): void {
    hours = ((hours % 24) + 24) % 24;
    if (Math.abs(hours - this.hours) > 0.05) this.envDirty = true;
    this.hours = hours;
    const alt = this.computeSun(hours);
    SKY_UNIFORMS.uSunDir.value.copy(this.sunDirection);

    // ── sky colours from keyframes ──
    let i = 0;
    while (i < SKY_KEYS.length - 2 && alt > SKY_KEYS[i + 1].alt) i++;
    const a = SKY_KEYS[i];
    const b = SKY_KEYS[i + 1];
    const t = Math.max(0, Math.min(1, (alt - a.alt) / (b.alt - a.alt)));
    const zen = SKY_UNIFORMS.uSkyZenith.value;
    const hor = SKY_UNIFORMS.uSkyHorizon.value;
    lerpHex(a.zenith, b.zenith, t, zen, this.c1);
    lerpHex(a.horizon, b.horizon, t, hor, this.c1);
    const glow = this.skyUniforms.uGlow.value as THREE.Color;
    lerpHex(a.glow, b.glow, t, glow, this.c1);
    // HDR-ish brightness: sky radiance in linear units suitable for ACES @ exposure 1
    zen.multiplyScalar(1.1);
    hor.multiplyScalar(1.15);
    glow.multiplyScalar(alt > -6 ? 0.9 : 0.3);

    // ── direct light: sun by day, moon by night ──
    const night = THREE.MathUtils.smoothstep(-alt, 2, 10); // 0 above 2° below horizon … 1 at −10°
    SKY_UNIFORMS.uNight.value = THREE.MathUtils.smoothstep(-alt, -3, 8);
    this._isNight = alt < 1.5;
    const sunCol = SKY_UNIFORMS.uSunColor.value;
    if (alt > -3) {
      // atmospheric transmittance (Kasten–Young air mass)
      const altC = Math.max(alt, 0);
      const m = 1 / (Math.sin(altC * DEG) + 0.50572 * Math.pow(altC + 6.07995, -1.6364));
      const tr = [Math.exp(-0.06 * m), Math.exp(-0.13 * m), Math.exp(-0.3 * m)];
      const mx = Math.max(tr[0], 1e-4);
      const fade = THREE.MathUtils.smoothstep(alt, -3, 4);
      const I = 3.4 * fade * Math.pow(mx, 0.35);
      sunCol.setRGB((tr[0] / mx) * I, (tr[1] / mx) * I, (tr[2] / mx) * I);
      // keep the shadow direction sane at sunrise/sunset
      this.lightDir.copy(this.sunDirection);
      if (this.lightDir.y < 0.07) {
        this.lightDir.y = 0.07;
        this.lightDir.normalize();
      }
    } else {
      // moon: opposite azimuth, fixed altitude ~35°
      const mf = THREE.MathUtils.smoothstep(-alt, 3, 9);
      sunCol.setRGB(0.1 * mf, 0.13 * mf, 0.2 * mf);
      this.tmpV.set(-this.sunDirection.x, 0, -this.sunDirection.z);
      if (this.tmpV.lengthSq() < 1e-6) this.tmpV.set(0, 0, 1);
      this.tmpV.normalize().multiplyScalar(Math.cos(35 * DEG));
      this.lightDir.set(this.tmpV.x, Math.sin(35 * DEG), this.tmpV.z).normalize();
    }
    this.sun.color.copy(sunCol);
    const li = Math.max(sunCol.r, sunCol.g, sunCol.b);
    this.sun.intensity = li > 0 ? 1 : 0; // colour already carries the intensity
    this.sun.castShadow = li > 0.02;

    // sun disc colour
    (this.skyUniforms.uDiscColor.value as THREE.Color).copy(sunCol).multiplyScalar(alt > -1 ? 6 : 0);

    // ── ambient ──
    const dayAmb = THREE.MathUtils.smoothstep(alt, -8, 20);
    this.hemi.color.copy(zen).lerp(hor, 0.4);
    this.hemi.groundColor.setRGB(0.32, 0.29, 0.22).multiplyScalar(0.25 + 0.75 * dayAmb);
    this.hemi.intensity = 0.25 + 0.15 * dayAmb + 1.2 * night;
    this.scene.environmentIntensity = 0.55 + 0.25 * dayAmb;

    // ground colour below the horizon (also seen in the env map)
    const ground = this.skyUniforms.uGround.value as THREE.Color;
    ground.copy(hor);

    // ── fog = horizon colour; slightly denser around dawn/dusk ──
    this.fog.color.copy(hor);
    const golden = Math.exp(-Math.abs(alt - 3) / 6);
    this.fog.density = 1.7e-5 * (1 + 0.5 * golden);

    this.renderer.toneMappingExposure = 1.0 + 0.6 * night;
  }

  update(focus: THREE.Vector3, camera: THREE.Camera, dt: number): void {
    SKY_UNIFORMS.uTime.value += dt;

    // sky follows the camera; keep the dome inside the far plane
    camera.getWorldPosition(this.tmpV);
    this.sky.position.copy(this.tmpV);
    const pc = camera as THREE.PerspectiveCamera;
    if (pc.isPerspectiveCamera) this.sky.scale.setScalar(Math.max(pc.near * 4, Math.min(1000, pc.far * 0.5)));

    // shadow box centred slightly ahead of the focus (camera's forward), texel-snapped in light space
    const L = this.lightDir;
    this.basisX.set(0, 1, 0).cross(L);
    if (this.basisX.lengthSq() < 1e-6) this.basisX.set(1, 0, 0);
    this.basisX.normalize();
    this.basisY.copy(L).cross(this.basisX).normalize();
    camera.getWorldDirection(this.tmpV2);
    this.tmpV2.y = 0;
    const fl = this.tmpV2.length();
    const ahead = fl > 1e-3 ? (this.shadowHalf * 0.3) / fl : 0;
    const cx = focus.x + this.tmpV2.x * ahead;
    const cy = focus.y;
    const cz = focus.z + this.tmpV2.z * ahead;
    const texel = (2 * this.shadowHalf) / this.sun.shadow.mapSize.x;
    let px = cx * this.basisX.x + cy * this.basisX.y + cz * this.basisX.z;
    let py = cx * this.basisY.x + cy * this.basisY.y + cz * this.basisY.z;
    const pz = cx * L.x + cy * L.y + cz * L.z;
    px = Math.round(px / texel) * texel;
    py = Math.round(py / texel) * texel;
    // back to world
    const wx = this.basisX.x * px + this.basisY.x * py + L.x * pz;
    const wy = this.basisX.y * px + this.basisY.y * py + L.y * pz;
    const wz = this.basisX.z * px + this.basisY.z * py + L.z * pz;
    this.sun.target.position.set(wx, wy, wz);
    this.sun.position.set(wx + L.x * 600, wy + L.y * 600, wz + L.z * 600);
    this.sun.target.updateMatrixWorld();

    // refresh the image-based lighting when the time of day changed (throttled)
    this.envAge += dt;
    if (this.envDirty && this.envAge > 0.5) {
      this.envDirty = false;
      this.envAge = 0;
      const rt = this.pmrem.fromScene(this.envScene, 0, 0.1, 100);
      this.scene.environment = rt.texture;
      this.envRT?.dispose();
      this.envRT = rt;
    }
  }

  /** Hours currently set (0..24). */
  get timeOfDay(): number {
    return this.hours;
  }

  dispose(): void {
    this.scene.remove(this.sky, this.sun, this.sun.target, this.hemi);
    if (this.scene.fog === this.fog) this.scene.fog = null;
    if (this.envRT && this.scene.environment === this.envRT.texture) this.scene.environment = null;
    this.envRT?.dispose();
    this.pmrem.dispose();
    this.sky.geometry.dispose();
    this.skyMat.dispose();
    this.envMat.dispose();
    (this.envScene.children[0] as THREE.Mesh).geometry.dispose();
    this.sun.shadow.map?.dispose();
    this.sun.dispose();
  }
}
