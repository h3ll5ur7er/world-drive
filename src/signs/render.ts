/**
 * Instanced rendering of the street furniture for the whole loaded area:
 *  - poles (one InstancedMesh, sign posts + signal poles),
 *  - sign panels (one InstancedMesh, per-instance atlas rect; grey aluminium back),
 *  - signal heads (one InstancedMesh: housing + 3 lamps, per-instance state
 *    attribute: the lamps glow in the shader),
 *  - road markings (one merged mesh draped on the road surface).
 * Rebuilt from a RuleSet when the rules change; lamp states written per frame
 * (only changed instances are uploaded).
 */
import * as THREE from 'three';
import type { GroundSampler, Quality } from '../core/types';
import { makeGroundHit } from '../core/types';
import { buildAtlas, faceUv, type Atlas } from './atlas';
import type { SignStyle } from './region';
import { MARK_STRIDE, type Head, type RuleSet } from './ruleset';

const M4 = new THREE.Matrix4();
const Q = new THREE.Quaternion();
const V = new THREE.Vector3();
const S = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const HIT = makeGroundHit();

/** housing + visors + three lenses, front = +Z, centre at origin; aPart: 0 housing, 1 red, 2 amber, 3 green */
function headGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const tag = (g: THREE.BufferGeometry, p: number) => {
    const n = g.getAttribute('position').count;
    g.setAttribute('aPart', new THREE.Float32BufferAttribute(new Float32Array(n).fill(p), 1));
    const ng = g.index ? g.toNonIndexed() : g;
    if (ng !== g) ng.setAttribute('aPart', new THREE.Float32BufferAttribute(new Float32Array(ng.getAttribute('position').count).fill(p), 1));
    parts.push(ng);
  };
  tag(new THREE.BoxGeometry(0.42, 1.18, 0.24), 0);
  // back plate (contrast board)
  const bp = new THREE.BoxGeometry(0.62, 1.38, 0.02);
  bp.translate(0, 0, -0.13);
  tag(bp, 0);
  const ys = [0.37, 0, -0.37];
  for (let i = 0; i < 3; i++) {
    const lens = new THREE.CircleGeometry(0.15, 20);
    lens.translate(0, ys[i], 0.121);
    tag(lens, i + 1);
    // visor: half cylinder shell above the lens
    const vis = new THREE.CylinderGeometry(0.175, 0.175, 0.2, 12, 1, true, Math.PI / 2, Math.PI);
    vis.rotateX(Math.PI / 2);
    vis.translate(0, ys[i], 0.22);
    tag(vis, 0);
  }
  return mergeSimple(parts);
}

function mergeSimple(gs: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const names = ['position', 'normal', 'aPart'];
  const out = new THREE.BufferGeometry();
  for (const nm of names) {
    const size = gs[0].getAttribute(nm).itemSize;
    let n = 0;
    for (const g of gs) n += g.getAttribute(nm).count;
    const arr = new Float32Array(n * size);
    let o = 0;
    for (const g of gs) {
      const a = g.getAttribute(nm).array as Float32Array;
      arr.set(a, o);
      o += a.length;
    }
    out.setAttribute(nm, new THREE.BufferAttribute(arr, size));
  }
  return out;
}

export class SignsRenderer {
  readonly group = new THREE.Group();
  readonly atlas: Atlas;
  private texture: THREE.CanvasTexture;
  private poleGeo = new THREE.CylinderGeometry(1, 1, 1, 8, 1, false);
  private panelGeo = new THREE.PlaneGeometry(1, 1);
  private headGeo = headGeometry();
  private poleMat: THREE.MeshStandardMaterial;
  private panelMat: THREE.MeshStandardMaterial;
  private headMat: THREE.MeshStandardMaterial;
  private markMat: THREE.MeshStandardMaterial;
  private poles: THREE.InstancedMesh | null = null;
  private panels: THREE.InstancedMesh | null = null;
  private headMesh: THREE.InstancedMesh | null = null;
  private marks: THREE.Mesh | null = null;
  private stateAttr: THREE.InstancedBufferAttribute | null = null;
  private heads: Head[] = [];
  private headCodes = new Uint8Array(0);
  private uniforms = { uNight: { value: 0 } };
  private frame = 0;
  private castShadow: boolean;

  constructor(
    scene: THREE.Scene,
    private ground: GroundSampler,
    style: SignStyle,
    mph: boolean,
    quality: Quality,
    anisotropy = 8,
  ) {
    this.castShadow = quality !== 'low';
    this.poleGeo.translate(0, 0.5, 0);
    this.atlas = buildAtlas(style, mph);
    const tex = new THREE.CanvasTexture(this.atlas.canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = anisotropy;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    this.texture = tex;
    const u = this.uniforms;

    this.poleMat = new THREE.MeshStandardMaterial({ color: 0x8a9096, roughness: 0.45, metalness: 0.6 });

    const pm = new THREE.MeshStandardMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.55, metalness: 0.0 });
    pm.onBeforeCompile = (sh) => {
      sh.uniforms.uNight = u.uNight;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec4 aRect;')
        .replace('#include <uv_vertex>', '#include <uv_vertex>\nvMapUv = aRect.xy + uv * aRect.zw;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uNight;')
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
if (!gl_FrontFacing) diffuseColor.rgb = vec3(0.42, 0.44, 0.46);`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
// retroreflective sheeting: lit by headlights at night
if (gl_FrontFacing) totalEmissiveRadiance += diffuseColor.rgb * uNight * 0.28;`,
        );
    };
    pm.customProgramCacheKey = () => 'signs-panel-v1';
    this.panelMat = pm;

    const hm = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, metalness: 0.1, side: THREE.DoubleSide });
    hm.onBeforeCompile = (sh) => {
      sh.uniforms.uNight = u.uNight;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aPart;\nattribute float aState;\nvarying float vPart;\nvarying float vState;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
vPart = aPart;
vState = aState;
// far heads grow a little (up to 1.8x beyond ~45 m) so the lamps stay legible at screen resolution
{
  vec3 hp = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  transformed *= clamp(distance(hp, cameraPosition) / 45.0, 1.0, 1.8);
}`,
        );
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uNight;\nvarying float vPart;\nvarying float vState;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
float lampLit = 0.0;
vec3 lampCol = vec3(0.0);
{
  float p = floor(vPart + 0.5);
  float s = floor(vState + 0.5);
  if (p < 0.5) {
    diffuseColor.rgb = vec3(0.035, 0.036, 0.04);
  } else {
    lampCol = p < 1.5 ? vec3(1.0, 0.04, 0.02) : p < 2.5 ? vec3(1.0, 0.42, 0.0) : vec3(0.0, 0.95, 0.38);
    // states: 1 red, 2 amber, 3 red+amber, 4 green (pedestrian heads: 5 flashing green)
    if (p < 1.5) lampLit = (s == 1.0 || s == 3.0) ? 1.0 : 0.0;
    else if (p < 2.5) lampLit = (s == 2.0 || s == 3.0) ? 1.0 : 0.0;
    else lampLit = s == 4.0 ? 1.0 : 0.0;
    diffuseColor.rgb = mix(lampCol * 0.06 + 0.02, lampCol * 0.3, lampLit);
  }
}`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
totalEmissiveRadiance += lampCol * lampLit * (0.9 + uNight * 0.6);`,
        );
    };
    hm.customProgramCacheKey = () => 'signs-head-v2';
    this.headMat = hm;

    const mm = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.75,
      metalness: 0,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -12,
      depthWrite: false,
    });
    // the game uses a logarithmic depth buffer (gl_FragDepth is written, polygonOffset is ignored):
    // pull markings towards the camera by a fraction of their distance, more than the top road layer does
    mm.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace(
        '#include <logdepthbuf_fragment>',
        '#include <logdepthbuf_fragment>\n#if defined( USE_LOGARITHMIC_DEPTH_BUFFER )\n if (vIsPerspective != 0.0) gl_FragDepth += log2(1.0 - 6e-4) * logDepthBufFC * 0.5;\n#endif',
      );
    };
    mm.customProgramCacheKey = () => 'signs-marks-v1';
    this.markMat = mm;

    this.group.name = 'signs';
    scene.add(this.group);
  }

  setNight(on: boolean): void {
    this.uniforms.uNight.value = on ? 1 : 0;
  }

  private ground01(x: number, z: number, yHint: number): number {
    return this.ground.sample(x, z, HIT, yHint + 0.6) ? HIT.height : yHint;
  }

  /** Rebuild all instances from a rule set. */
  build(R: RuleSet): void {
    this.clear();
    const posts = R.posts;
    const heads = R.heads;
    // poles: one per post + one per head with a pole
    let nPoles = posts.length;
    for (const h of heads) if (h.pole > 0) nPoles++;
    let nPanels = 0;
    for (const p of posts) nPanels += p.faces.length;

    if (nPoles > 0) {
      const mesh = new THREE.InstancedMesh(this.poleGeo, this.poleMat, nPoles);
      let i = 0;
      const put = (x: number, y: number, z: number, h: number, r: number) => {
        V.set(x, y - 0.3, z);
        S.set(r, h + 0.3, r);
        Q.identity();
        M4.compose(V, Q, S);
        mesh.setMatrixAt(i++, M4);
      };
      for (const p of posts) {
        p.y = this.ground01(p.x, p.z, p.y);
        put(p.x, p.y, p.z, p.h, 0.032);
      }
      for (const h of heads) {
        h.y = this.ground01(h.x, h.z, h.y);
        if (h.pole > 0) put(h.x, h.y, h.z, h.pole, 0.055);
      }
      mesh.castShadow = this.castShadow;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      mesh.name = 'signs:poles';
      this.poles = mesh;
      this.group.add(mesh);
    }

    if (nPanels > 0) {
      const g = this.panelGeo.clone();
      const rect = new Float32Array(nPanels * 4);
      g.setAttribute('aRect', new THREE.InstancedBufferAttribute(rect, 4));
      const mesh = new THREE.InstancedMesh(g, this.panelMat, nPanels);
      let i = 0;
      for (const p of posts) {
        Q.setFromAxisAngle(UP, p.yaw);
        const nx = Math.sin(p.yaw), nz = Math.cos(p.yaw);
        for (const f of p.faces) {
          // panel just in front of the pole
          V.set(p.x + nx * 0.045, p.y + f.cy, p.z + nz * 0.045);
          S.set(f.size, f.size, 1);
          M4.compose(V, Q, S);
          mesh.setMatrixAt(i, M4);
          const r = faceUv(this.atlas, f.face);
          rect.set(r, i * 4);
          i++;
        }
      }
      mesh.castShadow = this.castShadow;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      mesh.name = 'signs:panels';
      this.panels = mesh;
      this.group.add(mesh);
    }

    if (heads.length > 0) {
      const g = new THREE.BufferGeometry();
      for (const nm of ['position', 'normal', 'aPart']) g.setAttribute(nm, this.headGeo.getAttribute(nm));
      const st = new THREE.InstancedBufferAttribute(new Float32Array(heads.length), 1);
      st.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('aState', st);
      const mesh = new THREE.InstancedMesh(g, this.headMat, heads.length);
      heads.forEach((h, i) => {
        Q.setFromAxisAngle(UP, h.yaw);
        const nx = Math.sin(h.yaw), nz = Math.cos(h.yaw);
        V.set(h.x + nx * 0.2, h.y + (h.pole > 0 ? h.pole - 0.85 : 2.6), h.z + nz * 0.2);
        S.set(1, 1, 1);
        M4.compose(V, Q, S);
        mesh.setMatrixAt(i, M4);
      });
      mesh.castShadow = this.castShadow;
      mesh.computeBoundingSphere();
      mesh.name = 'signs:heads';
      this.headMesh = mesh;
      this.stateAttr = st;
      this.heads = heads.slice();
      this.headCodes = new Uint8Array(heads.length);
      this.group.add(mesh);
    }

    if (R.marks.length > 0) this.buildMarks(R.marks);
  }

  private buildMarks(m: number[]): void {
    const pos: number[] = [];
    const col: number[] = [];
    const white = [0.82, 0.82, 0.8];
    const yellow = [0.95, 0.75, 0.1];
    const LIFT = 0.04;
    const vtx = (x: number, z: number, yh: number, c: number[]) => {
      pos.push(x, this.ground01(x, z, yh) + LIFT, z);
      col.push(c[0], c[1], c[2]);
    };
    for (let i = 0; i < m.length; i += MARK_STRIDE) {
      const isQuad = m[i] === 1;
      const c = m[i + 1] === 1 ? yellow : white;
      const yh = m[i + 2];
      const x0 = m[i + 3], z0 = m[i + 4], x1 = m[i + 5], z1 = m[i + 6], x2 = m[i + 7], z2 = m[i + 8], x3 = m[i + 9], z3 = m[i + 10];
      if (!isQuad) {
        // orient up: (p1-p0)×(p2-p0) must point +Y
        const cr = (x1 - x0) * (z2 - z0) - (z1 - z0) * (x2 - x0);
        if (cr < 0) {
          vtx(x0, z0, yh, c); vtx(x1, z1, yh, c); vtx(x2, z2, yh, c);
        } else {
          vtx(x0, z0, yh, c); vtx(x2, z2, yh, c); vtx(x1, z1, yh, c);
        }
        continue;
      }
      // subdivide into ≤ ~1 m cells so the quad follows the surface
      const nu = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 1.0));
      const nv = Math.max(1, Math.ceil(Math.hypot(x3 - x0, z3 - z0) / 1.0));
      const P = (u: number, v: number): [number, number] => {
        const ax = x0 + (x1 - x0) * u, az = z0 + (z1 - z0) * u;
        const bx = x3 + (x2 - x3) * u, bz = z3 + (z2 - z3) * u;
        return [ax + (bx - ax) * v, az + (bz - az) * v];
      };
      const cr = (x1 - x0) * (z3 - z0) - (z1 - z0) * (x3 - x0);
      for (let a = 0; a < nu; a++)
        for (let b = 0; b < nv; b++) {
          const p00 = P(a / nu, b / nv), p10 = P((a + 1) / nu, b / nv), p11 = P((a + 1) / nu, (b + 1) / nv), p01 = P(a / nu, (b + 1) / nv);
          const tris = cr < 0 ? [p00, p10, p11, p00, p11, p01] : [p00, p11, p10, p00, p01, p11];
          for (const p of tris) vtx(p[0], p[1], yh, c);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    const n = new Float32Array(pos.length);
    for (let i = 1; i < n.length; i += 3) n[i] = 1;
    g.setAttribute('normal', new THREE.BufferAttribute(n, 3));
    g.computeBoundingSphere();
    const mesh = new THREE.Mesh(g, this.markMat);
    mesh.receiveShadow = true;
    mesh.renderOrder = 1;
    mesh.name = 'signs:marks';
    this.marks = mesh;
    this.group.add(mesh);
  }

  /** Write lamp states: heads near the camera every frame, the rest round-robin. */
  updateLamps(time: number, camX: number, camZ: number): void {
    const st = this.stateAttr;
    if (!st) return;
    const arr = st.array as Float32Array;
    const heads = this.heads;
    const codes = this.headCodes;
    const f = this.frame++;
    let dirty = false;
    for (let i = 0; i < heads.length; i++) {
      const h = heads[i];
      const dx = h.x - camX, dz = h.z - camZ;
      if (dx * dx + dz * dz > 160 * 160 && (i + f) % 8 !== 0) continue;
      const c = h.ped ? h.ctrl.pedCode(h.phase, time) : h.ctrl.code(h.phase, time);
      if (c !== codes[i]) {
        codes[i] = c;
        arr[i] = c;
        dirty = true;
      }
    }
    if (dirty) st.needsUpdate = true;
  }

  stats(): { poles: number; panels: number; heads: number; markTris: number } {
    return {
      poles: this.poles?.count ?? 0,
      panels: this.panels?.count ?? 0,
      heads: this.headMesh?.count ?? 0,
      markTris: this.marks ? this.marks.geometry.getAttribute('position').count / 3 : 0,
    };
  }

  private clear(): void {
    for (const m of [this.poles, this.panels, this.headMesh]) {
      if (!m) continue;
      this.group.remove(m);
      if (m.geometry !== this.poleGeo) m.geometry.dispose();
      m.dispose();
    }
    if (this.marks) {
      this.group.remove(this.marks);
      this.marks.geometry.dispose();
    }
    this.poles = this.panels = this.headMesh = null;
    this.marks = null;
    this.stateAttr = null;
    this.heads = [];
  }

  dispose(): void {
    this.clear();
    this.group.removeFromParent();
    this.poleGeo.dispose();
    this.panelGeo.dispose();
    this.headGeo.dispose();
    this.poleMat.dispose();
    this.panelMat.dispose();
    this.headMat.dispose();
    this.markMat.dispose();
    this.texture.dispose();
  }
}
