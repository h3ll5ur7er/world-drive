// Drive one graph edge (window.__probe = {x, z, kmh, steps}) with the soak autopilot and log per-step wheel data.
(() => {
  const g = window.__game, s = g.session, w = s.world, G = w.graph, v = s.vehicle, tel = v.telemetry, ex = v.extra;
  const H = 1 / 120, pr = window.__probe || { x: -74.4, z: -84.3, kmh: 76, back: 60, steps: 900 };
  const hit = G.nearestEdge(pr.x, pr.z, 20, 'road');
  const E = hit.edge; const P = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
  const dir = 1; let sPos = Math.max(0, hit.s - pr.back);
  G.pointAt(E, sPos, 0, P);
  v.setTransmission('automatic'); v.teleport(P.x, P.z, Math.atan2(P.tx, -P.tz));
  const inp = { ...g.input.poll(0) }; for (const k in inp) if (typeof inp[k] === 'boolean') inp[k] = false;
  Object.assign(inp, { throttle: 0, brake: 1, steer: 0, steerAnalog: true, steerDevice: 'wheel', gearSelect: null });
  const step = () => { v.setInput(inp); v.prePhysics(H); s.physics.step(); v.postPhysics(H); };
  for (let i = 0; i < 60; i++) step(); inp.brake = 0;
  const sp = pr.kmh / 3.6; v.body.setLinvel({ x: P.tx * sp, y: 0, z: P.tz * sp }, true); for (let i = 0; i < 4; i++) ex.wheelOmega[i] = sp / 0.316;
  const out = [`edge ${E.cls}/${E.brunnel} "${E.name}" len ${E.length.toFixed(0)} s0 ${sPos.toFixed(0)}`];
  for (let i = 0; i < pr.steps; i++) {
    v.updateTelemetry(0);
    const p = tel.position, q = tel.quaternion, fx = -2 * (q.x * q.z + q.w * q.y), fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    G.pointAt(E, sPos, 0, P); const along = (p.x - P.x) * P.tx + (p.z - P.z) * P.tz; sPos = Math.min(E.length, sPos + Math.max(0, along));
    G.pointAt(E, Math.min(E.length, sPos + 12), 0, P);
    const tx = P.x - p.x, tz = P.z - p.z, ang = Math.atan2(fx * tz - fz * tx, fx * tx + fz * tz);
    inp.steer = Math.max(-1, Math.min(1, Math.atan(2 * Math.sin(ang) / 12 * 2.62) / 0.61));
    inp.throttle = tel.speed < sp ? 0.5 : 0;
    step();
    const lv = v.body.linvel();
    if (i % 6 === 0 || Math.abs(lv.y) > 1.5) out.push(`${(i * H).toFixed(2)} s=${sPos.toFixed(1)} y=${p.y.toFixed(2)} vy=${lv.y.toFixed(2)} v=${(tel.speed * 3.6).toFixed(0)} N=${Array.from(ex.wheelLoad).map((x) => (x / 1000).toFixed(1))} gY=${Array.from(v.gY).map((x) => x.toFixed(2))} sg=${Array.from(v.sGeo).map((x) => x.toFixed(2))} wall=${v.anyWall} imp=${tel.impact.toFixed(1)}`);
    if (sPos >= E.length - 1) break;
  }
  return out.join('\n');
})()
