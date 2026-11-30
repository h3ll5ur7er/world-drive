import { test } from 'vitest';
import { FnGround, initRapier, Sim } from './testutil';
const H = 1 / 120;
function hitStep(R: any, ground: FnGround, kmh: number) {
  const s = new Sim(R, ground, { mode: 'automatic' });
  s.input.brake = 1; s.run(0.3); s.input.brake = 0; s.input.gearSelect = 0; s.run(0.05);
  const v = kmh / 3.6; s.car.body.setLinvel({ x: 0, y: 0, z: -v }, true); for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v / 0.316;
  let maxVy = 0, maxRot = 0, maxAir = 0, pitch = 0; const air = [0, 0, 0, 0]; let r0 = 0;
  const T = 40 / Math.max(v, 5);
  s.run(T, (ss) => { const lv = ss.car.body.linvel(), w = ss.car.body.angvel(); maxVy = Math.max(maxVy, Math.abs(lv.y)); maxRot = Math.max(maxRot, Math.hypot(w.x, w.z));
    const q = ss.car.body.rotation(); pitch = Math.max(pitch, Math.abs(Math.asin(Math.max(-1, Math.min(1, 2 * (q.w * q.x - q.y * q.z)))))); void r0;
    for (let i = 0; i < 4; i++) { air[i] = ss.car.extra.wheelLoad[i] <= 0 ? air[i] + H : 0; maxAir = Math.max(maxAir, air[i]); } });
  return `maxVy ${maxVy.toFixed(2)} maxRot ${maxRot.toFixed(2)} maxPitchDeg ${(pitch * 57.3).toFixed(1)} maxAir ${maxAir.toFixed(3)} vEnd ${(s.speed() * 3.6).toFixed(0)} z ${s.pos().z.toFixed(1)} y ${s.pos().y.toFixed(2)}`;
}
test('steps', async () => {
  const R = await initRapier();
  for (const [hgt, kmh] of [[0.1, 50], [0.1, 80], [0.1, 120], [0.2, 50], [0.2, 80], [0.25, 50], [0.3, 50], [0.3, 80], [1, 50], [1, 80], [-0.1, 80], [-0.3, 80]] as const) {
    const g = new FnGround((_x, z) => (z < -15 ? hgt : 0));
    console.log('step', hgt, kmh, hitStep(R, g, kmh));
  }
  for (const hgt of [0.05, 0.3, 1]) for (const kmh of [50, 80]) {
    const g = new FnGround(() => 0); g.overlay = (_x, z) => (z < -15 && z > -18 ? hgt : NaN);
    console.log('ribbon', hgt, kmh, hitStep(R, g, kmh));
  }
});
