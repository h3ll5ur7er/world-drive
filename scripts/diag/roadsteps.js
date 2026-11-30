// Height discontinuities a car would actually hit (steps = change of the per-0.25 m rise > 6 cm, i.e. a kink or
// step, not a steady grade; rawStepsOver6cm keeps the old count): walk every car-road edge of the loaded graph along
// both wheel tracks in 0.25 m steps (following the surface with a yHint like a wheel does) and report
// abrupt steps, plus stacked surfaces closer than a car's height (bridges/roads intersecting).
(() => {
  const g = window.__game, s = g.session, w = s.world, G = w.graph;
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
  const P = { x: 0, y: 0, z: 0, tx: 0, tz: 0 }, Q0 = { ...P }, Q1 = { ...P };
  let km = 0; const steps = []; const kink1 = [], kink4 = []; const low = []; let offRoad = 0, n = 0, rawSteps = 0;
  for (const e of G.edges.values()) {
    if (e.kind !== 'road' || e.rank < 2) continue;
    km += e.length / 1000;
    for (const lat of [-1.2, 1.2]) {
      let prev = NaN, prevDh = NaN;
      const hist = []; // heights every 0.25 m along this track (NaN where no surface)
      for (let d = 0; d <= e.length; d += 0.25) {
        // wheel track: lateral offset along the chord tangent over ±1.5 m (a car's heading turns
        // continuously; the per-segment normal would make the track jump sideways at vertices)
        G.pointAt(e, Math.min(e.length, d + 1.5), 0, Q1);
        G.pointAt(e, Math.max(0, d - 1.5), 0, Q0);
        G.pointAt(e, d, 0, P);
        { let tx = Q1.x - Q0.x, tz = Q1.z - Q0.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l; P.x -= tz * lat; P.z += tx * lat; }
        const hint = prev === prev ? prev + 0.4 : P.y + 0.4;
        if (!w.sample(P.x, P.z, hit, hint)) { prev = NaN; prevDh = NaN; hist.push(NaN); continue; }
        hist.push(hit.height);
        // vertical curvature: grade change per metre over a 1 m and a 4 m baseline
        for (const [B, arr] of [[4, kink1], [16, kink4]]) {
          const k = hist.length - 1;
          if (k >= 2 * B) {
            const a = hist[k - 2 * B], b = hist[k - B], c = hist[k];
            if (a === a && b === b && c === c) {
              const L = B * 0.25, kk = Math.abs((c - b) / L - (b - a) / L) / L;
              if (kk > 0.015) arr.push({ k: +kk.toFixed(3), x: Math.round(P.x), z: Math.round(P.z), br: e.brunnel, cls: e.cls, name: e.name, d: Math.round(d), len: Math.round(e.length) });
            }
          }
        }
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
  // Ribbon edge ↔ ground beside it: every 2 m along each car road, walk outward across the left and
  // right ribbon edge (hw − 0.4 … hw + 0.6, 0.1 m steps, yHint = previous contact + 0.2 like the
  // vehicle) and record the largest height change between neighbouring points where the surface
  // switches from the road to something else (terrain, another ribbon, a lid): a kerb / drop the
  // wheel would hit when it leaves the road sideways.
  const edgeSteps = [];
  let edgePts = 0;
  // barriers (RoadChunk.barriers prisms) in a 10 m hash: an edge whose outward probe line (hw − 0.4 …
  // hw + 1.2) crosses one at wheel height is "behind a barrier"
  const BH = new Map();
  for (const c of w.chunks.values()) for (const p of c.roads.barriers || []) {
    const r = p.ring, nn = r.length / 2;
    for (let i = 0; i < nn; i++) {
      const j = (i + 1) % nn, x0 = r[i * 2], z0 = r[i * 2 + 1], x1 = r[j * 2], z1 = r[j * 2 + 1];
      for (let cx = Math.floor(Math.min(x0, x1) / 10); cx <= Math.floor(Math.max(x0, x1) / 10); cx++)
        for (let cz = Math.floor(Math.min(z0, z1) / 10); cz <= Math.floor(Math.max(z0, z1) / 10); cz++) {
          const k = cx + ',' + cz; let a = BH.get(k); if (!a) BH.set(k, (a = [])); a.push(x0, z0, x1, z1, p.y0, p.y1);
        }
    }
  }
  let nBarriers = 0; for (const c of w.chunks.values()) nBarriers += (c.roads.barriers || []).length;
  const crosses = (ax, az, bx, bz, y) => {
    for (let cx = Math.floor(Math.min(ax, bx) / 10); cx <= Math.floor(Math.max(ax, bx) / 10); cx++)
      for (let cz = Math.floor(Math.min(az, bz) / 10); cz <= Math.floor(Math.max(az, bz) / 10); cz++) {
        const a = BH.get(cx + ',' + cz); if (!a) continue;
        for (let i = 0; i < a.length; i += 6) {
          if (a[i + 4] > y + 0.5 || a[i + 5] < y + 0.5) continue;
          const d1x = bx - ax, d1z = bz - az, d2x = a[i + 2] - a[i], d2z = a[i + 3] - a[i + 1];
          const den = d1x * d2z - d1z * d2x; if (Math.abs(den) < 1e-12) continue;
          const t = ((a[i] - ax) * d2z - (a[i + 1] - az) * d2x) / den, u = ((a[i] - ax) * d1z - (a[i + 1] - az) * d1x) / den;
          if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return true;
        }
      }
    return false;
  };
  let edgeProt = 0, edgeOuter = 0; const unprot = {}, edgeUnprot = [];
  // HARD CHECK: no barrier across a wheel track (±1.2 m, 0.5 m steps, bumper height) or across the
  // straight path between the lane points (6 m out) of any two car roads meeting at a graph node
  const acrossT = [], acrossJ = []; let acrossJraw = 0;
  for (const e of G.edges.values()) {
    if (e.kind !== 'road' || e.rank < 2) continue;
    for (const lat of [-1.2, 1.2]) {
      let px = NaN, pz = NaN;
      for (let d = 0; d <= e.length; d += 0.5) {
        G.pointAt(e, Math.min(e.length, d + 1.5), 0, Q1); G.pointAt(e, Math.max(0, d - 1.5), 0, Q0); G.pointAt(e, d, 0, P);
        let tx = Q1.x - Q0.x, tz = Q1.z - Q0.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
        const x = P.x - tz * lat, z = P.z + tx * lat;
        if (px === px && crosses(px, pz, x, z, P.y - 0.1)) acrossT.push({ x: Math.round(x), z: Math.round(z), br: e.brunnel, cls: e.cls, name: e.name, d: Math.round(d), len: Math.round(e.length), v: 1 });
        px = x; pz = z;
      }
    }
  }
  for (const nd of G.nodes.values()) {
    const ends = [];
    for (const id of nd.edges) {
      const e = G.edges.get(id);
      if (!e || e.kind !== 'road' || e.rank < 2) continue;
      const fromA = e.a === nd.id, sd = Math.min(6, e.length / 2);
      G.pointAt(e, fromA ? sd : e.length - sd, 0, P);
      G.pointAt(e, fromA ? Math.max(0, sd - 1) : Math.min(e.length, e.length - sd + 1), 0, Q0);
      let tx = P.x - Q0.x, tz = P.z - Q0.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
      const off = Math.min(e.halfWidth / 2, 1.9);
      for (const lat of [-off, off]) ends.push({ x: P.x - tz * lat, z: P.z + tx * lat, y: P.y, e });
    }
    for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) {
      const a = ends[i], c = ends[j];
      if (a.e === c.e) continue;
      if (!crosses(a.x, a.z, c.x, c.z, Math.min(a.y, c.y) - 0.1)) continue;
      acrossJraw++;
      // only connections a car can drive straight (chord on the carriageway; hairpin chords may pass a rail)
      let on = true;
      for (const t of [0.25, 0.5, 0.75]) { w.sample(a.x + (c.x - a.x) * t, a.z + (c.z - a.z) * t, hit, a.y + (c.y - a.y) * t + 0.3); if (!hit.onRoad) on = false; }
      if (on) acrossJ.push({ x: Math.round(nd.x), z: Math.round(nd.z), br: a.e.brunnel + '/' + c.e.brunnel, cls: a.e.cls, name: a.e.name + ' / ' + c.e.name, v: 1 });
    }
  }
  for (const e of G.edges.values()) {
    if (e.kind !== 'road' || e.rank < 2) continue;
    const hw = e.halfWidth;
    for (let d = 1; d < e.length - 1; d += 2) {
      G.pointAt(e, Math.min(e.length, d + 1.5), 0, Q1);
      G.pointAt(e, Math.max(0, d - 1.5), 0, Q0);
      G.pointAt(e, d, 0, P);
      let tx = Q1.x - Q0.x, tz = Q1.z - Q0.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
      for (const sd of [-1, 1]) {
        let prev = NaN, prevOn = true, worst = 0, ow = 0;
        for (let o = hw - 0.4; o <= hw + 4.61; o += 0.1) {
          const x = P.x - tz * o * sd, z = P.z + tx * o * sd;
          w.sample(x, z, hit, prev === prev ? prev + 0.2 : P.y + 0.2);
          const h = hit.height;
          if (o <= hw + 0.61) { if (prev === prev && prevOn !== hit.onRoad && Math.abs(h - prev) > Math.abs(worst)) worst = h - prev; }
          else if (prev === prev && Math.abs(h - prev) > Math.abs(ow)) ow = h - prev; // shoulder → ground beyond
          prev = h; prevOn = hit.onRoad;
        }
        edgePts++;
        const o = { dh: +worst.toFixed(2), x: Math.round(P.x), z: Math.round(P.z), br: e.brunnel, cls: e.cls, name: e.name, d: Math.round(d), len: Math.round(e.length) };
        if (Math.abs(worst) > 0.12) edgeSteps.push(o);
        if (crosses(P.x - tz * (hw - 0.4) * sd, P.z + tx * (hw - 0.4) * sd, P.x - tz * (hw + 1.2) * sd, P.z + tx * (hw + 1.2) * sd, P.y)) { edgeProt++; continue; }
        (unprot[e.brunnel] = unprot[e.brunnel] || []).push(Math.abs(worst));
        if (Math.abs(ow) > 0.12) edgeOuter++;
        if (Math.abs(worst) > 0.12) edgeUnprot.push(o);
      }
    }
  }
  const pcs = (a) => { if (!a.length) return '-'; const s = a.slice().sort((x, y) => x - y); const q = (f) => +(s[Math.min(s.length - 1, Math.floor(f * s.length))] * 100).toFixed(1); return `p50 ${q(0.5)} p90 ${q(0.9)} p99 ${q(0.99)} cm`; };
  const bucket = (arr, key) => { const m = {}; for (const o of arr) { const k = key(o); m[k] = (m[k] || 0) + 1; } return m; };
  const cluster = (arr, val) => { const m = new Map(); for (const o of arr) { const k = `${Math.round(o.x / 15) * 15},${Math.round(o.z / 15) * 15}`; const c = m.get(k) || { n: 0, max: 0, o }; c.n++; if (Math.abs(val(o)) > Math.abs(c.max)) { c.max = val(o); c.o = o; } m.set(k, c); } return [...m.entries()].sort((a, b) => Math.abs(b[1].max) - Math.abs(a[1].max)).slice(0, 18).map(([k, c]) => `${k} n=${c.n} max=${c.max} ${c.o.cls}/${c.o.br} "${c.o.name}" d=${c.o.d ?? ''}/${c.o.len ?? ''}`); };
  const lowA = low.filter((o) => o.gap < 2.2), lowB = low.filter((o) => o.gap >= 2.2);
  return { roadKm: +km.toFixed(1), samples: n, offRoadFrac: +(offRoad / n).toFixed(4), rawStepsOver6cm: rawSteps, steps: steps.length, stepsAtEdgeEnds: steps.filter((o) => o.end).length, lowUnder2_2: lowA.length, low2_2to4_1: lowB.length, lowUnder2_2Clusters: cluster(lowA, (o) => o.gap), stepsBySize: bucket(steps, (o) => Math.abs(o.dh) > 1 ? '>1m' : Math.abs(o.dh) > 0.3 ? '0.3-1m' : Math.abs(o.dh) > 0.12 ? '12-30cm' : '6-12cm'), stepsByBrunnel: bucket(steps, (o) => o.br), stepClusters: cluster(steps, (o) => o.dh), lowClearance: low.length, lowByBrunnel: bucket(low, (o) => o.br), lowClusters: cluster(low, (o) => o.gap), kink1m: { over1_5: kink1.length, over3: kink1.filter((o) => o.k > 0.03).length, over6: kink1.filter((o) => o.k > 0.06).length }, kink4m: { over1_5: kink4.length, over3: kink4.filter((o) => o.k > 0.03).length, over6: kink4.filter((o) => o.k > 0.06).length }, kink1mClusters: cluster(kink1.filter((o) => o.k > 0.06), (o) => o.k), kink4mClusters: cluster(kink4.filter((o) => o.k > 0.03), (o) => o.k), edgePoints: edgePts, edgeStepsOver12cm: edgeSteps.length, edgeStepsBySize: bucket(edgeSteps, (o) => Math.abs(o.dh) > 1 ? '>1m' : Math.abs(o.dh) > 0.3 ? '0.3-1m' : '12-30cm'), edgeStepsByBrunnel: bucket(edgeSteps, (o) => o.br), edgeStepsUp: edgeSteps.filter((o) => o.dh > 0).length, edgeStepClusters: cluster(edgeSteps, (o) => o.dh),
    // barrier-aware edge classification (behind a barrier / unprotected drop / upward step) + |Δ| percentiles
    barriers: nBarriers, edgeBehindBarrier: edgeProt, edgeUnprotOver12cm: edgeUnprot.length, edgeUnprotFrac: +(edgeUnprot.length / Math.max(1, edgePts)).toFixed(4),
    edgeUnprotOver40cm: edgeUnprot.filter((o) => Math.abs(o.dh) > 0.4).length, edgeUnprotDrops: edgeUnprot.filter((o) => o.dh < 0).length, edgeUnprotUp: edgeUnprot.filter((o) => o.dh > 0).length,
    edgeUnprotAbs: pcs(Object.values(unprot).flat()), edgeUnprotByKind: Object.fromEntries(Object.entries(unprot).map(([k, a]) => [k, 'n=' + a.length + ' ' + pcs(a)])),
    edgeOuterStepsOver12cm: edgeOuter, edgeUnprotClusters: cluster(edgeUnprot, (o) => o.dh),
    barriersAcrossTracks: acrossT.length, barriersAcrossTracksClusters: cluster(acrossT, (o) => o.v),
    barriersAcrossJunctions: acrossJ.length, barriersAcrossJunctionChordsIncludingOffRoad: acrossJraw, barriersAcrossJunctionsClusters: cluster(acrossJ, (o) => o.v) };
})()
