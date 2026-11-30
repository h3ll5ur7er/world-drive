/**
 * Instanced rendering of traffic cars: one InstancedMesh per body style, one
 * shared material. Per instance: transform, paint colour (aPaint) and light
 * state (aLights: brake, indicator, blink phase, reversing). Lamps glow in the
 * shader, indicators blink on the GPU (no per-frame CPU work for blinking).
 */
import * as THREE from 'three';
import { buildStyles, pickPaint, type BodyStyle } from './models';
import type { SimCar } from './sim';

const M = new THREE.Matrix4();
const Q = new THREE.Quaternion();
const E = new THREE.Euler(0, 0, 0, 'YXZ');
const V = new THREE.Vector3();
const S1 = new THREE.Vector3(1, 1, 1);

export class TrafficRenderer {
  readonly styles: BodyStyle[];
  readonly meshes: THREE.InstancedMesh[] = [];
  readonly material: THREE.MeshStandardMaterial;
  private owners: SimCar[][] = [];
  private paint: THREE.InstancedBufferAttribute[] = [];
  private lights: THREE.InstancedBufferAttribute[] = [];
  private uniforms = { uNight: { value: 0 }, uTime: { value: 0 } };
  private group = new THREE.Group();

  constructor(scene: THREE.Scene, capacity: number, castShadow = true) {
    this.styles = buildStyles();
    const u = this.uniforms;
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.1 });
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uNight = u.uNight;
      sh.uniforms.uTime = u.uTime;
      sh.vertexShader = sh.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
attribute vec3 aMat;
attribute vec3 aPaint;
attribute vec4 aLights;
varying vec3 vMat;
varying vec4 vLights;`,
        )
        .replace(
          '#include <color_vertex>',
          `#include <color_vertex>
vMat = aMat;
vLights = aLights;
if (aMat.x < 0.5) vColor.xyz *= aPaint;`,
        );
      sh.fragmentShader = sh.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uNight;
uniform float uTime;
varying vec3 vMat;
varying vec4 vLights;`,
        )
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = vMat.y;')
        .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = vMat.z;')
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
{
  float part = vMat.x;
  float ind = vLights.y;
  float blink = step(0.5, fract(uTime * 1.5 + vLights.z));
  if (part > 1.5 && part < 2.5) {
    totalEmissiveRadiance += vec3(1.0, 0.93, 0.8) * (uNight * 6.0 + 0.15);
  } else if (part > 2.5 && part < 3.5) {
    totalEmissiveRadiance += vec3(1.0, 0.04, 0.02) * (uNight * 1.5 + vLights.x * 5.0) + vec3(0.9) * vLights.w * 3.0;
  } else if (part > 3.5 && part < 4.5) {
    float on = (ind < -0.5 || ind > 1.5) ? 1.0 : 0.0;
    totalEmissiveRadiance += vec3(1.0, 0.42, 0.04) * on * blink * 6.0;
  } else if (part > 4.5 && part < 5.5) {
    float on = (ind > 0.5) ? 1.0 : 0.0;
    totalEmissiveRadiance += vec3(1.0, 0.42, 0.04) * on * blink * 6.0;
  }
}`,
        );
    };
    mat.customProgramCacheKey = () => 'traffic-car-v1';
    this.material = mat;
    for (const st of this.styles) {
      const g = st.geometry;
      const paint = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
      const lights = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
      paint.setUsage(THREE.DynamicDrawUsage);
      lights.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('aPaint', paint);
      g.setAttribute('aLights', lights);
      const mesh = new THREE.InstancedMesh(g, mat, capacity);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.frustumCulled = false; // instances move every frame; they all live around the player
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      mesh.name = `traffic:${st.name}`;
      this.meshes.push(mesh);
      this.owners.push([]);
      this.paint.push(paint);
      this.lights.push(lights);
      this.group.add(mesh);
    }
    this.group.name = 'traffic';
    scene.add(this.group);
  }

  /** Give a car a render slot (style = car.style) with a paint colour picked from `rnd`. */
  add(car: SimCar, rnd: number): void {
    const k = car.style;
    const mesh = this.meshes[k];
    const owners = this.owners[k];
    if (owners.length >= mesh.instanceMatrix.count) return; // over capacity: invisible
    const slot = owners.length;
    owners.push(car);
    car.slot = slot;
    pickPaint(this.styles[k].palette, rnd, this.paint[k].array as Float32Array, slot * 3);
    (this.lights[k].array as Float32Array)[slot * 4 + 2] = rnd * 7.31 % 1; // blink phase
    this.paint[k].needsUpdate = true;
    mesh.count = owners.length;
  }

  remove(car: SimCar): void {
    const k = car.style;
    const owners = this.owners[k];
    const slot = car.slot;
    if (slot < 0 || owners[slot] !== car) return;
    const last = owners.length - 1;
    if (slot !== last) {
      const o = owners[last];
      owners[slot] = o;
      o.slot = slot;
      const mesh = this.meshes[k];
      const im = mesh.instanceMatrix.array as Float32Array;
      im.copyWithin(slot * 16, last * 16, last * 16 + 16);
      const pa = this.paint[k].array as Float32Array;
      pa.copyWithin(slot * 3, last * 3, last * 3 + 3);
      const la = this.lights[k].array as Float32Array;
      la.copyWithin(slot * 4, last * 4, last * 4 + 4);
      this.paint[k].needsUpdate = true;
    }
    owners.pop();
    car.slot = -1;
    this.meshes[k].count = owners.length;
  }

  setNight(on: boolean): void {
    this.uniforms.uNight.value = on ? 1 : 0;
  }

  /** Write transforms + light states of all cars. `time` drives the indicator blink. */
  update(time: number): void {
    this.uniforms.uTime.value = time;
    for (let k = 0; k < this.meshes.length; k++) {
      const owners = this.owners[k];
      if (owners.length === 0) continue;
      const im = this.meshes[k].instanceMatrix.array as Float32Array;
      const la = this.lights[k].array as Float32Array;
      for (let i = 0; i < owners.length; i++) {
        const c = owners[i];
        E.set(c.pitch, -c.heading, c.roll);
        Q.setFromEuler(E);
        V.set(c.x, c.ry, c.z);
        M.compose(V, Q, S1);
        M.toArray(im, i * 16);
        la[i * 4] = c.brake ? 1 : 0;
        la[i * 4 + 1] = c.indicator;
        la[i * 4 + 3] = c.reversing ? 1 : 0;
      }
      this.meshes[k].instanceMatrix.needsUpdate = true;
      this.lights[k].needsUpdate = true;
    }
  }

  /** Triangles drawn for the current instances (diagnostics). */
  triangles(): number {
    let t = 0;
    for (let k = 0; k < this.meshes.length; k++) t += (this.styles[k].geometry.getAttribute('position').count / 3) * this.meshes[k].count;
    return t;
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const m of this.meshes) {
      m.geometry.dispose();
      m.dispose();
    }
    this.material.dispose();
    this.meshes.length = 0;
  }
}
