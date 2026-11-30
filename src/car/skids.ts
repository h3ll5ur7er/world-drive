/**
 * Tyre skid marks: one pooled ribbon mesh in world space (ring buffer of
 * quads), plus a small pool of tyre-smoke sprites. No per-frame allocations.
 */
import * as THREE from 'three';
import type { VehicleTelemetry } from '../core/types';

const MAX = 2400; // quads
const SMOKE = 48;

const _up = new THREE.Vector3();
const _right = new THREE.Vector3();
const _c = new THREE.Vector3();
const _l = new THREE.Vector3();
const _r = new THREE.Vector3();

export class SkidMarks {
  readonly mesh: THREE.Mesh;
  readonly smoke: THREE.Points;
  private pos: Float32Array;
  private col: Float32Array;
  private next = 0;
  private used = 0;
  private last: { active: boolean; l: THREE.Vector3; r: THREE.Vector3; a: number }[] = [];
  private posAttr: THREE.BufferAttribute;
  private colAttr: THREE.BufferAttribute;
  private dirty = false;
  // smoke
  private sPos: Float32Array;
  private sVel: Float32Array;
  private sAge: Float32Array;
  private sAlpha: Float32Array;
  private sNext = 0;
  private sTex: THREE.Texture;
  private emitAcc = [0, 0, 0, 0];

  constructor(private halfWidth: number, private radius: number) {
    this.pos = new Float32Array(MAX * 4 * 3);
    this.col = new Float32Array(MAX * 4 * 4);
    const idx = new Uint32Array(MAX * 6);
    for (let i = 0; i < MAX; i++) {
      const v = i * 4;
      idx.set([v, v + 2, v + 1, v + 1, v + 2, v + 3], i * 6);
    }
    const g = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.posAttr);
    g.setAttribute('color', this.colAttr);
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, 0);
    const m = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, m);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.name = 'skidmarks';
    for (let i = 0; i < 4; i++) this.last.push({ active: false, l: new THREE.Vector3(), r: new THREE.Vector3(), a: 0 });

    // smoke sprites
    this.sPos = new Float32Array(SMOKE * 3);
    this.sVel = new Float32Array(SMOKE * 3);
    this.sAge = new Float32Array(SMOKE).fill(99);
    this.sAlpha = new Float32Array(SMOKE);
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(this.sPos, 3).setUsage(THREE.DynamicDrawUsage));
    sg.setAttribute('alpha', new THREE.BufferAttribute(this.sAlpha, 1).setUsage(THREE.DynamicDrawUsage));
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const ctx = c.getContext('2d')!;
    const rg = ctx.createRadialGradient(32, 32, 2, 32, 32, 31);
    rg.addColorStop(0, 'rgba(255,255,255,0.9)');
    rg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, 64, 64);
    this.sTex = new THREE.CanvasTexture(c);
    const sm = new THREE.PointsMaterial({ size: 2.2, map: this.sTex, transparent: true, depthWrite: false, color: 0xdedede, sizeAttenuation: true });
    sm.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float alpha;\nvarying float vA;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvA = alpha;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vA;').replace('#include <premultiplied_alpha_fragment>', 'gl_FragColor.a *= vA;\n#include <premultiplied_alpha_fragment>');
    };
    this.smoke = new THREE.Points(sg, sm);
    this.smoke.frustumCulled = false;
    this.smoke.name = 'tyresmoke';
  }

  /** remove all marks (e.g. after a teleport) */
  clear(): void {
    this.used = 0;
    this.next = 0;
    for (const l of this.last) l.active = false;
    this.mesh.geometry.setDrawRange(0, 0);
    this.sAge.fill(99);
  }

  update(tel: VehicleTelemetry, dt: number): void {
    _up.set(0, 1, 0).applyQuaternion(tel.quaternion);
    _right.set(1, 0, 0).applyQuaternion(tel.quaternion);
    for (let i = 0; i < 4; i++) {
      const w = tel.wheels[i];
      const st = this.last[i];
      const s = w.onGround ? w.skid : 0;
      if (s < 0.22) {
        st.active = false;
        continue;
      }
      _c.copy(w.position).addScaledVector(_up, -this.radius + 0.015);
      _l.copy(_c).addScaledVector(_right, -this.halfWidth);
      _r.copy(_c).addScaledVector(_right, this.halfWidth);
      const a = Math.min(0.75, (s - 0.15) * 1.1);
      if (!st.active) {
        st.active = true;
        st.l.copy(_l);
        st.r.copy(_r);
        st.a = a;
      } else if (st.l.distanceToSquared(_l) > 0.04) {
        if (st.l.distanceToSquared(_l) < 4) this.quad(st.l, st.r, _l, _r, st.a, a);
        st.l.copy(_l);
        st.r.copy(_r);
        st.a = a;
      }
      // smoke
      if (s > 0.45 && Math.abs(tel.speed) + Math.abs(w.slipRatio) * 10 > 2) {
        this.emitAcc[i] += dt * 20 * (s - 0.35);
        while (this.emitAcc[i] >= 1) {
          this.emitAcc[i] -= 1;
          this.emit(_c, tel.velocity);
        }
      }
    }
    if (this.dirty) {
      this.posAttr.needsUpdate = true;
      this.colAttr.needsUpdate = true;
      this.mesh.geometry.setDrawRange(0, this.used * 6);
      this.dirty = false;
    }
    // smoke step
    const sp = this.sPos;
    for (let k = 0; k < SMOKE; k++) {
      const age = (this.sAge[k] += dt);
      if (age > 2.5) {
        this.sAlpha[k] = 0;
        continue;
      }
      sp[k * 3] += this.sVel[k * 3] * dt;
      sp[k * 3 + 1] += this.sVel[k * 3 + 1] * dt;
      sp[k * 3 + 2] += this.sVel[k * 3 + 2] * dt;
      const damp = Math.exp(-dt * 2);
      this.sVel[k * 3] *= damp;
      this.sVel[k * 3 + 2] *= damp;
      this.sAlpha[k] = 0.35 * Math.min(1, age * 6) * (1 - age / 2.5);
    }
    const sg = this.smoke.geometry;
    (sg.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (sg.getAttribute('alpha') as THREE.BufferAttribute).needsUpdate = true;
  }

  private emit(p: THREE.Vector3, v: THREE.Vector3) {
    const k = this.sNext;
    this.sNext = (this.sNext + 1) % SMOKE;
    this.sAge[k] = 0;
    this.sPos[k * 3] = p.x;
    this.sPos[k * 3 + 1] = p.y + 0.2;
    this.sPos[k * 3 + 2] = p.z;
    const j = (k * 0.618) % 1;
    this.sVel[k * 3] = v.x * 0.3 + (j - 0.5);
    this.sVel[k * 3 + 1] = 0.5 + j * 0.4;
    this.sVel[k * 3 + 2] = v.z * 0.3 + (0.5 - j);
  }

  private quad(l0: THREE.Vector3, r0: THREE.Vector3, l1: THREE.Vector3, r1: THREE.Vector3, a0: number, a1: number) {
    const q = this.next;
    this.next = (this.next + 1) % MAX;
    this.used = Math.min(MAX, this.used + 1);
    const p = this.pos;
    const o = q * 12;
    p[o] = l0.x; p[o + 1] = l0.y; p[o + 2] = l0.z;
    p[o + 3] = r0.x; p[o + 4] = r0.y; p[o + 5] = r0.z;
    p[o + 6] = l1.x; p[o + 7] = l1.y; p[o + 8] = l1.z;
    p[o + 9] = r1.x; p[o + 10] = r1.y; p[o + 11] = r1.z;
    const c = this.col;
    const co = q * 16;
    for (let k = 0; k < 4; k++) {
      c[co + k * 4] = 0.04;
      c[co + k * 4 + 1] = 0.04;
      c[co + k * 4 + 2] = 0.04;
      c[co + k * 4 + 3] = k < 2 ? a0 : a1;
    }
    this.dirty = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.smoke.geometry.dispose();
    (this.smoke.material as THREE.Material).dispose();
    this.sTex.dispose();
  }
}
