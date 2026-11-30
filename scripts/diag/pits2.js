// Terrain vs raw DEM away from water, and the worst plain (non bridge/tunnel) road edges.
(() => {
  const g = window.__game, s = g.session, w = s.world, el = w.elevation;
  const t = s.vehicle.telemetry.position;
  let n = 0, deep = 0, high = 0, deep3 = 0; const cl = new Map(), ch = new Map();
  for (let dz = -1500; dz <= 1500; dz += 10) for (let dx = -1500; dx <= 1500; dx += 10) {
    const x = t.x + dx, z = t.z + dz; const tc = w.terrain.chunkAt(x, z); if (!tc) continue;
    if (w.waterLevelAt(x, z) > -1e9) continue;
    const raw = el.sampleRaw(x, z); if (raw !== raw) continue; n++;
    const d = tc.heightAt(x, z) - raw;
    const k = `${Math.round(x / 80) * 80},${Math.round(z / 80) * 80}`;
    if (d < -1.5) { deep++; if (d < -3) deep3++; const c = cl.get(k) || { n: 0, min: 0 }; c.n++; c.min = Math.min(c.min, d); cl.set(k, c); }
    if (d > 0.5) { high++; const c = ch.get(k) || { n: 0, max: 0 }; c.n++; c.max = Math.max(c.max, d); ch.set(k, c); }
  }
  const top = (m, key) => [...m.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 12).map(([k, c]) => `${k}:${c.n}@${(c[key]).toFixed(1)}`);
  const plain = [];
  for (const e of w.graph.edges.values()) {
    if (e.brunnel !== 'none') continue;
    let mx = 0, at = 0;
    for (let i = 0; i < e.n; i++) { const d = e.y[i] - el.sampleRaw(e.x[i], e.z[i]); if (Math.abs(d) > Math.abs(mx)) { mx = d; at = i; } }
    if (Math.abs(mx) > 1.2) plain.push({ d: +mx.toFixed(2), kind: e.kind, cls: e.cls, name: e.name, len: Math.round(e.length), x: Math.round(e.x[at]), z: Math.round(e.z[at]) });
  }
  plain.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  return { samplesLand: n, deeper1_5: deep, deeper3: deep3, higher0_5: high, pitClusters: top(cl, 'min'), hillClusters: top(ch, 'max'), plainOver1_2: plain.length, plainWorst: plain.slice(0, 12) };
})()
