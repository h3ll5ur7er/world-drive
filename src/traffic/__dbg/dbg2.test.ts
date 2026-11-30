import { it } from 'vitest';
import { TrafficSim } from '../sim';
import { ActorRegistry } from '../../sim/actors';
import { buildTown } from '../testgraph';
it('stuck', () => {
  for (const [lht, seed] of [[false, 26], [false, 22], [true, 29]] as [boolean, number][]) {
    const g = buildTown((x, z) => 6 * Math.sin(x / 90) + 3 * Math.cos(z / 70));
    const actors = new ActorRegistry();
    const sim = new TrafficSim({ graph: g, actors, leftHandTraffic: lht, styles: [{ halfLength: 2.1, halfWidth: 0.9, wheelbase: 2.6, weight: 1, accel: 1, speed: 1 }, { halfLength: 2.6, halfWidth: 1.0, wheelbase: 3.2, weight: 0.3, accel: 0.8, speed: 0.95 }, { halfLength: 4.5, halfWidth: 1.25, wheelbase: 5.5, weight: 0.15, accel: 0.6, speed: 0.85 }], rng: TrafficSim.seeded(seed) });
    sim.target = 40;
    let n = 0;
    for (let k = 0; k < 180 * 30 && n < 4; k++) {
      sim.step(1/30, { x: 0, z: 0, visible: () => false });
      for (const c of sim.cars) if (Math.abs(c.stuck - 25) < 0.017) {
        n++;
        const jp = c.jp;
        console.log(`lht ${lht} seed ${seed} t=${(k/30).toFixed(1)} car ${c.id} hl ${c.hl} @${c.x.toFixed(1)},${c.z.toFixed(1)} h${(c.heading*57.3).toFixed(0)} gap ${c.gap.toFixed(1)} blk ${c.blocker} lead ${c.leadDist.toFixed(1)} stop ${c.stopGap.toFixed(1)} hold ${c.holding} wait ${c.wait.toFixed(1)} jp ${jp?.node} jd ${c.jDist.toFixed(1)} com ${c.committed} rev ${c.backUp.toFixed(1)} p0 ${c.pieces[0].kind} turn ${jp?.turn.toFixed(2)}`);
        for (const o of sim.cars) if (o !== c && Math.hypot(o.x - c.x, o.z - c.z) < 14) console.log(`    ${o.id} hl ${o.hl} @${o.x.toFixed(1)},${o.z.toFixed(1)} h${(o.heading*57.3).toFixed(0)} v ${o.v.toFixed(1)} stuck ${o.stuck.toFixed(0)} gap ${o.gap.toFixed(1)} blk ${o.blocker} stop ${o.stopGap.toFixed(1)} hold ${o.holding} jp ${o.jp?.node} jd ${o.jDist.toFixed(1)} com ${o.committed} p0 ${o.pieces[0].kind}`);
      }
    }
  }
});
