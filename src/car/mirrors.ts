/**
 * Rear-view mirrors: interior mirror + two door mirrors. In the interior view
 * they show real reflections rendered into small half-float render targets,
 * one mirror per renderMirrors() call (round-robin). Otherwise a static
 * sky/ground gradient is shown.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { BodyShape } from './shape';
import { Bucket, roundedRect, shapeFrom } from './geom';
import { mirrorStaticTexture } from './textures';

interface Mirror {
  cam: THREE.PerspectiveCamera;
  rt: THREE.WebGLRenderTarget;
  mat: THREE.MeshBasicMaterial;
  mesh: THREE.Mesh;
  localPos: THREE.Vector3;
  localQuat: THREE.Quaternion;
}

const _q = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

export class Mirrors {
  /** the glass meshes (hidden while rendering mirror views) */
  readonly glass = new THREE.Group();
  readonly list: Mirror[] = [];
  private staticTex: THREE.Texture;
  private rr = 0;
  private live = false;
  private prime = false;

  constructor(shape: BodyShape, eye: THREE.Vector3, bucket: Bucket) {
    const sW = shape.sW;
    const sH = shape.sH;
    const sL = shape.sL;
    const P = (x: number, Y: number, d: number) => new THREE.Vector3(x * sW, Y * sH + shape.groundY, shape.zFront + d * sL);
    this.staticTex = mirrorStaticTexture();

    // ── door mirrors ──
    for (const sx of [-1, 1]) {
      const c = P(sx * 0.905, 0.995, 1.33);
      const hw = 0.105;
      const hh = 0.064;
      const housing = new THREE.SphereGeometry(1, 24, 14, Math.PI, Math.PI);
      housing.scale(hw, hh, 0.08);
      // flatten the bottom a little and pull the top forward for a wedge-ish look
      const p = housing.getAttribute('position');
      for (let i = 0; i < p.count; i++) {
        const y = p.getY(i);
        if (y < 0) p.setY(i, y * 0.85);
      }
      housing.computeVertexNormals();
      housing.translate(c.x, c.y, c.z);
      bucket.add('paint', housing);
      // black base / arm to the door
      const arm = new RoundedBoxGeometry(0.12, 0.05, 0.1, 2, 0.015);
      arm.translate(c.x - sx * 0.085, c.y - 0.04, c.z + 0.01);
      bucket.add('black', arm);
      // black frame ring inside the open back
      const ring = new THREE.RingGeometry(0.72, 1.0, 32);
      ring.scale(hw, hh * 0.92, 1);
      ring.translate(c.x, c.y, c.z - 0.004);
      bucket.add('black', ring);
      // glass (flat, slightly recessed); camera aims as if adjusted to the driver
      const gw = 0.175;
      const gh = 0.098;
      const g = glassGeometry(gw, gh, 0.02);
      const target = c.clone().add(new THREE.Vector3(sx * 0.16, -0.03, 1).multiplyScalar(10));
      this.add(g, c.clone().add(new THREE.Vector3(0, 0, -0.012)), null, target, 160, 92, sx < 0 ? 30 : 34, 0.05);
    }

    // ── interior mirror ──
    {
      const c = P(0, 1.255, 1.96);
      const target = P(0, 1.13, 4.6);
      // orient the housing so its normal bisects eye and target directions
      const toEye = eye.clone().sub(c).normalize();
      const toT = target.clone().sub(c).normalize();
      const n = toEye.add(toT).normalize();
      const q = new THREE.Quaternion().setFromRotationMatrix(_m4.lookAt(new THREE.Vector3(), n.clone().negate(), UP));
      const housing = new RoundedBoxGeometry(0.25, 0.068, 0.03, 2, 0.014);
      housing.translate(0, 0, -0.019);
      housing.applyQuaternion(q);
      housing.translate(c.x, c.y, c.z);
      bucket.add('black', housing);
      const g = glassGeometry(0.236, 0.056, 0.012);
      this.add(g, c, q, target, 256, 72, 38, 0.1);
    }
  }

  private add(g: THREE.BufferGeometry, pos: THREE.Vector3, rot: THREE.Quaternion | null, target: THREE.Vector3, w: number, h: number, hfovDeg: number, near: number) {
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      depthBuffer: true,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    const mat = new THREE.MeshBasicMaterial({ map: this.staticTex, color: 0xffffff });
    const mesh = new THREE.Mesh(g, mat);
    mesh.position.copy(pos);
    if (rot) mesh.quaternion.copy(rot);
    this.glass.add(mesh);
    const aspect = w / h;
    const vfov = (2 * Math.atan(Math.tan((hfovDeg * Math.PI) / 360) / aspect) * 180) / Math.PI;
    const cam = new THREE.PerspectiveCamera(vfov, aspect, near, 3000);
    const localQuat = new THREE.Quaternion().setFromRotationMatrix(_m4.lookAt(pos, target, UP));
    this.list.push({ cam, rt, mat, mesh, localPos: pos.clone(), localQuat });
  }

  /** switch glass between live render targets and the static reflection */
  setLive(on: boolean): void {
    if (on === this.live) return;
    this.live = on;
    if (on) this.prime = true;
    for (const m of this.list) {
      m.mat.map = on ? m.rt.texture : this.staticTex;
      m.mat.needsUpdate = true;
    }
  }

  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, car: THREE.Object3D): void {
    if (!this.live) return;
    car.updateWorldMatrix(true, false);
    car.getWorldQuaternion(_q);
    const prevRT = renderer.getRenderTarget();
    const prevShadow = renderer.shadowMap.autoUpdate;
    renderer.shadowMap.autoUpdate = false;
    this.glass.visible = false;
    const count = this.prime ? this.list.length : 1;
    this.prime = false;
    for (let k = 0; k < count; k++) {
      const m = this.list[this.rr];
      this.rr = (this.rr + 1) % this.list.length;
      m.cam.position.copy(m.localPos).applyMatrix4(car.matrixWorld);
      m.cam.quaternion.copy(_q).multiply(m.localQuat);
      m.cam.updateMatrixWorld();
      renderer.setRenderTarget(m.rt);
      renderer.render(scene, m.cam);
    }
    this.glass.visible = true;
    renderer.setRenderTarget(prevRT);
    renderer.shadowMap.autoUpdate = prevShadow;
  }

  dispose(): void {
    for (const m of this.list) {
      m.rt.dispose();
      m.mat.dispose();
      m.mesh.geometry.dispose();
    }
    this.staticTex.dispose();
  }
}

/** rounded-rect glass facing +Z with horizontally flipped UVs (mirror image) */
function glassGeometry(w: number, h: number, r: number): THREE.BufferGeometry {
  const g = new THREE.ShapeGeometry(shapeFrom(roundedRect(w, h, r, 5)));
  const p = g.getAttribute('position');
  const uv = g.getAttribute('uv');
  for (let i = 0; i < p.count; i++) uv.setXY(i, 1 - (p.getX(i) / w + 0.5), p.getY(i) / h + 0.5);
  return g;
}
