import { test } from 'vitest';
import { FnGround, initRapier, Sim } from './testutil';
test('explore', async () => {
  const R = await initRapier();
  const s = new Sim(R, new FnGround(() => 0), { mode: 'automatic' });
  s.input.brake = 1; s.run(1);
  const t0 = s.car.body.translation(); const rest0 = t0.y;
  s.car.body.setTranslation({ x: t0.x, y: t0.y + 0.3, z: t0.z }, true); s.car.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  let log = '';
  s.run(3, (ss) => { if (ss.steps % 6 === 0) { const c = ss.car as any; log += `${ss.t.toFixed(2)} dy=${(ss.pos().y - rest0).toFixed(3)} vy=${ss.car.body.linvel().y.toFixed(2)} N=${Array.from(c.load as Float64Array).map((v:number)=>v.toFixed(0))} x=${Array.from(c.comp as Float64Array).map((v:number)=>v.toFixed(3))}\n`; } });
  console.log(log);
});
