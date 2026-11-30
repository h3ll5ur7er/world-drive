import { test } from 'vitest';
import { FnGround, initRapier, Sim } from './testutil';
const edge = (x: number) => { const a = Math.abs(x); return a < 3.5 ? 0 : a > 3.6 ? -0.16 : -1.6 * (a - 3.5); };
test('trace', async () => {
  const R = await initRapier();
  const tuning: any = JSON.parse(process.env.TU ?? '{}');
  for (const [ang, kmh, up] of [[20, 30, true]] as const) {
  const a = ang * Math.PI / 180, heading = up ? -a : a, x0 = up ? 3.6 + 4 * Math.sin(a) + 2 : 0;
  const s = new Sim(R, new FnGround((x) => edge(x)), { mode: 'automatic', x: x0, heading, tuning });
  s.input.brake = 1; s.run(0.3); s.input.brake = 0; s.input.gearSelect = 0; s.run(0.1);
  const v = kmh / 3.6; s.car.body.setLinvel({ x: Math.sin(heading) * v, y: 0, z: -Math.cos(heading) * v }, true);
  for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v / 0.316;
  let log = '';
  s.run(1.6, (ss) => { if (ss.steps % 3 === 0) { const c = ss.car as any; const p = ss.pos(); log += `${ss.t.toFixed(3)} x=${p.x.toFixed(2)} y=${p.y.toFixed(3)} vy=${ss.car.body.linvel().y.toFixed(2)} N=${Array.from(c.load as Float64Array).map((q:number)=>(q/1000).toFixed(1))} x=${Array.from(c.comp as Float64Array).map((q:number)=>q.toFixed(3))} sg=${Array.from(c.sGeo as Float64Array).map((q:number)=>q.toFixed(3))} w=${ss.car.body.angvel().x.toFixed(2)},${ss.car.body.angvel().z.toFixed(2)}\n`; } });
  console.log(ang, kmh, up, '\n' + log);
  }
});
