// Fast-forward physics on the real world (no rendering): full-throttle run along the lane with a simple
// steering controller, then a braking phase. Logs contact, slip and body motion.
(() => {
  const g = window.__game, s = g.session, w = s.world, v = s.vehicle, tel = v.telemetry;
  const H = 1 / 120;
  const base = g.input.poll(0);
  const inp = { ...base };
  const clear = () => { for (const k in inp) if (typeof inp[k] === 'boolean') inp[k] = false; inp.throttle = 0; inp.brake = 0; inp.clutch = 0; inp.handbrake = 0; inp.steer = 0; inp.gearSelect = null; inp.steerAnalog = true; inp.lookX = 0; inp.lookY = 0; };
  clear();
  const r0 = w.nearestRoad(tel.position.x, tel.position.z, 40, true);
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  v.setTransmission('automatic');
  const step = (n, fn) => { for (let i = 0; i < n; i++) { fn && fn(i); v.setInput(inp); v.prePhysics(H); s.physics.step(); v.postPhysics(H); } v.updateTelemetry(0); };
  // settle
  step(240);
  const log = [];
  let prevVy = 0, sumAy2 = 0, nAy = 0, air = 0, tot = 0, maxSkid = 0, sumSkid = 0, minC = 1, maxC = 0;
  const surf = {};
  const fwd = { x: 0, z: 0 };
  const phase = (name, seconds, ctl) => {
    const N = Math.round(seconds / H);
    sumAy2 = 0; nAy = 0; air = 0; tot = 0; maxSkid = 0; sumSkid = 0; minC = 1; maxC = 0;
    const v0 = tel.speed, od0 = tel.odometer;
    for (let i = 0; i < N; i++) {
      v.updateTelemetry(0);
      // steer along the lane
      const p = tel.position;
      const q = tel.quaternion; // forward = (0,0,-1) rotated
      const fx = -2 * (q.x * q.z + q.w * q.y), fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
      const hd = Math.atan2(fx, -fz);
      if (i % 12 === 0) {
        const n = w.nearestRoad(p.x + fx * 8, p.z + fz * 8, 12, true);
        if (n) {
          let dh = Math.atan2(Math.sin(n.heading - hd), Math.cos(n.heading - hd));
          if (Math.abs(dh) > Math.PI / 2) dh = 0; // other direction's lane: ignore heading
          // lateral error to the lane point (positive = lane is to the right)
          const ex = n.x - (p.x + fx * 8), ez = n.z - (p.z + fz * 8);
          const lat = ex * Math.cos(hd) + ez * Math.sin(hd);
          inp.steer = Math.max(-1, Math.min(1, dh * 1.5 + lat * 0.08));
        }
      }
      ctl(i * H);
      v.setInput(inp); v.prePhysics(H); s.physics.step(); v.postPhysics(H);
      const vy = v.body.linvel().y; const ay = (vy - prevVy) / H; prevVy = vy; sumAy2 += ay * ay; nAy++;
      for (const wh of tel.wheels) { tot++; if (!wh.onGround) air++; if (wh.skid > maxSkid) maxSkid = wh.skid; sumSkid += wh.skid; if (wh.compression < minC) minC = wh.compression; if (wh.compression > maxC) maxC = wh.compression; surf[wh.surface] = (surf[wh.surface] || 0) + 1; }
    }
    v.updateTelemetry(0);
    log.push({ name, kmh0: +(v0 * 3.6).toFixed(1), kmh1: +(tel.speed * 3.6).toFixed(1), dist: +(tel.odometer - od0).toFixed(1), gear: tel.gear, rpm: Math.round(tel.rpm), rmsAyG: +(Math.sqrt(sumAy2 / nAy) / 9.81).toFixed(3), airFrac: +(air / tot).toFixed(3), meanSkid: +(sumSkid / tot).toFixed(3), maxSkid: +maxSkid.toFixed(2), compr: [+minC.toFixed(2), +maxC.toFixed(2)], y: +tel.position.y.toFixed(2) });
  };
  phase('launch 0-4s', 4, () => { inp.throttle = 1; inp.brake = 0; });
  phase('accel 4-8s', 4, () => { inp.throttle = 1; });
  phase('cruise 50', 6, () => { inp.throttle = tel.speed < 13.9 ? 0.5 : 0.1; });
  phase('brake', 4, () => { inp.throttle = 0; inp.brake = 1; });
  // step response: drop test of suspension — lift the body 0.3 m and let it settle; count oscillations
  const b = v.body; const t0 = b.translation(); b.setTranslation({ x: t0.x, y: t0.y + 0.3, z: t0.z }, true); b.setLinvel({ x: 0, y: 0, z: 0 }, true);
  inp.throttle = 0; inp.brake = 1;
  const ys = []; for (let i = 0; i < 360; i++) { v.setInput(inp); v.prePhysics(H); s.physics.step(); v.postPhysics(H); ys.push(b.translation().y); }
  const rest = ys[ys.length - 1]; let crossings = 0, peak = 0; for (let i = 1; i < ys.length; i++) { if ((ys[i - 1] - rest) * (ys[i] - rest) < 0) crossings++; if (i > 30) peak = Math.max(peak, Math.abs(ys[i] - rest)); }
  const settle = ys.findIndex((_, i) => ys.slice(i).every((y) => Math.abs(y - rest) < 0.005));
  return { road: [r0.name, r0.cls], surfaces: surf, log, drop: { crossings, peakAfter0_25s: +peak.toFixed(3), settleS: +(settle * H).toFixed(2), minBelowRest: +(Math.min(...ys) - rest).toFixed(3) }, tuning: { springF: v.tuning.springF ?? null, keys: Object.keys(v.tuning).slice(0, 60) } };
})()
