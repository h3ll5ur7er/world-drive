import { test } from 'vitest';
import { FnGround, initRapier, Sim } from './testutil';
test('kerb', async () => {
  const R = await initRapier();
  const s = new Sim(R, new FnGround((_x, z) => (z < -6 ? 0.12 : 0)));
  s.input.brake = 1; s.run(0.3); s.input.brake = 0;
  let log = '';
  s.run(5, (ss) => { ss.input.throttle = ss.t < 1 ? 0.25 : 0; if (ss.steps % 12 === 0) { const c: any = ss.car; log += `${ss.t.toFixed(2)} z=${ss.pos().z.toFixed(2)} v=${(ss.speed()*3.6).toFixed(1)} N=${Array.from(c.load as Float64Array).map((q: number) => (q / 1000).toFixed(1))} sg=${Array.from(c.sGeo as Float64Array).map((q: number) => q.toFixed(3))} gy=${Array.from(c.gY as Float64Array).map((q: number) => q.toFixed(2))} wall=${c.anyWall} e=${c.engagement.toFixed(2)} rpm=${ss.tel.rpm.toFixed(0)}\n`; } });
  console.log(log);
});
