// Scan the ground the wheels see (roads + terrain) around the player for abrupt height changes.
(() => {
  const g = window.__game, s = g.session, w = s.world, el = w.elevation;
  const t = s.vehicle.telemetry.position;
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const R = 260, D = 1;
  const N = Math.floor((2 * R) / D) + 1;
  const H = new Float32Array(N * N), RAW = new Float32Array(N * N), ON = new Uint8Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = t.x - R + i * D, z = t.z - R + j * D;
    const ok = w.sample(x, z, hit);
    H[j * N + i] = ok ? hit.height : NaN; ON[j * N + i] = hit.onRoad ? 1 : 0;
    RAW[j * N + i] = el.sampleRaw(x, z);
  }
  // steps between neighbours 1 m apart
  const steps = []; let nBig = 0, nRawBig = 0, maxRawStep = 0;
  for (let j = 0; j < N - 1; j++) for (let i = 0; i < N - 1; i++) {
    const a = H[j * N + i];
    for (const [di, dj] of [[1, 0], [0, 1]]) {
      const b = H[(j + dj) * N + i + di];
      const d = Math.abs(a - b);
      if (d > 1.0) { nBig++; if (steps.length < 4000) steps.push([Math.round(t.x - R + i * D), Math.round(t.z - R + j * D), +d.toFixed(1), ON[j * N + i] + ON[(j + dj) * N + i + di]]); }
      const rd = Math.abs(RAW[j * N + i] - RAW[(j + dj) * N + i + di]);
      if (rd > 1.0) nRawBig++; if (rd > maxRawStep) maxRawStep = rd;
    }
  }
  // cluster the big steps in 20 m cells
  const cl = new Map();
  for (const [x, z, d, on] of steps) { const k = `${Math.round(x / 20) * 20},${Math.round(z / 20) * 20}`; const c = cl.get(k) || { n: 0, max: 0, road: 0 }; c.n++; c.max = Math.max(c.max, d); c.road += on ? 1 : 0; cl.set(k, c); }
  const top = [...cl.entries()].sort((a, b) => b[1].max - a[1].max).slice(0, 25).map(([k, c]) => `${k}: n=${c.n} max=${c.max}m road=${c.road}`);
  let hmin = Infinity, hmax = -Infinity, rmin = Infinity, rmax = -Infinity;
  for (let i = 0; i < H.length; i++) { if (H[i] === H[i]) { hmin = Math.min(hmin, H[i]); hmax = Math.max(hmax, H[i]); } if (RAW[i] === RAW[i]) { rmin = Math.min(rmin, RAW[i]); rmax = Math.max(rmax, RAW[i]); } }
  const tl = s.frame.tileAt(t.x, t.z, 14), b = s.frame.tileBounds(14, tl.x, tl.y);
  return { at: [+t.x.toFixed(1), +t.z.toFixed(1), +t.y.toFixed(1)], tile: tl, toTileEdges: { west: +(t.x - b.minX).toFixed(0), east: +(b.maxX - t.x).toFixed(0), north: +(t.z - b.minZ).toFixed(0), south: +(b.maxZ - t.z).toFixed(0) }, groundRange: [+hmin.toFixed(1), +hmax.toFixed(1)], rawDemRange: [+rmin.toFixed(1), +rmax.toFixed(1)], stepsOver1m: nBig, rawDemStepsOver1m: nRawBig, maxRawDemStep: +maxRawStep.toFixed(2), clusters: top };
})()
