/**
 * Shared registry of moving road users (player, AI cars, pedestrians) so the
 * simulations can see each other: AI cars brake for pedestrians and the
 * player, pedestrians wait for cars, etc. Each system owns its actors and
 * updates them in place every frame.
 */
export type ActorKind = 'player' | 'car' | 'pedestrian';

export interface Actor {
  kind: ActorKind;
  x: number;
  y: number;
  z: number;
  /** horizontal velocity, m/s */
  vx: number;
  vz: number;
  /** compass heading, radians: 0 = north (-Z), +π/2 = east (+X) */
  heading: number;
  /** footprint half extents along / across the heading, m (a pedestrian is ~0.3 × 0.3) */
  halfLength: number;
  halfWidth: number;
}

export class ActorRegistry {
  readonly actors: Actor[] = [];

  add(a: Actor): Actor {
    this.actors.push(a);
    return a;
  }

  remove(a: Actor): void {
    const i = this.actors.indexOf(a);
    if (i >= 0) {
      this.actors[i] = this.actors[this.actors.length - 1];
      this.actors.pop();
    }
  }

  /** Appends every actor (except `self`) within `radius` of (x,z) to `out` and returns it. */
  near(x: number, z: number, radius: number, out: Actor[], self?: Actor): Actor[] {
    const r2 = radius * radius;
    const list = this.actors;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a === self) continue;
      const dx = a.x - x;
      const dz = a.z - z;
      if (dx * dx + dz * dz <= r2) out.push(a);
    }
    return out;
  }
}

export function makeActor(kind: ActorKind, halfLength: number, halfWidth: number): Actor {
  return { kind, x: 0, y: 0, z: 0, vx: 0, vz: 0, heading: 0, halfLength, halfWidth };
}
