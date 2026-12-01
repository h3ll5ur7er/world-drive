import { test } from 'vitest';
import { initRapier } from '../vehicle/testutil';
import { CARS } from './catalog';
import { buildSpec, buildTuning, noUpgrades } from './build';
import { measureAccel, measureBrake, measureCornering, measureLaneChange } from './measure';

test.skipIf(!process.env.GARAGE_EXPLORE)('explore', async () => {
  const R = await initRapier();
  const only = process.env.CARS?.split(',');
  for (const car of CARS) {
    if (only && !only.includes(car.id)) continue;
    const up = noUpgrades();
    const spec = buildSpec(car, up), tun = { ...buildTuning(car, up), ...JSON.parse(process.env.TUNE ?? '{}') };
    const t0 = Date.now();
    const a = measureAccel(R, spec, tun);
    const b = measureBrake(R, spec, tun);
    const c = measureCornering(R, spec, tun);
    const l = measureLaneChange(R, spec, tun);
    console.log(`[x] ${car.id.padEnd(7)} 0-100 ${a.t100.toFixed(2)} 0-200 ${a.t200.toFixed(1)} vmax ${a.vmax.toFixed(0)} slip ${a.launchSlip.toFixed(2)} | brake ${b.dist.toFixed(1)} drift ${b.drift.toFixed(2)} yaw ${b.yawDeg.toFixed(1)} | lat ${c.latG.toFixed(3)} | lane slip ${l.slipDeg.toFixed(1)} yaw ${l.yaw.toFixed(2)} up ${l.minUp.toFixed(2)} v ${l.kmh.toFixed(0)} | ${(Date.now() - t0) / 1000}s`);
  }
}, 600_000);
