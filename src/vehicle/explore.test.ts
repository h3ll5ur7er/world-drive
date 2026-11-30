import { test } from 'vitest';
import { FnGround, initRapier, Sim } from './testutil';
const edge = (x: number) => { const a = Math.abs(x); return a < 3.5 ? 0 : a > 3.6 ? -0.16 : -1.6 * (a - 3.5); };
function drop(R: any, tuning?: any, hgt = 0.3, pitch = 0) {
  const s = new Sim(R, new FnGround(() => 0), { mode: 'automatic', tuning });
  s.input.brake = 1; s.run(1);
  const t0 = s.car.body.translation(); const rest = t0.y;
  if (pitch) { s.car.body.setAngvel({ x: pitch, y: 0, z: 0 }, true); } else { s.car.body.setTranslation({ x: t0.x, y: t0.y + hgt, z: t0.z }, true); s.car.body.setLinvel({ x: 0, y: 0, z: 0 }, true); }
  const ys: number[] = [];
  s.run(4, (ss) => { ys.push(pitch ? ss.car.body.rotation().x : ss.pos().y - rest); });
  let cross = 0, sign = 0, maxUp = 0, minD = 0, landed = false;
  for (let i = 0; i < ys.length; i++) { const y = ys[i]; if (y < 0) landed = true; if (landed) maxUp = Math.max(maxUp, y); minD = Math.min(minD, y); const sg = y > 0.001 ? 1 : y < -0.001 ? -1 : 0; if (sg && sg !== sign) { if (sign) cross++; sign = sg; } }
  let settle = ys.length; while (settle > 0 && Math.abs(ys[settle - 1]) < 0.005) settle--;
  return { crossings: cross, reboundAboveRest: +maxUp.toFixed(3), maxCompress: +minD.toFixed(3), settleS: +(settle / 120).toFixed(2) };
}
function cross(R: any, angDeg: number, kmh: number, up: boolean, tuning?: any) {
  const ang = angDeg * Math.PI / 180;
  const heading = up ? -ang : ang; // east-ish when down (leave road at x=+3.5), west-ish when up
  const x0 = up ? 3.6 + 4 * Math.sin(ang) + 2 : 0;
  const s = new Sim(R, new FnGround((x) => edge(x)), { mode: 'automatic', x: x0, z: 0, heading, tuning });
  s.input.brake = 1; s.run(0.3); s.input.brake = 0; s.input.gearSelect = 0; s.run(0.1);
  const v = kmh / 3.6; const fx = Math.sin(heading), fz = -Math.cos(heading);
  s.car.body.setLinvel({ x: fx * v, y: 0, z: fz * v }, true);
  for (let i = 0; i < 4; i++) s.car.extra.wheelOmega[i] = v / 0.316;
  const air = [0, 0, 0, 0]; let maxAir = 0, sumA2 = 0, n = 0, maxA = 0, prevVy = 0, maxW = 0;
  const T = (4 + 6) / v + 0.5;
  s.run(T, (ss) => {
    const vy = ss.car.body.linvel().y; const a = (vy - prevVy) * 120; prevVy = vy; if (ss.steps > 45) { sumA2 += a * a; n++; maxA = Math.max(maxA, Math.abs(a)); }
    const w = ss.car.body.angvel(); maxW = Math.max(maxW, Math.hypot(w.x, w.z));
    const c: any = ss.car; for (let i = 0; i < 4; i++) { if (ss.car.extra.wheelLoad[i] <= 0 && c.sGeo[i] < c.travel - 0.01) air[i] += 1 / 120; else air[i] = 0; maxAir = Math.max(maxAir, air[i]); }
  });
  const r = s.car.body.rotation(); const hd = Math.atan2(2 * (r.w * r.y + r.x * r.z), 1 - 2 * (r.y * r.y + r.z * r.z));
  const h0 = Math.atan2(-Math.sin(heading) * 0, 1); void h0;
  return { maxAir: +maxAir.toFixed(3), rmsAyG: +(Math.sqrt(sumA2 / n) / 9.81).toFixed(2), maxAyG: +(maxA / 9.81).toFixed(1), maxRollPitchRate: +maxW.toFixed(2), vEnd: +(s.speed() * 3.6).toFixed(1) };
}
import { makeTuning } from './tuning';
import { DEFAULT_CAR } from '../core/config';
function variant(o: { env?: number; digr?: number; bt?: number; zb?: number; zr?: number; knee?: number; dig?: number; bs?: number; bsZone?: number; bsReb?: number; kt?: number; ct?: number }) {
  const base = makeTuning(DEFAULT_CAR);
  const crit = (k: number, m: number) => 2 * Math.sqrt(k * m);
  const mF = DEFAULT_CAR.mass * 0.6 / 2, mR = DEFAULT_CAR.mass * 0.4 / 2;
  const t: any = {};
  if (o.zb !== undefined) { t.damperBumpFront = o.zb * crit(base.springFront, mF); t.damperBumpRear = o.zb * crit(base.springRear, mR); }
  if (o.zr !== undefined) { t.damperReboundFront = o.zr * crit(base.springFront, mF); t.damperReboundRear = o.zr * crit(base.springRear, mR); }
  if (o.knee !== undefined) t.damperKnee = o.knee;
  if (o.dig !== undefined) t.damperDigressive = o.dig;
  if (o.digr !== undefined) t.damperDigressiveRebound = o.digr;
  if (o.bt !== undefined) t.bumpTravel = o.bt;
  if (o.env !== undefined) t.envelopeSlope = o.env;
  if (o.bs !== undefined) t.bumpStopRate = o.bs;
  if (o.bsZone !== undefined) t.bumpStopZone = o.bsZone;
  if (o.bsReb !== undefined) t.bumpStopRebound = o.bsReb;
  if (o.kt !== undefined) t.tyreStiffness = o.kt;
  if (o.ct !== undefined) t.tyreDamping = o.ct;
  return t;
}
const V: any = JSON.parse(process.env.VARIANTS ?? '[{}]');
test('explore', async () => {
  const R = await initRapier();
  for (const o of V) {
    const tu = variant(o);
    let worstAir = 0, worstRms = 0, worstMax = 0; const rows: string[] = [];
    for (const up of [false, true]) for (const ang of [20, 45, 90]) for (const kmh of [30, 50]) { const c = cross(R, ang, kmh, up, tu); worstAir = Math.max(worstAir, c.maxAir); worstRms = Math.max(worstRms, c.rmsAyG); worstMax = Math.max(worstMax, c.maxAyG); rows.push(`${up ? 'U' : 'D'}${ang}/${kmh}:${c.maxAir}`); }
    console.log('small', JSON.stringify(drop(R, tu, 0.04)), 'pitch', JSON.stringify(drop(R, tu, 0, 0.4)));
    console.log('V', JSON.stringify(o), 'drop', JSON.stringify(drop(R, tu)), 'air', worstAir, 'rms', worstRms, 'max', worstMax, rows.join(' '));
  }
});
