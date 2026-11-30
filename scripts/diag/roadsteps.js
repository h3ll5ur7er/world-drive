// Height discontinuities a car would actually hit (steps = change of the per-0.25 m rise > 6 cm, i.e. a kink or
// step, not a steady grade; rawStepsOver6cm keeps the old count): walk every car-road edge of the loaded graph along
// both wheel tracks in 0.25 m steps (following the surface with a yHint like a wheel does) and report
// abrupt steps, plus stacked surfaces closer than a car's height (bridges/roads intersecting).
(() => {
  const g = window.__game, s = g.session, w = s.world, G = w.graph;
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const P = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
  let km = 0; const steps = []; const low = []; let offRoad = 0, n = 0, rawSteps = 0;
  for (const e of G.edges.values()) {
    if (e.kind !== 'road' || e.rank < 2) continue;
    km += e.length / 1000;
    for (const lat of [-1.2, 1.2]) {
      let prev = NaN, prevDh = NaN;
      for (let d = 0; d <= e.length; d += 0.25) {
        G.pointAt(e, d, lat, P);
        const hint = prev === prev ? prev + 0.4 : P.y + 0.4;
        if (!w.sample(P.x, P.z, hit, hint)) { prev = NaN; prevDh = NaN; continue; }
        n++;
        if (!hit.onRoad) offRoad++;
        const h = hit.height;
        if (prev === prev) {
          const dh = h - prev;
          if (Math.abs(dh) > 0.06) rawSteps++;
          // a discontinuity is a change of the per-step rise; a steady steep grade is not a step
          if (prevDh === prevDh && Math.abs(dh - prevDh) > 0.06) steps.push({ dh: +(dh - prevDh).toFixed(2), x: Math.round(P.x), z: Math.round(P.z), br: e.brunnel, cls: e.cls, name: e.name, d: Math.round(d), len: Math.round(e.length), on: hit.onRoad ? 1 : 0, end: d < 3 || d > e.length - 3 });
          prevDh = dh;
        }
        // another surface within reach above? (a deck or road the car would hit or pop onto)
        if (d % 2 === 0) {
          w.sample(P.x, P.z, hit, h + 2.6);
          const up = hit.height - h;
          if (up > 0.3) low.push({ gap: +up.toFixed(2), x: Math.round(P.x), z: Math.round(P.z), br: e.brunnel, cls: e.cls, name: e.name });
        }
        prev = h;
      }
    }
  }
  const bucket = (arr, key) => { const m = {}; for (const o of arr) { const k = key(o); m[k] = (m[k] || 0) + 1; } return m; };
  const cluster = (arr, val) => { const m = new Map(); for (const o of arr) { const k = `${Math.round(o.x / 15) * 15},${Math.round(o.z / 15) * 15}`; const c = m.get(k) || { n: 0, max: 0, o }; c.n++; if (Math.abs(val(o)) > Math.abs(c.max)) { c.max = val(o); c.o = o; } m.set(k, c); } return [...m.entries()].sort((a, b) => Math.abs(b[1].max) - Math.abs(a[1].max)).slice(0, 18).map(([k, c]) => `${k} n=${c.n} max=${c.max} ${c.o.cls}/${c.o.br} "${c.o.name}" d=${c.o.d ?? ''}/${c.o.len ?? ''}`); };
  const lowA = low.filter((o) => o.gap < 2.2), lowB = low.filter((o) => o.gap >= 2.2);
  return { roadKm: +km.toFixed(1), samples: n, offRoadFrac: +(offRoad / n).toFixed(4), rawStepsOver6cm: rawSteps, steps: steps.length, stepsAtEdgeEnds: steps.filter((o) => o.end).length, lowUnder2_2: lowA.length, low2_2to4_1: lowB.length, lowUnder2_2Clusters: cluster(lowA, (o) => o.gap), stepsBySize: bucket(steps, (o) => Math.abs(o.dh) > 1 ? '>1m' : Math.abs(o.dh) > 0.3 ? '0.3-1m' : Math.abs(o.dh) > 0.12 ? '12-30cm' : '6-12cm'), stepsByBrunnel: bucket(steps, (o) => o.br), stepClusters: cluster(steps, (o) => o.dh), lowClearance: low.length, lowByBrunnel: bucket(low, (o) => o.br), lowClusters: cluster(low, (o) => o.gap) };
})()
