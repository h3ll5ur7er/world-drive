// Per-step CPU cost of the vehicle code on the real world (excludes world.step).
(() => {
  const g = window.__game, s = g.session, v = s.vehicle, H = 1 / 120;
  const inp = { ...g.input.poll(0) }; inp.throttle = 0.4; inp.steer = 0.2; inp.steerAnalog = true;
  v.setInput(inp);
  let tv = 0, tw = 0; const N = 2400;
  for (let i = 0; i < N; i++) { const a = performance.now(); v.prePhysics(H); const b = performance.now(); s.physics.step(); const c = performance.now(); v.postPhysics(H); const d = performance.now(); tv += b - a + d - c; tw += c - b; }
  let ts = 0; const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false }; const p = v.telemetry.position;
  const a = performance.now(); for (let i = 0; i < 20000; i++) s.world.sample(p.x + (i % 50) * 0.1, p.z, hit, p.y); ts = (performance.now() - a) / 20000;
  return { vehicleMsPerStep: +(tv / N).toFixed(4), worldStepMs: +(tw / N).toFixed(4), groundSampleUs: +(ts * 1000).toFixed(2) };
})()
