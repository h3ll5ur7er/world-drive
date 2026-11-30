import { test } from 'vitest';
import { FnGround, initRapier, Sim } from './testutil';
import { Surface } from '../core/types';
const T: any = JSON.parse(process.env.TU ?? '{}');
test('traction', async () => { (globalThis as any).ls = -9;
  const R = await initRapier();
  // launch
  { const s = new Sim(R, new FnGround(() => 0), { tuning: T }); s.input.brake = 1; s.run(0.3); s.input.brake = 0; s.input.throttle = 1;
    let t50 = -1, sk = 0, n = 0, log = '';
    s.run(8, (ss) => { const t = ss.tel; if (t.rpm > 6000 && t.gear < 6 && ss.t - (globalThis as any).ls > 0.8) { ss.input.shiftUp = true; (globalThis as any).ls = ss.t; } for (const w of t.wheels) { sk += w.skid; n++; }
      if (ss.steps % 24 === 0) { const c = ss.car as any; log += `${ss.t.toFixed(1)} v=${(t.speed*3.6).toFixed(1)} g=${t.gear} rpm=${t.rpm.toFixed(0)} e=${c.engagement.toFixed(2)} tcs=${c.tcs.toFixed(2)} sr=${t.wheels[0].slipRatio.toFixed(2)} skid=${t.wheels[0].skid.toFixed(2)} acc=${t.accelLong.toFixed(2)}\n`; }
      if (t.speed * 3.6 >= 50 && t50 < 0) t50 = ss.t - 0.3; });
    console.log('launch 0-50', t50.toFixed(2), 'meanSkid', (sk / n).toFixed(3)); console.log(log); }
  // brake 50-0 digital
  { const s = new Sim(R, new FnGround(() => 0), { mode: 'manual', tuning: T }); const v0 = 50 / 3.6; s.run(0.3); s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true); for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / 0.316;
    const z0 = s.pos().z; s.input.brake = 1; s.run(5, (ss) => ss.car.body.linvel().z > -0.03); console.log('brake 50-0 digital', (z0 - s.pos().z).toFixed(2)); }
  // digital steer corners
  for (const surf of [Surface.Asphalt, Surface.Grass]) for (const kmh of [30, 40, 50]) {
    const s = new Sim(R, new FnGround(() => 0, () => surf), { tuning: T }); const v0 = kmh / 3.6;
    s.run(0.3); s.input.gearSelect = kmh > 35 ? 3 : 2; s.run(0.05); s.car.body.setLinvel({ x: 0, y: 0, z: -v0 }, true); for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v0 / 0.316;
    let la = 0, yaw = 0, sp = 0, n = 0, sa = 0;
    s.run(5, (ss) => { const k = ss.tel.speed * 3.6; ss.input.throttle = k < kmh - 1 ? 1 : 0; ss.input.steer = ss.t > 0.5 ? 1 : 0; ss.input.steerAnalog = false;
      if (ss.t > 3) { ss.car.updateTelemetry(0); la += ss.tel.accelLat; yaw += ss.car.body.angvel().y; sp += ss.tel.speed; sa += ss.tel.wheels[0].slipAngle; n++; } });
    console.log('corner', surf, kmh, 'lat', (la / n).toFixed(2), 'R', Math.abs(sp / yaw).toFixed(1), 'kmh', (sp / n * 3.6).toFixed(1), 'steer', s.tel.steer.toFixed(2), 'slipF', (sa / n).toFixed(3), 'skidF', s.tel.wheels[0].skid.toFixed(2));
  }
});
