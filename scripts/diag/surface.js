// Profiles the ground the wheels see around the spawn street: longitudinal roughness along the lane,
// cross-section over the road edge, and surface types.
(() => {
  const g = window.__game, s = g.session, w = s.world;
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const t = s.vehicle.telemetry.position;
  let r = w.nearestRoad(t.x, t.z, 40, true);
  const out = { start: [r.x, r.z, r.name, r.cls] };
  // walk the lane for 200 m in 0.25 m steps
  let x = r.x, z = r.z, h = r.heading;
  const hs = [], surf = {}, onRoad = [], ny = [];
  for (let i = 0; i < 800; i++) {
    w.sample(x, z, hit, undefined);
    hs.push(hit.height); ny.push(hit.ny);
    surf[hit.surface] = (surf[hit.surface] || 0) + 1; onRoad.push(hit.onRoad ? 1 : 0);
    x += Math.sin(h) * 0.25; z -= Math.cos(h) * 0.25;
    if (i % 8 === 7) { const n = w.nearestRoad(x, z, 6, true); if (n && Math.abs(Math.atan2(Math.sin(n.heading - h), Math.cos(n.heading - h))) < 0.5) { x = n.x; z = n.z; h = n.heading; } }
  }
  // roughness: slope change between consecutive 0.25 m steps, and steps
  let maxStep = 0, sumD2 = 0, maxD2 = 0, big = 0;
  const slopes = [];
  for (let i = 1; i < hs.length; i++) { const d = hs[i] - hs[i - 1]; slopes.push(d / 0.25); if (Math.abs(d) > maxStep) maxStep = Math.abs(d); }
  for (let i = 1; i < slopes.length; i++) { const d2 = Math.abs(slopes[i] - slopes[i - 1]); sumD2 += d2; if (d2 > maxD2) maxD2 = d2; if (d2 > 0.03) big++; }
  out.lane = { n: hs.length, maxStep: +maxStep.toFixed(3), meanSlopeChange: +(sumD2 / slopes.length).toFixed(4), maxSlopeChange: +maxD2.toFixed(3), kinksOver3pct: big, surfaces: surf, onRoadFrac: onRoad.reduce((a, b) => a + b, 0) / onRoad.length, minNy: Math.min(...ny).toFixed(3) };
  out.laneHeights = hs.filter((_, i) => i % 20 === 0).map((v) => +v.toFixed(2));
  // cross-section at the start point: from centre outwards to the right, 0.1 m steps for 12 m
  const cs = [];
  const rx = Math.cos(r.heading), rz = Math.sin(r.heading);
  for (let i = -20; i <= 100; i++) { const d = i * 0.1; w.sample(r.x + rx * d, r.z + rz * d, hit, undefined); cs.push([+d.toFixed(1), +hit.height.toFixed(3), hit.onRoad ? 1 : 0, hit.surface]); }
  let edgeStep = 0, edgeAt = null;
  for (let i = 1; i < cs.length; i++) { const d = Math.abs(cs[i][1] - cs[i - 1][1]); if (d > edgeStep) { edgeStep = d; edgeAt = cs[i][0]; } }
  out.cross = { maxStepPer10cm: +edgeStep.toFixed(3), at: edgeAt, profile: cs.filter((_, i) => i % 5 === 0) };
  return out;
})()
