/**
 * Performance of the garage cars, measured with the headless vehicle simulation, checked against
 * plausible bands, against the order the catalogue promises, and against the stored table the
 * shop's stats bars are built from (perf.data.ts; regenerate with GARAGE_MEASURE=1, see perf.gen.test.ts).
 * Measured values are printed with `[measure]` (npx vitest run src/garage --silent=false).
 */
import { beforeAll, describe, expect, test } from 'vitest';
import type RAPIER from '@dimforge/rapier3d-compat';
import { initRapier } from '../vehicle/testutil';
import { CARS, MAX_LEVEL, carById, type UpgradeKind } from './catalog';
import { buildModifiers, buildSpec, buildTuning, noUpgrades, type UpgradeLevels } from './build';
import { measureAccel, measureBrake, measureCornering, measureLaneChange } from './measure';
import { carStats, figures, statRanges } from './perf';
import { PERF } from './perf.data';

let R: typeof RAPIER;
beforeAll(async () => {
  R = await initRapier();
});

const log = (...a: unknown[]) => console.log('[measure]', ...a);
const maxed = (): UpgradeLevels => ({ engine: MAX_LEVEL, tyres: MAX_LEVEL, brakes: MAX_LEVEL, suspension: MAX_LEVEL, equipment: MAX_LEVEL });

/** plausible bands per car: [t100 lo, hi], [vmax lo, hi], [brake lo, hi] (stock) */
const BANDS: Record<string, { t100: [number, number]; vmax: [number, number]; brake: [number, number] }> = {
  hatch: { t100: [8, 11], vmax: [185, 225], brake: [38, 50] },
  saloon: { t100: [8.5, 11.5], vmax: [190, 230], brake: [38, 50] },
  van: { t100: [9, 12.5], vmax: [175, 210], brake: [40, 54] },
  ev: { t100: [5, 7.5], vmax: [180, 215], brake: [37, 48] },
  sport: { t100: [3.8, 6], vmax: [260, 320], brake: [36, 44] },
  limo: { t100: [6, 9], vmax: [250, 320], brake: [36, 46] },
  super: { t100: [3.5, 5.5], vmax: [310, 380], brake: [35, 42] },
};

describe('stock cars: measured performance', () => {
  const rows: string[] = [];
  const got: Record<string, { t100: number; t160: number; vmax: number; brake: number; lat: number }> = {};

  for (const car of CARS) {
    test(`${car.id}: within its plausible band and matching the shop table`, () => {
      const up = noUpgrades();
      const spec = buildSpec(car, up), tun = buildTuning(car, up);
      const a = measureAccel(R, spec, tun);
      const b = measureBrake(R, spec, tun);
      const c = measureCornering(R, spec, tun);
      got[car.id] = { t100: a.t100, t160: a.t160, vmax: a.vmax, brake: b.dist, lat: c.latG };
      rows.push(
        `${car.name.padEnd(18)} 0-100 ${a.t100.toFixed(2)} s | 0-160 ${a.t160.toFixed(2)} s | 0-200 ${a.t200 > 0 ? a.t200.toFixed(1) + ' s' : '—'} | top ${a.vmax.toFixed(0)} km/h | 100-0 ${b.dist.toFixed(1)} m | lat ${c.latG.toFixed(2)} g | comfort ${car.comfort}`,
      );
      const band = BANDS[car.id];
      expect(band, 'band defined').toBeDefined();
      expect(a.finite && b.finite && c.finite).toBe(true);
      expect(a.t100).toBeGreaterThan(band.t100[0]);
      expect(a.t100).toBeLessThan(band.t100[1]);
      expect(a.vmax).toBeGreaterThan(band.vmax[0]);
      expect(a.vmax).toBeLessThan(band.vmax[1]);
      expect(b.dist).toBeGreaterThan(band.brake[0]);
      expect(b.dist).toBeLessThan(band.brake[1]);
      expect(c.latG).toBeGreaterThan(0.75);
      expect(c.latG).toBeLessThan(1.15);
      // the table the stats bars use is what the simulation measures
      const p = PERF[car.id];
      expect(p, 'perf.data.ts has this car (regenerate it)').toBeDefined();
      expect(Math.abs(p.accel[0].t100 - a.t100)).toBeLessThan(0.3);
      expect(Math.abs(p.accel[0].vmax - a.vmax)).toBeLessThan(5);
      expect(Math.abs(p.brake[0][0] - b.dist)).toBeLessThan(1);
      expect(Math.abs(p.lat[0][0] - c.latG)).toBeLessThan(0.03);
    });
  }

  test('the catalogue order holds: faster cars are faster, the van is the slowest, the supercar the fastest', () => {
    log('stock cars:\n  ' + rows.join('\n  '));
    const g = got;
    for (const id of CARS.map((c) => c.id)) expect(g[id], id).toBeDefined();
    // acceleration
    expect(g.super.t160).toBeLessThan(g.sport.t160);
    expect(g.sport.t160).toBeLessThan(g.ev.t160);
    expect(g.ev.t100).toBeLessThan(g.limo.t100);
    expect(g.limo.t100).toBeLessThan(g.hatch.t100);
    expect(g.hatch.t100).toBeLessThan(g.van.t100);
    expect(g.saloon.t100).toBeLessThan(g.van.t100);
    // top speed
    expect(g.super.vmax).toBeGreaterThan(g.sport.vmax);
    expect(g.sport.vmax).toBeGreaterThan(g.limo.vmax - 10);
    expect(g.limo.vmax).toBeGreaterThan(g.saloon.vmax);
    expect(g.van.vmax).toBeLessThan(g.hatch.vmax);
    // brakes / grip
    expect(g.super.brake).toBeLessThan(g.hatch.brake);
    expect(g.sport.brake).toBeLessThan(g.saloon.brake);
    expect(g.van.brake).toBeGreaterThan(g.hatch.brake);
    expect(g.super.lat).toBeGreaterThan(g.hatch.lat);
    expect(g.van.lat).toBeLessThan(g.hatch.lat);
    // comfort
    const cf = (id: string) => carById(id)!.comfort;
    expect(cf('limo')).toBeGreaterThan(cf('saloon'));
    expect(cf('saloon')).toBeGreaterThan(cf('hatch'));
    expect(cf('hatch')).toBeGreaterThan(cf('sport'));
    expect(cf('sport')).toBeGreaterThan(cf('super'));
  });
});

describe('every car stays easy to drive with the default assists', () => {
  for (const car of CARS) {
    for (const which of ['stock', 'fully upgraded'] as const) {
      test(`${car.id} (${which}): straight stop, controlled lane change at 80 km/h, tame launch`, () => {
        const up = which === 'stock' ? noUpgrades() : maxed();
        const spec = buildSpec(car, up), tun = buildTuning(car, up);
        const b = measureBrake(R, spec, tun);
        const l = measureLaneChange(R, spec, tun);
        const a = measureAccel(R, spec, tun, 12);
        log(
          `${car.id} ${which}: stop drift ${b.drift.toFixed(2)} m, yaw ${b.yawDeg.toFixed(1)}° | lane change @80: side-slip ${l.slipDeg.toFixed(1)}°, yaw rate ${l.yaw.toFixed(2)} rad/s, min up ${l.minUp.toFixed(3)}, end ${l.kmh.toFixed(0)} km/h | launch wheelspin ${a.launchSlip.toFixed(2)} s`,
        );
        expect(b.finite && l.finite && a.finite).toBe(true);
        expect(b.drift).toBeLessThan(0.5);
        expect(b.yawDeg).toBeLessThan(3);
        expect(l.slipDeg).toBeLessThan(10);
        expect(l.yaw).toBeLessThan(0.9);
        expect(l.minUp).toBeGreaterThan(0.95);
        expect(l.kmh).toBeGreaterThan(65);
        expect(a.launchSlip).toBeLessThan(0.8);
        expect(a.minUp).toBeGreaterThan(0.95);
      });
    }
  }
});

describe('upgrades', () => {
  test('fully upgraded figures match the table (top speed, braking, cornering)', () => {
    const rows: string[] = [];
    for (const car of CARS) {
      const up = maxed();
      const spec = buildSpec(car, up), tun = buildTuning(car, up);
      const a = measureAccel(R, spec, tun);
      const b = measureBrake(R, spec, tun);
      const p = PERF[car.id];
      rows.push(`${car.id.padEnd(7)} 0-100 ${a.t100.toFixed(2)} s | 0-160 ${a.t160.toFixed(2)} s | top ${a.vmax.toFixed(0)} km/h | 100-0 ${b.dist.toFixed(1)} m`);
      expect(Math.abs(p.accel[MAX_LEVEL].vmax - a.vmax)).toBeLessThan(5);
      expect(Math.abs(p.brake[MAX_LEVEL][MAX_LEVEL] - b.dist)).toBeLessThan(1);
    }
    log('fully upgraded:\n  ' + rows.join('\n  '));
  });

  test('each level is a real, monotonic improvement in the measured table', () => {
    for (const car of CARS) {
      const p = PERF[car.id];
      for (let l = 1; l <= MAX_LEVEL; l++) {
        // engine: more top speed or quicker 0-160
        const prev = p.accel[l - 1], cur = p.accel[l];
        expect(cur.vmax >= prev.vmax - 1 && (cur.vmax > prev.vmax || cur.t160 < prev.t160 + 0.05), `${car.id} engine ${l}`).toBe(true);
        // brakes (on stock tyres): never longer
        expect(p.brake[0][l], `${car.id} brakes ${l}`).toBeLessThan(p.brake[0][l - 1] + 0.3);
        // tyres (stock brakes / stock suspension): more grip, never longer stops with the best brakes
        expect(p.lat[l][0], `${car.id} tyres ${l} grip`).toBeGreaterThan(p.lat[l - 1][0] - 0.005);
        expect(p.brake[l][MAX_LEVEL], `${car.id} tyres ${l} braking`).toBeLessThan(p.brake[l - 1][MAX_LEVEL] + 0.3);
      }
      // the full set is clearly better than stock
      expect(p.accel[MAX_LEVEL].vmax).toBeGreaterThanOrEqual(p.accel[0].vmax);
      expect(p.accel[MAX_LEVEL].t160).toBeLessThan(p.accel[0].t160 - 0.04);
      expect(p.brake[MAX_LEVEL][MAX_LEVEL]).toBeLessThan(p.brake[0][0] - 0.4);
      expect(p.lat[MAX_LEVEL][0]).toBeGreaterThan(p.lat[0][0] + 0.02);
    }
  });

  test('stats bars never drop with an upgrade level and differ clearly between cars', () => {
    const r = statRanges();
    const kinds: UpgradeKind[] = ['engine', 'tyres', 'brakes', 'suspension'];
    for (const car of CARS) {
      for (const k of kinds) {
        for (let l = 1; l <= MAX_LEVEL; l++) {
          const a = carStats(figures(car, { ...noUpgrades(), [k]: l - 1 }), r);
          const b = carStats(figures(car, { ...noUpgrades(), [k]: l }), r);
          for (const label of Object.keys(a) as (keyof typeof a)[]) expect(b[label], `${car.id} ${k} ${l} ${label}`).toBeGreaterThanOrEqual(a[label] - 0.02);
        }
      }
    }
    const s = (id: string) => carStats(figures(carById(id)!, noUpgrades()), r);
    expect(s('super').Speed).toBeGreaterThan(s('hatch').Speed + 0.4);
    expect(s('super').Acceleration).toBeGreaterThan(s('hatch').Acceleration + 0.4);
    expect(s('limo').Comfort).toBeGreaterThan(s('super').Comfort + 0.4);
    expect(s('super').Braking).toBeGreaterThan(s('van').Braking + 0.3);
    log(
      'stock stats bars:\n  ' +
        CARS.map((c) => `${c.id.padEnd(7)} ${Object.entries(s(c.id)).map(([k, v]) => `${k} ${v.toFixed(2)}`).join('  ')}`).join('\n  '),
    );
  });

  test('suspension adds comfort, equipment adds fares and tips', () => {
    for (const car of CARS) {
      let prev = buildModifiers(car, noUpgrades());
      for (let l = 1; l <= MAX_LEVEL; l++) {
        const m = buildModifiers(car, { ...noUpgrades(), suspension: l, equipment: l });
        expect(m.comfort).toBeGreaterThan(prev.comfort);
        expect(m.fareMultiplier).toBeGreaterThanOrEqual(prev.fareMultiplier);
        expect(m.tipMultiplier).toBeGreaterThanOrEqual(prev.tipMultiplier);
        expect(m.fareMultiplier * m.tipMultiplier).toBeGreaterThan(prev.fareMultiplier * prev.tipMultiplier);
        prev = m;
      }
    }
  });
});
