import { test } from 'vitest';
import { initRapier, Sim, FnGround } from '../vehicle/testutil';
import { carById } from './catalog';
import { buildSpec, buildTuning, noUpgrades } from './build';
test.skipIf(!process.env.GARAGE_EXPLORE)('dbg', async () => {
  const R = await initRapier();
  const car = carById(process.env.CAR ?? 'saloon')!;
  const s = new Sim(R, new FnGround(() => 0), { mode: 'automatic', spec: buildSpec(car, noUpgrades()), tuning: buildTuning(car, noUpgrades()) });
  s.run(0.5); s.input.throttle = 1;
  for (let i = 0; i < 20; i++) { s.run(0.5); const t = s.tel; console.log('[d]', s.t.toFixed(1), (t.speed*3.6).toFixed(1), t.gear, t.rpm.toFixed(0), s.car.extra.clutchEngagement?.toFixed(2), t.engineRunning, t.wheels.map(w=>w.slipRatio.toFixed(2)).join(',')); }
});
