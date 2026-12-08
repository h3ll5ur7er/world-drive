// Wheel drops: drive every car road of the loaded graph along both wheel tracks exactly like a wheel does (hint =
// last ground − 0.4, a rise over 0.25 m is refused) and count where the wheel drops (> 0.5 m within 0.5 m), is
// off its own road (> 1 m from the road's height) or is refused a step. A road above a tunnel or under/over a
// bridge must never hand the wheel the other level.
(() => {
  const g = window.__game, s = g.session, w = s.world, G = w.graph;
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const P = { x: 0, y: 0, z: 0, tx: 0, tz: 0 }, Q0 = { ...P }, Q1 = { ...P };
  let km = 0, offM = 0, refusedM = 0; const drops = [], refused = [];
  for (const e of G.edges.values()) {
    if (e.kind !== 'road' || e.rank < 2) continue;
    km += e.length / 1000;
    for (const lat of [-1.2, 1.2]) {
      let base = NaN, rej = 0;
      for (let d = 0; d <= e.length; d += 0.5) {
        G.pointAt(e, Math.min(e.length, d + 1.5), 0, Q1); G.pointAt(e, Math.max(0, d - 1.5), 0, Q0); G.pointAt(e, d, 0, P);
        let tx = Q1.x - Q0.x, tz = Q1.z - Q0.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
        const x = P.x - tz * lat, z = P.z + tx * lat;
        if (base !== base) base = P.y;
        if (!w.sample(x, z, hit, base - 0.4)) { base = NaN; continue; }
        let h = hit.height;
        if (h > base + 0.25) {
          refusedM += 0.5; rej++;
          if (rej === 1) refused.push({ up: +(h - base).toFixed(2), x: Math.round(x), z: Math.round(z), br: e.brunnel, cls: e.cls, name: e.name, d: Math.round(d), len: Math.round(e.length) });
          // the car stops here; the check goes on from the road's own height
          if (rej > 4) { base = h; rej = 0; }
          continue;
        }
        rej = 0;
        if (h < base - 0.5) drops.push({ dh: +(h - base).toFixed(2), own: +(P.y).toFixed(2), x: Math.round(x), z: Math.round(z), br: e.brunnel, cls: e.cls, name: e.name, d: Math.round(d), len: Math.round(e.length) });
        if (Math.abs(h - P.y) > 1) offM += 0.5;
        base = h;
        // back onto its own road after a drop, so each hole is counted once
        if (Math.abs(h - P.y) > 1) base = NaN;
      }
    }
  }
  const big = drops.filter((q) => q.dh < -1.5).length;
  drops.sort((a, b) => a.dh - b.dh);
  return { km: +km.toFixed(1), drops: drops.length, dropsOver1_5: big, offRoadM: offM, refusedM, refusedPlaces: refused.length, worstDrops: drops.slice(0, 25), refused: refused.sort((a, b) => b.up - a.up).slice(0, 25) };
})()
