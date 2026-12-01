(() => {
  // Headless check of on-foot mode in the real game: walk N frames in 16 headings from the door and report
  // where walls stopped the walker; then leave the walker standing in front of the closest wall farther than 3 m (not the taxi).
  const s = window.__game.session;
  const w = s.walker;
  const inp = { throttle: 1, brake: 0, clutch: 1, handbrake: 0, steer: 0, steerAnalog: false, shiftUp: false, shiftDown: false, gearSelect: null, toggleEngine: false, indicatorLeft: false, indicatorRight: false, hazard: false, toggleLights: false, horn: false, cycleCamera: false, reset: false, cycleTransmission: false, enterExit: false, lookBack: false, lookX: 0, lookY: 0, pause: false };
  const x0 = w.position.x, z0 = w.position.z, y0 = w.position.y, h0 = w.heading;
  const out = { onFoot: s.onFoot, start: [x0.toFixed(1), y0.toFixed(2), z0.toFixed(1)], runs: [] };
  let best = null;
  const t0 = performance.now();
  let frames = 0;
  for (let k = 0; k < 16; k++) {
    const hd = (k / 16) * Math.PI * 2;
    w.enter(x0, z0, hd, y0);
    let blockedAt = -1;
    for (let i = 0; i < 600; i++) {
      w.update(inp, 1 / 60);
      frames++;
      if (i > 60 && Math.abs(w.speed) < 0.5 && blockedAt < 0) blockedAt = i;
    }
    const d = Math.hypot(w.position.x - x0, w.position.z - z0);
    const r = { hd: +hd.toFixed(2), dist: +d.toFixed(1), dy: +(w.position.y - y0).toFixed(2), blocked: blockedAt >= 0, speed: +w.speed.toFixed(2), finite: Number.isFinite(w.position.x + w.position.y + w.position.z) };
    if (r.blocked) {
      // why: ground 0.8 m further on (loaded? height step?) — no ground reason means a collider stopped it
      const g = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
      const ok = s.world.sample(w.position.x + Math.sin(hd) * 0.8, w.position.z - Math.cos(hd) * 0.8, g, w.position.y);
      r.ahead = ok ? +(g.height - w.position.y).toFixed(2) : 'unloaded';
    }
    out.runs.push(r);
    if (r.blocked && d > 3 && (!best || d < best.d)) best = { d, hd, x: w.position.x, y: w.position.y, z: w.position.z };
  }
  out.msPerUpdate = +((performance.now() - t0) / frames).toFixed(3);
  if (best) {
    // stand 0.1 m from the wall facing it, camera behind
    w.enter(best.x - Math.sin(best.hd) * 2, best.z + Math.cos(best.hd) * 2, best.hd, best.y);
    inp.clutch = 0;
    for (let i = 0; i < 200; i++) w.update(inp, 1 / 60);
    inp.throttle = 0;
    for (let i = 0; i < 60; i++) w.update(inp, 1 / 60);
    out.wall = { hd: best.hd, at: [w.position.x.toFixed(2), w.position.y.toFixed(2), w.position.z.toFixed(2)] };
  } else w.enter(x0, z0, h0, y0);
  return JSON.stringify(out);
})()
