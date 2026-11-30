/**
 * CarVisual: procedural compact hatchback (body, lamps, wheels, cabin, mirrors,
 * headlight sources, skid marks) driven by VehicleTelemetry.
 */
import * as THREE from 'three';
import type { CarSpec, VehicleTelemetry } from '../core/types';
import { BodyShape } from './shape';
import { buildBody } from './body';
import { Wheels } from './wheels';
import { Interior } from './interior';
import { Mirrors } from './mirrors';
import { SkidMarks } from './skids';
import { grilleTexture, headlightTextures, honeycombTexture, lowBeamCookie, plateTexture, tailTexture } from './textures';

export interface CarVisualOptions {
  color?: THREE.ColorRepresentation;
  mirrors?: boolean;
  /** licence plate text (default 'BE 123456') */
  plate?: string;
}

export class CarVisual {
  readonly group = new THREE.Group();
  /** world-space effects (skid marks, tyre smoke). Auto-attached to the car group's parent on update(). */
  readonly effects = new THREE.Group();
  /** driver's eye in the car frame (cockpit camera can use it) */
  readonly eyeLocal: THREE.Vector3;
  readonly shape: BodyShape;

  private body = new THREE.Group();
  private wheels: Wheels;
  private interior: Interior;
  private mirrors: Mirrors;
  private skids: SkidMarks;
  private mats = new Map<string, THREE.Material>();
  private textures: THREE.Texture[] = [];
  private lamp: Record<'head' | 'tail' | 'brake' | 'reverse' | 'indL' | 'indR', THREE.MeshStandardMaterial>;
  private spots: THREE.SpotLight[] = [];
  private night = false;
  private interiorView = false;
  private mirrorsEnabled: boolean;

  constructor(spec: CarSpec, opts: CarVisualOptions = {}) {
    this.group.name = 'car';
    this.effects.name = 'car-effects';
    this.mirrorsEnabled = opts.mirrors ?? true;
    const shape = (this.shape = new BodyShape(spec));
    const built = buildBody(shape);

    // ── materials ──
    const head = headlightTextures();
    const plate = plateTexture(opts.plate ?? 'BE 123456');
    const grille = grilleTexture();
    const honey = honeycombTexture();
    const tail = tailTexture();
    honey.wrapS = honey.wrapT = THREE.RepeatWrapping;
    this.textures.push(head.map, head.emissive, plate, grille, honey, tail);
    const std = (p: THREE.MeshStandardMaterialParameters) => new THREE.MeshStandardMaterial(p);
    const lampP = { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 };
    this.mats.set(
      'paint',
      new THREE.MeshPhysicalMaterial({ color: opts.color ?? 0xb0151d, metalness: 0.3, roughness: 0.42, clearcoat: 0.55, clearcoatRoughness: 0.1 }),
    );
    this.mats.set(
      'glass',
      new THREE.MeshStandardMaterial({ color: 0x1a2229, metalness: 0.2, roughness: 0.04, transparent: true, opacity: 0.38, depthWrite: false, side: THREE.DoubleSide }),
    );
    this.mats.set('black', std({ color: 0x0f1011, roughness: 0.5, metalness: 0.1 }));
    this.mats.set('seam', std({ color: 0x040404, roughness: 0.9, ...lampP }));
    this.mats.set('under', std({ color: 0x0c0c0d, roughness: 0.95 }));
    this.mats.set('chrome', std({ color: 0xe6eaee, roughness: 0.12, metalness: 1 }));
    this.mats.set('grille', std({ map: grille, roughness: 0.3, metalness: 0.2, ...lampP }));
    this.mats.set('intake', std({ map: honey, roughness: 0.8, ...lampP }));
    this.mats.set('plate', std({ map: plate, roughness: 0.45, ...lampP }));
    this.lamp = {
      head: std({ map: head.map, emissiveMap: head.emissive, emissive: 0xffffff, emissiveIntensity: 0.6, roughness: 0.08, metalness: 0.4, ...lampP }),
      tail: std({ map: tail, emissiveMap: tail, emissive: 0xffffff, emissiveIntensity: 0, roughness: 0.15, ...lampP }),
      brake: std({ color: 0x7a0b0e, emissive: 0xff1508, emissiveIntensity: 0, roughness: 0.15, ...lampP }),
      reverse: std({ color: 0xb9bcc0, emissive: 0xffffff, emissiveIntensity: 0, roughness: 0.1, metalness: 0.3, ...lampP }),
      indL: std({ color: 0xb06a18, emissive: 0xff8c12, emissiveIntensity: 0, roughness: 0.15, ...lampP }),
      indR: std({ color: 0xb06a18, emissive: 0xff8c12, emissiveIntensity: 0, roughness: 0.15, ...lampP }),
    };
    for (const [k, m] of Object.entries(this.lamp)) this.mats.set(k, m);

    // ── interior (needs the eye position before mirrors) ──
    this.interior = new Interior(spec, shape, built.inner);
    this.eyeLocal = this.interior.eye.clone();
    this.mirrors = new Mirrors(shape, this.eyeLocal, built.bucket);

    // ── body meshes, one per material ──
    for (const key of built.bucket.keys()) {
      const g = built.bucket.build(key)!;
      const mat = this.mats.get(key);
      if (!mat) throw new Error(`car: no material for ${key}`);
      const mesh = new THREE.Mesh(g, mat);
      mesh.name = `car-${key}`;
      mesh.castShadow = key === 'paint' || key === 'black' || key === 'under';
      mesh.receiveShadow = key !== 'glass';
      if (key === 'glass') mesh.renderOrder = 2;
      this.body.add(mesh);
    }
    this.group.add(this.body, this.interior.group, this.mirrors.glass);

    this.wheels = new Wheels(spec);
    this.group.add(this.wheels.spin, this.wheels.hub);

    // ── headlight sources (only visible at night) ──
    const cookie = lowBeamCookie();
    this.textures.push(cookie);
    for (const p of built.headlightPos) {
      const s = new THREE.SpotLight(0xfff2dc, 0, 150, 0.6, 0.35, 1.3);
      s.map = cookie;
      s.position.copy(p);
      s.target.position.set(p.x * 1.3, p.y - 0.55, p.z - 30);
      s.visible = false;
      s.castShadow = false;
      this.group.add(s, s.target);
      this.spots.push(s);
    }

    this.skids = new SkidMarks(spec.wheelWidth * 0.45, spec.wheelRadius);
    this.effects.add(this.skids.mesh, this.skids.smoke);

    this.setInteriorView(false);
  }

  update(tel: VehicleTelemetry, dt: number): void {
    this.group.position.copy(tel.position);
    this.group.quaternion.copy(tel.quaternion);
    this.wheels.update(tel);
    this.interior.update(tel, dt);

    // lamps
    const L = this.lamp;
    const lights = tel.headlights;
    L.head.emissiveIntensity = lights ? 2.6 : tel.engineRunning ? 0.35 : 0.02;
    L.tail.emissiveIntensity = lights ? 0.9 : 0.0;
    L.brake.emissiveIntensity = tel.brakeLights ? 4 : lights ? 0.5 : 0;
    L.reverse.emissiveIntensity = tel.reverseLights ? 3 : 0;
    const ind = tel.indicators;
    const lit = tel.indicatorLit;
    L.indL.emissiveIntensity = lit && (ind === 'left' || ind === 'hazard') ? 4 : 0;
    L.indR.emissiveIntensity = lit && (ind === 'right' || ind === 'hazard') ? 4 : 0;
    const spotOn = this.night && lights;
    for (const s of this.spots) s.intensity = spotOn ? this.headlightIntensity : 0;

    // world-space effects
    const parent = this.group.parent;
    if (parent && this.effects.parent !== parent) parent.add(this.effects);
    // teleport: drop marks
    if (tel.position.distanceToSquared(this.lastPos) > 400) this.skids.clear();
    this.lastPos.copy(tel.position);
    this.skids.update(tel, dt);
  }
  private lastPos = new THREE.Vector3(1e9, 0, 0);
  /** candela-ish intensity of each headlight SpotLight at night (tune to the scene exposure) */
  headlightIntensity = 500;

  setInteriorView(on: boolean): void {
    this.interiorView = on;
    this.interior.driver.visible = !on;
    this.interior.detail.visible = on;
    this.mirrors.setLive(on && this.mirrorsEnabled);
  }

  setMirrorsEnabled(on: boolean): void {
    this.mirrorsEnabled = on;
    this.mirrors.setLive(this.interiorView && on);
  }

  renderMirrors(renderer: THREE.WebGLRenderer, scene: THREE.Scene): void {
    if (!this.mirrorsEnabled || !this.interiorView) return;
    this.mirrors.render(renderer, scene, this.group);
  }

  setNight(on: boolean): void {
    this.night = on;
    for (const s of this.spots) s.visible = on;
    this.interior.setNight(on);
  }

  dispose(): void {
    this.group.removeFromParent();
    this.effects.removeFromParent();
    this.body.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) m.geometry.dispose();
    });
    for (const m of this.mats.values()) m.dispose();
    for (const t of this.textures) t.dispose();
    this.wheels.dispose();
    this.interior.dispose();
    this.mirrors.dispose();
    this.skids.dispose();
    for (const s of this.spots) s.dispose();
  }
}
