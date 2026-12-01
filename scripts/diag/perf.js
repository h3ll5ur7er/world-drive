// Performance audit of the current view: triangles / draw calls per category (visible vs total, shadow casters),
// heaviest meshes, overdraw estimate (fragments per pixel, depth test off = what log depth shades), governor stats.
// Usage: node scripts/play.mjs "<url>?autostart&stats" "ready;;wait:20000;;evalfile:scripts/diag/perf.js"
(() => {
  const g = window.__game, s = g.session, perf = window.__perf || g.perf;
  if (!s || !perf) return { error: 'no session / governor' };
  const a = perf.audit(s.scene, g.camera, { overdraw: true, overdrawPerCategory: true, overdrawWidth: 320 });
  const k = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));
  const table = [...a.rows, a.total]
    .sort((x, y) => (x.category === 'TOTAL') - (y.category === 'TOTAL') || y.visTriangles - x.visTriangles)
    .map((r) => `${r.category.padEnd(12)} vis ${k(r.visTriangles).padStart(6)} tris ${String(r.visDrawCalls).padStart(4)} draws | total ${k(r.triangles).padStart(6)} / ${String(r.drawCalls).padStart(4)} | shadow ${k(r.shadowTriangles).padStart(6)} / ${String(r.shadowDrawCalls).padStart(4)}` +
      (r.overdrawAvg !== undefined ? ` | overdraw ${r.overdrawAvg.toFixed(2)} cover ${(100 * r.coverage).toFixed(0)}%` : ''));
  const t = s.vehicle.telemetry.position;
  return {
    at: { x: Math.round(t.x), z: Math.round(t.z), hash: location.hash },
    camera: a.camera,
    table,
    overdraw: a.overdraw,
    shadow: a.shadow,
    top: a.top.map((m) => `${k(m.visTriangles).padStart(6)} ${String(m.drawCalls).padStart(2)}d x${m.instances} ${m.category} ${m.path}`),
    perf: perf.snapshot(),
    longFrames: perf.longFrames().slice(-5),
    auditMs: a.ms,
  };
})()
