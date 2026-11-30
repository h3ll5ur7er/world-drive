/**
 * Edge scan (harness port of the EDGE SCAN in scripts/diag/roadsteps.js): every 2 m along each car
 * road, walk outward across the left and right ribbon edge with a wheel-like yHint and classify the
 * ribbon → off-ribbon transition: behind a barrier (a prism crosses the probe line), unprotected
 * drop, upward step. Also the largest neighbour step out to 4.6 m beyond the edge (shoulder → ground).
 */
import type { GroundHit, PrismCollider } from '../src/core/types';

export interface ScanEdge { kind: string; rank: number; points: Float32Array; halfWidth: number; brunnel: string; cls: string; name: string }

export function edgeScan(
  edges: Iterable<ScanEdge>,
  sample: (x: number, z: number, out: GroundHit, yHint: number) => void,
  barriers: PrismCollider[],
): Record<string, unknown> {
  // barrier ring edges in a 10 m hash
  const H = new Map<string, number[]>();
  const add = (k: string, v: number[]) => { let a = H.get(k); if (!a) H.set(k, (a = [])); a.push(...v); };
  for (const p of barriers) {
    const r = p.ring, n = r.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const x0 = r[i * 2], z0 = r[i * 2 + 1], x1 = r[j * 2], z1 = r[j * 2 + 1];
      for (let cx = Math.floor(Math.min(x0, x1) / 10); cx <= Math.floor(Math.max(x0, x1) / 10); cx++)
        for (let cz = Math.floor(Math.min(z0, z1) / 10); cz <= Math.floor(Math.max(z0, z1) / 10); cz++) add(`${cx},${cz}`, [x0, z0, x1, z1, p.y0, p.y1]);
    }
  }
  const crosses = (ax: number, az: number, bx: number, bz: number, y: number) => {
    for (let cx = Math.floor(Math.min(ax, bx) / 10); cx <= Math.floor(Math.max(ax, bx) / 10); cx++)
      for (let cz = Math.floor(Math.min(az, bz) / 10); cz <= Math.floor(Math.max(az, bz) / 10); cz++) {
        const a = H.get(`${cx},${cz}`);
        if (!a) continue;
        for (let i = 0; i < a.length; i += 6) {
          if (a[i + 4] > y + 0.5 || a[i + 5] < y + 0.5) continue;
          const d1x = bx - ax, d1z = bz - az, d2x = a[i + 2] - a[i], d2z = a[i + 3] - a[i + 1];
          const den = d1x * d2z - d1z * d2x;
          if (Math.abs(den) < 1e-12) continue;
          const t = ((a[i] - ax) * d2z - (a[i + 1] - az) * d2x) / den;
          const u = ((a[i] - ax) * d1z - (a[i + 1] - az) * d1x) / den;
          if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return true;
        }
      }
    return false;
  };
  const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false } as GroundHit;
  let pts = 0, prot = 0, up = 0, drop = 0, outer = 0;
  const unprot: Record<string, number[]> = {};
  const big: { dh: number; x: number; z: number; br: string; cls: string; name: string; at: string }[] = [];
  for (const e of edges) {
    if (e.kind !== 'road' || e.rank < 2) continue;
    const p = e.points, m = p.length / 3;
    const cum = [0];
    for (let i = 1; i < m; i++) cum.push(cum[i - 1] + Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 2] - p[i * 3 - 1]));
    const len = cum[m - 1];
    const at = (s: number) => {
      s = Math.max(0, Math.min(len, s));
      let k = 0;
      while (k + 2 < m && cum[k + 1] < s) k++;
      const L = cum[k + 1] - cum[k] || 1, t = (s - cum[k]) / L;
      return [p[k * 3] + (p[k * 3 + 3] - p[k * 3]) * t, p[k * 3 + 1] + (p[k * 3 + 4] - p[k * 3 + 1]) * t, p[k * 3 + 2] + (p[k * 3 + 5] - p[k * 3 + 2]) * t];
    };
    const hw = e.halfWidth;
    for (let d = 1; d < len - 1; d += 2) {
      const a = at(d - 1.5), b = at(d + 1.5), P = at(d);
      let tx = b[0] - a[0], tz = b[2] - a[2];
      const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
      for (const sd of [-1, 1]) {
        let prev = NaN, prevOn = true, worst = 0, ow = 0, wo = 0; const prof: string[] = [];
        for (let o = hw - 0.4; o <= hw + 4.61; o += 0.1) {
          const x = P[0] - tz * o * sd, z = P[2] + tx * o * sd;
          sample(x, z, hit, prev === prev ? prev + 0.2 : P[1] + 0.2);
          const h = hit.height;
          if (o <= hw + 0.61) {
            prof.push(`${(o - hw).toFixed(1)}:${h.toFixed(2)}${hit.onRoad ? 'R' : ''}`);
            if (prev === prev && prevOn !== hit.onRoad && Math.abs(h - prev) > Math.abs(worst)) { worst = h - prev; wo = o; }
          } else if (prev === prev && Math.abs(h - prev) > Math.abs(ow)) ow = h - prev;
          prev = h; prevOn = hit.onRoad;
        }
        pts++;
        const ax = P[0] - tz * (hw - 0.4) * sd, az = P[2] + tx * (hw - 0.4) * sd;
        const bx = P[0] - tz * (hw + 1.2) * sd, bz = P[2] + tx * (hw + 1.2) * sd;
        if (crosses(ax, az, bx, bz, P[1])) { prot++; continue; }
        (unprot[e.brunnel] ??= []).push(Math.abs(worst));
        if (worst > 0.12) up++;
        else if (worst < -0.12) drop++;
        if (Math.abs(ow) > 0.12) outer++;
        let along = '';
        if (Math.abs(worst) > 1) {
          for (let da = -0.3; da <= 0.31; da += 0.05) {
            const o2 = hw + 0.3;
            sample(P[0] - tz * o2 * sd + tx * da, P[2] + tx * o2 * sd + tz * da, hit, P[1] + 0.2);
            along += `${da.toFixed(2)}:${hit.height.toFixed(2)} `;
          }
        }
        if (Math.abs(worst) > 0.12) big.push({ dh: +worst.toFixed(2), x: Math.round(P[0]), z: Math.round(P[2]), br: e.brunnel, cls: e.cls, name: e.name, at: `${(P[0] - tz * wo * sd).toFixed(1)},${(P[2] + tx * wo * sd).toFixed(1)} dir ${(-tz * sd).toFixed(2)},${(tx * sd).toFixed(2)} hw ${hw} d ${d} len ${len.toFixed(1)} [${prof.join(' ')}] along {${along}}` });
      }
    }
  }
  // hard check: barriers across the ±1.2 m wheel tracks / across junction connections (lane points 6 m out)
  const acrossT: string[] = [], acrossJ: string[] = [];
  const nodes = new Map<string, { x: number; z: number; y: number; e: ScanEdge }[]>();
  for (const e of edges) {
    if (e.kind !== 'road' || e.rank < 2) continue;
    const p = e.points, m = p.length / 3;
    const cum = [0];
    for (let i = 1; i < m; i++) cum.push(cum[i - 1] + Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 2] - p[i * 3 - 1]));
    const len = cum[m - 1];
    const at = (s: number) => {
      s = Math.max(0, Math.min(len, s));
      let k = 0;
      while (k + 2 < m && cum[k + 1] < s) k++;
      const L = cum[k + 1] - cum[k] || 1, t = (s - cum[k]) / L;
      return [p[k * 3] + (p[k * 3 + 3] - p[k * 3]) * t, p[k * 3 + 1] + (p[k * 3 + 4] - p[k * 3 + 1]) * t, p[k * 3 + 2] + (p[k * 3 + 5] - p[k * 3 + 2]) * t];
    };
    const lane = (s: number, lat: number) => { const a = at(s - 1.5), b = at(s + 1.5), P = at(s); let tx = b[0] - a[0], tz = b[2] - a[2]; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l; return [P[0] - tz * lat, P[1], P[2] + tx * lat]; };
    for (const lat of [-1.2, 1.2]) {
      let prev: number[] | null = null;
      for (let d = 0; d <= len; d += 0.5) {
        const c = lane(d, lat);
        if (prev && crosses(prev[0], prev[2], c[0], c[2], c[1] - 0.1)) acrossT.push(`${c[0].toFixed(0)},${c[2].toFixed(0)} ${e.cls}/${e.brunnel} "${e.name}"`);
        prev = c;
      }
    }
    const off = Math.min(e.halfWidth / 2, 1.9), sd = Math.min(6, len / 2);
    for (const [end, s0] of [[0, sd], [m - 1, len - sd]] as const) {
      const k = `${Math.round(p[end * 3] * 2)},${Math.round(p[end * 3 + 2] * 2)}`;
      let a = nodes.get(k); if (!a) nodes.set(k, (a = []));
      const sign = end === 0 ? 1 : -1;
      for (const lat of [-off, off]) { const c = lane(s0, lat * sign); a.push({ x: c[0], z: c[2], y: c[1], e }); }
    }
  }
  // only connections a car can actually drive straight (the chord stays on the carriageway: hairpins /
  // sharp corners where the chord leaves the road may legitimately pass a rail)
  const onRoadChord = (p: { x: number; z: number; y: number }, c: { x: number; z: number; y: number }) => {
    for (const t of [0.25, 0.5, 0.75]) {
      sample(p.x + (c.x - p.x) * t, p.z + (c.z - p.z) * t, hit, p.y + (c.y - p.y) * t + 0.3);
      if (!hit.onRoad) return false;
    }
    return true;
  };
  for (const [k, a] of nodes) for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++)
    if (a[i].e !== a[j].e && crosses(a[i].x, a[i].z, a[j].x, a[j].z, Math.min(a[i].y, a[j].y) - 0.1) && onRoadChord(a[i], a[j])) acrossJ.push(`node ${k} ${a[i].e.name}/${a[j].e.name} ${a[i].e.brunnel}/${a[j].e.brunnel}`);
  const pc = (a: number[], f: number) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return +(s[Math.min(s.length - 1, Math.floor(f * s.length))] * 100).toFixed(1); };
  const all = Object.values(unprot).flat();
  const perKind: Record<string, string> = {};
  for (const [k, a] of Object.entries(unprot)) perKind[k] = `n=${a.length} p50 ${pc(a, 0.5)} p90 ${pc(a, 0.9)} p99 ${pc(a, 0.99)} cm`;
  const m = new Map<string, { n: number; max: number; o: (typeof big)[0] }>();
  for (const o of big) { const k = `${Math.round(o.x / 15) * 15},${Math.round(o.z / 15) * 15}`; const c = m.get(k) ?? { n: 0, max: 0, o }; c.n++; if (Math.abs(o.dh) > Math.abs(c.max)) { c.max = o.dh; c.o = o; } m.set(k, c); }
  const clusters = [...m.entries()].sort((a, b) => Math.abs(b[1].max) - Math.abs(a[1].max)).slice(0, 12).map(([k, c]) => `${k} n=${c.n} max=${c.max} ${c.o.cls}/${c.o.br} "${c.o.name}" ${c.o.at}`);
  return {
    edgePoints: pts, edgeBehindBarrier: prot, edgeUnprotOver12cm: up + drop,
    edgeUnprotFrac: +((up + drop) / Math.max(1, pts)).toFixed(4),
    edgeUnprotOver40cm: all.filter((v) => v > 0.4).length, edgeUnprotDrops: drop, edgeUnprotUp: up,
    edgeUnprotAbs: `p50 ${pc(all, 0.5)} p90 ${pc(all, 0.9)} p99 ${pc(all, 0.99)} cm`, edgeUnprotByKind: perKind,
    edgeOuterStepsOver12cm: outer, barriers: barriers.length,
    barriersAcrossTracks: acrossT.length, barriersAcrossTracksEx: acrossT.filter((_, i) => i % Math.max(1, Math.floor(acrossT.length / 12)) === 0).slice(0, 12),
    barriersAcrossJunctions: acrossJ.length, barriersAcrossJunctionsEx: acrossJ.slice(0, 12), edgeUnprotClusters: clusters,
  };
}
