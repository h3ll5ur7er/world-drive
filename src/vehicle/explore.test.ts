import { test } from 'vitest';
import { FnGround, initRapier, Sim, slopeNorth } from './testutil';

test('explore', async () => {
  const R = await initRapier();
  for (const grade of [0, 0.15]) {
    const s = new Sim(R, new FnGround(slopeNorth(grade)), { mode: 'manual' });
    s.input.handbrake = 1;
    s.run(1); const p0 = s.pos(); s.run(10); const p = s.pos();
    console.log('grade', grade, 'drift mm', 1000*Math.hypot(p.x - p0.x, p.z - p0.z, p.y - p0.y), 'v', s.car.body.linvel());
  }
  for (const grade of [0, 0.1]) {
    const s = new Sim(R, new FnGround(slopeNorth(grade)), { mode: 'manual' });
    s.input.clutch = 1; s.run(0.5); s.input.gearSelect = 1; s.run(0.1);
    s.input.clutch = 0;
    let log = '';
    s.run(6, (s) => { if (s.steps % 24 === 0) { const c = s.car as any; log += `${s.t.toFixed(2)} ped=${c.clutchPedal.toFixed(2)} e=${c.engagement.toFixed(3)} rpm=${(c.omegaE*9.549).toFixed(0)} v=${(s.speed()*3.6).toFixed(2)} hold=${c.autoHold} integ=${c.idleInteg.toFixed(3)} T=${c.engineT.toFixed(1)}\n`; } });
    console.log('grade', grade, '\n' + log);
  }
});
