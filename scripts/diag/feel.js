// Vehicle feel diagnostics on the real world (fast-forwarded physics, no rendering).
// Usage: node scripts/play.mjs "http://127.0.0.1:5173/?autostart&q=low#46.7460,7.6215" "ready;;wait:6000;;evalfile:scripts/diag/feel.js" --w=320 --h=180 --novite
// Scenarios: drop test on the road, digital launch 0-50 + digital brake 50-0, 40 km/h digital-steer corner,
// road-edge crossings (down / up, several angles and speeds) and braking with two wheels off the road.
(() => {
  const g = window.__game, s = g.session, w = s.world, v = s.vehicle, tel = v.telemetry, ex = v.extra;
  const H = 1 / 120;
  const inp = { ...g.input.poll(0) };
  const clear = () => {
    for (const k in inp) if (typeof inp[k] === 'boolean') inp[k] = false;
    Object.assign(inp, { throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, gearSelect: null, steerAnalog: false, lookX: 0, lookY: 0 });
  };
  const step = () => { v.setInput(inp); inp.gearSelect = null; inp.shiftUp = inp.shiftDown = false; v.prePhysics(H); s.physics.step(); v.postPhysics(H); };
  const run = (sec, fn) => { const n = Math.round(sec / H); for (let i = 0; i < n; i++) { if (fn && fn(i * H) === true) break; step(); } v.updateTelemetry(0); };
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const p0 = tel.position;
  const lane = w.nearestRoad(p0.x, p0.z, 60, true);
  const hd = lane.heading, fx = Math.sin(hd), fz = -Math.cos(hd), rx = Math.cos(hd), rz = Math.sin(hd);
  // road edges along the right vector
  let dR = 0, dL = 0;
  for (let d = 0; d < 15; d += 0.05) { w.sample(lane.x + rx * d, lane.z + rz * d, hit, lane.y + 1); if (!hit.onRoad) { dR = d; break; } }
  for (let d = 0; d < 15; d += 0.05) { w.sample(lane.x - rx * d, lane.z - rz * d, hit, lane.y + 1); if (!hit.onRoad) { dL = d; break; } }
  w.sample(lane.x + rx * (dR + 1), lane.z + rz * (dR + 1), hit, lane.y + 1);
  const outside = { h: +(hit.height - lane.y).toFixed(3), surface: hit.surface };
  const place = (off, along, heading, kmh, mode = 'manual-autoclutch') => {
    clear();
    v.setTransmission(mode);
    v.teleport(lane.x + rx * off + fx * along, lane.z + rz * off + fz * along, heading);
    inp.brake = 1; run(0.8); inp.brake = 0;
    if (kmh) {
      inp.gearSelect = 0; run(0.05);
      const sp = kmh / 3.6;
      v.body.setLinvel({ x: Math.sin(heading) * sp, y: 0, z: -Math.cos(heading) * sp }, true);
      for (let i = 0; i < 4; i++) ex.wheelOmega[i] = sp / tel.spec.wheelRadius;
    }
  };
  const metrics = () => {
    let prevVy = v.body.linvel().y, sumA2 = 0, n = 0, maxA = 0, airAll = 0, tot = 0, maxRun = 0;
    const runs = [0, 0, 0, 0];
    return {
      tick() {
        const vy = v.body.linvel().y; const a = (vy - prevVy) / H; prevVy = vy; sumA2 += a * a; n++; if (Math.abs(a) > maxA) maxA = Math.abs(a);
        for (let i = 0; i < 4; i++) {
          tot++;
          const inAir = ex.wheelLoad[i] <= 0;
          if (inAir) airAll++;
          // airborne although the ground is within reach of the suspension (not just hanging over a drop)
          if (inAir && v.sGeo[i] < v.travel - 0.01) runs[i] += H; else runs[i] = 0;
          if (runs[i] > maxRun) maxRun = runs[i];
        }
      },
      out() { return { airFrac: +(airAll / tot).toFixed(3), maxAir: +maxRun.toFixed(3), rmsAyG: +(Math.sqrt(sumA2 / Math.max(n, 1)) / 9.81).toFixed(2), maxAyG: +(maxA / 9.81).toFixed(1) }; },
    };
  };
  const res = { road: [lane.name, lane.cls], edgeRight: +dR.toFixed(2), edgeLeft: +dL.toFixed(2), outside };

  // A. drop test on the road
  place(0, 0, hd, 0);
  inp.brake = 1;
  {
    const t0 = v.body.translation(); run(1);
    const rest = v.body.translation().y;
    v.body.setTranslation({ x: t0.x, y: rest + 0.3, z: t0.z }, true); v.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    const ys = []; run(4, () => { ys.push(v.body.translation().y - rest); });
    let cross = 0, sign = 0, landed = false, up = 0;
    for (const y of ys) { if (y < 0) landed = true; if (landed && y > up) up = y; const sg = y > 0.003 ? 1 : y < -0.003 ? -1 : 0; if (sg && sg !== sign) { if (sign) cross++; sign = sg; } }
    let k = ys.length; while (k > 0 && Math.abs(ys[k - 1]) < 0.005) k--;
    res.drop = { zeroCrossings: cross, reboundAboveRest: +up.toFixed(3), settleS: +(k * H).toFixed(2) };
  }
  // B. launch 0-50 (digital throttle), then digital brake 50-0
  place(0, 0, hd, 0);
  {
    let t50 = -1, skid = 0, n = 0, maxSkid = 0, lastShift = -9;
    const lat0 = () => { const p = tel.position; return (p.x - lane.x) * rx + (p.z - lane.z) * rz; };
    run(10, (t) => {
      v.updateTelemetry(0);
      inp.throttle = 1;
      const q = tel.quaternion, hx = -2 * (q.x * q.z + q.w * q.y), hz = -(1 - 2 * (q.x * q.x + q.y * q.y));
      const err = Math.atan2(hx * fz - hz * fx, hx * fx + hz * fz);
      inp.steer = Math.max(-0.3, Math.min(0.3, -2 * err - 0.1 * lat0())); inp.steerAnalog = true;
      if (tel.rpm > 5800 && tel.gear < 6 && t - lastShift > 0.8) { inp.shiftUp = true; lastShift = t; }
      for (const wh of tel.wheels) { skid += wh.skid; n++; if (wh.skid > maxSkid) maxSkid = wh.skid; }
      if (tel.speed * 3.6 >= 50) { t50 = t; return true; }
    });
    res.launch = { t0to50: +t50.toFixed(2), meanSkid: +(skid / n).toFixed(3), maxSkid: +maxSkid.toFixed(2) };
    const o0 = tel.odometer; let tb = 0;
    inp.throttle = 0; inp.brake = 1; inp.steer = 0; inp.steerAnalog = false;
    run(6, (t) => { v.updateTelemetry(0); tb = t; return tel.speed < 0.05; });
    res.brake50 = { dist: +(tel.odometer - o0).toFixed(2), time: +tb.toFixed(2) };
  }
  // C. 40 km/h, digital steer (keyboard) to the left (more room), hold speed; steady-state window 1.0–2.2 s
  {
    place(0, -60, hd, 40);
    inp.gearSelect = 2; run(0.1);
    let la = 0, n = 0, yaw = 0, sp = 0, roadN = 0, imp = 0;
    const m = metrics();
    run(2.2, (t) => {
      v.updateTelemetry(0);
      const kmh = tel.speed * 3.6;
      inp.throttle = kmh < 39 ? 1 : 0; // digital
      inp.steerAnalog = false; inp.steer = -1;
      if (t > 1.0) { la += tel.accelLat; yaw += v.body.angvel().y; sp += tel.speed; n++; for (const wh of tel.wheels) if (wh.surface === 0) roadN++; }
      imp = Math.max(imp, tel.impact);
      m.tick();
    });
    res.corner40 = { latG: +(la / n).toFixed(2), radius: +Math.abs(sp / yaw).toFixed(1), kmh: +(sp / n * 3.6).toFixed(1), steer: +tel.steer.toFixed(2), asphaltFrac: +(roadN / n / 4).toFixed(2), impact: +imp.toFixed(1), ...m.out() };
  }
  // D. edge crossings: down (leave the road to the right) and up (come back from the right)
  res.edge = {};
  for (const ang of [20, 45, 90]) for (const kmh of [20, 50]) for (const dir of ['down', 'up']) {
    const a = (ang * Math.PI) / 180;
    if (dir === 'down') place(dR - 2.5 * Math.sin(a) - 1.2, 0, hd + a, kmh);
    else place(dR + 2.5 * Math.sin(a) + 2.2, 0, hd - Math.PI + a, kmh); // heading back (left) towards the road
    const m = metrics();
    run(0.4 + 9 / (kmh / 3.6), () => { m.tick(); });
    v.updateTelemetry(0);
    res.edge[`${dir}${ang}@${kmh}`] = { ...m.out(), kmhEnd: +(tel.speed * 3.6).toFixed(0) };
  }
  // E. braking from 58 km/h with the right wheels off the road
  place(dR - 0.3, -40, hd, 58);
  {
    const m = metrics(); const o0 = tel.odometer;
    inp.brake = 1;
    run(4, () => { m.tick(); });
    res.brake2off = { ...m.out(), dist: +(tel.odometer - o0).toFixed(1), kmhEnd: +(tel.speed * 3.6).toFixed(1) };
  }
  // F. cruise 50 km/h with the right wheels off the road
  place(dR - 0.3, -40, hd, 50);
  {
    inp.gearSelect = 3; run(0.1);
    const m = metrics();
    run(4, () => { v.updateTelemetry(0); inp.throttle = tel.speed * 3.6 < 50 ? 0.5 : 0; m.tick(); });
    res.cruise2off = m.out();
  }
  clear(); v.teleport(lane.x, lane.z, hd);
  return res;
})()
