import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_CAR } from '../core/config';
import type { GroundHit, GroundSampler, VehicleTelemetry } from '../core/types';
import { ActorRegistry, makeActor } from '../sim/actors';
import { Traffic } from './index';
import { TrafficSim } from './sim';
import { buildTown } from './testgraph';

const h = (x: number, z: number) => 4 * Math.sin(x / 80) + 2 * Math.cos(z / 60);
const ground: GroundSampler = {
  sample(x: number, z: number, out: GroundHit): boolean {
    const e = 0.05;
    const dx = (h(x + e, z) - h(x - e, z)) / (2 * e), dz = (h(x, z + e) - h(x, z - e)) / (2 * e);
    const l = Math.hypot(dx, 1, dz);
    out.height = h(x, z);
    out.nx = -dx / l; out.ny = 1 / l; out.nz = -dz / l;
    out.onRoad = true;
    return true;
  },
  heightAt: h,
};

function tel(x: number, z: number): VehicleTelemetry {
  return {
    spec: DEFAULT_CAR,
    position: new THREE.Vector3(x, h(x, z) + 0.7, z),
    quaternion: new THREE.Quaternion(),
    velocity: new THREE.Vector3(),
  } as unknown as VehicleTelemetry;
}

function setup(density: 'off' | 'light' | 'normal' | 'busy' = 'normal') {
  const scene = new THREE.Scene();
  const physics = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const actors = new ActorRegistry();
  const player = actors.add(makeActor('player', DEFAULT_CAR.length / 2, DEFAULT_CAR.width / 2));
  const toasts: string[] = [];
  const traffic = new Traffic({
    scene, rapier: RAPIER, physics, graph: buildTown(h), ground, actors, quality: 'high', density,
    leftHandTraffic: false, toast: (t) => toasts.push(t),
  }, { rng: TrafficSim.seeded(5) });
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 2000);
  camera.position.set(0, 3, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  return { scene, physics, actors, player, traffic, camera, toasts };
}

beforeAll(async () => {
  await RAPIER.init();
});

describe('Traffic', () => {
  it('fills to the density target, sits on the ground, bodies only near the player, and cleans up', () => {
    const { scene, physics, actors, traffic, camera } = setup('normal');
    const t = tel(0, 0);
    for (let k = 0; k < 120; k++) {
      traffic.update(t, 1 / 30, camera);
      physics.step();
    }
    expect(traffic.count).toBe(22);
    expect(actors.actors.filter((a) => a.kind === 'car').length).toBe(22);
    const sim = traffic.simulation;
    let near = 0;
    for (const c of sim.cars) {
      expect(Number.isFinite(c.ry + c.pitch + c.roll)).toBe(true);
      if (c.dPlayer < 200) expect(Math.abs(c.ry - h(c.x, c.z))).toBeLessThan(0.15);
      if (c.dPlayer < 80) expect(c.body).not.toBe(null);
      if (c.dPlayer > 95) expect(c.body).toBe(null);
      if (c.body) near++;
    }
    expect(traffic.stats().bodies).toBe(near);
    expect(physics.bodies.len()).toBe(near);
    const st = traffic.stats();
    expect(st.drawCalls).toBeLessThanOrEqual(5);
    expect(st.triangles / st.cars).toBeGreaterThan(300);
    expect(st.triangles / st.cars).toBeLessThan(1500);
    let meshes = 0;
    scene.traverse((o) => { if ((o as THREE.InstancedMesh).isInstancedMesh) meshes++; });
    expect(meshes).toBe(5);

    traffic.clear();
    expect(traffic.count).toBe(0);
    expect(physics.bodies.len()).toBe(0);
    expect(actors.actors.filter((a) => a.kind === 'car').length).toBe(0);
    traffic.setDensity('off');
    for (let k = 0; k < 30; k++) traffic.update(t, 1 / 30, camera);
    expect(traffic.count).toBe(0);
    traffic.setDensity('busy');
    for (let k = 0; k < 60; k++) traffic.update(t, 1 / 30, camera);
    expect(traffic.count).toBe(40);
    traffic.dispose();
    expect(physics.bodies.len()).toBe(0);
    expect(actors.actors.filter((a) => a.kind === 'car').length).toBe(0);
    meshes = 0;
    scene.traverse((o) => { if ((o as THREE.InstancedMesh).isInstancedMesh) meshes++; });
    expect(meshes).toBe(0);
    traffic.update(t, 1 / 30, camera); // no-op after dispose
    physics.free();
  });

  it('a car the player drives into stops and raises one toast per incident; physical contact via Rapier', () => {
    const { physics, player, traffic, camera, toasts } = setup('light');
    const sim = traffic.simulation;
    sim.target = -1; // scripted
    const g = (traffic as unknown as { ctx: { graph: ReturnType<typeof buildTown> } }).ctx.graph;
    const e = g.nearestEdge(50, 0, 10)!.edge; // main road, eastbound lane south of the centreline
    const car = sim.spawnOn(e, 50, 1, 0, 0)!;
    car.hit = 1e9; // parked
    const t = tel(car.x, car.z + 0); // the player right on top of it
    player.x = t.position.x;
    player.z = t.position.z;
    for (let k = 0; k < 10; k++) traffic.update(t, 1 / 30, camera);
    expect(toasts).toEqual(['Collision — you hit another car']);
    expect(car.body).not.toBe(null);
    // the kinematic body is in the physics world where the car is
    physics.step();
    const b = (car.body as { body: RAPIER.RigidBody }).body;
    expect(b.isKinematic()).toBe(true);
    expect(Math.hypot(b.translation().x - car.x, b.translation().z - car.z)).toBeLessThan(0.01);
    // separate, collide again much later → second toast
    t.position.x += 30;
    for (let k = 0; k < 200; k++) traffic.update(t, 1 / 30, camera);
    t.position.x = car.x;
    for (let k = 0; k < 5; k++) traffic.update(t, 1 / 30, camera);
    expect(toasts.length).toBe(1); // car.hit never ran out (parked) → same incident
    car.hit = 0;
    t.position.x += 30;
    for (let k = 0; k < 5; k++) traffic.update(t, 1 / 30, camera);
    t.position.x = car.x;
    for (let k = 0; k < 5; k++) traffic.update(t, 1 / 30, camera);
    expect(toasts.length).toBe(2);
    expect(car.v).toBe(0);
    traffic.dispose();
    physics.free();
  });
});
