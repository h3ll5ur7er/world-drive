import { test } from 'vitest';
import { FlightModel } from './model';
import { AIRCRAFT } from './specs';
import { syntheticWorld } from './testkit';

test('explore', () => {
  for (const spec of AIRCRAFT) {
    const g = syntheticWorld({ elevation: 0 });
    const m = new FlightModel(spec, g);
    m.placeOnGround(0, 1400, 0);
    console.log(spec.id, 'parked y', m.pos.y.toFixed(3), 'agl', m.telemetry.agl.toFixed(3), 'pitch', m.telemetry.pitch.toFixed(4), 'asleep', m.asleep);
    m.wake();
    m.setEngines(true);
    m.setFlaps(1);
    for (let i = 0; i < 120 * spec.startTime + 10; i++) m.step();
    m.controls.throttle = 1;
    const z0 = m.pos.z;
    let lift = -1, t = 0, liftV = 0;
    let out = '';
    for (; t < 90; t += 1 / 120) {
      if (m.airspeed > spec.rotateSpeed && lift < 0) m.controls.pitch = 0.7;
      m.step();
      if (lift < 0 && !m.wow && m.airborneTPublic() > 0.5) { lift = z0 - m.pos.z; liftV = m.airspeed; m.controls.pitch = 0; }
      if (lift > 0 && m.pos.y > 150 && m.gearLever) { m.setGear(false); m.setFlaps(0); }
      if (Math.abs(t % 10) < 1 / 240) out += ` t${t.toFixed(0)}: V${m.airspeed.toFixed(1)} y${m.pos.y.toFixed(0)} vs${m.vel.y.toFixed(1)} a${(m.alpha * 57.3).toFixed(1)} e${m.elevator.toFixed(2)} x${m.pos.x.toFixed(1)}|`;
    }
    console.log(spec.id, 'liftoff dist', lift.toFixed(0), 'V', liftV.toFixed(1), out, 'crashed', m.crashed, m.crashCause);
    // level
    m.placeInAir(0, 1000, 0, 0, spec.cruiseSpeed * 0.9);
    let maxDy = 0, maxDv = 0;
    for (let i = 0; i < 120 * 60; i++) { m.step(); maxDy = Math.max(maxDy, Math.abs(m.pos.y - 1000)); maxDv = Math.max(maxDv, Math.abs(m.airspeed - spec.cruiseSpeed * 0.9)); }
    console.log(spec.id, 'level thr', m.controls.throttle.toFixed(2), 'dy', maxDy.toFixed(2), 'dv', maxDv.toFixed(2), 'roll', m.telemetry.roll.toFixed(3));
  }
});
