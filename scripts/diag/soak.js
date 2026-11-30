// Real-road soak: an autopilot follows the road graph through junctions with physics fast-forwarded
// (no rendering) at 50, 80 and 110 km/h and logs every "launch" event with the ground under the wheels.
// Run: timeout 118 node scripts/play.mjs "http://127.0.0.1:5173/?autostart&q=low&nosigns" "ready;;wait:30000;;evalfile:scripts/diag/soak.js" --w=320 --h=180 --novite
// Optional: window.__soakKm (km per speed, default 3), window.__soakSpeeds (array of km/h).
(() => {
  const g = window.__game, s = g.session, w = s.world, G = w.graph, v = s.vehicle, tel = v.telemetry, ex = v.extra;
  const H = 1 / 120;
  const inp = { ...g.input.poll(0) };
  for (const k in inp) if (typeof inp[k] === 'boolean') inp[k] = false;
  Object.assign(inp, { throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, gearSelect: null, steerAnalog: true, steerDevice: 'wheel', lookX: 0, lookY: 0 });
  const P = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const home = { x: tel.position.x, z: tel.position.z };
  const usable = (e) => e && e.alive && e.kind === 'road' && e.rank >= 2;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  // route state: edge, direction (+1 a→b, -1 b→a), arc position
  let E = null, dir = 1, sPos = 0;
  const pickStart = () => {
    const cands = [...G.edges.values()].filter((e) => usable(e) && e.length > 60);
    cands.sort((a, b) => Math.hypot(a.x[0] - home.x, a.z[0] - home.z) - Math.hypot(b.x[0] - home.x, b.z[0] - home.z));
    E = cands[Math.floor(rnd() * Math.min(40, cands.length))];
    dir = rnd() < 0.5 ? 1 : -1;
    if (E.oneway) dir = 1;
    sPos = dir > 0 ? 10 : E.length - 10;
  };
  const lane = (e) => (e.oneway ? 0 : Math.min(1.6, e.halfWidth * 0.5));
  const at = (e, d, sArc, out) => G.pointAt(e, Math.max(0, Math.min(e.length, sArc)), d > 0 ? lane(e) : -lane(e), out);
  const nextEdge = () => {
    const node = G.nodes.get(dir > 0 ? E.b : E.a);
    if (!node) return false;
    at(E, dir, dir > 0 ? E.length : 0, P);
    const hx = P.tx * dir, hz = P.tz * dir;
    let best = null, bestScore = -1e9;
    const far = Math.hypot(node.x - home.x, node.z - home.z) > 1200;
    for (const id of node.edges) {
      const e = G.edges.get(id);
      if (!usable(e) || e === E) continue;
      const d2 = e.a === node.id ? 1 : -1;
      if (e.oneway && d2 < 0) continue;
      const p = G.pointAt(e, d2 > 0 ? Math.min(8, e.length) : Math.max(0, e.length - 8), 0, { x: 0, y: 0, z: 0, tx: 0, tz: 0 });
      const dx = p.x - node.x, dz = p.z - node.z, l = Math.hypot(dx, dz) || 1;
      const straight = (dx * hx + dz * hz) / l;
      let score = straight + rnd() * 1.2;
      if (far) score += ((home.x - node.x) * dx + (home.z - node.z) * dz) / l / Math.hypot(home.x - node.x, home.z - node.z) * 2;
      if (straight < -0.3) score -= 3;
      if (score > bestScore) { bestScore = score; best = { e, d2 }; }
    }
    if (!best) return false;
    E = best.e; dir = best.d2; sPos = dir > 0 ? 0 : E.length;
    return true;
  };
  // point `ahead` metres along the route from the current arc position (follows into the next edge virtually)
  const look = (ahead, out) => {
    let target = sPos + dir * ahead;
    if (target >= 0 && target <= E.length) return at(E, dir, target, out);
    return at(E, dir, dir > 0 ? E.length : 0, out);
  };
  let placedAt = -9;
  const place = () => {
    placedAt = simNow;
    at(E, dir, sPos, P);
    const hd = Math.atan2(P.tx * dir, -P.tz * dir);
    v.teleport(P.x, P.z, hd);
  };
  let simNow = 0;
  const step = () => { simNow += H; v.setInput(inp); inp.gearSelect = null; inp.shiftUp = inp.shiftDown = false; v.prePhysics(H); s.physics.step(); v.postPhysics(H); };
  const speeds = window.__soakSpeeds || [50, 80, 110];
  const kmPer = window.__soakKm || 3;
  const results = [];
  const events = [];
  const groundUnder = (i) => {
    // profile under wheel i along the car's heading, -2 .. +2 m, relative to the wheel's ground
    const wp = tel.wheels[i].position, q = tel.quaternion;
    const fx = -2 * (q.x * q.z + q.w * q.y), fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const out = [];
    let base = NaN;
    for (let d = -2; d <= 2.01; d += 0.25) {
      w.sample(wp.x + fx * d, wp.z + fz * d, hit, wp.y);
      if (base !== base) base = hit.height;
      out.push(+(hit.height - base).toFixed(2) + (hit.onRoad ? '' : 'g'));
    }
    return out.join(' ');
  };
  v.setTransmission('automatic');
  for (const kmh of speeds) {
    seed = 777 + kmh;
    pickStart(); place();
    inp.brake = 1; for (let i = 0; i < 60; i++) step(); inp.brake = 0;
    const odo0 = tel.odometer;
    let n = 0, lost = 0, frozen = 0, lastEvt = -9, simT = 0, maxVy = 0, launches = 0, stuckT = 0, stuck = 0, onLane = 0, offLaneKm = 0;
    const air = [0, 0, 0, 0];
    const target = kmPer * 1000;
    while (tel.odometer - odo0 < target && n < 120 * 60 * 6) {
      n++; simT += H;
      v.updateTelemetry(0);
      const p = tel.position, q = tel.quaternion;
      const fx = -2 * (q.x * q.z + q.w * q.y), fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
      const sp = Math.max(tel.speed, 0);
      // advance arc position: project onto the edge near sPos
      at(E, dir, sPos, P);
      const along = (p.x - P.x) * P.tx * dir + (p.z - P.z) * P.tz * dir;
      sPos += dir * Math.max(-2, Math.min(5, along));
      if ((dir > 0 && sPos >= E.length - 0.5) || (dir < 0 && sPos <= 0.5)) {
        if (!nextEdge()) { pickStart(); place(); lost++; continue; }
      }
      // lateral error → re-place if lost
      at(E, dir, sPos, P);
      const latErr = Math.hypot(p.x - P.x, p.z - P.z);
      stuckT = sp < 1 ? stuckT + H : 0;
      if (stuckT > 4) { stuck++; stuckT = 0; if (!nextEdge()) pickStart(); place(); continue; }
      if (latErr > 8 || ex.frozen) { if (ex.frozen) frozen++; else lost++; if (!nextEdge()) pickStart(); place(); continue; }
      // pure pursuit
      const la = Math.max(6, sp * 0.9);
      look(la, P);
      const tx = P.x - p.x, tz = P.z - p.z;
      const ang = Math.atan2(fx * tz - fz * tx, fx * tx + fz * tz); // + = target to the right
      const curv = (2 * Math.sin(ang)) / Math.max(la, 1);
      const steerAngle = Math.atan(curv * tel.spec.wheelbase);
      inp.steer = Math.max(-1, Math.min(1, steerAngle / tel.spec.maxSteer));
      inp.steerAnalog = true;
      // curve speed: heading change over the next 40 m
      look(15, P); const ax = P.x - p.x, az = P.z - p.z;
      look(40, P); const bx = P.x - p.x, bz = P.z - p.z;
      const turn = Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz));
      const vMax = Math.min(kmh / 3.6, Math.sqrt((0.3 * 9.81 * 25) / Math.max(turn, 0.05)));
      const err = vMax - sp;
      inp.throttle = Math.max(0, Math.min(1, err * 0.4));
      inp.brake = err < -1.5 ? Math.min(1, -err * 0.15) : 0;
      step();
      // event detection
      let ev = '';
      // airborne although the ground is within reach of the suspension (a wheel hanging over a pit is not a launch)
      for (let i = 0; i < 4; i++) { air[i] = ex.wheelLoad[i] <= 0 && v.sGeo[i] < v.travel - 0.01 ? air[i] + H : 0; if (air[i] > 0.25) ev = 'air'; }
      const lv = v.body.linvel(), av = v.body.angvel();
      // vertical speed relative to the road surface (driving up/down a 15 % grade is not an event)
      w.sample(p.x, p.z, hit, p.y - 0.7);
      const vn = lv.x * hit.nx + lv.y * hit.ny + lv.z * hit.nz;
      if (Math.abs(vn) > 2) ev = ev || 'vy';
      maxVy = Math.max(maxVy, Math.abs(vn));
      const rp = Math.hypot(av.x * Math.cos(0) , av.z);
      if (rp > 1.5) ev = ev || 'rot';
      w.sample(p.x, p.z, hit, p.y - 0.7);
      if (p.y - hit.height - 0.726 > 0.5) ev = ev || 'high';
      if (ev && sp > 3 && simT - lastEvt > 2 && simNow - placedAt > 1.5) {
        lastEvt = simT; launches++;
        if (latErr < 2.5) onLane++;
        events.push({ kmh, ev, lat: +latErr.toFixed(1), x: +p.x.toFixed(1), z: +p.z.toFixed(1), y: +p.y.toFixed(2), v: +(sp * 3.6).toFixed(0), vy: +vn.toFixed(2), rot: +rp.toFixed(2), road: `${E.cls}/${E.brunnel} "${E.name}"`, wh: [0, 1, 2, 3].map((i) => `N${(ex.wheelLoad[i] / 1000).toFixed(1)} sg${v.sGeo[i].toFixed(2)} x${v.comp[i].toFixed(2)} gY${(v.gY ? v.gY[i] - p.y : 0).toFixed(2)} air${air[i].toFixed(2)}`), steerN: +tel.steer.toFixed(2), ground: [0, 1, 2, 3].map(groundUnder) });
      }
    }
    const km = (tel.odometer - odo0) / 1000;
    results.push({ kmh, onLaneLaunches: onLane, onLanePerKm: +(onLane / Math.max(km, 0.01)).toFixed(2), km: +km.toFixed(2), simS: +simT.toFixed(0), meanKmh: +(km / simT * 3600).toFixed(0), launches, perKm: +(launches / Math.max(km, 0.01)).toFixed(2), lost, stuck, frozen, maxVy: +maxVy.toFixed(2) });
  }
  return { results, events: events.slice(0, 40) };
})()
