/**
 * Cabin: dashboard, instrument cluster with live needles and tell-tales,
 * steering wheel, centre console with H-pattern gear lever and handbrake,
 * pedals, seats, rear bench, parcel shelf, and a simple driver figure (hidden
 * in the interior view). Left-hand drive: driver at -X.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { CarSpec, VehicleTelemetry } from '../core/types';
import type { BodyShape } from './shape';
import { Bucket, mergeAll } from './geom';
import { dialTexture, TellTales } from './textures';

const _v = new THREE.Vector3();

export class Interior {
  readonly group = new THREE.Group();
  /** only visible in the interior view (gauges etc.) */
  readonly detail = new THREE.Group();
  /** driver figure: hidden in the interior view */
  readonly driver = new THREE.Group();
  /** local eye position of the driver (car frame) */
  readonly eye: THREE.Vector3;
  private steer = new THREE.Group();
  private gear = new THREE.Group();
  private handbrake = new THREE.Group();
  private pedals: THREE.Object3D[] = [];
  private speedNeedle: THREE.Mesh;
  private rpmNeedle: THREE.Mesh;
  private tell = new TellTales();
  private dialMat: THREE.MeshBasicMaterial;
  private mats: THREE.Material[] = [];
  private textures: THREE.Texture[] = [];
  private gx = 0;
  private gy = 0;
  private night = false;

  constructor(private spec: CarSpec, private shape: BodyShape, innerShell: THREE.BufferGeometry) {
    const sL = shape.sL;
    const sH = shape.sH;
    const gY = shape.groundY;
    const zF = shape.zFront;
    /** car-local point from reference coordinates (x, height above ground, distance from front) */
    const P = (x: number, Y: number, d: number) => new THREE.Vector3(x * shape.sW, Y * sH + gY, zF + d * sL);
    this.eye = P(-0.37, 1.15, 2.33);

    const mat = (o: THREE.MeshStandardMaterialParameters) => {
      const m = new THREE.MeshStandardMaterial(o);
      this.mats.push(m);
      return m;
    };
    const M = {
      shell: mat({ vertexColors: true, roughness: 0.95, metalness: 0, side: THREE.FrontSide }),
      trim: mat({ color: 0x1b1c1e, roughness: 0.75, metalness: 0 }),
      soft: mat({ color: 0x26272a, roughness: 0.9, metalness: 0 }),
      fabric: mat({ color: 0x2e3034, roughness: 1, metalness: 0 }),
      carpet: mat({ color: 0x121212, roughness: 1, metalness: 0 }),
      gloss: mat({ color: 0x050607, roughness: 0.15, metalness: 0.2 }),
      alu: mat({ color: 0x9aa0a6, roughness: 0.35, metalness: 0.85 }),
      leather: mat({ color: 0x141517, roughness: 0.6, metalness: 0 }),
      shirt: mat({ color: 0x34465e, roughness: 0.95, metalness: 0 }),
      skin: mat({ color: 0xc89878, roughness: 0.8, metalness: 0 }),
      hair: mat({ color: 0x2a1d14, roughness: 0.9, metalness: 0 }),
    };

    const shell = new THREE.Mesh(innerShell, M.shell);
    shell.receiveShadow = true;
    this.group.add(shell);

    const b = new Bucket();
    const add = (key: keyof typeof M, g: THREE.BufferGeometry, pos?: THREE.Vector3, rotX = 0, rotY = 0, rotZ = 0) => {
      if (rotX || rotY || rotZ) g.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rotX, rotY, rotZ)));
      if (pos) g.translate(pos.x, pos.y, pos.z);
      b.add(key, g);
    };
    const rbox = (w: number, h: number, d: number, r = 0.02) => new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w / 2.01, h / 2.01, d / 2.01));

    // ── dashboard (profile in d/Y extruded across the cabin) ──
    {
      const prof: [number, number][] = [
        [1.18, 0.9], [1.4, 0.925], [1.56, 0.922], [1.64, 0.9], [1.68, 0.85], [1.695, 0.77], [1.68, 0.65], [1.6, 0.55], [1.48, 0.5], [1.32, 0.46], [1.18, 0.46],
      ];
      const s = new THREE.Shape();
      prof.forEach(([d, Y], i) => {
        const x = -(zF + d * sL);
        const y = Y * sH + gY;
        i ? s.lineTo(x, y) : s.moveTo(x, y);
      });
      const width = 1.6 * shape.sW;
      const g = new THREE.ExtrudeGeometry(s, { depth: width, bevelEnabled: true, bevelThickness: 0.015, bevelSize: 0.015, bevelSegments: 2, curveSegments: 4 });
      g.translate(0, 0, -width / 2);
      g.rotateY(Math.PI / 2);
      add('soft', g);
    }
    // binnacle hood over the cluster
    {
      const g = new THREE.CylinderGeometry(0.15, 0.15, 0.17, 20, 1, true, -Math.PI / 2, Math.PI);
      g.rotateX(-Math.PI / 2);
      g.scale(1, 0.42, 1);
      add('trim', g, P(-0.37, 0.872, 1.7));
      const back = rbox(0.3, 0.12, 0.03, 0.02);
      add('trim', back, P(-0.37, 0.86, 1.7), -0.3);
    }
    // centre stack + screen + vents
    add('trim', rbox(0.3, 0.32, 0.12, 0.02), P(0, 0.66, 1.68));
    add('gloss', rbox(0.22, 0.13, 0.02, 0.008), P(0, 0.81, 1.725), -0.25);
    for (const vx of [-0.075, 0.075]) add('gloss', rbox(0.06, 0.05, 0.02, 0.006), P(vx, 0.7, 1.745));
    for (const vx of [-0.66, 0.66]) add('gloss', rbox(0.1, 0.06, 0.03, 0.01), P(vx, 0.82, 1.73));
    add('alu', rbox(1.3, 0.012, 0.012, 0.004), P(0, 0.75, 1.73));
    // console + armrest
    add('trim', rbox(0.24, 0.24, 0.95, 0.03), P(0, 0.43, 2.18));
    add('soft', rbox(0.22, 0.07, 0.3, 0.03), P(0, 0.6, 2.62));
    add('alu', rbox(0.1, 0.004, 0.14, 0.002), P(0, 0.552, 2.02));
    // floor + firewall + tunnel under the dash
    add('carpet', rbox(1.6, 0.03, 2.5, 0.01), P(0, 0.27, 2.45));
    add('carpet', rbox(1.6, 0.4, 0.03, 0.01), P(0, 0.45, 1.2));
    // door armrests + pulls
    for (const sx of [-1, 1]) {
      add('trim', rbox(0.06, 0.05, 0.5, 0.02), P(sx * 0.8, 0.64, 2.1));
      add('trim', rbox(0.06, 0.05, 0.4, 0.02), P(sx * 0.8, 0.64, 2.95));
      add('alu', rbox(0.02, 0.02, 0.1, 0.008), P(sx * 0.81, 0.74, 1.95));
    }
    // front seats
    for (const sx of [-0.37, 0.37]) {
      add('trim', rbox(0.42, 0.12, 0.45, 0.02), P(sx, 0.33, 2.38));
      add('fabric', rbox(0.5, 0.13, 0.52, 0.05), P(sx, 0.45, 2.38), 0.08);
      for (const bx of [-0.22, 0.22]) add('fabric', rbox(0.07, 0.1, 0.46, 0.03), P(sx + bx, 0.5, 2.38), 0.08);
      add('fabric', rbox(0.5, 0.62, 0.13, 0.05), P(sx, 0.8, 2.72), 0.24);
      for (const bx of [-0.22, 0.22]) add('fabric', rbox(0.07, 0.5, 0.14, 0.03), P(sx + bx, 0.78, 2.69), 0.24);
      add('fabric', rbox(0.27, 0.18, 0.09, 0.04), P(sx, 1.2, 2.82), 0.1);
      add('alu', new THREE.CylinderGeometry(0.006, 0.006, 0.1, 6), P(sx - 0.07, 1.09, 2.81));
      add('alu', new THREE.CylinderGeometry(0.006, 0.006, 0.1, 6), P(sx + 0.07, 1.09, 2.81));
    }
    // rear bench, headrests, parcel shelf
    add('fabric', rbox(1.36, 0.15, 0.5, 0.06), P(0, 0.47, 3.2), 0.06);
    add('fabric', rbox(1.36, 0.58, 0.13, 0.06), P(0, 0.8, 3.52), 0.3);
    for (const hx of [-0.42, 0, 0.42]) add('fabric', rbox(0.24, 0.14, 0.08, 0.035), P(hx, 1.13, 3.64), 0.25);
    add('trim', rbox(1.34, 0.018, 0.42, 0.006), P(0, 0.99, 3.88));
    // interior mirror stem + housing (the glass is in mirrors.ts)
    add('trim', new THREE.CylinderGeometry(0.009, 0.012, 0.09, 6), P(0, 1.325, 1.93), -0.35);

    for (const key of b.keys()) {
      const g = b.build(key)!;
      const m = new THREE.Mesh(g, M[key as keyof typeof M]);
      m.receiveShadow = true;
      this.group.add(m);
    }

    // ── steering wheel ──
    {
      const pivot = new THREE.Group();
      pivot.position.copy(P(-0.37, 0.85, 1.87));
      pivot.rotation.x = -0.42;
      this.group.add(pivot);
      pivot.add(this.steer);
      const parts: THREE.BufferGeometry[] = [];
      const rim = new THREE.TorusGeometry(0.185, 0.017, 10, 40);
      parts.push(rim);
      const hub = new THREE.CylinderGeometry(0.065, 0.07, 0.06, 20);
      hub.rotateX(Math.PI / 2);
      hub.translate(0, -0.01, -0.01);
      parts.push(hub);
      for (const a of [Math.PI / 2 + 0.05, -Math.PI / 2 - 0.05]) {
        const sp = new RoundedBoxGeometry(0.12, 0.035, 0.018, 2, 0.008);
        sp.translate(0.12, 0, -0.015);
        sp.rotateZ(a + Math.PI / 2);
        parts.push(sp);
      }
      const low = new RoundedBoxGeometry(0.035, 0.13, 0.018, 2, 0.008);
      low.translate(0, -0.11, -0.015);
      parts.push(low);
      const col = new THREE.CylinderGeometry(0.035, 0.045, 0.3, 12);
      col.rotateX(Math.PI / 2);
      col.translate(0, 0, -0.18);
      const wheelMesh = new THREE.Mesh(mergeAll(parts), M.leather);
      wheelMesh.castShadow = true;
      this.steer.add(wheelMesh);
      const colMesh = new THREE.Mesh(col, M.trim);
      pivot.add(colMesh);
      // indicator stalks
      const stalk = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.11, 6), M.trim);
      stalk.rotation.z = Math.PI / 2;
      stalk.position.set(-0.09, 0.0, -0.06);
      pivot.add(stalk);
      const stalk2 = stalk.clone();
      stalk2.position.x = 0.09;
      pivot.add(stalk2);
    }

    // ── instrument cluster (detail group) ──
    {
      const cl = new THREE.Group();
      cl.position.copy(P(-0.37, 0.862, 1.722));
      cl.lookAt(_v.copy(this.eye));
      // lookAt points +Z towards the eye for non-camera objects
      this.group.add(cl);
      this.detail.add(cl);
      const tex = dialTexture(this.spec.redlineRpm);
      this.textures.push(tex);
      this.dialMat = new THREE.MeshBasicMaterial({ map: tex, color: 0xb8b8b8 });
      this.mats.push(this.dialMat);
      const r = 0.054;
      for (const [k, x] of [[0, -0.068], [1, 0.068]] as const) {
        const g = new THREE.CircleGeometry(r, 40);
        const uv = g.getAttribute('uv');
        for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * 0.5 + k * 0.5);
        const m = new THREE.Mesh(g, this.dialMat);
        m.position.set(x, 0, 0.005);
        cl.add(m);
      }
      const needleG = new THREE.BufferGeometry();
      needleG.setAttribute('position', new THREE.Float32BufferAttribute([-0.0025, -0.008, 0, 0.0025, -0.008, 0, 0.0007, r * 0.9, 0, -0.0007, r * 0.9, 0], 3));
      needleG.setIndex([0, 1, 2, 0, 2, 3]);
      const needleM = new THREE.MeshBasicMaterial({ color: 0xff4a1a, side: THREE.DoubleSide });
      this.mats.push(needleM);
      this.speedNeedle = new THREE.Mesh(needleG, needleM);
      this.speedNeedle.position.set(-0.068, 0, 0.009);
      this.rpmNeedle = new THREE.Mesh(needleG, needleM);
      this.rpmNeedle.position.set(0.068, 0, 0.009);
      cl.add(this.speedNeedle, this.rpmNeedle);
      const capG = new THREE.CircleGeometry(0.008, 12);
      const capM = new THREE.MeshBasicMaterial({ color: 0x15171a });
      this.mats.push(capM);
      for (const x of [-0.068, 0.068]) {
        const c = new THREE.Mesh(capG, capM);
        c.position.set(x, 0, 0.011);
        cl.add(c);
      }
      const ttM = new THREE.MeshBasicMaterial({ map: this.tell.texture });
      this.mats.push(ttM);
      this.textures.push(this.tell.texture);
      const tt = new THREE.Mesh(new THREE.PlaneGeometry(0.06, 0.0113), ttM);
      tt.position.set(0, -0.035, 0.006);
      cl.add(tt);
      this.group.remove(cl);
      this.detail.add(cl);
    }

    // ── pedals (clutch, brake, throttle) ──
    for (const [i, x] of [[0, -0.5], [1, -0.37], [2, -0.25]] as const) {
      const pv = new THREE.Group();
      pv.position.copy(P(x, 0.62, 1.42));
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.26, 0.015), M.trim);
      arm.position.set(0, -0.13, 0);
      const pad = new THREE.Mesh(new THREE.BoxGeometry(i === 2 ? 0.045 : 0.07, i === 2 ? 0.1 : 0.055, 0.012), M.alu);
      pad.position.set(0, -0.25, 0.01);
      pad.rotation.x = 0.4;
      pv.add(arm, pad);
      pv.rotation.x = -0.35;
      this.pedals.push(pv);
      this.detail.add(pv);
    }

    // ── gear lever ──
    {
      const piv = new THREE.Group();
      piv.position.copy(P(0, 0.56, 2.02));
      piv.add(this.gear);
      const boot = new THREE.Mesh(new THREE.ConeGeometry(0.05, 0.08, 12), M.leather);
      boot.position.y = 0.02;
      piv.add(boot);
      const stick = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.01, 0.16, 8), M.alu);
      stick.position.y = 0.08;
      const knob = new THREE.Mesh(new THREE.SphereGeometry(0.028, 16, 12), M.leather);
      knob.scale.set(1, 1.15, 1);
      knob.position.y = 0.17;
      this.gear.add(stick, knob);
      this.group.add(piv);
    }
    // ── handbrake ──
    {
      const piv = new THREE.Group();
      piv.position.copy(P(0, 0.56, 2.38));
      piv.add(this.handbrake);
      const lever = new THREE.Mesh(new RoundedBoxGeometry(0.04, 0.035, 0.26, 2, 0.012), M.leather);
      lever.position.set(0, 0.0, 0.13);
      const btn = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.02, 8), M.alu);
      btn.rotation.x = Math.PI / 2;
      btn.position.set(0, 0, 0.265);
      this.handbrake.add(lever, btn);
      this.group.add(piv);
    }

    // ── driver figure ──
    {
      const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.16, 0.32, 4, 12), M.shirt);
      torso.scale.set(1.15, 1, 0.75);
      torso.position.copy(P(-0.37, 0.86, 2.58));
      torso.rotation.x = 0.22;
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.1, 16, 12), M.skin);
      head.scale.set(0.85, 1.05, 1);
      head.position.copy(P(-0.37, 1.17, 2.43));
      const hair = new THREE.Mesh(new THREE.SphereGeometry(0.104, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.55), M.hair);
      hair.scale.set(0.86, 1.05, 1.02);
      hair.position.copy(head.position).add(_v.set(0, 0.012, 0.01));
      hair.rotation.x = 0.35;
      const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.05, 0.1, 10), M.skin);
      neck.position.copy(P(-0.37, 1.07, 2.5));
      this.driver.add(torso, head, hair, neck);
      // arms: shoulder → hands at 10-and-2
      const wc = P(-0.37, 0.85, 1.87);
      for (const sx of [-1, 1]) {
        const sh = P(-0.37 + sx * 0.2, 1.02, 2.52);
        const hand = wc.clone().add(_v.set(sx * 0.16, 0.08, 0.03));
        const elbow = sh.clone().lerp(hand, 0.5).add(_v.set(sx * 0.06, -0.12, 0));
        for (const [a, c] of [[sh, elbow], [elbow, hand]]) {
          const len = a.distanceTo(c);
          const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.045, len, 3, 8), M.shirt);
          arm.position.copy(a).lerp(c, 0.5);
          arm.quaternion.setFromUnitVectors(_v.set(0, 1, 0), c.clone().sub(a).normalize());
          this.driver.add(arm);
        }
        const hm = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 8), M.skin);
        hm.position.copy(hand);
        this.driver.add(hm);
      }
      collapse(this.driver);
      this.driver.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) o.castShadow = true;
      });
      this.group.add(this.driver);
    }
    this.group.add(this.detail);
  }

  update(tel: VehicleTelemetry, dt: number): void {
    // steering wheel: clockwise (seen by the driver) for positive steer
    this.steer.rotation.z = (-tel.steer * this.spec.steeringWheelLock) / 2;
    // needles: clockwise from 12 o'clock; -135° at zero
    const kmh = Math.min(Math.abs(tel.speed) * 3.6, 250);
    this.speedNeedle.rotation.z = -((-135 + (kmh / 240) * 270) * Math.PI) / 180;
    const rpm = Math.min(Math.max(tel.engineRunning ? tel.rpm : 0, 0), 7400);
    this.rpmNeedle.rotation.z = -((-135 + (rpm / 7000) * 270) * Math.PI) / 180;
    // tell-tales
    const ind = tel.indicators;
    const lit = tel.indicatorLit;
    let mask = 0;
    if (lit && (ind === 'left' || ind === 'hazard')) mask |= 1;
    if (lit && (ind === 'right' || ind === 'hazard')) mask |= 2;
    if (tel.headlights) mask |= 4;
    if (tel.handbrake > 0.1) mask |= 8;
    if (!tel.engineRunning) mask |= 16;
    if (tel.gear === 0) mask |= 32;
    this.tell.set(mask);
    this.dialMat.color.setScalar(this.night || tel.headlights ? 1 : 0.72);
    // gear lever (H pattern, travels through neutral)
    const [tx, ty] = gate(tel.gear, this.spec.gearRatios.length);
    const step = Math.min(1, dt * 14);
    if (Math.abs(this.gx - tx) > 0.02) {
      if (Math.abs(this.gy) > 0.02) this.gy -= Math.sign(this.gy) * Math.min(Math.abs(this.gy), step);
      else this.gx += Math.sign(tx - this.gx) * Math.min(Math.abs(tx - this.gx), step);
    } else {
      this.gx = tx;
      this.gy += Math.sign(ty - this.gy) * Math.min(Math.abs(ty - this.gy), step);
    }
    this.gear.rotation.set(-this.gy * 0.28, 0, -this.gx * 0.2);
    this.handbrake.rotation.x = -(0.08 + tel.handbrake * 0.5);
    const ped = [tel.clutch, tel.brake, tel.throttle];
    for (let i = 0; i < 3; i++) this.pedals[i].rotation.x = -0.35 + ped[i] * 0.3;
  }

  setNight(on: boolean): void {
    this.night = on;
  }

  dispose(): void {
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) m.geometry.dispose();
    });
    for (const m of this.mats) m.dispose();
    for (const t of this.textures) t.dispose();
  }
}

/** H-pattern gate position [column, forward(+1)/back(-1)] for a gear. */
function gate(g: number, n: number): [number, number] {
  if (g === 0) return [0, 0];
  if (g < 0) return n >= 6 ? [-2, 1] : [Math.ceil(n / 2) - 1 + (n % 2 ? 0 : 1), n % 2 ? -1 : 1];
  const col = Math.ceil(g / 2) - 2; // 1/2 → -1, 3/4 → 0, 5/6 → 1
  return [col, g % 2 ? 1 : -1];
}

/** Merge the direct mesh children of a group into one mesh per material (static parts). */
function collapse(g: THREE.Group): void {
  const byMat = new Map<THREE.Material, THREE.BufferGeometry[]>();
  for (const c of [...g.children]) {
    const m = c as THREE.Mesh;
    if (!m.isMesh || Array.isArray(m.material)) continue;
    m.updateMatrix();
    const geo = m.geometry.clone().applyMatrix4(m.matrix);
    let l = byMat.get(m.material);
    if (!l) byMat.set(m.material, (l = []));
    l.push(geo);
    m.geometry.dispose();
    g.remove(m);
  }
  for (const [mat, list] of byMat) g.add(new THREE.Mesh(mergeAll(list), mat));
}
