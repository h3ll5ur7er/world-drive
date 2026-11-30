// Cruise at 50 km/h with the right wheels off the road (straddling the ribbon edge); per-wheel trace.
(() => {
  const g = window.__game, s = g.session, w = s.world, v = s.vehicle, tel = v.telemetry, ex = v.extra;
  const H = 1 / 120;
  const inp = { ...g.input.poll(0) };
  for (const k in inp) if (typeof inp[k] === 'boolean') inp[k] = false;
  Object.assign(inp, { throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, gearSelect: null, steerAnalog: false, lookX: 0, lookY: 0 });
  const p0 = tel.position, lane = w.nearestRoad(p0.x, p0.z, 60, true), hd = lane.heading;
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const fx = Math.sin(hd), fz = -Math.cos(hd), rx = Math.cos(hd), rz = Math.sin(hd);
  let dR = 0; for (let d = 0; d < 15; d += 0.05) { w.sample(lane.x + rx * d, lane.z + rz * d, hit, lane.y + 1); if (!hit.onRoad) { dR = d; break; } }
  const prof = []; for (let d = dR - 0.6; d < dR + 0.6; d += 0.1) { w.sample(lane.x + rx * d, lane.z + rz * d, hit, lane.y + 1); prof.push(`${d.toFixed(1)}:${(hit.height - lane.y).toFixed(3)}/${hit.ny.toFixed(2)}`); }
  v.setTransmission('manual-autoclutch'); v.teleport(lane.x + rx * (dR - 0.3) - fx * 40, lane.z + rz * (dR - 0.3) - fz * 40, hd);
  const step = () => { v.setInput(inp); inp.gearSelect = null; v.prePhysics(H); s.physics.step(); v.postPhysics(H); };
  inp.brake = 1; for (let i = 0; i < 100; i++) step(); inp.brake = 0; inp.gearSelect = 3; step();
  const sp = 50 / 3.6; v.body.setLinvel({ x: fx * sp, y: 0, z: fz * sp }, true); for (let i = 0; i < 4; i++) ex.wheelOmega[i] = sp / 0.316;
  const out = [prof.join(' ')];
  for (let i = 0; i < 360; i++) {
    v.updateTelemetry(0); inp.throttle = tel.speed * 3.6 < 50 ? 0.5 : 0;
    if (i % 6 === 0) out.push(`${(i * H).toFixed(2)} N=${Array.from(ex.wheelLoad).map((x) => (x / 1000).toFixed(1))} sg=${Array.from(v.sGeo).map((x) => x.toFixed(3))} ny=${Array.from(v.nY).map((x) => x.toFixed(2))} nlat=${[0, 1, 2, 3].map((k) => (v.nX[k] * rx + v.nZ[k] * rz).toFixed(2))} vy=${v.body.linvel().y.toFixed(2)} lat=${((tel.position.x - lane.x) * rx + (tel.position.z - lane.z) * rz).toFixed(2)}`);
    step();
  }
  return out.join('\n');
})()
