import { test } from 'vitest';
import { initRapier, Sim, FnGround } from '../vehicle/testutil';
import { carById } from './catalog';
import { buildSpec, buildTuning, noUpgrades } from './build';
test.skipIf(!process.env.GARAGE_EXPLORE)('dbg', async () => {
  const R = await initRapier();
  const car = carById(process.env.CAR ?? 'saloon')!;
  const s = new Sim(R, new FnGround(() => 0), { mode: 'automatic', spec: buildSpec(car, noUpgrades()), tuning: buildTuning(car, noUpgrades()) });
  s.run(0.5); s.input.throttle = 1;
  const N = Number(process.env.N ?? 20), DT = Number(process.env.DT ?? 0.5); s.run(Number(process.env.T0 ?? 0)); for (let i = 0; i < N; i++) { s.run(DT); const t = s.tel; console.log('[d]', s.t.toFixed(1), (t.speed*3.6).toFixed(1), t.gear, t.rpm.toFixed(0), s.car.extra.clutchEngagement?.toFixed(2), t.engineRunning, (s.car as any).engineT?.toFixed(0), (s.car as any).autoEng?.toFixed(2), (s.car as any).shiftT?.toFixed(2), t.wheels.map(w=>w.slipRatio.toFixed(2)).join(',')); }
});
