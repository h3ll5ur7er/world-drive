// Digital full-throttle launch along the lane in manual-autoclutch; prints a trace every 0.5 s.
(() => {
  const g = window.__game, s = g.session, w = s.world, v = s.vehicle, tel = v.telemetry, ex = v.extra;
  const H = 1 / 120;
  const inp = { ...g.input.poll(0) };
  for (const k in inp) if (typeof inp[k] === 'boolean') inp[k] = false;
  Object.assign(inp, { throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, gearSelect: null, steerAnalog: true, lookX: 0, lookY: 0 });
  const p0 = tel.position, lane = w.nearestRoad(p0.x, p0.z, 60, true), hd = lane.heading;
  const fx = Math.sin(hd), fz = -Math.cos(hd), rx = Math.cos(hd), rz = Math.sin(hd);
  v.setTransmission('manual-autoclutch'); v.teleport(lane.x, lane.z, hd);
  const step = () => { v.setInput(inp); inp.gearSelect = null; inp.shiftUp = false; v.prePhysics(H); s.physics.step(); v.postPhysics(H); };
  inp.brake = 1; for (let i = 0; i < 100; i++) step(); inp.brake = 0;
  const out = []; let last = -9;
  for (let i = 0; i < 1200; i++) {
    v.updateTelemetry(0);
    inp.throttle = 1;
    const p = tel.position, q = tel.quaternion, hx = -2 * (q.x * q.z + q.w * q.y), hz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const err = Math.atan2(hx * fz - hz * fx, hx * fx + hz * fz), lat = (p.x - lane.x) * rx + (p.z - lane.z) * rz;
    inp.steer = Math.max(-0.3, Math.min(0.3, -2 * err - 0.1 * lat));
    if (tel.rpm > 5800 && tel.gear < 6 && i * H - last > 0.8) { inp.shiftUp = true; last = i * H; }
    if (i % 30 === 0) out.push(`${(i * H).toFixed(1)} v=${(tel.speed * 3.6).toFixed(1)} g=${tel.gear} rpm=${tel.rpm.toFixed(0)} e=${ex.clutchEngagement.toFixed(2)} sr=${tel.wheels[0].slipRatio.toFixed(2)},${tel.wheels[1].slipRatio.toFixed(2)} sk=${tel.wheels[0].skid.toFixed(2)} surf=${tel.wheels.map((x) => x.surface).join('')} load=${Array.from(ex.wheelLoad).map((x) => (x / 1000).toFixed(1)).join(',')} lat=${lat.toFixed(2)} imp=${tel.impact.toFixed(1)} y=${p.y.toFixed(2)}`);
    step();
  }
  return out.join('\n');
})()
