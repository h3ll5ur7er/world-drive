import { beforeAll, describe, expect, test } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { Surface, type GroundSampler } from '../core/types';
import { FnGround, initRapier, neutralInput, slopeNorth, type HeightFn } from '../vehicle/testutil';
import { RUN_SPEED, WALK_SPEED, Walker } from './index';

const DT = 1 / 60;

beforeAll(async () => {
  await initRapier();
});

interface Rig {
  walker: Walker;
  world: RAPIER.World;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  input: ReturnType<typeof neutralInput>;
  run(sec: number, each?: () => void): void;
}

function rig(ground: GroundSampler, build?: (w: RAPIER.World) => void, at = { x: 0, z: 0, heading: 0, y: 0 }, camera = true): Rig {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  build?.(world);
  world.step(); // broad phase knows the static colliders
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.3, 200000);
  const walker = new Walker({ scene, rapier: RAPIER, physics: world, ground, camera: cam }, new THREE.Vector3());
  walker.driveCamera = camera;
  walker.enter(at.x, at.z, at.heading, at.y);
  const input = neutralInput();
  return {
    walker,
    world,
    scene,
    camera: cam,
    input,
    run(sec, each) {
      const n = Math.round(sec / DT);
      for (let i = 0; i < n; i++) {
        each?.();
        walker.update(input, DT);
      }
    },
  };
}

const flat = () => new FnGround(() => 0);
/** wall: fixed cuboid collider centred at (x, y, z) with half extents */
const box = (x: number, y: number, z: number, hx: number, hy: number, hz: number) => (w: RAPIER.World) => {
  w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z));
};

describe('Walker movement', () => {
  test('walks at 1.5 m/s and runs at 4.5 m/s (keyboard)', () => {
    const r = rig(flat());
    r.input.throttle = 1;
    r.run(2);
    expect(r.walker.speed).toBeCloseTo(WALK_SPEED, 2);
    const z0 = r.walker.position.z;
    r.run(2);
    expect(z0 - r.walker.position.z).toBeCloseTo(2 * WALK_SPEED, 1);
    expect(Math.abs(r.walker.position.x)).toBeLessThan(1e-9);
    r.input.clutch = 1;
    r.run(2);
    expect(r.walker.speed).toBeCloseTo(RUN_SPEED, 2);
    r.input.throttle = 0;
    r.input.clutch = 0;
    r.run(1.5);
    expect(r.walker.speed).toBe(0);
    r.input.brake = 1;
    r.run(1);
    expect(r.walker.speed).toBeLessThan(-0.5); // walking backwards
  });

  test('keyboard steer turns on the spot; analogue stick walks camera-relative', () => {
    const r = rig(flat());
    r.input.steer = 1;
    r.run(0.5);
    expect(r.walker.heading).toBeGreaterThan(0.8); // turned right (east)
    expect(r.walker.position.length()).toBeLessThan(1e-9);
    // stick pushed right: turn to face camera-right and walk there
    const r2 = rig(flat());
    r2.input.steerAnalog = true;
    r2.input.steer = 1;
    r2.run(0.4);
    expect(r2.walker.heading).toBeGreaterThan(1.2);
    expect(r2.walker.position.x).toBeGreaterThan(0.1);
    // full deflection runs
    r2.input.steer = 0;
    r2.input.throttle = 1;
    r2.run(2);
    expect(r2.walker.speed).toBeGreaterThan(RUN_SPEED * 0.95);
  });

  test('stops at a wall (cuboid) and slides along it', () => {
    // wall across the path 5 m north, 0.2 m thick, 3 m tall
    const r = rig(flat(), box(0, 1.5, -5, 10, 1.5, 0.1));
    r.input.throttle = 1;
    r.run(8);
    const z = r.walker.position.z;
    expect(z).toBeGreaterThan(-5 + 0.1 + 0.3 - 0.05);
    expect(z).toBeLessThan(-4.4);
    // facing north-east into the same wall: slides east
    const r2 = rig(flat(), box(0, 1.5, -3, 20, 1.5, 0.1), { x: 0, z: 0, heading: Math.PI / 4, y: 0 });
    r2.input.throttle = 1;
    r2.run(8);
    expect(r2.walker.position.z).toBeGreaterThan(-3 + 0.4 - 0.05);
    expect(r2.walker.position.x).toBeGreaterThan(5);
  });

  test('low frame rate (4 fps): same speed, still stopped by the wall', () => {
    const r = rig(flat(), box(0, 1.5, -8, 10, 1.5, 0.1));
    r.input.throttle = 1;
    for (let i = 0; i < 12; i++) r.walker.update(r.input, 0.25);
    expect(r.walker.speed).toBeCloseTo(WALK_SPEED, 2);
    r.input.clutch = 1;
    for (let i = 0; i < 20; i++) r.walker.update(r.input, 0.25);
    expect(r.walker.position.z).toBeGreaterThan(-8 + 0.4 - 0.05);
  });

  test('stops at a building trimesh', () => {
    // a 4×4×6 m box building as a trimesh (like the world's static chunk meshes), 6 m north
    const build = (w: RAPIER.World) => {
      const x0 = -2, x1 = 2, z0 = -10, z1 = -6, y0 = -1, y1 = 6;
      const v = new Float32Array([x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1, x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1]);
      const idx = new Uint32Array([0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7, 4, 5, 6, 4, 6, 7, 0, 2, 1, 0, 3, 2]);
      w.createCollider(RAPIER.ColliderDesc.trimesh(v, idx));
    };
    const r = rig(flat(), build);
    r.input.throttle = 1;
    r.input.clutch = 1;
    r.run(6);
    expect(r.walker.position.z).toBeGreaterThan(-6 + 0.3 - 0.05);
    expect(r.walker.position.z).toBeLessThan(-5.4);
  });

  test('cannot walk through the parked taxi (dynamic body, group 0x0002)', () => {
    const build = (w: RAPIER.World) => {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0.75, -4));
      w.createCollider(RAPIER.ColliderDesc.cuboid(0.9, 0.7, 2.3).setCollisionGroups((0x0002 << 16) | 0xffff), body);
    };
    const r = rig(flat(), build);
    r.input.throttle = 1;
    r.run(6);
    expect(r.walker.position.z).toBeGreaterThan(-4 + 0.9 + 0.3 - 0.05);
    // AI traffic car: kinematic, membership 0x0004, filter 0x0002 only
    const traffic = (w: RAPIER.World) => {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, 0.75, -4));
      w.createCollider(RAPIER.ColliderDesc.cuboid(0.9, 0.7, 2.3).setCollisionGroups((0x0004 << 16) | 0x0002), body);
    };
    const r2 = rig(flat(), traffic);
    r2.input.throttle = 1;
    r2.run(6);
    expect(r2.walker.position.z).toBeGreaterThan(-4 + 0.9 + 0.3 - 0.05);
  });

  test("the walker's capsule does not push or stop other bodies", () => {
    const r = rig(flat());
    const body = r.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 3, 0));
    r.world.createCollider(RAPIER.ColliderDesc.ball(0.2).setCollisionGroups((0x0002 << 16) | 0xffff), body);
    for (let i = 0; i < 90; i++) {
      r.world.step();
      r.walker.update(r.input, DT);
    }
    expect(body.translation().y).toBeLessThan(-1); // fell straight through the standing figure
  });

  test('climbs a 0.3 m step, not a 1 m wall', () => {
    const step = (h: number): HeightFn => (_x, z) => (z < -2 ? h : 0);
    const r = rig(new FnGround(step(0.3)));
    r.input.throttle = 1;
    r.run(4);
    expect(r.walker.position.z).toBeLessThan(-4);
    expect(r.walker.position.y).toBeCloseTo(0.3, 6);
    const r2 = rig(new FnGround(step(1)));
    r2.input.throttle = 1;
    r2.run(4);
    expect(r2.walker.position.z).toBeGreaterThan(-2.01);
    expect(r2.walker.position.y).toBe(0);
  });

  test('follows a slope, falls down a drop', () => {
    const r = rig(new FnGround(slopeNorth(0.2)));
    r.input.throttle = 1;
    r.run(5);
    const p = r.walker.position;
    expect(p.z).toBeLessThan(-6);
    expect(p.y).toBeCloseTo(-p.z * 0.2, 6);
    // a 3 m drop: falls (not teleported down in one frame) and lands
    const r2 = rig(new FnGround((_x, z) => (z < -1 ? -3 : 0)));
    r2.input.throttle = 1;
    let minVy = 0;
    r2.run(3, () => (minVy = Math.min(minVy, r2.walker.vy)));
    expect(minVy).toBeLessThan(-3);
    expect(r2.walker.position.y).toBe(-3);
    expect(r2.walker.vy).toBe(0);
  });

  test('stays on the bridge deck with a road below; walks under it on the lower level', () => {
    const g = new FnGround(() => 0);
    g.overlay = (x) => (Math.abs(x) < 4 ? 6 : NaN); // deck 6 m up, running north-south
    const r = rig(g, undefined, { x: 0, z: 0, heading: 0, y: 6 });
    r.input.throttle = 1;
    r.run(6);
    expect(r.walker.position.y).toBe(6);
    expect(r.walker.position.z).toBeLessThan(-8);
    // below the bridge: walks east under the deck, staying at 0
    const r2 = rig(g, undefined, { x: -10, z: 0, heading: Math.PI / 2, y: 0 });
    r2.input.throttle = 1;
    r2.run(12);
    expect(r2.walker.position.x).toBeGreaterThan(6);
    expect(r2.walker.position.y).toBe(0);
  });

  test('does not walk onto unloaded ground', () => {
    const g = flat();
    g.available = (_x, z) => z > -3;
    const r = rig(g);
    r.input.throttle = 1;
    r.input.clutch = 1;
    r.run(4);
    expect(r.walker.position.z).toBeGreaterThan(-3);
    expect(r.walker.position.z).toBeLessThan(-2.8);
  });

  test('wades to knee depth, no deeper; walks back out', () => {
    // lake bed falling north: depth = (−z − 2)·0.25 beyond z = −2, water level 0
    const g = new FnGround((_x, z) => (z < -2 ? (z + 2) * 0.25 : 0), (_x, z) => (z < -2 ? Surface.Water : Surface.Grass));
    const wg = Object.assign(g, { waterLevelAt: (_x: number, z: number) => (z < -2 ? 0 : -Infinity) });
    const r = rig(wg);
    r.input.throttle = 1;
    r.run(8);
    const depth = -r.walker.position.y;
    expect(depth).toBeGreaterThan(0.4);
    expect(depth).toBeLessThanOrEqual(0.5 + 1e-9);
    r.input.throttle = 0;
    r.input.brake = 1;
    r.run(4);
    expect(r.walker.position.z).toBeGreaterThan(-2);
  });

  test('deterministic, finite with NaN input, teleport on enter, leave hides the figure', () => {
    const go = () => {
      const r = rig(new FnGround((x, z) => Math.sin(x * 0.3) + Math.cos(z * 0.2)), box(3, 1, -6, 2, 1, 0.5));
      r.input.throttle = 1;
      r.input.steer = 0.3;
      r.run(6);
      return r.walker.position.toArray();
    };
    expect(go()).toEqual(go());

    const r = rig(flat());
    r.input.throttle = NaN;
    r.input.steer = NaN;
    r.input.lookX = NaN;
    r.run(1);
    r.walker.update(r.input, NaN);
    r.walker.update(r.input, Infinity);
    expect(r.walker.position.toArray().every(Number.isFinite)).toBe(true);
    expect([r.camera.position.x, r.camera.position.y, r.camera.position.z].every(Number.isFinite)).toBe(true);

    r.walker.leave();
    expect(r.walker.active).toBe(false);
    expect(r.walker.avatar.visible).toBe(false);
    r.walker.enter(50000, -30000, 1, 0);
    expect(r.walker.active).toBe(true);
    expect(r.walker.position.x).toBe(50000);
    r.input.throttle = 1;
    r.input.steer = 0;
    r.run(1);
    expect(r.walker.position.distanceTo(new THREE.Vector3(50000, 0, -30000))).toBeLessThan(2);
    r.walker.dispose();
    expect(r.scene.children.length).toBe(0);
  });
});

describe('Walker camera', () => {
  test('follows behind and above, lens restored on leave', () => {
    const r = rig(flat());
    r.run(1.5); // past the blend-in
    const c = r.camera.position;
    expect(c.z).toBeGreaterThan(2.8); // behind (south of) a walker facing north
    expect(c.y).toBeGreaterThan(1.6);
    expect(c.y).toBeLessThan(2.4);
    expect(r.camera.fov).toBe(60);
    r.walker.leave();
    expect(r.camera.fov).toBe(70);
    expect(r.camera.near).toBe(0.3);
  });

  test('pulls in in front of a wall behind the walker and stays above the ground', () => {
    const r = rig(flat(), box(0, 2, 2, 10, 2, 0.1));
    r.run(1.5);
    expect(r.camera.position.z).toBeLessThan(2 - 0.1);
    expect(r.camera.position.z).toBeGreaterThan(0.2);
    // hill behind: camera stays above it
    const r2 = rig(new FnGround((_x, z) => (z > 1 ? 2.5 : 0)));
    r2.run(1.5);
    expect(r2.camera.position.y).toBeGreaterThan(2.5 + 0.3);
  });

  test('update cost', () => {
    const r = rig(flat(), box(0, 1.5, -30, 10, 1.5, 0.1));
    r.input.throttle = 1;
    r.input.steer = 0.2;
    r.run(1);
    const t0 = performance.now();
    r.run(10);
    const per = (performance.now() - t0) / 600;
    expect(per).toBeLessThan(0.3);
    console.log(`walker.update: ${(per * 1000).toFixed(1)} µs/frame`);
  });
});
