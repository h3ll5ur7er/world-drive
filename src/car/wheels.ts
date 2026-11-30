/**
 * Wheels as two InstancedMeshes (4 instances each):
 *  - spinning part: tyre + alloy rim (2 draw calls)
 *  - steered, non-spinning part: brake disc + caliper (2 draw calls)
 * Geometry is built for a right-hand wheel with the axle along +X (outer face at +X);
 * left wheels use a 180° yaw so their face also points outwards.
 */
import * as THREE from 'three';
import type { CarSpec, VehicleTelemetry } from '../core/types';
import { mergeAll } from './geom';
import { tyreTexture } from './textures';

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qs = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();
const _inv = new THREE.Quaternion();
const AX = new THREE.Vector3(1, 0, 0);

export class Wheels {
  readonly spin: THREE.InstancedMesh;
  readonly hub: THREE.InstancedMesh;
  private mats: THREE.Material[];
  private tyreTex: THREE.Texture;

  constructor(spec: CarSpec) {
    const R = spec.wheelRadius;
    const W = spec.wheelWidth;
    const rimR = Math.min(R * 0.66, R - 0.09);
    this.tyreTex = tyreTexture();
    this.tyreTex.wrapS = THREE.RepeatWrapping;
    const tyreMat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: this.tyreTex, roughness: 0.92, metalness: 0 });
    const rimMat = new THREE.MeshStandardMaterial({ color: 0xc9ced4, roughness: 0.28, metalness: 0.9 });
    const discMat = new THREE.MeshStandardMaterial({ color: 0x75787c, roughness: 0.45, metalness: 0.8 });
    const calMat = new THREE.MeshStandardMaterial({ color: 0x2a2c30, roughness: 0.6, metalness: 0.3 });
    this.mats = [tyreMat, rimMat, discMat, calMat];

    // ── tyre (lathe around Y, then rotated so the axle is X) ──
    const hw = W / 2;
    const prof: THREE.Vector2[] = [];
    // (radius, axial) from inner bead → inner sidewall → tread → outer sidewall → outer bead
    const sw = R - rimR;
    const pts: [number, number][] = [
      [rimR + 0.005, -hw * 0.86],
      [rimR + sw * 0.35, -hw * 0.98],
      [rimR + sw * 0.75, -hw * 1.0],
      [R - 0.018, -hw * 0.94],
      [R - 0.004, -hw * 0.78],
      [R, -hw * 0.55],
      [R, 0],
      [R, hw * 0.55],
      [R - 0.004, hw * 0.78],
      [R - 0.018, hw * 0.94],
      [rimR + sw * 0.75, hw * 1.0],
      [rimR + sw * 0.35, hw * 0.98],
      [rimR + 0.005, hw * 0.86],
    ];
    for (const [r, a] of pts) prof.push(new THREE.Vector2(r, a));
    const tyre = new THREE.LatheGeometry(prof, 48);
    tyre.rotateZ(-Math.PI / 2); // lathe axis Y → X ( +Y → +X? rotateZ(-90°): (0,1,0) → (1,0,0) )
    tyre.computeVertexNormals();

    // ── rim: barrel + 5-spoke face + centre cap + nuts ──
    const rimParts: THREE.BufferGeometry[] = [];
    const barrel = new THREE.LatheGeometry(
      [
        new THREE.Vector2(rimR + 0.006, hw * 0.9),
        new THREE.Vector2(rimR - 0.004, hw * 0.82),
        new THREE.Vector2(rimR - 0.01, hw * 0.3),
        new THREE.Vector2(rimR - 0.012, -hw * 0.85),
      ],
      40,
    );
    barrel.rotateZ(-Math.PI / 2);
    rimParts.push(barrel);
    const face = new THREE.Shape();
    face.absarc(0, 0, rimR - 0.004, 0, Math.PI * 2, false);
    const spokes = 5;
    for (let k = 0; k < spokes; k++) {
      const a0 = (k / spokes) * Math.PI * 2 + Math.PI / 2;
      const gap = (Math.PI * 2) / spokes;
      const h = new THREE.Path();
      const r0 = rimR * 0.36;
      const r1 = rimR * 0.86;
      const wIn = 0.13;
      const wOut = 0.1;
      const n = 8;
      h.moveTo(Math.cos(a0 + wIn * 2) * r0, Math.sin(a0 + wIn * 2) * r0);
      for (let i = 0; i <= n; i++) {
        const a = a0 + wOut + (gap - 2 * wOut) * (i / n);
        h.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
      }
      h.lineTo(Math.cos(a0 + gap - wIn * 2) * r0, Math.sin(a0 + gap - wIn * 2) * r0);
      h.closePath();
      face.holes.push(h);
    }
    const faceG = new THREE.ExtrudeGeometry(face, { depth: 0.018, bevelEnabled: true, bevelThickness: 0.008, bevelSize: 0.006, bevelSegments: 2, curveSegments: 40 });
    faceG.rotateY(Math.PI / 2); // extrude +Z → +X
    faceG.translate(hw * 0.35, 0, 0);
    rimParts.push(faceG);
    const cap = new THREE.CylinderGeometry(0.035, 0.04, 0.03, 20);
    cap.rotateZ(-Math.PI / 2);
    cap.translate(hw * 0.35 + 0.03, 0, 0);
    rimParts.push(cap);
    for (let k = 0; k < 5; k++) {
      const a = (k / 5) * Math.PI * 2;
      const nut = new THREE.CylinderGeometry(0.009, 0.009, 0.02, 6);
      nut.rotateZ(-Math.PI / 2);
      nut.translate(hw * 0.35 + 0.025, Math.cos(a) * 0.055, Math.sin(a) * 0.055);
      rimParts.push(nut);
    }
    const rim = mergeAll(rimParts);
    const tyreN = mergeAll([tyre]);
    const spinG = mergeGroups([tyreN, rim]);
    this.spin = new THREE.InstancedMesh(spinG, [tyreMat, rimMat], 4);

    // ── disc + caliper ──
    const discR = rimR - 0.035;
    const disc = new THREE.CylinderGeometry(discR, discR, 0.024, 32, 1, false);
    disc.rotateZ(-Math.PI / 2);
    disc.translate(-hw * 0.05, 0, 0);
    const hubC = new THREE.CylinderGeometry(0.07, 0.07, 0.05, 16);
    hubC.rotateZ(-Math.PI / 2);
    hubC.translate(0.0, 0, 0);
    const discG = mergeAll([disc, hubC]);
    const cal = new THREE.BoxGeometry(0.05, 0.11, 0.06);
    cal.translate(hw * 0.12, discR - 0.03, 0);
    cal.rotateX(-0.9); // rear-top of the disc
    const calG = mergeAll([cal]);
    this.hub = new THREE.InstancedMesh(mergeGroups([discG, calG]), [discMat, calMat], 4);

    for (const m of [this.spin, this.hub]) {
      m.castShadow = true;
      m.receiveShadow = true;
      m.frustumCulled = false;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    }
    this.spin.receiveShadow = false;
  }

  /** set instance matrices from telemetry; `carPos/carQuat` is the chassis pose */
  update(tel: VehicleTelemetry): void {
    _inv.copy(tel.quaternion).invert();
    for (let i = 0; i < 4; i++) {
      const w = tel.wheels[i];
      _p.copy(w.position).sub(tel.position).applyQuaternion(_inv);
      const left = i === 0 || i === 2;
      _e.set(0, w.steer + (left ? Math.PI : 0), 0);
      _q.setFromEuler(_e);
      _m.compose(_p, _q, _s);
      this.hub.setMatrixAt(i, _m);
      _qs.setFromAxisAngle(AX, left ? w.spin : -w.spin);
      _q.multiply(_qs);
      _m.compose(_p, _q, _s);
      this.spin.setMatrixAt(i, _m);
    }
    this.spin.instanceMatrix.needsUpdate = true;
    this.hub.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.spin.geometry.dispose();
    this.hub.geometry.dispose();
    for (const m of this.mats) m.dispose();
    this.tyreTex.dispose();
  }
}

/** Merge geometries keeping one group per input (for multi-material meshes). */
export function mergeGroups(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeAll(list);
  let start = 0;
  list.forEach((x, i) => {
    const n = x.getAttribute('position').count;
    g.addGroup(start, n, i);
    start += n;
  });
  return g;
}
