// Where do roads / terrain deviate from the real DEM? Lists the worst spots with what caused them.
(() => {
  const g = window.__game, s = g.session, w = s.world, el = w.elevation;
  const res = { edges: w.graph.edges.size, chunks: w.loadedChunkCount, road: [], terrain: [] };
  // 1) road centrelines vs smoothed DEM
  const worst = [];
  for (const e of w.graph.edges.values()) {
    let mx = 0, at = 0;
    for (let i = 0; i < e.n; i++) { const d = e.y[i] - el.sampleSmooth(e.x[i], e.z[i], 5); if (Math.abs(d) > Math.abs(mx)) { mx = d; at = i; } }
    if (Math.abs(mx) > 0.8) worst.push({ d: +mx.toFixed(2), kind: e.kind, cls: e.cls, sub: e.subclass, br: e.brunnel, name: e.name, len: Math.round(e.length), x: Math.round(e.x[at]), z: Math.round(e.z[at]) });
  }
  worst.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  res.roadCount = worst.length;
  const by = {};
  for (const o of worst) { const k = `${o.kind}/${o.br}/${o.d > 0 ? 'above' : 'below'}`; by[k] = (by[k] || 0) + 1; }
  res.roadByKind = by;
  res.road = worst.slice(0, 25);
  // 2) terrain vs raw DEM on a 10 m grid over the loaded chunks
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const t = s.vehicle.telemetry.position;
  let n = 0, deep = 0, high = 0; const spots = [];
  for (let dz = -1200; dz <= 1200; dz += 10) for (let dx = -1200; dx <= 1200; dx += 10) {
    const x = t.x + dx, z = t.z + dz; const tc = w.terrain.chunkAt(x, z); if (!tc) continue;
    const raw = el.sampleRaw(x, z); if (raw !== raw) continue; n++;
    const d = tc.heightAt(x, z) - raw;
    if (d < -1.5) { deep++; if (spots.length < 400) spots.push([Math.round(x), Math.round(z), +d.toFixed(1)]); }
    if (d > 0.5) high++;
  }
  res.terrain = { samples: n, deeperThan1_5m: deep, higherThan0_5m: high };
  // cluster the deep spots coarsely (60 m cells)
  const cl = new Map();
  for (const [x, z, d] of spots) { const k = `${Math.round(x / 60) * 60},${Math.round(z / 60) * 60}`; const c = cl.get(k) || { n: 0, min: 0 }; c.n++; c.min = Math.min(c.min, d); cl.set(k, c); }
  res.pitClusters = [...cl.entries()].map(([k, c]) => `${k}:${c.n}@${c.min}`).slice(0, 40);
  return res;
})()
