/**
 * Helpers shared by the parallel- and bay-parking exercises: walking ahead
 * along the street while probing the kerb, static parked cars (visual + fixed
 * collider) seated on the ground.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { CarSpec, GroundHit, VehicleTelemetry, WheelTelemetry } from '../core/types';
import { Surface } from '../core/types';
import { CarVisual } from '../car';
import { DEG, angDiff, carCorners, type Station } from './parkingGeom';
import type { ParkingContext } from './parking';
import type { RoadSpawn } from '../world/roads';

export const PALETTE = [0x2d4f7a, 0x9a9da2, 0x1d1d1f, 0xe8e6df, 0x51606b, 0x8a7a5a, 0x3f5a3a, 0xc8c2b0];

export interface Parked {
  car: CarVisual;
  tel: VehicleTelemetry;
  body: RAPIER.RigidBody;
  corners: Float64Array;
}

/**
 * Walk ahead along the road from the player's position in `step` metre stations,
 * probing the kerb at each. Returns null if the player is not near a road.
 */
export function walkStations(
  ctx: ParkingContext,
  x: number,
  z: number,
  kerbRight: boolean,
  hit: GroundHit,
  count: number,
  step: number,
): Station[] | null {
  const road = ctx.nearestRoad(x, z, 40, true) ?? ctx.nearestRoad(x, z, 40, false);
  if (!road) return null;
  const streetsOnly = ctx.nearestRoad(x, z, 40, true) !== null;
  const stations: Station[] = [];
  let px = road.x, pz = road.z, ph = road.heading;
  stations.push(probeStation(ctx, road.x, road.z, road.y, road.heading, kerbRight, hit));
  for (let i = 1; i < count; i++) {
    const qx = px + Math.sin(ph) * step, qz = pz - Math.cos(ph) * step;
    // `r.dist` is measured to the centreline; what matters is that the lane point continues our lane
    // (on wide roads the lane itself is > 1.5 m from the centreline). At junctions nearestRoad can
    // return the crossing road or the other lane: then probe a little to each side and re-acquire our
    // lane (that station is not used for a stretch, since the lane jumped).
    let r: RoadSpawn | null = null;
    let jumped = false;
    for (let k = 0; k < 3 && !r; k++) {
      const off = k === 0 ? 0 : k === 1 ? 1.5 : -1.5;
      const ox = qx + Math.cos(ph) * off, oz = qz + Math.sin(ph) * off;
      const c = ctx.nearestRoad(ox, oz, 4, streetsOnly);
      if (!c || c.cls === 'track' || Math.abs(angDiff(c.heading, ph)) > 20 * DEG) continue;
      const d = Math.hypot(c.x - qx, c.z - qz);
      if (d <= 1.5) r = c;
      else if (d <= 3.5) {
        r = c;
        jumped = true;
      }
    }
    if (!r) {
      stations.push({ x: qx, z: qz, y: stations[i - 1].y, heading: ph, kerb: NaN });
      px = qx;
      pz = qz;
      continue;
    }
    const s = probeStation(ctx, r.x, r.z, r.y, r.heading, kerbRight, hit);
    if (jumped) s.kerb = NaN;
    stations.push(s);
    px = r.x;
    pz = r.z;
    ph = r.heading;
  }
  return stations;
}

/** Probe the kerb from a lane point. */
export function probeStation(
  ctx: ParkingContext,
  x: number,
  z: number,
  y: number,
  heading: number,
  kerbRight: boolean,
  hit: GroundHit,
): Station {
  const sgn = kerbRight ? 1 : -1;
  const sx = Math.cos(heading) * sgn, sz = Math.sin(heading) * sgn;
  const s: Station = { x, z, y, heading, kerb: NaN };
  // paved roads only (no gravel / forest tracks). RoadSpawn.y is only a hint (it can differ from the
  // rendered surface by up to ~1 m): use the sampled road surface from here on.
  if (!ctx.sample(x, z, hit, y + 1) || !hit.onRoad || hit.surface !== Surface.Asphalt || Math.abs(hit.height - y) > 1.5) return s;
  y = hit.height;
  s.y = y;
  let t = 0.1;
  for (; t < 4.6; t += 0.1) {
    if (!ctx.sample(x + sx * t, z + sz * t, hit, y + 0.5)) return s;
    if (!hit.onRoad) break;
  }
  if (t >= 4.6) return s;
  // refine
  let lo = t - 0.1, hi = t;
  for (let k = 0; k < 6; k++) {
    const m = (lo + hi) / 2;
    ctx.sample(x + sx * m, z + sz * m, hit, y + 0.5);
    if (hit.onRoad) lo = m;
    else hi = m;
  }
  // road height at the edge vs ground just beyond: a big drop means a bridge / wall / embankment
  ctx.sample(x + sx * (lo - 0.05), z + sz * (lo - 0.05), hit, y + 0.5);
  const hr = hit.height;
  ctx.sample(x + sx * (hi + 0.5), z + sz * (hi + 0.5), hit, y + 0.5);
  if (Math.abs(hit.height - hr) > 0.4) return s;
  s.kerb = (lo + hi) / 2;
  return s;
}

/** A static parked car seated on the ground, with a fixed collider; added to `root`. */
export function makeParkedCar(
  ctx: ParkingContext,
  root: THREE.Object3D,
  x: number,
  z: number,
  heading: number,
  yHint: number,
  color: number,
  k: number,
  hit: GroundHit,
): Parked {
  const spec = ctx.spec;
  const R = ctx.rapier;
  const tel = makeStaticTelemetry(spec);
  seatCar(tel, x, z, heading, yHint, spec, ctx, hit);
  const plate = `BE ${100000 + Math.floor(Math.random() * 899999)}`;
  const car = new CarVisual(spec, { color, mirrors: false, plate });
  car.group.name = `parking-car-${k}`;
  // nobody sits in a parked car
  const interior = (car as unknown as { interior?: { driver?: THREE.Object3D } }).interior;
  if (interior?.driver) interior.driver.visible = false;
  car.update(tel, 0);
  root.add(car.group);

  // fixed collider: body box from just above the ground to roof height
  const yRest = -spec.height / 2 + spec.rideHeight;
  const groundLocal = yRest - spec.wheelRadius;
  const top = groundLocal + 1.45;
  const bottom = groundLocal + 0.15;
  const body = ctx.physics.createRigidBody(
    R.RigidBodyDesc.fixed()
      .setTranslation(tel.position.x, tel.position.y, tel.position.z)
      .setRotation({ x: tel.quaternion.x, y: tel.quaternion.y, z: tel.quaternion.z, w: tel.quaternion.w }),
  );
  ctx.physics.createCollider(
    R.ColliderDesc.cuboid(spec.width / 2, (top - bottom) / 2, spec.length / 2)
      .setTranslation(0, (top + bottom) / 2, 0)
      .setFriction(0.6),
    body,
  );
  const corners = carCorners(x, z, heading, spec.length / 2, spec.width / 2, new Float64Array(8));
  return { car, tel, body, corners };
}

export function disposeParked(ctx: ParkingContext, list: Parked[]): void {
  for (const pk of list) {
    pk.car.dispose();
    ctx.physics.removeRigidBody(pk.body);
  }
  list.length = 0;
}

export function makeStaticTelemetry(spec: CarSpec): VehicleTelemetry {
  const wheel = (): WheelTelemetry => ({
    position: new THREE.Vector3(), spin: Math.random() * 6, steer: 0, compression: 0.4, onGround: true, surface: 0,
    slipRatio: 0, slipAngle: 0, skid: 0,
  });
  return {
    spec, position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), velocity: new THREE.Vector3(),
    angularVelocity: new THREE.Vector3(), speed: 0, accelLong: 0, accelLat: 0, rpm: 0, gear: 0, engineRunning: false,
    stalled: false, engineLoad: 0, transmission: 'manual', throttle: 0, brake: 0, clutch: 0, handbrake: 1, steer: 0,
    indicators: 'off', indicatorLit: false, headlights: false, brakeLights: false, reverseLights: false, horn: false,
    wheels: [wheel(), wheel(), wheel(), wheel()], odometer: 0, impact: 0,
  };
}

const _m = new THREE.Matrix4();
const _R = new THREE.Vector3();
const _N = new THREE.Vector3();
const _B = new THREE.Vector3();

/**
 * Seat a car at rest on the ground (same contact-plane fit as Vehicle.teleport):
 * pitch/roll follow the four tyre contact points, wheels touch the surface.
 */
export function seatCar(
  tel: VehicleTelemetry,
  x: number,
  z: number,
  heading: number,
  yHint: number,
  spec: CarSpec,
  ground: { sample(x: number, z: number, out: GroundHit, yHint?: number): boolean },
  hit: GroundHit,
): void {
  const fx = Math.sin(heading), fz = -Math.cos(heading);
  const rx = -fz, rz = fx;
  const mx = [-spec.track / 2, spec.track / 2, -spec.track / 2, spec.track / 2];
  const mz = [-spec.wheelbase / 2, -spec.wheelbase / 2, spec.wheelbase / 2, spec.wheelbase / 2];
  const wx: number[] = [], wy: number[] = [], wz: number[] = [];
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    wx[i] = x + rx * mx[i] - fx * mz[i];
    wz[i] = z + rz * mx[i] - fz * mz[i];
    const ok = ground.sample(wx[i], wz[i], hit, yHint + 1);
    wy[i] = ok && Math.abs(hit.height - yHint) < 2 ? hit.height : yHint;
    sum += wy[i];
  }
  // plane normal from the diagonals (1→2) × (0→3)
  const ax = wx[1] - wx[2], ay = wy[1] - wy[2], az = wz[1] - wz[2];
  const bx = wx[0] - wx[3], by = wy[0] - wy[3], bz = wz[0] - wz[3];
  let nx = by * az - bz * ay, ny = bz * ax - bx * az, nz = bx * ay - by * ax;
  if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
  const l = Math.hypot(nx, ny, nz) || 1;
  nx /= l; ny /= l; nz /= l;
  if (ny < 0.5) { nx = 0; ny = 1; nz = 0; }
  _N.set(nx, ny, nz);
  _R.set(-fz * ny, fz * nx - fx * nz, fx * ny).normalize();
  _B.crossVectors(_R, _N);
  _m.makeBasis(_R, _N, _B);
  tel.quaternion.setFromRotationMatrix(_m);
  const yRest = -spec.height / 2 + spec.rideHeight;
  const lift = spec.wheelRadius - yRest;
  const gy = sum / 4;
  tel.position.set(x + nx * lift, gy + ny * lift, z + nz * lift);
  for (let i = 0; i < 4; i++) {
    tel.wheels[i].position.set(mx[i], yRest, mz[i]).applyQuaternion(tel.quaternion).add(tel.position);
  }
}

/**
 * Draped strip / grid mesh builder in a local (a, u) → world frame. `toX/toZ`
 * map local coordinates to world, `heightAt(x, z)` gives the surface height.
 */
export class DrapeBuilder {
  readonly pos: number[] = [];
  readonly idx: number[] = [];
  constructor(
    private toX: (a: number, u: number) => number,
    private toZ: (a: number, u: number) => number,
    private heightAt: (x: number, z: number) => number,
    private lift: number,
  ) {}

  private vert(a: number, u: number): void {
    const x = this.toX(a, u), z = this.toZ(a, u);
    this.pos.push(x, this.heightAt(x, z) + this.lift, z);
  }

  /** straight strip of half width `hw` from (a0,u0) to (a1,u1), subdivided every ≤ 0.5 m */
  strip(a0: number, u0: number, a1: number, u1: number, hw: number): void {
    const len = Math.hypot(a1 - a0, u1 - u0);
    const n = Math.max(1, Math.ceil(len / 0.5));
    const da = (a1 - a0) / len, du = (u1 - u0) / len;
    const na = -du * hw, nu = da * hw;
    const base = this.pos.length / 3;
    for (let i = 0; i <= n; i++) {
      const a = a0 + ((a1 - a0) * i) / n, u = u0 + ((u1 - u0) * i) / n;
      this.vert(a - na, u - nu);
      this.vert(a + na, u + nu);
    }
    for (let i = 0; i < n; i++) {
      const q = base + i * 2;
      this.idx.push(q, q + 1, q + 2, q + 1, q + 3, q + 2);
    }
  }

  /** rectangle grid [a0,a1] × [u0,u1] with cells ≤ `cell` m */
  grid(a0: number, a1: number, u0: number, u1: number, cell: number): void {
    const na = Math.max(1, Math.ceil(Math.abs(a1 - a0) / cell)) + 1;
    const nu = Math.max(1, Math.ceil(Math.abs(u1 - u0) / cell)) + 1;
    const base = this.pos.length / 3;
    for (let i = 0; i < na; i++)
      for (let j = 0; j < nu; j++) this.vert(a0 + ((a1 - a0) * i) / (na - 1), u0 + ((u1 - u0) * j) / (nu - 1));
    for (let i = 0; i < na - 1; i++)
      for (let j = 0; j < nu - 1; j++) {
        const q = base + i * nu + j;
        this.idx.push(q, q + 1, q + nu, q + 1, q + nu + 1, q + nu);
      }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setIndex(this.idx);
    g.computeVertexNormals();
    return g;
  }
}
