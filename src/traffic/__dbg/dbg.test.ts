import { it } from 'vitest';
import { TrafficSim } from '../sim';
import { ActorRegistry } from '../../sim/actors';
import { buildTown } from '../testgraph';
it('sweep', () => {
  for (const lht of [false, true]) for (let seed = 20; seed < 32; seed++) {
    const g = buildTown((x, z) => 6 * Math.sin(x / 90) + 3 * Math.cos(z / 70));
    const actors = new ActorRegistry();
    const sim = new TrafficSim({ graph: g, actors, leftHandTraffic: lht, styles: [{ halfLength: 2.1, halfWidth: 0.9, wheelbase: 2.6, weight: 1, accel: 1, speed: 1 }, { halfLength: 2.6, halfWidth: 1.0, wheelbase: 3.2, weight: 0.3, accel: 0.8, speed: 0.95 }, { halfLength: 4.5, halfWidth: 1.25, wheelbase: 5.5, weight: 0.15, accel: 0.6, speed: 0.85 }], rng: TrafficSim.seeded(seed) });
    sim.target = 40;
    let ov = 0, first = '';
    let maxStuck = 0;
    for (let k = 0; k < 180 * 30; k++) {
      sim.step(1/30, { x: 0, z: 0, visible: () => false });
      const cs = sim.cars;
      for (let i = 0; i < cs.length; i++) { if (cs[i].stuck > maxStuck) maxStuck = cs[i].stuck;
        for (let j = i + 1; j < cs.length; j++) if (TrafficSim.overlap(cs[i], cs[j])) { ov++; if (!first) first = `t=${(k/30).toFixed(1)} ${cs[i].id}@${cs[i].x.toFixed(0)},${cs[i].z.toFixed(0)} ${cs[j].id}@${cs[j].x.toFixed(0)},${cs[j].z.toFixed(0)}`; } }
    }
    console.log(`lht=${lht} seed=${seed} overlaps=${ov} stuckDespawn=${sim.stats.despawnStuck} maxStuck=${maxStuck.toFixed(0)} ${first}`);
  }
});
