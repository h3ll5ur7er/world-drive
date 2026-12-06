#!/usr/bin/env node
/**
 * World survey: load the game at a place, take a standard set of screenshots (player view, drone views, a tour of
 * bridges / tunnels / steep streets / junctions / main roads, a "drive-by" strip) and collect road and terrain
 * metrics, for judging how a location looks and drives.
 *
 *   scripts/slot.sh timeout 1500 node scripts/survey.mjs --name=spiez --lat=46.6866 --lon=7.6801 --out=<dir>
 *       [--points="46.6547,7.7747,leissigen;46.66,7.76,tunnel"]   more spots, visited in the same browser session
 *       [--tour=10] [--drive=6] [--soak=1] [--q=medium] [--w=1280] [--h=720] [--base=http://localhost:4173]
 *       [--settle=4000] [--time=14] [--ready=300 (s to wait for a spot to load)]
 *
 * Writes <out>/<name>/NN-*.jpg and <out>/<name>/report.json and prints a summary. Always run it through
 * scripts/slot.sh: only a few headless browsers may run at the same time.
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = require('/opt/node-tools/node_modules/playwright'));
}
const here = dirname(fileURLToPath(import.meta.url));
const flags = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.slice(2), 'true'] : [a.slice(2, i), a.slice(i + 1)];
  }),
);
const name = flags.name ?? 'place';
const lat0 = Number(flags.lat);
const lon0 = Number(flags.lon);
if (!Number.isFinite(lat0) || !Number.isFinite(lon0) || !flags.out) {
  console.error('usage: survey.mjs --name=<id> --lat=<lat> --lon=<lon> --out=<dir> [--points="lat,lon,label;…"] [--tour=10] [--drive=6] [--soak=1]');
  process.exit(2);
}
const base = flags.base ?? 'http://localhost:4173';
const q = flags.q ?? 'medium';
const W = Number(flags.w ?? 1280);
const H = Number(flags.h ?? 720);
const tourN = Number(flags.tour ?? 10);
const driveN = Number(flags.drive ?? 6);
const soak = flags.soak !== undefined && flags.soak !== '0';
const settle = Number(flags.settle ?? 4000);
const outDir = join(flags.out, name);
mkdirSync(outDir, { recursive: true });
const spots = [{ lat: lat0, lon: lon0, label: name }];
for (const p of (flags.points ?? '').split(';').map((s) => s.trim()).filter(Boolean)) {
  const [la, lo, label] = p.split(',');
  spots.push({ lat: Number(la), lon: Number(lo), label: label || `${la},${lo}` });
}

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
  proxy: proxy ? { server: proxy, bypass: '127.0.0.1,localhost' } : undefined,
});
const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
const errors = [];
const failedHosts = {};
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  const t = m.text();
  if (/overpass|GPU stall|net::ERR_FAILED|Failed to load resource/.test(t)) return;
  if (errors.length < 40) errors.push(t.slice(0, 300));
});
page.on('pageerror', (e) => errors.push('PAGEERROR ' + String(e.stack || e.message).slice(0, 600)));
page.on('requestfailed', (r) => {
  try {
    const h = new URL(r.url()).host;
    failedHosts[h] = (failedHosts[h] || 0) + 1;
  } catch {
    // ignore
  }
});
page.on('response', (r) => {
  if (r.status() >= 400) {
    try {
      const h = new URL(r.url()).host + ' ' + r.status();
      failedHosts[h] = (failedHosts[h] || 0) + 1;
    } catch {
      // ignore
    }
  }
});

const report = { name, base, quality: q, viewport: [W, H], spots: [], errors, failedHosts };
let shotNo = 0;
const log = (...a) => console.log(...a);
const sleep = (ms) => page.waitForTimeout(ms);
const frames = (n = 3) => page.evaluate((k) => new Promise((res) => { let i = 0; const f = () => (++i >= k ? res(0) : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
const diag = (file) => page.evaluate(readFileSync(join(here, 'diag', file), 'utf8'));

/** Wait until the world around the player is built (chunk queue empty for a while). */
async function idle(maxMs = 150000) {
  const t0 = Date.now();
  let quiet = 0;
  while (Date.now() - t0 < maxMs) {
    const st = await page.evaluate(() => {
      const g = window.__game, s = g && g.session;
      if (!s || !s.ready) return { ready: false };
      const w = s.world;
      return { ready: true, q: w.queue.length, busy: w.busy, chunks: w.loadedChunkCount };
    });
    if (st.ready && st.q === 0 && !st.busy) {
      if (++quiet >= 3) return Date.now() - t0;
    } else quiet = 0;
    await sleep(1500);
  }
  return -1;
}

async function shot(spot, kind, label, extra = {}) {
  const file = `${String(++shotNo).padStart(2, '0')}-${kind}${label ? '-' + label.replace(/[^a-z0-9]+/gi, '_').slice(0, 40) : ''}.jpg`;
  await frames(3);
  await sleep(350);
  await frames(2);
  const where = await page.evaluate(() => {
    const g = window.__game, s = g.session, p = s.vehicle.telemetry.position;
    const ll = s.frame.toLatLon(p.x, p.z);
    return { lat: +ll.lat.toFixed(6), lon: +ll.lon.toFixed(6), x: +p.x.toFixed(1), z: +p.z.toFixed(1), y: +p.y.toFixed(1) };
  });
  await page.screenshot({ path: join(outDir, file), type: 'jpeg', quality: 82 });
  const rec = { file, kind, label, ...where, ...extra };
  spot.shots.push(rec);
  log(`  [shot] ${file}  ${where.lat},${where.lon}${extra.road ? '  ' + extra.road : ''}`);
  return rec;
}

const setCam = (cam) => page.evaluate((c) => void (window.__game.devCam = c), cam);
const hud = (on) => page.evaluate((v) => void (document.getElementById('ui').style.opacity = v ? '' : '0'), on);

/** Put the car at a point of the road graph (lane, heading along the road), let it settle, reset the camera. */
const placeCar = (pt) =>
  page.evaluate((p) => {
    const g = window.__game, s = g.session, w = s.world, v = s.vehicle;
    const hit = { height: 0, nx: 0, ny: 1, nz: 0, surface: 0, onRoad: false };
    const ok = w.sample(p.x, p.z, hit, p.y + 0.4);
    v.teleport(p.x, p.z, p.heading, ok ? hit.height : p.y);
    const inp = { ...g.input.poll(0) };
    for (const k in inp) if (typeof inp[k] === 'boolean') inp[k] = false;
    Object.assign(inp, { throttle: 0, brake: 1, clutch: 0, handbrake: 1, steer: 0, gearSelect: null, steerAnalog: true, lookX: 0, lookY: 0 });
    for (let i = 0; i < 150; i++) {
      v.setInput(inp);
      v.prePhysics(1 / 120);
      s.physics.step();
      v.postPhysics(1 / 120);
    }
    v.updateTelemetry(0);
    s.car.update(v.telemetry, 0);
    s.rig.reset(v.telemetry);
    const t = v.telemetry.position;
    return { loaded: ok, dropped: +(t.y - (ok ? hit.height : p.y)).toFixed(2), tilt: +(Math.acos(Math.min(1, Math.abs(v.telemetry.quaternion.w) ** 2 * 2 - 1 + 2 * v.telemetry.quaternion.y ** 2)) * 57.3).toFixed(0) };
  }, pt);

/** Interesting places on the loaded road graph around the player. */
const pickTour = (n, driveN) =>
  page.evaluate(
    ([N, D]) => {
      const g = window.__game, s = g.session, w = s.world, G = w.graph;
      const t = s.vehicle.telemetry.position;
      const P = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
      const edges = [...G.edges.values()].filter((e) => e.alive && e.kind === 'road' && e.length > 12);
      const d2 = (e) => (e.x[e.n >> 1] - t.x) ** 2 + (e.z[e.n >> 1] - t.z) ** 2;
      const at = (e, sPos, kind, note) => {
        G.pointAt(e, Math.max(1, Math.min(e.length - 1, sPos)), 0, P);
        const hd = Math.atan2(P.tx, -P.tz);
        const off = e.oneway ? 0 : Math.min(e.halfWidth / 2, 1.9) * (w.leftHandTraffic ? -1 : 1);
        const ll = s.frame.toLatLon(P.x, P.z);
        return { kind, note, x: P.x + Math.cos(hd) * off, z: P.z + Math.sin(hd) * off, y: P.y, heading: hd, road: `${e.cls}${e.brunnel && e.brunnel !== 'none' ? '/' + e.brunnel : ''} "${e.name}"`, lat: +ll.lat.toFixed(6), lon: +ll.lon.toFixed(6) };
      };
      const out = [];
      const far = (p) => out.every((o) => (o.x - p.x) ** 2 + (o.z - p.z) ** 2 > 70 * 70);
      const push = (p) => (far(p) ? (out.push(p), true) : false);
      const take = (list, k, f) => {
        let c = 0;
        for (const e of list) {
          if (c >= k) break;
          for (const p of f(e)) if (push(p)) c++;
        }
      };
      const share = Math.max(1, Math.round(N / 5));
      // bridges: from the approach and on the deck; tunnels: portal and inside
      const bridges = edges.filter((e) => e.brunnel === 'bridge').sort((a, b) => b.length - a.length);
      take(bridges, share, (e) => [at(e, 4, 'bridge', `${Math.round(e.length)} m, start`), at(e, e.length / 2, 'bridge', 'on the deck')]);
      const tunnels = edges.filter((e) => e.brunnel === 'tunnel').sort((a, b) => b.length - a.length);
      take(tunnels, share, (e) => [at(e, 3, 'tunnel', `${Math.round(e.length)} m, portal`), at(e, Math.min(e.length / 2, 60), 'tunnel', 'inside')]);
      // steepest stretches
      const grade = (e) => {
        let mx = 0, where = 0;
        for (let i = 3; i < e.n; i++) {
          const ds = e.s[i] - e.s[i - 3];
          if (ds < 8) continue;
          const gr = Math.abs(e.y[i] - e.y[i - 3]) / ds;
          if (gr > mx) (mx = gr), (where = e.s[i - 1]);
        }
        return { mx, where };
      };
      const steep = edges.filter((e) => !e.brunnel || e.brunnel === 'none').map((e) => ({ e, ...grade(e) })).sort((a, b) => b.mx - a.mx);
      take(steep.slice(0, 40), Math.max(1, share - 1), (o) => [at(o.e, o.where, 'steep', `${Math.round(o.mx * 100)} % grade`)]);
      // big junctions, seen from 22 m before
      const nodes = [...G.nodes.values()].filter((nd) => nd.edges.length >= 4).sort((a, b) => (a.x - t.x) ** 2 + (a.z - t.z) ** 2 - ((b.x - t.x) ** 2 + (b.z - t.z) ** 2));
      take(nodes.slice(0, 30), share, (nd) => {
        const es = nd.edges.map((id) => G.edges.get(id)).filter((e) => e && e.alive && e.kind === 'road' && e.length > 30 && (e.b === nd.id || !e.oneway));
        const e = es.sort((a, b) => b.rank - a.rank)[0];
        if (!e) return [];
        const p = at(e, e.b === nd.id ? e.length - 22 : 22, 'junction', `${nd.edges.length} arms`);
        if (e.b !== nd.id) p.heading += Math.PI;
        return [p];
      });
      // the most important roads
      const major = [...edges].sort((a, b) => b.rank - a.rank || d2(a) - d2(b));
      take(major.slice(0, 60), share, (e) => [at(e, e.length / 2, 'major', '')]);
      // and whatever is left: streets near the player
      const near = [...edges].sort((a, b) => d2(a) - d2(b));
      let seed = 12345;
      const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
      for (let i = 0; i < 400 && out.length < N; i++) {
        const e = near[Math.floor(rnd() * Math.min(near.length, 300))];
        if (e) push(at(e, e.length / 2, 'street', ''));
      }
      // drive-by strip: follow the road from the player's spot, a frame every 60 m
      const strip = [];
      let hitE = G.nearestEdge(t.x, t.z, 80, 'road');
      if (hitE && D > 0) {
        let e = hitE.edge, sPos = hitE.s, dir = 1, guard = 0;
        while (strip.length < D && guard++ < 400) {
          sPos += dir * 60;
          while ((sPos > e.length || sPos < 0) && guard++ < 400) {
            const nd = G.nodes.get(dir > 0 ? e.b : e.a);
            const over = dir > 0 ? sPos - e.length : -sPos;
            const next = nd.edges.map((id) => G.edges.get(id)).filter((x) => x && x !== e && x.alive && x.kind === 'road' && (x.a === nd.id || !x.oneway)).sort((a, b) => b.rank - a.rank || b.length - a.length)[0];
            if (!next) { guard = 1e9; break; }
            dir = next.a === nd.id ? 1 : -1;
            e = next;
            sPos = dir > 0 ? over : e.length - over;
          }
          if (guard >= 1e9) break;
          const p = at(e, sPos, 'drive', `${(strip.length + 1) * 60} m on`);
          if (dir < 0) p.heading += Math.PI;
          strip.push(p);
        }
      }
      return { tour: out.slice(0, N), strip, counts: { edges: edges.length, bridges: bridges.length, tunnels: tunnels.length, junctions: nodes.length, maxGrade: steep[0] ? +(steep[0].mx * 100).toFixed(0) : 0 } };
    },
    [n, driveN],
  );

const t00 = Date.now();
log(`[survey] ${name} ${lat0},${lon0} → ${outDir}`);
await page.goto(`${base}/?autostart&q=${q}#${lat0},${lon0}`, { waitUntil: 'load', timeout: 120000 });
// a licensed driver: no exam sheet over the picture
await page.evaluate(() => localStorage.setItem('taxi-worldwide.career', JSON.stringify({ version: 1, licensed: true, examScore: 90, rating: 4.7, ratedTrips: 70, cash: 60000, trips: 70, distanceKm: 300, visited: [] })));
await page.reload({ waitUntil: 'load', timeout: 120000 });

for (let si = 0; si < spots.length; si++) {
  const sp = spots[si];
  const spot = { label: sp.label, lat: sp.lat, lon: sp.lon, shots: [] };
  report.spots.push(spot);
  const t0 = Date.now();
  try {
    if (si > 0) {
      await page.evaluate((line) => window.cheat(line), `goto ${sp.lat} ${sp.lon}`);
      await sleep(2500);
    }
    await page.waitForFunction(() => !!window.__ready && !!window.__game.session && window.__game.session.ready, null, { timeout: Number(flags.ready ?? 300) * 1000 });
    spot.readyMs = Date.now() - t0;
    spot.idleMs = await idle();
    if (flags.time) await page.evaluate((h) => window.cheat(`time ${h}`), Number(flags.time));
    await sleep(settle);
    spot.info = await page.evaluate(() => {
      const g = window.__game, s = g.session, w = s.world, p = s.vehicle.telemetry.position;
      const r = w.nearestRoad(p.x, p.z, 80, false);
      const info = g.renderer.info.render;
      return { place: w.placeNameAt(p.x, p.z), road: r ? `${r.cls} "${r.name}"` : null, elevation: +p.y.toFixed(0), chunks: w.loadedChunkCount, edges: w.graph.edges.size, attribution: w.attribution(), fps: +g.fps.toFixed(1), triangles: info.triangles, drawCalls: info.calls, leftHand: !!w.leftHandTraffic };
    });
    log(` spot "${sp.label}": ready ${(spot.readyMs / 1000).toFixed(0)} s, idle ${(spot.idleMs / 1000).toFixed(0)} s — ${JSON.stringify(spot.info)}`);

    // ── the player's own view, then drone views ──
    await shot(spot, 'player', sp.label + '_hud');
    await hud(false);
    for (const [label, deg] of [['looking_north', 0], ['looking_east', 90], ['looking_south', 180], ['looking_west', 270]]) {
      const h = (deg * Math.PI) / 180;
      await setCam({ pos: [-Math.sin(h) * 260, 150, Math.cos(h) * 260], look: [0, 0, 0] });
      await shot(spot, 'drone', label);
    }
    await setCam({ pos: [0, 700, 1], look: [0, 0, 0] });
    await shot(spot, 'top', 'down_700m');
    await setCam({ pos: [0, 2500, 3200], look: [0, 0, -1500] });
    await shot(spot, 'far', 'looking_north_2500m');
    await setCam(null);

    // ── metrics ──
    try {
      spot.roadsteps = await diag('roadsteps.js');
    } catch (e) {
      spot.roadsteps = { error: String(e.message).slice(0, 200) };
    }
    try {
      spot.pits = await diag('pits.js');
    } catch (e) {
      spot.pits = { error: String(e.message).slice(0, 200) };
    }

    // ── tour ──
    const picked = await pickTour(tourN, driveN);
    spot.counts = picked.counts;
    log(`  graph: ${JSON.stringify(picked.counts)}`);
    for (const pt of [...picked.tour, ...picked.strip]) {
      const st = await placeCar(pt);
      const extra = { road: pt.road, note: pt.note, lat: pt.lat, lon: pt.lon, settle: st };
      await shot(spot, pt.kind, pt.road.replace(/"/g, ''), extra);
      if (pt.kind !== 'drive' && pt.kind !== 'street') {
        // the same place from a low drone, looking along the road
        await setCam({ pos: [-Math.sin(pt.heading) * 55 + Math.cos(pt.heading) * 18, 32, Math.cos(pt.heading) * 55 + Math.sin(pt.heading) * 18], look: [Math.sin(pt.heading) * 25, 0, -Math.cos(pt.heading) * 25] });
        await shot(spot, pt.kind + '_drone', pt.road.replace(/"/g, ''), extra);
        await setCam(null);
      }
    }
    await hud(true);

    // ── a fast-forwarded drive on the real roads (launches, getting stuck) ──
    if (soak) {
      try {
        await page.evaluate(() => {
          window.__soakKm = 1.2;
          window.__soakSpeeds = [50, 90];
        });
        const r = await diag('soak.js');
        spot.soak = { results: r.results, events: (r.events || []).slice(0, 12) };
        log(`  soak: ${JSON.stringify(r.results)}`);
      } catch (e) {
        spot.soak = { error: String(e.message).slice(0, 200) };
      }
    }
    const rs = spot.roadsteps || {};
    log(`  roads: ${rs.roadKm} km, steps ${rs.steps} ${JSON.stringify(rs.stepsBySize || {})}, low clearance <2.2 m: ${rs.lowUnder2_2}, barriers across tracks ${rs.barriersAcrossTracks}, across junctions ${rs.barriersAcrossJunctions}`);
    if (spot.pits && spot.pits.road) log(`  road vs terrain data (worst): ${JSON.stringify(spot.pits.road).slice(0, 500)}`);
  } catch (e) {
    spot.error = String(e.stack || e.message).slice(0, 800);
    log(`  [error] ${spot.error}`);
    try {
      await hud(true);
      await setCam(null);
      await page.screenshot({ path: join(outDir, `error-${si}.jpg`), type: 'jpeg', quality: 80 });
    } catch {
      // the page is gone
    }
  }
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 1));
}
report.totalS = Math.round((Date.now() - t00) / 1000);
writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 1));
log(`[survey] done in ${report.totalS} s — ${shotNo} screenshots, ${errors.length} console errors, failed requests: ${JSON.stringify(failedHosts)}`);
await browser.close();
process.exit(0);
