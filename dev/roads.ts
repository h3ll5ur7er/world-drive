// Roads module harness: real Thun chunks + stand-in terrain (deformed by the road module),
// auto-picked camera views and numeric checks.
//   ?view=top|junction|roundabout|bridge|tunnel|hill|border|driver   &n=<k-th candidate>
//   &cam=x,y,z&look=x,y,z (override)   &checks=1   &q=low|medium|high   &one=1 (single chunk)
import * as THREE from 'three';
import { DEFAULT_START } from '../src/core/config';
import { CHUNK_ZOOM, GeoFrame } from '../src/core/geo';
import { makeGroundHit, type VectorChunk, type Quality } from '../src/core/types';
import { ElevationSource } from '../src/data/elevation';
import { VectorTileSource } from '../src/data/vectorTiles';
import { buildRoadChunk as buildNew, buildRoadChunkAsync, newSliceStats, type RoadChunk } from '../src/world/roads';
import type { RoadNet } from '../src/world/roads/network';
import { stitchRoads } from '../src/world/roads/stitch';
import { edgeScan } from './edgescan';

const P = new URLSearchParams(location.search);
const logEl = document.getElementById('log')!;
if (P.get('nolog')) logEl.style.display = 'none';
const log = (s: string) => ((logEl.textContent += s + '\n'), console.log(s));
const TERRAIN_RES: Record<Quality, number> = { low: 128, medium: 256, high: 384 };

interface Built { vc: VectorChunk; rc: RoadChunk; net: RoadNet; N: number; size: number; hb: Float32Array; mesh: THREE.Mesh }

const buildRoadChunk = buildNew;

async function main() {
  if (P.get('dxz')) (globalThis as any).__roadsDbgXZ = P.get('dxz')!.split(',').map(Number);
  if (P.get('rounds')) (globalThis as any).__roadsRounds = Number(P.get('rounds'));
  if (P.get('skip')) (globalThis as any).__roadsSkip = P.get('skip');
  if (P.get('noshoulders')) (globalThis as any).__roadsNoShoulders = true;
  if (P.get('shdbg')) (globalThis as any).__roadsShDbg = true;
  if (P.get('dbg')) (globalThis as any).__roadsDbg = P.get('dbg')!.split(',').map(Number);
  const frame = new GeoFrame(DEFAULT_START.lat, DEFAULT_START.lon);
  const elev = new ElevationSource(frame);
  const vec = new VectorTileSource(frame);
  const quality = (P.get('q') as Quality) ?? 'medium';
  const tOff = (P.get('tile') ?? '0,0').split(',').map(Number);
  const t0 = frame.tileAt(0, 0, CHUNK_ZOOM);
  const t = { z: t0.z, x: t0.x + tOff[0], y: t0.y + tOff[1] };
  const tiles: [number, number][] = P.get('one') ? [[t.x, t.y]] : [[t.x, t.y], [t.x, t.y - 1]];
  // &grid=1: all 9 tiles around the start (as the game loads them)
  if (P.get('grid')) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (!(dx === 0 && (dy === 0 || dy === -1))) tiles.push([t.x + dx, t.y + dy]);
  const b0 = frame.tileBounds(CHUNK_ZOOM, t.x, t.y);
  const size = b0.maxX - b0.minX;
  const cell = size / TERRAIN_RES[quality];
  const jobs: Promise<unknown>[] = [];
  for (const [tx, ty] of tiles) {
    const b = frame.tileBounds(CHUNK_ZOOM, tx, ty);
    jobs.push(elev.ensureArea(b.minX - 300, b.minZ - 300, b.maxX + 300, b.maxZ + 300));
  }
  const vcs = await Promise.all(tiles.map(([tx, ty]) => vec.load(tx, ty)));
  await Promise.all(jobs);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9fc4e8);
  scene.fog = new THREE.Fog(0x9fc4e8, 400, 2600);
  scene.add(new THREE.HemisphereLight(0xcfe6ff, 0x5a5040, 1.1));
  const sun = new THREE.DirectionalLight(0xfff2dd, 2.4);
  sun.position.set(-300, 500, 250);
  scene.add(sun);

  if (P.get('dump')) {
    const [dx, dz, dr] = P.get('dump')!.split(',').map(Number);
    for (const vc of vcs) for (const f of vc!.roads) {
      const p = f.points;
      let near = false;
      for (let i = 0; i < p.length; i += 2) if (Math.hypot(p[i] - dx, p[i + 1] - dz) < dr) near = true;
      if (!near) continue;
      const n = p.length / 2;
      const closed = p[0] === p[p.length - 2] && p[1] === p[p.length - 1];
      log(`f${f.id} ${f.cls}/${f.subclass} ow=${f.oneway} br=${f.brunnel} ramp=${f.ramp} layer=${f.layer} surf=${f.surface} "${f.name}" n=${n} closed=${closed} ${p[0].toFixed(1)},${p[1].toFixed(1)} → ${p[p.length - 2].toFixed(1)},${p[p.length - 1].toFixed(1)}`);
    }
  }
  if (P.get('stitch')) {
    const [sx, sz, sr] = P.get('stitch')!.split(',').map(Number);
    for (const vc of vcs as VectorChunk[]) {
      const nb = (vcs as VectorChunk[]).filter((o) => o !== vc && Math.abs(o.tx - vc.tx) <= 1 && Math.abs(o.ty - vc.ty) <= 1);
      for (const r of stitchRoads(vc, nb, 100)) {
        const p = r.points;
        let near = false;
        for (let i = 0; i < p.length; i += 2) if (Math.hypot(p[i] - sx, p[i + 1] - sz) < sr) near = true;
        if (near) log(`stitch ${vc.ty}: ${r.cls} "${r.name}" cut ${r.cut0 ? 1 : 0}${r.cut1 ? 1 : 0}: ${Array.from(p).map((v) => v.toFixed(2)).join(',')}`);
      }
    }
  }
  if (P.get('dumpvc')) {
    // compact roads of one tile (fixture for src/world/roads tests): window.__result
    const vc = (vcs as VectorChunk[])[0];
    const r2 = (v: number) => Math.round(v * 100) / 100;
    (window as any).__result = {
      lat: DEFAULT_START.lat, lon: DEFAULT_START.lon, z: vc.z, tx: vc.tx, ty: vc.ty, bounds: vc.bounds,
      roads: vc.roads.map((f) => [f.cls, f.subclass, f.brunnel, f.oneway, f.ramp ? 1 : 0, f.layer, f.surface, f.name, Array.from(f.points, r2)]),
    };
    (window as any).__ready = true;
    return;
  }
  const built: Built[] = [];
  for (const vc of vcs) {
    if (!vc) throw new Error('vector chunk failed');
    // warm-up build (JIT), then measured builds
    // neighbour context (as the game passes it): the other loaded tiles adjacent to this one (&nb=0: none)
    const neighbours = P.get('nb') === '0' ? undefined : (vcs as VectorChunk[]).filter((o) => o !== vc && Math.abs(o.tx - vc.tx) <= 1 && Math.abs(o.ty - vc.ty) <= 1);
    let rc = buildRoadChunk(vc, elev, { terrainCellSize: cell, quality, neighbours });
    const times: number[] = [];
    const nb = Number(P.get('builds') ?? 6);
    let best: any = null;
    for (let i = 0; i < nb; i++) {
      rc.dispose();
      rc = buildRoadChunk(vc, elev, { terrainCellSize: cell, quality, neighbours });
        const s = (rc as any).stats;
      times.push(s.ms);
      if (!best || s.ms < best.ms) best = { ...s };
    }
    const st = best;
    times.sort((a, b) => a - b);
    if (P.get('async')) {
      // &async=1: the time-sliced build (same result): longest slice, work / wall time vs the sync build
      const ss = newSliceStats();
      const ta = performance.now();
      const ra = await buildRoadChunkAsync(vc, elev, { terrainCellSize: cell, quality, neighbours, budgetMs: Number(P.get('budget') ?? 8), stats: ss });
      const wall = performance.now() - ta;
      ra.dispose();
      const r = { tile: `${vc.tx}/${vc.ty}`, syncMs: Math.round(times[0]), slices: ss.slices, maxSliceMs: +ss.maxMs.toFixed(1), maxSliceAt: ss.maxLabel, maxGapMs: +ss.maxGapMs.toFixed(1), maxGapAt: ss.maxGapLabel, workMs: Math.round(ss.workMs), wallMs: Math.round(wall) };
      log('ASYNC ' + JSON.stringify(r));
      ((window as any).__async ??= []).push(r);
    }
    log(`chunk ${vc.tx}/${vc.ty}: ${st.features} features → ${st.edges} edges, ${st.segments} segs, ${st.vertices} verts, ${st.triangles} tris; build min ${times[0].toFixed(1)} / median ${times[times.length >> 1].toFixed(1)} ms (best run: hf ${st.msHeightField.toFixed(1)}, net ${st.msNetwork.toFixed(1)}, index ${st.msIndex.toFixed(1)}, mesh ${st.msMesh.toFixed(1)})`);
    scene.add(rc.group);
    log('  net timing [graph, geometry, segs+grid, chains, junctions]: ' + JSON.stringify((rc as any).net.timing) + ' (contacts+nodes ' + (rc as any).net.msContacts.toFixed(1) + ', detect ' + (rc as any).net.msContactDetect.toFixed(1) + ', n ' + (rc as any).net.nContacts + ')');
    log('  lattice: ' + JSON.stringify((rc as any).queries.latStats));
    log(`  shoulders: ${st.shoulderTris} tris, ${st.railRuns} rail runs, ${st.barriers} barrier prisms, ${st.msShoulders.toFixed(1)} ms`);
    log('  meshes: ' + rc.group.children.map((m: any) => `${m.name}:${m.geometry.attributes.position.count}`).join(' '));
    const td0 = performance.now();
    const terr = buildTerrain(vc, rc, elev, cell);
    log(`  terrain ${terr.N}² cells, deform pass ${(performance.now() - td0).toFixed(1)} ms (incl. sampleRaw)`);
    scene.add(terr.mesh);
    const lid = (rc as any).tunnelLids as THREE.BufferGeometry | null;
    if (lid) {
      const lg = lid.clone();
      lg.computeVertexNormals();
      scene.add(new THREE.Mesh(lg, new THREE.MeshStandardMaterial({ color: 0x5a7a3a, roughness: 1 })));
      log(`  tunnel lid: ${lg.getAttribute('position').count / 3} triangles`);
    }
    built.push({ vc, rc, net: (rc as any).net, ...terr });
  }
  if (P.get('wire')) for (const bt of built) bt.rc.group.traverse((o) => { if ((o as THREE.Mesh).isMesh) ((o as THREE.Mesh).material as THREE.MeshStandardMaterial).wireframe = true; });

  const camera = new THREE.PerspectiveCamera(Number(P.get('fov') ?? 60), innerWidth / innerHeight, 0.3, 5000);
  const view = P.get('view') ?? 'top';
  const nth = Number(P.get('n') ?? 0);
  placeCamera(view, nth, built, camera, elev);
  renderer.render(scene, camera);

  if (P.get('probe')) {
    for (const pr of P.get('probe')!.split(';')) {
      const [x, z] = pr.split(',').map(Number);
      for (const bt of built) {
        const q = (bt.rc as any).queries;
        const items = q.debugAt(x, z).map((d: any) => `${d[0]}#${d[1]}=${d[2].toFixed(3)}`).join(' ');
        const e = bt.net.edges;
        log(`probe ${x},${z}: ${items} terrain ${terrainAt(bt, x, z).toFixed(3)}`);
        {
          const qq = (bt.rc as any).queries;
          qq.debug = [];
          const r = elev.sampleRaw(x, z);
          const dv = qq.deformAt(x, z, r, 0);
          const owned = qq.lastOwned;
          log(`   deform here (analytic, owned=${owned}) raw ${r.toFixed(2)} → ${dv.toFixed(2)} [${qq.debug.map((d: any) => d[0] + '#' + d[1] + ' d=' + d[2].toFixed(1) + ' H=' + d[3].toFixed(2)).join('; ')}]`);
          qq.debug = null;
        }
        const b = bt.vc.bounds, cell = bt.size / bt.N;
        const i0 = Math.floor((x - b.minX) / cell), j0 = Math.floor((z - b.minZ) / cell);
        if (i0 >= 0 && j0 >= 0 && i0 < bt.N && j0 < bt.N) {
          const parts: string[] = [];
          for (const [di, dj] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
            const vx = b.minX + (i0 + di) * cell, vz = b.minZ + (j0 + dj) * cell;
            const r = elev.sampleRaw(vx, vz);
            const qq = (bt.rc as any).queries;
            qq.debug = [];
            parts.push(`(${vx.toFixed(1)},${vz.toFixed(1)}) raw ${r.toFixed(2)} → ${bt.rc.deform(vx, vz, r).toFixed(2)} [${qq.debug.map((d: any) => d[0] + '#' + d[1] + ' d=' + d[2].toFixed(1) + ' H=' + d[3].toFixed(2)).join('; ')}]`);
            qq.debug = null;
          }
          log('   verts ' + parts.join(' | '));
        }
        const ids = new Set<number>(q.debugAt(x, z).map((d: any) => d[1]));
        for (const id of ids) { const ed = e[id]; log(`  edge ${id} ${ed.style.key} n0=${ed.n0} n1=${ed.n1} len=${ed.len.toFixed(1)} b0=${ed.b0 ? ed.b0.dExit.toFixed(1) + '/' + ed.b0.delta.toFixed(2) : '-'} b1=${ed.b1 ? ed.b1.dExit.toFixed(1) + '/' + ed.b1.delta.toFixed(2) : '-'} ends0=${bt.net.nodes[ed.n0].ends.length} ends1=${bt.net.nodes[ed.n1].ends.length} sink=${ed.sink ? ed.sink.reduce((a, b) => a + b, 0) : 0}`); }
      }
    }
  }
  if (P.get('profile')) {
    const [px, pz] = P.get('profile')!.split(',').map(Number);
    const bt = built[0];
    const net = bt.net;
    let be: any = null, bs = 0, bd = Infinity;
    const tmp = { x: 0, z: 0, h: 0, i: 0 };
    for (const e of net.edges) {
      if (!e.style.drivable) continue;
      for (let s = 0; s <= e.len; s += 0.5) { net.pointAt(e, s, tmp); const d = Math.hypot(tmp.x - px, tmp.z - pz); if (d < bd) { bd = d; be = e; bs = s; } }
    }
    const hit = makeGroundHit();
    log(`profile edge ${be.id} ${be.style.key} len ${be.len.toFixed(1)} b0 ${be.b0 ? JSON.stringify({ d: be.b0.dExit, dl: be.b0.delta, f: be.b0.fade }) : '-'} b1 ${be.b1 ? JSON.stringify({ d: be.b1.dExit, dl: be.b1.delta, f: be.b1.fade }) : '-'}`);
    for (let s = Math.max(0, bs - 15); s <= Math.min(be.len, bs + 15); s += 1) {
      net.pointAt(be, s, tmp);
      const ok = bt.rc.sample(tmp.x, tmp.z, hit, tmp.h + 0.5);
      const items = (bt.rc as any).queries.debugAt(tmp.x, tmp.z).map((d: any) => `${d[1]}:${d[2].toFixed(2)}`).join(' ');
      log(`  s ${s.toFixed(0)} (${tmp.x.toFixed(1)},${tmp.z.toFixed(1)}) hc ${tmp.h.toFixed(2)} sample ${ok ? hit.height.toFixed(2) : '-'} | ${items}`);
    }
  }
  if (P.get('eprof')) {
    // net edge (car road) nearest (x,z) in the chunk containing it: blends, ends, sample heights / grades
    const [px, pz] = P.get('eprof')!.split(',').map(Number);
    const bt = built.find((b) => px >= b.vc.bounds.minX && px < b.vc.bounds.maxX && pz >= b.vc.bounds.minZ && pz < b.vc.bounds.maxZ) ?? built[0];
    const net = bt.net;
    let be: any = null, bd = Infinity;
    for (const e of net.edges) {
      if (!e.style.drivable || e.hidden) continue;
      for (let i = 0; i < e.n; i++) { const d = Math.hypot(e.x[i] - px, e.z[i] - pz); if (d < bd) { bd = d; be = e; } }
    }
    const bl = (b: any) => (b ? `{dExit ${b.dExit.toFixed(1)} wf ${b.wf.toFixed(1)} reach ${b.reach.toFixed(1)} delta ${b.delta.toFixed(2)}}` : '-');
    const ends = (nid: number) => net.nodes[nid].ends.map((r: number) => { const f = net.edges[r >> 1]; return `#${f.id}${r & 1 ? 'e' : 's'}:${f.style.key.split(':')[0]}${f.chain ? '/' + f.chain : ''}${(r & 1 ? f.b1 : f.b0) ? 'B' : ''}`; }).join(',');
    log(`eprof edge #${be.id} ${be.style.key} ${be.chain ?? '-'} len ${be.len.toFixed(1)} n ${be.n} b0 ${bl(be.b0)} b1 ${bl(be.b1)} c0 ${be.c0} c1 ${be.c1} | n0 ${be.n0}${net.nodes[be.n0].clip ? 'c' : ''} [${ends(be.n0)}] n1 ${be.n1}${net.nodes[be.n1].clip ? 'c' : ''} [${ends(be.n1)}]`);
    const hit = makeGroundHit();
    const rows: string[] = [];
    for (let i = 0; i < be.n; i++) {
      const g = i < be.n - 1 ? (be.h[i + 1] - be.h[i]) / (be.s[i + 1] - be.s[i]) : NaN;
      const ok = bt.rc.sample(be.x[i], be.z[i], hit, be.h[i] + 0.5);
      rows.push(`${be.s[i].toFixed(1)}:${be.h[i].toFixed(2)}${ok ? (Math.abs(hit.height - be.h[i]) > 0.01 ? '(' + hit.height.toFixed(2) + ')' : '') : '(-)'} g${(g * 100).toFixed(1)}`);
    }
    log('  ' + rows.join(' | '));
  }
  if (P.get('samples')) {
    const [sx, sz, sr] = P.get('samples')!.split(',').map(Number);
    for (const bt of built) for (const e of bt.net.edges) {
      const rows: string[] = [];
      for (let i = 0; i < e.n; i++) if (Math.hypot(e.x[i] - sx, e.z[i] - sz) < sr) rows.push(`${e.x[i].toFixed(2)},${e.z[i].toFixed(2)}:${e.h[i].toFixed(3)}${e.border[i] ? 'B' : ''}`);
      if (rows.length) log(`${bt.vc.ty} edge ${e.id} ${e.style.key} ${e.chain ?? "-"}${e.hidden ? " HIDDEN" : ""} n0=${e.n0}${bt.net.nodes[e.n0].clip ? 'c' : ''} n1=${e.n1}${bt.net.nodes[e.n1].clip ? 'c' : ''}: ${rows.join(' ')}`);
    }
  }
  if (P.get('walk')) {
    const [x0, z0, x1, z1] = P.get('walk')!.split(',').map(Number);
    const hit = makeGroundHit();
    const bt = built.find((b) => x0 >= b.vc.bounds.minX && x0 < b.vc.bounds.maxX && z0 >= b.vc.bounds.minZ && z0 < b.vc.bounds.maxZ) ?? built[0];
    let prev = NaN;
    const q = (bt.rc as any).queries;
    const nst = Number(P.get('wn') ?? 20);
    for (let t = 0; t <= 1.0001; t += 1 / nst) {
      const x = x0 + (x1 - x0) * t, z = z0 + (z1 - z0) * t;
      const ok = bt.rc.sample(x, z, hit, prev === prev ? prev + 0.4 : undefined);
      const items = q.debugAt(x, z).map((d: any) => `${d[1]}:${d[2].toFixed(2)}`).join(' ');
      log(`walk ${x.toFixed(2)},${z.toFixed(2)} -> ${ok ? hit.height.toFixed(3) : '-'} | ${items}`);
      if (ok) prev = hit.height;
    }
  }
  if (P.get('nodes')) {
    // edge-end heights at shared nodes (e.h) and sample() along each incident edge's first metres
    for (const bt of built) {
      const net = bt.net;
      let n = 0, bad = 0, worst: string[] = [];
      const list: [number, string][] = [];
      net.nodes.forEach((nd, nid) => {
        if (nd.clip) return;
        const hs: number[] = [];
        const lab: string[] = [];
        for (const r of nd.ends) {
          const e = net.edges[r >> 1];
          if (e.hidden || e.n < 2) continue;
          const h = r & 1 ? e.h[e.n - 1] : e.h[0];
          hs.push(h);
          lab.push(`#${e.id}${e.chain ? '/' + e.chain : ''}:${e.style.key.split(':')[0]}:${h.toFixed(2)}${(r & 1 ? e.b1 : e.b0) ? 'B' : ''} L${e.len.toFixed(0)}`);
        }
        if (hs.length < 2) return;
        n++;
        const d = Math.max(...hs) - Math.min(...hs);
        if (d > 0.01) { bad++; list.push([d, `node ${nid} (${nd.x.toFixed(0)},${nd.z.toFixed(0)}) Δ${d.toFixed(2)}: ${lab.join(' ')}`]); }
      });
      list.sort((a, b) => b[0] - a[0]);
      log(`CHECK node-agreement ${bt.vc.tx}/${bt.vc.ty}: ${n} nodes with ≥ 2 ends, ${bad} disagree by > 1 cm; ${list.filter((l) => l[0] > 0.06).length} by > 6 cm`);
      for (const l of list.slice(0, Number(P.get('nodes')))) log('   ' + l[1]);
      void worst;
    }
  }
  if (P.get('track')) {
    // wheel track like the scan on the graph edge nearest to (x,z), ±R m around the nearest point
    const [tx, tz, lat, R] = P.get('track')!.split(',').map(Number);
    const hit = makeGroundHit();
    for (const bt of built) {
      const b = bt.vc.bounds;
      if (!(tx >= b.minX && tx < b.maxX && tz >= b.minZ && tz < b.maxZ)) continue;
      let best: any = null, bd = Infinity, bdd = 0;
      for (const ge of (bt.rc as any).graphEdges()) {
        if (ge.kind !== 'road') continue;
        const p = ge.points as Float32Array;
        let cum = 0;
        for (let i = 0; i < p.length; i += 3) {
          if (i) cum += Math.hypot(p[i] - p[i - 3], p[i + 2] - p[i - 1]);
          const d = Math.hypot(p[i] - tx, p[i + 2] - tz);
          if (d < bd) { bd = d; best = ge; bdd = cum; }
        }
      }
      const p = best.points as Float32Array;
      const m = p.length / 3;
      const cum = [0];
      for (let i = 1; i < m; i++) cum.push(cum[i - 1] + Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 2] - p[i * 3 - 1]));
      const len = cum[m - 1];
      log(`track on ${best.cls}/${best.brunnel} "${best.name}" len ${len.toFixed(1)} at d=${bdd.toFixed(1)}`);
      let prev = NaN, k = 0;
      const q = (bt.rc as any).queries;
      for (let d = 0; d <= len; d += 0.25) {
        while (k + 2 < m && cum[k + 1] < d) k++;
        const L = cum[k + 1] - cum[k] || 1;
        const t = (d - cum[k]) / L;
        const [dx, dz] = chordT(p, cum, d);
        const x = p[k * 3] + (p[k * 3 + 3] - p[k * 3]) * t - dz * lat, z = p[k * 3 + 2] + (p[k * 3 + 5] - p[k * 3 + 2]) * t + dx * lat;
        const y = p[k * 3 + 1] + (p[k * 3 + 4] - p[k * 3 + 1]) * t;
        const ok = bt.rc.sample(x, z, hit, prev === prev ? prev + 0.4 : y + 0.4);
        if (Math.abs(d - bdd) <= R) {
          const items = q.debugAt(x, z).map((dd: any) => { const e = bt.net.edges[dd[1]]; return `${dd[0].split(':')[0]}${dd[0].endsWith(':fill') ? ':fill' : ''}#${dd[1]}${e.chain ? '/' + e.chain : ''}=${dd[2].toFixed(2)}`; }).join(' ');
          log(`  d ${d.toFixed(2)} (${x.toFixed(2)},${z.toFixed(2)}) y ${y.toFixed(2)} → ${ok ? hit.height.toFixed(3) : '-'} | ${items}`);
        }
        prev = ok ? hit.height : NaN;
      }
    }
  }
  if (P.get('scan')) wheelScan(built);
  if (P.get('scan') || P.get('edgescan')) {
    // edge scan: roads (ribbons + shoulders) first, then the terrain lattice the terrain module would build
    const r = edgeScan(built.flatMap((bt) => (bt.rc as any).graphEdges()), (x, z, out, hint) => {
      for (const bt of built) {
        const b = bt.vc.bounds;
        if (x >= b.minX && x < b.maxX && z >= b.minZ && z < b.maxZ) {
          if (bt.rc.sample(x, z, out, hint)) return;
          out.height = (bt.rc as any).queries.groundAt(x, z);
          out.onRoad = false;
          return;
        }
      }
      out.height = NaN; out.onRoad = false;
    }, built.flatMap((bt) => bt.rc.barriers ?? []));
    log('CHECK edge-scan: ' + JSON.stringify(r));
    (window as any).__edgeScan = r;
  }
  if (P.get('checks')) runChecks(built, elev);
  if (P.get('lod')) for (const bt of built) bt.rc.setLod?.(P.get('lod') === 'auto' ? null : (Number(P.get('lod')) as 0 | 1));
  renderer.render(scene, camera);
  if (P.get('tris')) (window as any).__result = triReport(built, camera, renderer, scene);
  (window as any).__built = built;
  (window as any).__ready = true;
}

// ───────────────────────────── triangle report ─────────────────────────────
/** road triangles per mesh name: as drawn now (camera LOD; all / in the frustum), and forced LOD0 / LOD1; per category (LOD0, LOD1) */
function triReport(built: Built[], camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, scene: THREE.Scene) {
  const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const count = (m: THREE.Mesh) => { const g = m.geometry; const n = g.index ? g.index.count : g.getAttribute('position').count; return Math.floor(Math.min(n, g.drawRange.count) / 3); };
  const sum = (key: 'now' | 'vis') => {
    const per: Record<string, number> = {};
    let tot = 0;
    for (const bt of built) bt.rc.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      if (key === 'vis' && !frustum.intersectsObject(m)) return;
      const n = count(m);
      const k = m.name.startsWith('roads-L') && m.name !== 'roads-L0' ? 'roads-L1..9' : m.name;
      per[k] = (per[k] ?? 0) + n;
      tot += n;
    });
    return { tot, per };
  };
  const now = sum('now'), vis = sum('vis');
  const forced: Record<string, unknown> = {};
  const hasLod = !!built[0].rc.setLod;
  if (hasLod) {
    for (const lv of [0, 1] as const) {
      for (const bt of built) bt.rc.setLod!(lv);
      forced['lod' + lv] = sum('now');
    }
    for (const bt of built) bt.rc.setLod!(P.get('lod') && P.get('lod') !== 'auto' ? (Number(P.get('lod')) as 0 | 1) : null);
    renderer.render(scene, camera);
  }
  const cats: Record<string, [number, number]> = {};
  for (const bt of built) {
    const c = (bt.rc as any).stats.cats as Record<string, [number, number]> | undefined;
    if (c) for (const k in c) { cats[k] ??= [0, 0]; cats[k][0] += c[k][0]; cats[k][1] += c[k][1]; }
  }
  const ms = built.map((bt) => Math.round((bt.rc as any).stats.ms));
  const msMesh = built.map((bt) => Math.round((bt.rc as any).stats.msMesh));
  const r = { camera: camera.position.toArray().map(Math.round), now, vis, ...forced, cats, buildMs: ms, meshMs: msMesh };
  log('TRIS ' + JSON.stringify(r));
  return r;
}

// ───────────────────────────── stand-in terrain ─────────────────────────────

function buildTerrain(vc: VectorChunk, rc: RoadChunk, elev: ElevationSource, cellReq: number) {
  const b = vc.bounds;
  const size = b.maxX - b.minX;
  const N = Math.round(size / cellReq);
  const cell = size / N;
  const V = N + 1;
  // water mask
  const M = 1024;
  const cv = document.createElement('canvas');
  cv.width = cv.height = M;
  const ctx = cv.getContext('2d')!;
  ctx.fillStyle = '#fff';
  for (const a of vc.water) for (const pg of a.polygons) {
    ctx.beginPath();
    for (const r of pg) for (let i = 0; i < r.length; i += 2) {
      const X = ((r[i] - b.minX) / size) * M, Z = ((r[i + 1] - b.minZ) / size) * M;
      i ? ctx.lineTo(X, Z) : ctx.moveTo(X, Z);
    }
    ctx.fill('evenodd');
  }
  const mask = ctx.getImageData(0, 0, M, M).data;
  const hb = new Float32Array(V * V);
  const raw = new Float32Array(V * V);
  for (let j = 0; j <= N; j++)
    for (let i = 0; i <= N; i++) raw[j * V + i] = elev.sampleRaw(b.minX + i * cell, b.minZ + j * cell);
  let tmin = Infinity;
  for (let rep = 0; rep < 4; rep++) {
    const td = performance.now();
    for (let j = 0; j <= N; j++)
      for (let i = 0; i <= N; i++) hb[j * V + i] = rc.deform(b.minX + i * cell, b.minZ + j * cell, raw[j * V + i]);
    tmin = Math.min(tmin, performance.now() - td);
  }
  log(`  deform(): ${V * V} vertices in ${tmin.toFixed(1)} ms (min of 4)`);
  const pos = new Float32Array(V * V * 3);
  const col = new Float32Array(V * V * 3);
  const ox = (b.minX + b.maxX) / 2, oz = (b.minZ + b.maxZ) / 2;
  const c = new THREE.Color();
  for (let j = 0; j <= N; j++)
    for (let i = 0; i <= N; i++) {
      const k = j * V + i;
      const x = b.minX + i * cell, z = b.minZ + j * cell;
      pos[k * 3] = x - ox; pos[k * 3 + 1] = hb[k]; pos[k * 3 + 2] = z - oz;
      const gx = (hb[Math.min(k + 1, j * V + N)] - hb[Math.max(k - 1, j * V)]) / (2 * cell);
      const gz = (hb[Math.min(k + V, N * V + i)] - hb[Math.max(k - V, i)]) / (2 * cell);
      const slope = Math.hypot(gx, gz);
      const mi = Math.min(M - 1, Math.floor((i / N) * M)), mj = Math.min(M - 1, Math.floor((j / N) * M));
      const water = mask[(mj * M + mi) * 4] > 128;
      const e = Math.max(0, Math.min(1, (raw[k] - 560) / 300));
      if (water) c.setRGB(0.12, 0.28, 0.42, THREE.SRGBColorSpace);
      else if (slope > 0.75) c.setRGB(0.45, 0.42, 0.38, THREE.SRGBColorSpace);
      else c.setRGB(0.30 + e * 0.1 + slope * 0.15, 0.45 - slope * 0.1, 0.20 + slope * 0.1, THREE.SRGBColorSpace);
      if (hb[k] < raw[k] - 0.5) c.lerp(new THREE.Color(0.5, 0.36, 0.22), Math.min(1, (raw[k] - hb[k]) / 4)); // cuts: brown
      col[k * 3] = c.r; col[k * 3 + 1] = c.g; col[k * 3 + 2] = c.b;
    }
  const idx = new Uint32Array(N * N * 6);
  let p = 0;
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      const a = j * V + i, bb = a + 1, cc = a + V, d = cc + 1;
      idx[p++] = a; idx[p++] = d; idx[p++] = bb;
      idx[p++] = a; idx[p++] = cc; idx[p++] = d;
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1 }));
  mesh.position.set(ox, 0, oz);
  return { N, size, hb, mesh };
}

/** terrain height using the same triangle split as src/world/terrain/grid.ts */
function terrainAt(bt: Built, x: number, z: number): number {
  const b = bt.vc.bounds;
  const cell = bt.size / bt.N;
  const fu = (x - b.minX) / cell, fv = (z - b.minZ) / cell;
  const i = Math.min(bt.N - 1, Math.max(0, Math.floor(fu))), j = Math.min(bt.N - 1, Math.max(0, Math.floor(fv)));
  const u = fu - i, v = fv - j;
  const V = bt.N + 1, h = bt.hb;
  const a = h[j * V + i], bb = h[j * V + i + 1], c = h[(j + 1) * V + i], d = h[(j + 1) * V + i + 1];
  // triangles (a,d,b) for u ≥ v, (a,c,d) for u < v
  return u >= v ? a + (bb - a) * u + (d - bb) * v : a + (d - c) * u + (c - a) * v;
}

// ───────────────────────────── views ─────────────────────────────

function placeCamera(view: string, nth: number, built: Built[], cam: THREE.PerspectiveCamera, elev: ElevationSource) {
  const A = built[0];
  const net = A.net;
  const hit = makeGroundHit();
  const ground = (x: number, z: number) => {
    for (const bt of built) if (bt.rc.sample(x, z, hit)) return hit.height;
    for (const bt of built) {
      const b = bt.vc.bounds;
      if (x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ) return terrainAt(bt, x, z);
    }
    return elev.sampleRaw(x, z);
  };
  const inCore = (bt: Built, x: number, z: number) => { const b = bt.vc.bounds; return x > b.minX + 30 && x < b.maxX - 30 && z > b.minZ + 30 && z < b.maxZ - 30; };
  let target = new THREE.Vector3(0, ground(0, 0), 0);
  let pos = new THREE.Vector3(0, target.y + 900, 600);
  const orbit = (tx: number, tz: number, dist: number, elevDeg: number, azDeg: number, ty?: number) => {
    target = new THREE.Vector3(tx, ty ?? ground(tx, tz), tz);
    const az = (azDeg * Math.PI) / 180, el = (elevDeg * Math.PI) / 180;
    pos = new THREE.Vector3(tx + Math.sin(az) * Math.cos(el) * dist, target.y + Math.sin(el) * dist, tz + Math.cos(az) * Math.cos(el) * dist);
  };
  const az = Number(P.get('az') ?? 30), el = Number(P.get('el') ?? 35), dist = Number(P.get('dist') ?? 60);
  if (view === 'junction') {
    const cands: { x: number; z: number; score: number }[] = [];
    net.nodes.forEach((nd) => {
      if (nd.clip || nd.ends.length < 3 || !inCore(A, nd.x, nd.z)) return;
      let s = 0;
      for (const r of nd.ends) s += net.edges[r >> 1].style.kind === 'road' ? net.edges[r >> 1].style.prio : 0;
      cands.push({ x: nd.x, z: nd.z, score: s });
    });
    cands.sort((a, b) => b.score - a.score);
    const c = cands[nth % cands.length];
    log(`junction #${nth} at ${c.x.toFixed(1)},${c.z.toFixed(1)} score ${c.score}`);
    orbit(c.x, c.z, dist, el, az);
  } else if (view === 'roundabout') {
    const cands: { x: number; z: number }[] = [];
    for (const e of net.edges) {
      if (!e.oneway || e.style.kind !== 'road' || e.len > 160 || e.n < 4) continue;
      let turn = 0;
      for (let i = 1; i < e.n - 1; i++) {
        const a1 = Math.atan2(e.z[i] - e.z[i - 1], e.x[i] - e.x[i - 1]), a2 = Math.atan2(e.z[i + 1] - e.z[i], e.x[i + 1] - e.x[i]);
        let d = a2 - a1; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
        turn += d;
      }
      if (Math.abs(turn) / e.len < 1 / 30 || Math.abs(turn) < 0.5) continue;
      // circle centre: centroid + inward normal estimate
      let cx = 0, cz = 0; for (let i = 0; i < e.n; i++) { cx += e.x[i]; cz += e.z[i]; }
      cx /= e.n; cz /= e.n;
      if (!inCore(A, cx, cz) || cands.some((c) => Math.hypot(c.x - cx, c.z - cz) < 60)) continue;
      cands.push({ x: cx, z: cz });
    }
    const c = cands[nth % cands.length];
    log(`roundabout #${nth}/${cands.length} near ${c.x.toFixed(1)},${c.z.toFixed(1)}`);
    orbit(c.x, c.z, dist, el, az);
  } else if (view === 'bridge' || view === 'tunnel') {
    const cands = built.flatMap((bt) => bt.net.edges.filter((e) => e.chain === view && (view === 'tunnel' || e.style.kind === 'road') && e.inside[e.n >> 1]));
    cands.sort((a, b) => b.len - a.len);
    const e = cands[nth % cands.length];
    const m = e.n >> 1;
    log(`${view} #${nth}/${cands.length}: ${e.style.key} "${e.name}" len ${e.len.toFixed(0)} m at ${e.x[m].toFixed(1)},${e.z[m].toFixed(1)} h ${e.h[0].toFixed(1)}..${e.h[e.n - 1].toFixed(1)}`);
    orbit(e.x[m], e.z[m], dist, el, az, e.h[m]);
  } else if (view === 'hill' || view === 'driver' || view === 'border') {
    // pick a drivable segment: steepest (hill), crossing the shared border (border), or nearest to &at=x,z (driver)
    let best: { e: any; i: number; score: number; bt: Built } | null = null;
    const at = (P.get('at') ?? '').split(',').map(Number);
    for (const bt of view === 'border' ? built.slice(0, 1) : built)
      for (const e of bt.net.edges) {
        if (!e.style.drivable || e.chain || e.style.prio < Number(P.get('minp') ?? 0)) continue;
        for (let i = 0; i + 1 < e.n; i++) {
          if (!e.inside[i] || !e.inside[i + 1]) continue;
          let score = 0;
          if (view === 'hill') {
            if (e.x[i] < 300) continue;
            score = Math.abs(e.h[Math.min(e.n - 1, i + 4)] - e.h[i]) / Math.max(1, e.s[Math.min(e.n - 1, i + 4)] - e.s[i]) + e.style.prio * 0.01;
          } else if (view === 'border') {
            if (!e.border[i] || Math.abs(e.z[i] - bt.vc.bounds.minZ) > 0.01) continue;
            score = e.style.prio + Math.min(e.len, 300) / 1000;
          } else {
            score = -Math.hypot(e.x[i] - (at[0] || 0), e.z[i] - (at[1] || 0));
          }
          if (!best || score > best.score) best = { e, i, score, bt };
        }
      }
    if (!best) throw new Error('no candidate for view ' + view);
    const { e, i } = best;
    // walk to a nth variant: offset along road
    const dx = e.x[i + 1] - e.x[i], dz = e.z[i + 1] - e.z[i];
    const l = Math.hypot(dx, dz);
    const fx = dx / l, fz = dz / l;
    const back = Number(P.get('back') ?? (view === 'border' ? 25 : view === 'hill' ? 12 : 0));
    const sx = e.x[i] - fx * back * (view === 'border' ? -1 : 1), sz = e.z[i] - fz * back * (view === 'border' ? -1 : 1);
    const dir = view === 'border' ? -1 : 1;
    log(`${view}: ${e.style.key} "${e.name}" at ${sx.toFixed(1)},${sz.toFixed(1)} heading ${(Math.atan2(fx * dir, -fz * dir) * 180 / Math.PI).toFixed(0)}° score ${best.score.toFixed(3)}`);
    if (view === 'driver' || view === 'border' || P.get('eye')) {
      const sp = built[0].rc.nearestRoad(sx, sz, 30) ?? built[built.length - 1].rc.nearestRoad(sx, sz, 30);
      if (view === 'border' && sp) { const fwd = Math.cos(sp.heading) > 0; void fwd; }
      let px = sx, pz = sz, hd = Math.atan2(fx * dir, -fz * dir);
      if (sp && (view === 'driver' || view === 'border' || P.get('eye'))) { px = sp.x; pz = sp.z; hd = view === 'border' && Math.cos(sp.heading) < 0 ? sp.heading + Math.PI : sp.heading; log(`  nearestRoad: ${sp.cls} "${sp.name}" y ${sp.y.toFixed(2)} heading ${(sp.heading * 180 / Math.PI).toFixed(0)}° dist ${sp.dist.toFixed(2)}`); }
      const gy = ground(px, pz);
      pos = new THREE.Vector3(px, gy + Number(P.get('eyeh') ?? 1.2), pz);
      target = new THREE.Vector3(px + Math.sin(hd) * 40, gy + 1.2 + Number(P.get('pitch') ?? -2), pz - Math.cos(hd) * 40);
    } else {
      orbit(e.x[i], e.z[i], dist, el, az);
    }
  } else {
    orbit(Number(P.get('x') ?? 0), Number(P.get('z') ?? 300), Number(P.get('dist') ?? 1400), Number(P.get('el') ?? 60), Number(P.get('az') ?? 0));
  }
  const cs = P.get('cam'), ls = P.get('look');
  if (cs) { const [x, y, z] = cs.split(',').map(Number); pos.set(x, y, z); }
  if (ls) { const [x, y, z] = ls.split(',').map(Number); target.set(x, y, z); }
  cam.position.copy(pos);
  cam.lookAt(target);
  cam.updateMatrixWorld();
}

// ───────────────────────────── checks ─────────────────────────────

function reliefChecks(built: Built[], elev: ElevationSource) {
  const hit = makeGroundHit();
  for (const bt of built) {
    // (a) exported centrelines vs smoothed DEM (as scripts/diag/pits.js)
    const by: Record<string, number> = {};
    let plainNear = 0;
    const worst: string[] = [];
    const ends: [number, number][] = [];
    for (const e of bt.net.edges) if (e.chain && !e.hidden) ends.push([e.x[0], e.z[0]], [e.x[e.n - 1], e.z[e.n - 1]]);
    for (const ge of (bt.rc as any).graphEdges()) {
      const p = ge.points as Float32Array;
      let mx = 0, at = 0;
      for (let i = 0; i < p.length; i += 3) {
        const d = p[i + 1] - elev.sampleSmooth(p[i], p[i + 2], 5);
        if (Math.abs(d) > Math.abs(mx)) { mx = d; at = i; }
      }
      if (Math.abs(mx) <= 0.8) continue;
      const k = `${ge.kind}/${ge.brunnel}/${mx > 0 ? 'above' : 'below'}`;
      by[k] = (by[k] ?? 0) + 1;
      if (ge.brunnel === 'none') {
        const x = p[at], z = p[at + 2];
        if (ends.some(([ex, ez]) => Math.hypot(ex - x, ez - z) < 10)) plainNear++;
        else if (worst.length < 8) worst.push(`${ge.cls} "${ge.name}" ${mx.toFixed(2)}@${x.toFixed(0)},${z.toFixed(0)}`);
      }
    }
    {
      let n = 0, bad = 0, mx = 0, at = '', big = 0;
      const bigAt: string[] = [];
      for (const ge of (bt.rc as any).graphEdges()) {
        const p = ge.points as Float32Array;
        for (let i = 0; i < p.length; i += 3) {
          if (!bt.rc.sample(p[i], p[i + 2], hit, p[i + 1] + 0.3)) continue;
          n++;
          const d = Math.abs(hit.height - p[i + 1]);
          if (d > 0.02) bad++;
          if (d > 0.3) { big++; if (bigAt.length < 6) bigAt.push(`${ge.cls}/${ge.brunnel} "${ge.name}" @${p[i].toFixed(0)},${p[i + 2].toFixed(0)} ${(hit.height - p[i + 1]).toFixed(2)}`); }
          if (d > mx) { mx = d; at = `${ge.cls} "${ge.name}" @${p[i].toFixed(1)},${p[i + 2].toFixed(1)}`; }
        }
      }
      log(`CHECK graph-y ${bt.vc.ty}: ${n} exported points, ${bad} differ from sample() by > 2 cm, ${big} by > 30 cm (another surface within the car's reach above), max ${(mx * 100).toFixed(1)} cm at ${at}; e.g. ${bigAt.join(' | ')}`);
    }
    log(`CHECK dem-deviation ${bt.vc.ty}: ${JSON.stringify(by)} (plain edges within 10 m of a bridge/tunnel end: ${plainNear}); plain worst: ${worst.join('; ')}`);
    // (b) terrain vs raw DEM on a 10 m grid
    const b = bt.vc.bounds;
    let n = 0, deep = 0, high = 0;
    const clD = new Map<string, number>(), clH = new Map<string, number>();
    for (let z = b.minZ + 5; z < b.maxZ; z += 10)
      for (let x = b.minX + 5; x < b.maxX; x += 10) {
        const r = elev.sampleRaw(x, z);
        const d = terrainAt(bt, x, z) - r;
        n++;
        if (d < -1.5) { deep++; const k = `${Math.round(x / 100) * 100},${Math.round(z / 100) * 100}`; clD.set(k, (clD.get(k) ?? 0) + 1); }
        if (d > 0.5) { high++; const k = `${Math.round(x / 100) * 100},${Math.round(z / 100) * 100}`; clH.set(k, (clH.get(k) ?? 0) + 1); }
      }
    const top = (m: Map<string, number>) => [...m].sort((a, c) => c[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}:${v}`).join(' ');
    log(`CHECK terrain-vs-raw ${bt.vc.ty}: ${n} samples, ${deep} > 1.5 m below raw, ${high} > 0.5 m above raw; deep clusters (100 m) ${top(clD)}; high clusters ${top(clH)}`);
    // (c) road edge step: road surface 5 cm inside the ribbon edge vs terrain 5 cm outside
    const steps: number[] = [];
    const slopes: number[] = [];
    const stepAt: string[] = [];
    const byCls: Record<string, number[]> = {};
    const isoSteps: number[] = [];
    const isoAt: string[] = [];
    for (const e of bt.net.edges) {
      if (e.style.kind !== 'road' || e.chain || e.hidden) continue;
      for (let i = 0; i + 1 < e.n; i += 2) {
        if (!e.inside[i]) continue;
        const dx = e.x[i + 1] - e.x[i], dz = e.z[i + 1] - e.z[i];
        const l = Math.hypot(dx, dz) || 1;
        const nx = -dz / l, nz = dx / l;
        for (const sd of [-1, 1]) {
          const ix = e.x[i] + nx * sd * (e.style.hw - 0.05), iz = e.z[i] + nz * sd * (e.style.hw - 0.05);
          const ox = e.x[i] + nx * sd * (e.style.hw + 0.05), oz = e.z[i] + nz * sd * (e.style.hw + 0.05);
          if (!bt.rc.sample(ix, iz, hit)) continue;
          const hr = hit.height;
          if (bt.rc.sample(ox, oz, hit)) continue; // another ribbon continues there
          const t0 = terrainAt(bt, ox, oz);
          // isolated: no other ribbon within one terrain-cell diagonal of this edge point, no junction blend
          let alone = !(e.b0 && e.s[i] < e.b0.reach + 10) && !(e.b1 && e.len - e.s[i] < e.b1.reach + 10);
          const cl = (bt.size / bt.N) * 1.5 + 1;
          for (let a = 0; a < 8 && alone; a++) {
            const px = ox + Math.cos(a * Math.PI / 4) * cl, pz = oz + Math.sin(a * Math.PI / 4) * cl;
            if (bt.rc.sample(px, pz, hit)) { const q = (bt.rc as any).queries.debugAt(px, pz); if (q.some((d: any) => d[1] !== e.id)) alone = false; }
          }
          if (alone) {
            isoSteps.push(hr - t0);
            if (isoAt.length < 6 && ((hr - t0 > 0.06 && hr - t0 < 0.2 && isoAt.length < 3) || (hr - t0 > 0.5 && isoAt.length >= 3)) && Math.random() < 0.05) isoAt.push(`${ox.toFixed(1)},${oz.toFixed(1)}:${((hr - t0) * 100).toFixed(0)}cm ${e.style.key}`);
          }
          steps.push(hr - t0);
          const ck = e.style.key.split(':')[0];
          const bc = (byCls[ck] ??= [0, 0]);
          bc[0]++;
          if (Math.abs(hr - t0) <= 0.04) bc[1]++;
          if (hr - t0 > 0.08 && hr - t0 < 0.3 && stepAt.length < 6 && Math.random() < 0.02) stepAt.push(`${ox.toFixed(1)},${oz.toFixed(1)}:${((hr - t0) * 100).toFixed(0)}cm`);
          const t1 = terrainAt(bt, e.x[i] + nx * sd * (e.style.hw + 1.05), e.z[i] + nz * sd * (e.style.hw + 1.05));
          slopes.push(Math.abs(t1 - t0));
        }
      }
    }
    steps.sort((a, c) => a - c);
    slopes.sort((a, c) => a - c);
    isoSteps.sort((a, c) => a - c);
    const pci = (q: number) => (isoSteps[Math.min(isoSteps.length - 1, Math.floor(isoSteps.length * q))] * 100).toFixed(1);
    log(`CHECK edge-step isolated ${bt.vc.ty}: ${isoSteps.length} points; p10 ${pci(0.1)} p50 ${pci(0.5)} p90 ${pci(0.9)} p99 ${pci(0.99)} cm; ≤ 4 cm: ${(isoSteps.filter((v) => Math.abs(v) <= 0.04).length / Math.max(1, isoSteps.length) * 100).toFixed(0)}%; e.g. ${isoAt.join(' | ')}`);
    const pc = (a: number[], q: number) => a[Math.min(a.length - 1, Math.floor(a.length * q))];
    log(`CHECK edge-step ${bt.vc.ty}: ${steps.length} road edge points; road − terrain just outside: p50 ${(pc(steps, 0.5) * 100).toFixed(1)} cm, p90 ${(pc(steps, 0.9) * 100).toFixed(1)} cm, p99 ${(pc(steps, 0.99) * 100).toFixed(1)} cm, p10 ${(pc(steps, 0.1) * 100).toFixed(1)} cm, p25 ${(pc(steps, 0.25) * 100).toFixed(1)} cm; ≤ 4 cm: ${(steps.filter((v) => Math.abs(v) <= 0.04).length / steps.length * 100).toFixed(0)}%, ≤ 10 cm: ${(steps.filter((v) => Math.abs(v) <= 0.1).length / steps.length * 100).toFixed(0)}%; by class ${JSON.stringify(byCls)}; shoulder slope over first metre p50 ${(pc(slopes, 0.5) * 100).toFixed(1)}%, p99 ${(pc(slopes, 0.99) * 100).toFixed(1)}%; e.g. ${stepAt.join(' ')}`);
  }
}


/** unit chord tangent of a polyline (x,y,z triples, cumulative lengths) over [d − 1.5, d + 1.5] */
function chordT(p: Float32Array, cum: number[], d: number): [number, number] {
  const at = (s: number): [number, number] => {
    const len = cum[cum.length - 1];
    s = Math.max(0, Math.min(len, s));
    let k = 0;
    while (k + 2 < cum.length && cum[k + 1] < s) k++;
    const L = cum[k + 1] - cum[k] || 1, t = (s - cum[k]) / L;
    return [p[k * 3] + (p[k * 3 + 3] - p[k * 3]) * t, p[k * 3 + 2] + (p[k * 3 + 5] - p[k * 3 + 2]) * t];
  };
  const a = at(d - 1.5), b = at(d + 1.5);
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
}

/** Port of scripts/diag/roadsteps.js on graphEdges(): wheel tracks ±1.2 m, 0.25 m steps, yHint = prev + 0.4. */
function wheelScan(built: Built[]) {
  const hit = makeGroundHit();
  let lastChunk = -1, chunkSwitch = 0;
  const smp = (x: number, z: number, hint: number) => {
    for (let ci = 0; ci < built.length; ci++) {
      const bt = built[ci];
      const b = bt.vc.bounds;
      if (x >= b.minX && x < b.maxX && z >= b.minZ && z < b.maxZ) {
        if (ci !== lastChunk) chunkSwitch = 3;
        lastChunk = ci;
        return bt.rc.sample(x, z, hit, hint);
      }
    }
    return false;
  };
  let n = 0, km = 0;
  const steps: { dh: number; x: number; z: number; br: string; cls: string; name: string; d: number; len: number; end: boolean; border: boolean; px: number; pz: number; ph: number; h: number }[] = [];
  const low: { gap: number; x: number; z: number; br: string; cls: string; name: string }[] = [];
  type Kink = { k: number; x: number; z: number; br: string; cls: string; name: string; d: number; len: number };
  const kink1: Kink[] = [], kink4: Kink[] = [];
  for (const bt of built)
    for (const ge of (bt.rc as any).graphEdges()) {
      if (ge.kind !== 'road' || ge.rank < 2) continue;
      const p = ge.points as Float32Array;
      const m = p.length / 3;
      const cum = [0];
      for (let i = 1; i < m; i++) cum.push(cum[i - 1] + Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 2] - p[i * 3 - 1]));
      const len = cum[m - 1];
      km += len / 1000;
      for (const lat of [-1.2, 1.2]) {
        let prev = NaN, k = 0, prevDh = NaN;
        const hist: number[] = [];
        for (let d = 0; d <= len; d += 0.25) {
          while (k + 2 < m && cum[k + 1] < d) k++;
          const L = cum[k + 1] - cum[k] || 1;
          const t = (d - cum[k]) / L;
          const [dx, dz] = chordT(p, cum, d);
          const x = p[k * 3] + (p[k * 3 + 3] - p[k * 3]) * t - dz * lat, z = p[k * 3 + 2] + (p[k * 3 + 5] - p[k * 3 + 2]) * t + dx * lat;
          const y = p[k * 3 + 1] + (p[k * 3 + 4] - p[k * 3 + 1]) * t;
          const hint = prev === prev ? prev + 0.4 : y + 0.4;
          if (!smp(x, z, hint)) { prev = NaN; prevDh = NaN; hist.push(NaN); continue; }
          n++;
          const h = hit.height;
          hist.push(h);
          // vertical curvature (as roadsteps.js): grade change per metre over 1 m / 4 m baselines
          for (const [B, arr] of [[4, kink1], [16, kink4]] as const) {
            const kk = hist.length - 1;
            if (kk < 2 * B) continue;
            const a = hist[kk - 2 * B], b = hist[kk - B], c = h;
            if (a !== a || b !== b) continue;
            const Lb = B * 0.25, kv = Math.abs((c - b) / Lb - (b - a) / Lb) / Lb;
            if (kv > 0.015) arr.push({ k: +kv.toFixed(3), x: Math.round(x), z: Math.round(z), br: ge.brunnel, cls: ge.cls, name: ge.name, d: Math.round(d), len: Math.round(len) });
          }
          const atBorder = chunkSwitch > 0;
          chunkSwitch--;
          // discontinuity = change of the per-step rise (a steady grade is not a step)
          const dh = prev === prev ? h - prev : NaN;
          if (dh === dh && prevDh === prevDh && Math.abs(dh - prevDh) > 0.06)
            steps.push({ dh: +(dh - prevDh).toFixed(2), x: +x.toFixed(1), z: +z.toFixed(1), br: ge.brunnel, cls: ge.cls, name: ge.name, d: Math.round(d), len: Math.round(len), end: d < 3 || d > len - 3, border: atBorder, px: +(x - dx * 0.25).toFixed(2), pz: +(z - dz * 0.25).toFixed(2), ph: prev, h });
          prevDh = dh;
          if (d % 2 === 0 && smp(x, z, h + 2.6) && hit.height - h > 0.3) low.push({ gap: +(hit.height - h).toFixed(2), x: Math.round(x), z: Math.round(z), br: ge.brunnel, cls: ge.cls, name: ge.name });
          prev = h;
        }
      }
    }
  const bucket = <T,>(arr: T[], key: (o: T) => string) => { const r: Record<string, number> = {}; for (const o of arr) { const kk = key(o); r[kk] = (r[kk] ?? 0) + 1; } return r; };
  const cl = <T extends { x: number; z: number }>(arr: T[], val: (o: T) => number, lab: (o: T) => string) => {
    const mm = new Map<string, { n: number; v: number; o: T }>();
    for (const o of arr) { const kk = `${Math.round(o.x / 15) * 15},${Math.round(o.z / 15) * 15}`; const c = mm.get(kk) ?? { n: 0, v: 0, o }; c.n++; if (Math.abs(val(o)) > Math.abs(c.v)) { c.v = val(o); c.o = o; } mm.set(kk, c); }
    return [...mm.entries()].sort((a, b) => Math.abs(b[1].v) - Math.abs(a[1].v)).slice(0, Number(P.get("ncl") ?? 10)).map(([kk, c]) => `${kk} n=${c.n} ${c.v} ${lab(c.o)}`).join(' | ');
  };
  log(`CHECK wheel-scan: ${km.toFixed(1)} km, ${n} samples; steps>6cm ${steps.length} ${JSON.stringify(bucket(steps, (o) => Math.abs(o.dh) > 1 ? '>1m' : Math.abs(o.dh) > 0.3 ? '0.3-1m' : Math.abs(o.dh) > 0.12 ? '12-30cm' : '6-12cm'))} by brunnel ${JSON.stringify(bucket(steps, (o) => o.br))} at edge ends ${steps.filter((o) => o.end).length}, at chunk borders ${steps.filter((o) => o.border).length}`);
  const ex = steps.filter((o) => o.br === 'none' && Math.abs(o.dh) <= 0.3 && (P.get('ends') ? o.end : !o.end));
  log(`  plain small steps e.g. ${ex.filter((_, i) => i % Math.max(1, Math.floor(ex.length / 8)) === 0).slice(0, 8).map((o) => `${o.x},${o.z} ${o.dh} ${o.cls} "${o.name}" d=${o.d}/${o.len}`).join(' | ')}`);
  const big = steps.slice().sort((a, b) => Math.abs(b.dh) - Math.abs(a.dh)).slice(0, 8);
  log(`  biggest: ${big.map((o) => `${o.x},${o.z} ${o.dh} ${o.cls}/${o.br} "${o.name}" d=${o.d}/${o.len}`).join(' | ')}`);
  const nd = Number(P.get('detail') ?? 0);
  if (nd) {
    // details of the biggest steps: covering items before / at the step (chunk containing the point)
    const seen = new Set<string>();
    const lst = steps.slice().sort((a, b) => Math.abs(b.dh) - Math.abs(a.dh)).filter((o) => { const k = `${Math.round(o.x / 15)},${Math.round(o.z / 15)}`; if (seen.has(k)) return false; seen.add(k); return Math.abs(o.dh) >= Number(P.get('dmin') ?? 0); });
    for (const o of lst.slice(Number(P.get('d0') ?? 0), Number(P.get('d0') ?? 0) + nd)) {
      const bt = built.find((b) => o.x >= b.vc.bounds.minX && o.x < b.vc.bounds.maxX && o.z >= b.vc.bounds.minZ && o.z < b.vc.bounds.maxZ)!;
      const q = (bt.rc as any).queries;
      const fmt = (x: number, z: number) => q.debugAt(x, z).map((d: any) => { const e = bt.net.edges[d[1]]; return `${d[0]}#${d[1]}${e.chain ? '/' + e.chain : ''}=${d[2].toFixed(2)}`; }).join(' ');
      log(`  STEP ${o.dh} at ${o.x},${o.z} ${o.cls}/${o.br} "${o.name}" d=${o.d}/${o.len}: prev ${o.ph.toFixed(2)} → ${o.h.toFixed(2)} | before [${fmt(o.px, o.pz)}] | at [${fmt(o.x, o.z)}]`);
    }
  }
  log(`  step clusters: ${cl(steps, (o) => o.dh, (o) => `${o.cls}/${o.br} "${o.name}" d=${o.d}/${o.len}`)}`);
  const kc = (arr: Kink[]) => `${arr.length}/${arr.filter((o) => o.k > 0.03).length}/${arr.filter((o) => o.k > 0.06).length}`;
  log(`CHECK kinks (>1.5/3/6 %/m): kink1m ${kc(kink1)} kink4m ${kc(kink4)}; kink4m non-service >1.5 ${kink4.filter((o) => o.cls !== 'service').length} >3 ${kink4.filter((o) => o.cls !== 'service' && o.k > 0.03).length}`);
  const endD = (o: Kink) => Math.min(o.d, o.len - o.d);
  log(`  kink4m>1.5 by end distance: ${JSON.stringify(bucket(kink4, (o) => endD(o) < 5 ? '<5' : endD(o) < 15 ? '5-15' : endD(o) < 30 ? '15-30' : '>30'))} by class ${JSON.stringify(bucket(kink4, (o) => o.cls))} by brunnel ${JSON.stringify(bucket(kink4, (o) => o.br))} >3 ${JSON.stringify(bucket(kink4.filter((o) => o.k > 0.03), (o) => o.br))}; >3 by end ${JSON.stringify(bucket(kink4.filter((o) => o.k > 0.03), (o) => endD(o) < 5 ? '<5' : endD(o) < 15 ? '5-15' : endD(o) < 30 ? '15-30' : '>30'))}`);
  const kl = (o: Kink) => `${o.cls} "${o.name}" d=${o.d}/${o.len}`;
  log(`  kink1m>6 clusters: ${cl(kink1.filter((o) => o.k > 0.06), (o) => o.k, kl)}`);
  log(`  kink4m>3 clusters: ${cl(kink4.filter((o) => o.k > 0.03), (o) => o.k, kl)}`);
  log(`  kink4m>3 non-service clusters: ${cl(kink4.filter((o) => o.k > 0.03 && o.cls !== 'service'), (o) => o.k, kl)}`);
  { const mid = kink4.filter((o) => o.k <= 0.03); log(`  kink4m 1.5-3 examples: ${mid.filter((_, i) => i % Math.max(1, Math.floor(mid.length / 12)) === 0).slice(0, 12).map((o) => `${o.x},${o.z} ${o.k} ${kl(o)}`).join(' | ')}`); }
  log(`  kink4m>1.5 non-service clusters: ${cl(kink4.filter((o) => o.cls !== 'service'), (o) => o.k, kl)}`);
  log(`CHECK low-clearance: ${low.filter((o) => o.gap < 2.2).length} within 0.3–2.2 m, ${low.filter((o) => o.gap >= 2.2).length} within 2.2–4.1 m; ${cl(low.filter((o) => o.gap < 2.2), (o) => o.gap, (o) => `${o.cls}/${o.br} "${o.name}"`)}`);
}

function runChecks(built: Built[], elev: ElevationSource) {
  const hit = makeGroundHit(), hit2 = makeGroundHit();
  reliefChecks(built, elev);
  // 1) chunk border consistency
  if (built.length > 1) {
    const [A, B] = built;
    const zb = A.vc.bounds.minZ;
    let maxStep = 0, n = 0, worst = '', missing = 0;
    let maxDef = 0, defAt = '';
    const defList: string[] = [];
    const steps: number[] = [];
    for (let x = A.vc.bounds.minX; x <= A.vc.bounds.maxX; x += 0.2) {
      for (const dz of [-1.5, 0, 1.5]) {
        const z = zb + dz;
        const a = A.rc.sample(x, z, hit), b = B.rc.sample(x, z, hit2);
        if (a && b) {
          const d = Math.abs(hit.height - hit2.height);
          n++;
          steps.push(d);
          if (d > maxStep) { maxStep = d; worst = `${x.toFixed(1)},${z.toFixed(1)}`; }
        } else if (a !== b && dz === 0) {
          // ribbon present in one chunk only at the border line
          missing++;
        }
      }
    }
    const cellA = A.size / A.N;
    for (let x = A.vc.bounds.minX; x <= A.vc.bounds.maxX; x += cellA) {
      const r = elev.sampleRaw(x, zb);
      const dd = Math.abs(A.rc.deform(x, zb, r) - B.rc.deform(x, zb, r));
      if (dd > 0.03) defList.push(`${x.toFixed(1)}:${(dd * 100).toFixed(0)}cm(${A.rc.deform(x, zb, r).toFixed(2)}/${B.rc.deform(x, zb, r).toFixed(2)} raw ${r.toFixed(2)})`);
      if (dd > maxDef) { maxDef = dd; defAt = x.toFixed(1); }
    }
    steps.sort((a, b) => b - a);
    log(`CHECK border: ${n} shared road samples (border line ±1.5 m), max height step ${(maxStep * 100).toFixed(2)} cm at ${worst}, 2nd..5th ${steps.slice(1, 5).map((v) => (v * 100).toFixed(1)).join(',')} cm, ${steps.filter((v) => v > 0.02).length} > 2 cm; ${missing} border-line samples (0.2 m apart) on a ribbon in one chunk only; max deform mismatch at border vertices ${(maxDef * 100).toFixed(2)} cm at x=${defAt}; > 3 cm: ${defList.length} ${defList.slice(0, 12).join(' ')}`);
  }
  // 2) terrain above road
  for (const bt of built) {
    const b = bt.vc.bounds;
    let rnd = 12345;
    const R = () => ((rnd = (Math.imul(rnd, 1664525) + 1013904223) >>> 0) / 4294967296);
    let onRoad = 0, maxV = -Infinity, cnt = 0, at = '';
    const vs: number[] = [];
    for (let i = 0; i < 1500000; i++) {
      const x = b.minX + R() * (b.maxX - b.minX), z = b.minZ + R() * (b.maxZ - b.minZ);
      const th = terrainAt(bt, x, z);
      // highest surface not more than 1.5 m above the terrain: catches roads buried by terrain, incl. under bridges
      if (!bt.rc.sample(x, z, hit, th)) continue;
      onRoad++;
      const v = th - hit.height;
      if (v > 0) { cnt++; vs.push(v); }
      if (v > maxV) { maxV = v; at = `${x.toFixed(1)},${z.toFixed(1)} road ${hit.height.toFixed(2)} terrain ${th.toFixed(2)}`; }
    }
    vs.sort((a, b) => b - a);
    log(`CHECK terrain-above-road ${bt.vc.tx}/${bt.vc.ty}: ${onRoad} on-road samples, max (terrain - road) ${maxV.toFixed(3)} m at ${at}; ${cnt} samples > 0 (top: ${vs.slice(0, 5).map((v) => v.toFixed(2)).join(',')})`);
  }
  // 3) sample cost
  {
    const A = built[0];
    const b = A.vc.bounds;
    const pts = new Float64Array(200000);
    let rnd = 777;
    const R = () => ((rnd = (Math.imul(rnd, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < pts.length; i++) pts[i] = i & 1 ? b.minZ + R() * (b.maxZ - b.minZ) : b.minX + R() * (b.maxX - b.minX);
    const onPts: number[] = [];
    for (let i = 0; i < pts.length && onPts.length < 200000; i += 2) if (A.rc.sample(pts[i], pts[i + 1], hit)) onPts.push(pts[i], pts[i + 1]);
    // pad on-road set by jittering
    while (onPts.length < 200000) {
      const k = (Math.floor(R() * (onPts.length / 2))) * 2;
      onPts.push(onPts[k] + (R() - 0.5) * 0.5, onPts[k + 1] + (R() - 0.5) * 0.5);
    }
    for (const [label, arr] of [['random', pts], ['on-road', Float64Array.from(onPts)]] as const) {
      let acc = 0;
      const t0 = performance.now();
      for (let rep = 0; rep < 2; rep++) for (let i = 0; i < arr.length; i += 2) if (A.rc.sample(arr[i], arr[i + 1], hit, 600)) acc += hit.height;
      const us = ((performance.now() - t0) * 1000) / arr.length;
      log(`CHECK sample() ${label}: ${us.toFixed(3)} µs/call (${acc > 0 ? 'ok' : '-'})`);
    }
  }
  // 4) bumpiness along drivable roads (via sample(), 1 m steps along centrelines)
  {
    const A = built[0];
    const net = A.net;
    const d2: number[] = [];
    let maxG = 0, worst = '';
    let maxC = 0;
    for (const e of net.edges) {
      if (!e.style.drivable) continue;
      const hs: number[] = [];
      const tmp = { x: 0, z: 0, h: 0, i: 0 };
      for (let s = 0; s <= e.len; s += 1) {
        net.pointAt(e, s, tmp);
        if (!e.inside[tmp.i]) { hs.length = 0; continue; }
        if (!A.rc.sample(tmp.x, tmp.z, hit, tmp.h + 0.5)) { hs.length = 0; continue; }
        hs.push(hit.height);
        const k = hs.length;
        if (k >= 3) {
          const c = Math.abs(hs[k - 1] - 2 * hs[k - 2] + hs[k - 3]);
          d2.push(c);
          if (c > maxC) { maxC = c; worst = `${e.style.key} "${e.name}" at ${tmp.x.toFixed(1)},${tmp.z.toFixed(1)}`; }
        }
        if (k >= 2) maxG = Math.max(maxG, Math.abs(hs[k - 1] - hs[k - 2]));
      }
    }
    d2.sort((a, b) => a - b);
    const pc = (p: number) => d2[Math.min(d2.length - 1, Math.floor(d2.length * p))];
    log(`CHECK bumpiness: ${d2.length} samples; |Δ²h| per 1 m: p50 ${(pc(0.5) * 1000).toFixed(1)} mm, p99 ${(pc(0.99) * 1000).toFixed(1)} mm, p99.9 ${(pc(0.999) * 1000).toFixed(1)} mm, max ${(maxC * 1000).toFixed(0)} mm at ${worst}; max grade ${(maxG * 100).toFixed(1)}%`);
  }
}

main().catch((e) => { log('ERROR ' + (e.stack ?? e)); (window as any).__ready = true; });
