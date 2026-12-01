/**
 * The driver's third-person figure: the pedestrians' instanced low-poly body
 * (FigureRenderer with a single slot, 6 draw calls) dressed as a taxi driver —
 * yellow jacket, black trousers and a black cap with a chequered band — and
 * animated with the shared procedural walk cycle.
 */
import * as THREE from 'three';
import { FigureRenderer, type PoseInput } from '../pedestrians/figure';
import { strideLength } from '../pedestrians/gait';

const srgb = (h: number) => new THREE.Color().setHex(h, THREE.SRGBColorSpace);
const SKIN = srgb(0xd9a37e);
const HAIR = srgb(0x2a1e16);
const JACKET = srgb(0xf2c014);
const SHIRT = srgb(0x1b1b1d);
const TROUSERS = srgb(0x1d1e22);
const SHOES = srgb(0x111111);

/** part name → per-vertex colour slots A/B/C */
const DRESS: Record<string, [THREE.Color, THREE.Color, THREE.Color]> = {
  'ped-head': [SKIN, HAIR, HAIR],
  'ped-torso': [JACKET, TROUSERS, SHIRT],
  'ped-upperArm': [JACKET, JACKET, JACKET],
  'ped-forearm': [JACKET, SKIN, SKIN],
  'ped-thigh': [TROUSERS, TROUSERS, TROUSERS],
  'ped-shin': [TROUSERS, SHOES, SHOES],
};

/** Cap in head space (origin at the neck, facing -Z): crown, brim, chequered band. */
function capGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const crown = new THREE.SphereGeometry(0.1, 10, 5, 0, Math.PI * 2, 0, Math.PI * 0.5);
  crown.scale(0.98, 0.86, 1.06);
  crown.translate(0, 0.22, 0.0);
  parts.push(crown);
  const brim = new THREE.BoxGeometry(0.15, 0.012, 0.085);
  brim.translate(0, 0.224, -0.128);
  parts.push(brim);
  // merge (non-indexed, positions + normals only) with a colour attribute: black cap, yellow/black band
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const black = srgb(0x151515);
  for (const g of parts) {
    const ng = g.toNonIndexed();
    const p = ng.getAttribute('position');
    const n = ng.getAttribute('normal');
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(n.getX(i), n.getY(i), n.getZ(i));
      col.push(black.r, black.g, black.b);
    }
    ng.dispose();
    g.dispose();
  }
  // band: a ring of alternating yellow / black quads just above the head's widest part
  const seg = 28;
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2;
    const a1 = ((i + 1) / seg) * Math.PI * 2;
    const c = i % 2 === 0 ? JACKET : black;
    const r = 0.1;
    const rz = 0.106;
    const y0 = 0.218;
    const y1 = 0.243;
    const x0 = Math.sin(a0) * r, z0 = Math.cos(a0) * rz;
    const x1 = Math.sin(a1) * r, z1 = Math.cos(a1) * rz;
    const quad = [x0, y0, z0, x1, y0, z1, x1, y1, z1, x0, y0, z0, x1, y1, z1, x0, y1, z0];
    for (let k = 0; k < 6; k++) {
      pos.push(quad[k * 3] * 1.01, quad[k * 3 + 1], quad[k * 3 + 2] * 1.01);
      const nx = quad[k * 3], nz = quad[k * 3 + 2];
      const l = Math.hypot(nx, nz) || 1;
      nor.push(nx / l, 0, nz / l);
      col.push(c.r, c.g, c.b);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

export class DriverAvatar {
  readonly group = new THREE.Group();
  private readonly figure: FigureRenderer;
  private readonly cap: THREE.Mesh;
  private readonly capMat: THREE.MeshLambertMaterial;
  private readonly headMatrix: Float32Array;
  private readonly pose: PoseInput = { x: 0, y: 0, z: 0, yaw: 0, h: 1, w: 1, phase: 0, walk: 0, speed: 0, look: 0, t: 0, seed: 7 };
  private walk = 0;
  private yaw = 0;

  constructor(shadows = true) {
    this.group.name = 'driver-avatar';
    this.figure = new FigureRenderer(1, shadows);
    this.figure.group.name = 'driver-figure';
    this.figure.setLook(0, 7, 0.3);
    let head: THREE.InstancedMesh | null = null;
    for (const child of this.figure.group.children) {
      const m = child as THREE.InstancedMesh;
      const dress = DRESS[m.name];
      if (!dress) continue;
      if (m.name === 'ped-head') head = m;
      const g = m.geometry;
      const n = m.count === 0 ? (g.getAttribute('aColA') as THREE.BufferAttribute).count : m.count;
      const slots = ['aColA', 'aColB', 'aColC'] as const;
      for (let s = 0; s < 3; s++) {
        const a = g.getAttribute(slots[s]) as THREE.BufferAttribute;
        for (let i = 0; i < n; i++) a.setXYZ(i, dress[s].r, dress[s].g, dress[s].b);
        a.needsUpdate = true;
      }
      const mask = g.getAttribute('aMask') as THREE.BufferAttribute;
      for (let i = 0; i < mask.count; i++) mask.setXY(i, 0, 0); // short hair, no skirt, no backpack
      mask.needsUpdate = true;
    }
    this.headMatrix = (head?.instanceMatrix.array as Float32Array) ?? new Float32Array(16);
    this.capMat = new THREE.MeshLambertMaterial({ vertexColors: true });
    this.cap = new THREE.Mesh(capGeometry(), this.capMat);
    this.cap.name = 'driver-cap';
    this.cap.matrixAutoUpdate = false;
    this.cap.castShadow = shadows;
    this.cap.frustumCulled = false;
    this.group.add(this.figure.group, this.cap);
    this.group.visible = false;
  }

  set visible(on: boolean) {
    this.group.visible = on;
  }
  get visible(): boolean {
    return this.group.visible;
  }

  setNight(on: boolean): void {
    this.figure.setNight(on);
  }

  /** Snap the body to a heading (no turn animation), e.g. when getting out. */
  reset(heading: number): void {
    this.yaw = heading;
    this.walk = 0;
    this.pose.phase = 0;
  }

  /**
   * Pose for this frame. `moved` = signed distance walked along the body's facing since the last frame
   * (negative = backwards), `speed` = |horizontal speed|.
   */
  update(x: number, y: number, z: number, heading: number, moved: number, speed: number, dt: number, t: number): void {
    const p = this.pose;
    // body turns smoothly towards the heading (shortest way)
    let d = heading - this.yaw;
    d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
    const k = 1 - Math.exp(-dt * 14);
    this.yaw += d * k;
    this.yaw -= Math.round(this.yaw / (Math.PI * 2)) * Math.PI * 2;
    const walkT = speed > 0.15 ? 1 : 0;
    this.walk += (walkT - this.walk) * (1 - Math.exp(-dt * 8));
    // gait phase advances with the distance actually walked (2π per stride), backwards when walking backwards
    const v = speed > 0.3 ? speed : 0.3;
    p.phase += (Math.PI * 2 * moved) / strideLength(v, 1);
    p.phase -= Math.floor(p.phase / (Math.PI * 2)) * Math.PI * 2;
    p.x = x;
    p.y = y;
    p.z = z;
    p.yaw = this.yaw;
    p.walk = this.walk;
    p.speed = speed;
    p.t = t;
    // look slightly into turns
    p.look = d > 0.4 ? 0.4 : d < -0.4 ? -0.4 : d;
    this.figure.begin(1);
    this.figure.pose(0, p);
    this.figure.end();
    this.cap.matrix.fromArray(this.headMatrix, 0);
    this.cap.matrixWorldNeedsUpdate = true;
  }

  dispose(): void {
    this.group.removeFromParent();
    this.figure.dispose();
    this.cap.geometry.dispose();
    this.capMat.dispose();
  }
}
