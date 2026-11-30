import { it } from 'vitest';
import { TrafficSim } from '../sim';
import { ActorRegistry } from '../../sim/actors';
import { buildTown } from '../testgraph';
it('trace', () => {
  const g = buildTown((x, z) => 6 * Math.sin(x / 90) + 3 * Math.cos(z / 70));
  const actors = new ActorRegistry();
  const sim = new TrafficSim({ graph: g, actors, leftHandTraffic: false, styles: [{ halfLength: 2.1, halfWidth: 0.9, wheelbase: 2.6, weight: 1, accel: 1, speed: 1 }, { halfLength: 2.6, halfWidth: 1.0, wheelbase: 3.2, weight: 0.3, accel: 0.8, speed: 0.95 }, { halfLength: 4.5, halfWidth: 1.25, wheelbase: 5.5, weight: 0.15, accel: 0.6, speed: 0.85 }], rng: TrafficSim.seeded(22) });
  sim.target = 40;
  const S = sim as any;
  const last: Record<number, string> = {};
  for (let k = 0; k < 150 * 30; k++) {
    sim.step(1/30, { x: 0, z: 0, visible: () => false });
    if (k / 30 < 125) continue;
    for (const c of sim.cars) if (c.id === 4 || c.id === 28) {
      const st = `com ${c.committed} hold ${c.holding} p0 ${c.pieces[0].kind} jp ${c.jp?.node} blk ${c.blocker}`;
      if (st !== last[c.id]) {
        last[c.id] = st;
        console.log(`t=${(k/30).toFixed(2)} car ${c.id} @${c.x.toFixed(1)},${c.z.toFixed(1)} v ${c.v.toFixed(1)} jd ${c.jDist.toFixed(1)} gap ${c.gap.toFixed(1)} ${st}`);
        if (c.jp) for (let i = 0; i < S.nEntries; i++) { const e = S.entries[i]; if (e.node !== c.jp.node || e.car === c) continue; console.log(`     entry ${e.car?.id} dStop ${e.dStop.toFixed(1)} com ${e.committed} v ${e.car?.v.toFixed(1)} threat ${S.threat(c, c.jp, e, c.jDist)} yields ${S.yields(c, c.jp, e)}`); }
      }
    }
  }
});
