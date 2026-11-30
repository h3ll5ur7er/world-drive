// Teleport the car onto the car road nearest to window.__goto = [x, z] (heading along the road) and report.
(() => {
  const g = window.__game, s = g.session, w = s.world;
  const [x, z] = window.__goto;
  const r = w.nearestRoad(x, z, 80, false);
  if (!r) return { error: 'no road' };
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  w.sample(r.x, r.z, hit, r.y + 0.3);
  s.vehicle.teleport(r.x, r.z, r.heading, hit.height);
  s.vehicle.updateTelemetry(0);
  s.rig.reset(s.vehicle.telemetry);
  return { at: [+r.x.toFixed(1), +r.z.toFixed(1), +hit.height.toFixed(2)], name: r.name, cls: r.cls, heading: +(r.heading * 57.3).toFixed(0) };
})()
