import { describe, expect, test } from 'vitest';
import { DEFAULT_CAR } from '../core/config';
import { AIRCRAFT } from '../flight/specs';
import { Garage, GARAGE_STORAGE_KEY, formatMoney, groupThousands, sanitizeState, type Wallet } from './index';
import { CARS, MAX_LEVEL, carById, niceRound, upgradePrice } from './catalog';
import { RENTAL_FEE_USD } from './planes';

class MemStorage {
  data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  clear() {
    this.data.clear();
  }
  getItem(k: string) {
    return this.data.has(k) ? this.data.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, String(v));
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
  key(i: number) {
    return [...this.data.keys()][i] ?? null;
  }
}
const mem = () => new MemStorage() as unknown as Storage;

const TIERS = ['Rookie', 'City driver', 'Trusted driver', 'Intercity', 'Airport VIP'];
/** CHF at 0.9 per USD */
function wallet(cash: number, tier = 0, rate = 0.9) {
  const w = {
    money: cash,
    t: tier,
    spent: [] as { amount: number; reason: string }[],
    cash: () => w.money,
    spend: (amount: number, reason: string) => {
      if (amount > w.money) return false;
      w.money -= amount;
      w.spent.push({ amount, reason });
      return true;
    },
    toLocal: (usd: number) => usd * rate,
    currency: () => 'CHF',
    tier: () => w.t,
    tierName: (i: number) => TIERS[Math.max(0, Math.min(4, i))],
  };
  return w satisfies Wallet & Record<string, unknown>;
}

function counting(g: Garage) {
  const c = { change: 0, car: 0, plane: 0 };
  g.onChange = () => c.change++;
  g.onCarChange = () => c.car++;
  g.onPlaneChange = () => c.plane++;
  return c;
}

describe('start state', () => {
  test('owns the starter hatchback only, no plane; the default car and neutral modifiers', () => {
    const g = new Garage(mem());
    expect(g.carSpec()).toEqual(DEFAULT_CAR);
    expect(g.carId()).toBe('hatch');
    expect(g.planeId()).toBe('');
    expect(g.modifiers()).toEqual({ comfort: 1, fareMultiplier: 1, tipMultiplier: 1 });
    const v = g.view();
    expect(v.cars.filter((c) => c.owned).map((c) => c.id)).toEqual(['car:hatch']);
    expect(v.cars.find((c) => c.active)?.id).toBe('car:hatch');
    expect(v.planes.every((p) => !p.owned)).toBe(true);
    expect(v.planes.map((p) => p.id.slice(6))).toEqual(AIRCRAFT.map((a) => a.id));
  });

  test('works without any storage and with storage that throws', () => {
    const bad = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('full'); } } as unknown as Storage;
    for (const st of [null, bad]) {
      const g = new Garage(st);
      g.setWallet(wallet(1e6, 4));
      expect(g.buy('car:saloon').ok).toBe(true);
      expect(g.carId()).toBe('saloon');
    }
  });
});

describe('buying', () => {
  test('no wallet → refused with a message', () => {
    const g = new Garage(mem());
    const r = g.buy('car:saloon');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/shift/i);
  });

  test('insufficient cash: refused, nothing charged, nothing changes', () => {
    const g = new Garage(mem());
    const w = wallet(1000);
    g.setWallet(w);
    const c = counting(g);
    const r = g.buy('car:saloon');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Not enough cash/);
    expect(r.message).toContain('CHF 14 400'); // 16 000 USD × 0.9
    expect(w.money).toBe(1000);
    expect(g.carId()).toBe('hatch');
    expect(c).toEqual({ change: 0, car: 0, plane: 0 });
  });

  test('tier lock: refused with the rank name', () => {
    const g = new Garage(mem());
    g.setWallet(wallet(1e7, 1));
    const r = g.buy('car:limo');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('Needs rank: Intercity');
    const item = g.view().cars.find((c) => c.id === 'car:limo')!;
    expect(item.locked).toBe('Needs rank: Intercity');
    expect(g.view().cars.find((c) => c.id === 'car:saloon')!.locked).toBe('');
  });

  test('success: charged in local currency, car owned and in use, onCarChange once', () => {
    const st = mem();
    const g = new Garage(st);
    const w = wallet(20_000);
    g.setWallet(w);
    const c = counting(g);
    const r = g.buy('car:saloon');
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/Taxi saloon/);
    expect(w.spent).toEqual([{ amount: 14_400, reason: 'Car: Taxi saloon' }]);
    expect(g.carId()).toBe('saloon');
    expect(g.carSpec().name).toBe('Taxi saloon');
    expect(g.modifiers().comfort).toBeGreaterThan(1);
    expect(g.modifiers().tipMultiplier).toBeGreaterThan(1);
    expect(c).toEqual({ change: 1, car: 1, plane: 0 });
    expect(JSON.parse(st.getItem(GARAGE_STORAGE_KEY)!).car).toBe('saloon');
    // buying it again does nothing (it is in use)
    expect(g.buy('car:saloon').ok).toBe(false);
    expect(w.spent.length).toBe(1);
  });

  test('unknown id is refused', () => {
    const g = new Garage(mem());
    g.setWallet(wallet(1e9, 4));
    expect(g.buy('car:spaceship').ok).toBe(false);
    expect(g.buy('').ok).toBe(false);
    expect(g.select('nope')).toBe(false);
  });

  test('a spend() that refuses (race with the career) is handled', () => {
    const g = new Garage(mem());
    const w = wallet(1e6, 4);
    w.spend = () => false;
    g.setWallet(w);
    expect(g.buy('car:saloon').ok).toBe(false);
    expect(g.carId()).toBe('hatch');
  });
});

describe('upgrades', () => {
  test('levels 1–3 with steeply rising prices; maxed after 3', () => {
    const g = new Garage(mem());
    const w = wallet(1e6);
    g.setWallet(w);
    const hatch = carById('hatch')!;
    const prices = [1, 2, 3].map((l) => upgradePrice(hatch, 'engine', l));
    expect(prices[1]).toBeGreaterThan(prices[0] * 2);
    expect(prices[2]).toBeGreaterThan(prices[1] * 2);
    for (let l = 1; l <= MAX_LEVEL; l++) {
      const item = g.view().upgrades.find((u) => u.id === 'upgrade:engine')!;
      expect(item.level).toBe(l - 1);
      expect(item.priceText).toBe(formatMoney(niceRound(prices[l - 1] * 0.9), 'CHF'));
      expect(g.buy('upgrade:engine').ok).toBe(true);
    }
    const item = g.view().upgrades.find((u) => u.id === 'upgrade:engine')!;
    expect(item.level).toBe(3);
    expect(item.maxLevel).toBe(3);
    expect(item.priceText).toBe('');
    expect(item.affordable).toBe(false);
    const r = g.buy('upgrade:engine');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/fully upgraded/);
  });

  test('tuning / modifiers change monotonically per level', () => {
    const g = new Garage(mem());
    g.setWallet(wallet(1e7));
    const peak = () => Math.max(...g.carTuning().torqueCurve!.map((p) => p[1]));
    const t0 = g.carTuning();
    const m0 = g.modifiers();
    let prev = { peak: peak(), brake: t0.brakeTorqueFront!, ls: t0.loadSensitivity!, comfort: m0.comfort, money: m0.fareMultiplier * m0.tipMultiplier, damper: t0.damperBumpFront! };
    for (let l = 1; l <= 3; l++) {
      for (const k of ['engine', 'brakes', 'tyres', 'suspension', 'equipment']) expect(g.buy('upgrade:' + k).ok).toBe(true);
      const t = g.carTuning();
      const m = g.modifiers();
      const cur = { peak: peak(), brake: t.brakeTorqueFront!, ls: t.loadSensitivity!, comfort: m.comfort, money: m.fareMultiplier * m.tipMultiplier, damper: t.damperBumpFront! };
      expect(cur.peak).toBeGreaterThan(prev.peak);
      expect(cur.brake).toBeGreaterThan(prev.brake);
      expect(cur.ls).toBeLessThan(prev.ls);
      expect(cur.comfort).toBeGreaterThan(prev.comfort);
      expect(cur.money).toBeGreaterThan(prev.money);
      expect(cur.damper).toBeLessThan(prev.damper);
      prev = cur;
    }
    expect(g.modifiers().comfort).toBeCloseTo(1.32, 5);
    expect(g.modifiers().fareMultiplier).toBeCloseTo(1.1, 5);
  });

  test('upgrades belong to their car; onCarChange only for physics upgrades', () => {
    const g = new Garage(mem());
    g.setWallet(wallet(1e7, 4));
    const c = counting(g);
    g.buy('upgrade:engine');
    expect(c.car).toBe(1);
    g.buy('upgrade:equipment');
    expect(c.car).toBe(1); // equipment: fares only, no reload
    expect(c.change).toBe(2);
    g.buy('car:sport');
    expect(c.car).toBe(2);
    expect(g.view().upgrades.find((u) => u.id === 'upgrade:engine')!.level).toBe(0);
    g.select('car:hatch');
    expect(c.car).toBe(3);
    expect(g.view().upgrades.find((u) => u.id === 'upgrade:engine')!.level).toBe(1);
  });

  test('upgrade items show current and next bars for the stats they change', () => {
    const g = new Garage(mem());
    g.setWallet(wallet(1e6));
    const eng = g.view().upgrades.find((u) => u.id === 'upgrade:engine')!;
    const labels = eng.stats.map((s) => s.label);
    expect(labels).toEqual(['Acceleration', 'Acceleration after upgrade', 'Speed', 'Speed after upgrade']);
    expect(eng.stats[1].value).toBeGreaterThan(eng.stats[0].value);
    expect(eng.stats[3].value).toBeGreaterThan(eng.stats[2].value);
    const eq = g.view().upgrades.find((u) => u.id === 'upgrade:equipment')!;
    expect(eq.stats.some((s) => s.label === 'Tips after upgrade')).toBe(true);
  });
});

describe('selecting and paint', () => {
  test('select switches between owned cars only; onCarChange only on a real change', () => {
    const g = new Garage(mem());
    g.setWallet(wallet(1e7, 4));
    const c = counting(g);
    expect(g.select('car:saloon')).toBe(false); // not owned
    expect(g.select('car:hatch')).toBe(false); // already in use
    expect(c.car).toBe(0);
    g.buy('car:ev');
    expect(g.carSpec().gearRatios.length).toBe(1);
    expect(g.select('hatch')).toBe(true); // bare ids work too
    expect(g.carId()).toBe('hatch');
    expect(c.car).toBe(2);
    // buying an owned car just brings it
    expect(g.buy('car:ev').ok).toBe(true);
    expect(g.carId()).toBe('ev');
  });

  test('paint is a free respray of the car in use and fires onCarChange', () => {
    const g = new Garage(mem());
    const c = counting(g);
    const paints = g.view().upgrades.filter((u) => u.id.startsWith('paint:'));
    expect(paints.length).toBe(carById('hatch')!.paints.length);
    expect(paints.filter((p) => p.active).length).toBe(1);
    const other = paints.find((p) => !p.active)!;
    expect(g.select(other.id)).toBe(true); // no wallet needed
    expect(c.car).toBe(1);
    expect(g.carColor()).toBe(carById('hatch')!.paints.find((p) => 'paint:' + p.id === other.id)!.color);
    expect(g.select(other.id)).toBe(false);
    expect(g.buy('paint:does-not-exist').ok).toBe(false);
  });
});

describe('aircraft', () => {
  test('none owned: the starter can be rented per flight; bigger ones need a rank', () => {
    const g = new Garage(mem());
    expect(g.canFly().ok).toBe(false); // no career
    const w = wallet(100);
    g.setWallet(w);
    let f = g.canFly();
    expect(f.ok).toBe(false);
    expect(f.rental).toBe(true);
    w.money = 10_000;
    f = g.canFly();
    expect(f.ok).toBe(true);
    expect(f.rental).toBe(true);
    expect(f.planeId).toBe('piston-twin');
    expect(f.feeText).toBe(formatMoney(niceRound(RENTAL_FEE_USD * 0.9), 'CHF'));
    const p = g.payForFlight();
    expect(p.ok).toBe(true);
    expect(p.planeId).toBe('piston-twin');
    expect(w.money).toBe(10_000 - niceRound(RENTAL_FEE_USD * 0.9));
    expect(g.view().planes.find((x) => x.id === 'plane:turboprop')!.locked).toBe('Needs rank: Intercity');
    expect(g.view().planes.find((x) => x.id === 'plane:bizjet')!.locked).toBe('Needs rank: Airport VIP');
  });

  test('buying a plane: owned, in use, flights are free; no car reload', () => {
    const g = new Garage(mem());
    const w = wallet(1e7, 3);
    g.setWallet(w);
    const c = counting(g);
    expect(g.buy('plane:bizjet').ok).toBe(false); // needs Airport VIP
    const r = g.buy('plane:piston-twin');
    expect(r.ok).toBe(true);
    expect(g.planeId()).toBe('piston-twin');
    expect(c).toEqual({ change: 1, car: 0, plane: 1 });
    const before = w.money;
    expect(g.canFly()).toMatchObject({ ok: true, rental: false, planeId: 'piston-twin' });
    expect(g.payForFlight().ok).toBe(true);
    expect(w.money).toBe(before);
    expect(g.buy('plane:turboprop').ok).toBe(true);
    expect(g.planeId()).toBe('turboprop');
    expect(g.select('plane:piston-twin')).toBe(true);
    expect(g.planeId()).toBe('piston-twin');
    expect(c.car).toBe(0);
    const plane = g.view().planes.find((p) => p.id === 'plane:turboprop')!;
    expect(plane.owned).toBe(true);
    expect(plane.stats.map((s) => s.label)).toEqual(['Speed', 'Altitude', 'Runway needed', 'Seats']);
  });

  test('plane stats: the jet is fastest and needs the longest runway', () => {
    const v = new Garage(mem()).view();
    const st = (id: string, l: string) => v.planes.find((p) => p.id === 'plane:' + id)!.stats.find((s) => s.label === l)!.value;
    expect(st('bizjet', 'Speed')).toBeGreaterThan(st('turboprop', 'Speed'));
    expect(st('turboprop', 'Speed')).toBeGreaterThan(st('piston-twin', 'Speed'));
    expect(st('bizjet', 'Runway needed')).toBeGreaterThan(st('piston-twin', 'Runway needed'));
  });
});

describe('persistence', () => {
  test('round trip: cars, upgrades, paint, planes and the selections survive a reload', () => {
    const st = mem();
    const g = new Garage(st);
    g.setWallet(wallet(1e7, 4));
    g.buy('car:van');
    g.buy('upgrade:tyres');
    g.buy('upgrade:tyres');
    const paint = g.view().upgrades.find((u) => u.id.startsWith('paint:') && !u.active)!.id;
    g.select(paint);
    g.buy('plane:turboprop');
    const g2 = new Garage(st);
    expect(g2.carId()).toBe('van');
    expect(g2.carColor()).toBe(g.carColor());
    expect(g2.planeId()).toBe('turboprop');
    expect(g2.carTuning()).toEqual(g.carTuning());
    g2.setWallet(wallet(0));
    expect(g2.view().upgrades.find((u) => u.id === 'upgrade:tyres')!.level).toBe(2);
    expect(g2.view().cars.filter((c) => c.owned).map((c) => c.id)).toEqual(['car:hatch', 'car:van']);
  });

  test('corrupted / hostile storage never throws; unknown ids dropped; starter always owned', () => {
    const ids = AIRCRAFT.map((a) => a.id);
    for (const txt of ['{', 'null', '42', '"x"', '[]', '{"car":"ghost","cars":{"ghost":{}},"planes":["ufo"],"plane":"ufo"}']) {
      const st = mem();
      st.setItem(GARAGE_STORAGE_KEY, txt);
      const g = new Garage(st);
      expect(g.carId()).toBe('hatch');
      expect(g.planeId()).toBe('');
      expect(g.carSpec()).toEqual(DEFAULT_CAR);
    }
    const s = sanitizeState(
      { car: 'sport', cars: { sport: { up: { engine: 99, tyres: -3, brakes: 'x', suspension: 1.7 }, paint: 'pink' }, __proto__: {}, ghost: 1 }, planes: ['bizjet', 'bizjet', 7], plane: 'turboprop' },
      ids,
    );
    expect(Object.keys(s.cars).sort()).toEqual(['hatch', 'sport']);
    expect(s.car).toBe('sport');
    expect(s.cars.sport.up).toEqual({ engine: 3, tyres: 0, brakes: 0, suspension: 1, equipment: 0 });
    expect(s.cars.sport.paint).toBe(carById('sport')!.paints[0].id);
    expect(s.planes).toEqual(['bizjet']);
    expect(s.plane).toBe('bizjet');
    // a plain list of car ids is accepted
    expect(Object.keys(sanitizeState({ cars: ['limo', 'nope'] }, ids).cars).sort()).toEqual(['hatch', 'limo']);
  });
});

describe('view', () => {
  test('formatting: thousands separators, local currency, Free for the starter', () => {
    expect(groupThousands(12480)).toBe('12 480');
    expect(groupThousands(1234567.4)).toBe('1 234 567');
    expect(groupThousands(999)).toBe('999');
    expect(formatMoney(12480, 'CHF')).toBe('CHF 12 480');
    const g = new Garage(mem());
    g.setWallet(wallet(12_480.4));
    const v = g.view();
    expect(v.cashText).toBe('CHF 12 480');
    expect(v.cars.find((c) => c.id === 'car:hatch')!.priceText).toBe('');
    expect(v.cars.find((c) => c.id === 'car:saloon')!.priceText).toBe('CHF 14 400');
    expect(v.cars.find((c) => c.id === 'car:saloon')!.affordable).toBe(false);
    expect(v.cars.find((c) => c.id === 'car:super')!.priceText).toBe('CHF 306 000');
    for (const c of v.cars) {
      expect(c.stats.map((s) => s.label)).toEqual(['Speed', 'Acceleration', 'Braking', 'Handling', 'Comfort']);
      for (const s of c.stats) expect(s.value).toBeGreaterThan(0), expect(s.value).toBeLessThanOrEqual(1);
      expect(c.description).toMatch(/0–100 km\/h in \d+\.\d s/);
    }
    // other currencies: prices rounded to price-like numbers
    const g2 = new Garage(mem());
    g2.setWallet({ ...wallet(0), toLocal: (u: number) => u * 151.37, currency: () => 'JPY' });
    expect(g2.view().cars.find((c) => c.id === 'car:saloon')!.priceText).toBe('JPY 2 420 000');
  });

  test('cached until state or cash changes', () => {
    const g = new Garage(mem());
    const w = wallet(50_000);
    g.setWallet(w);
    const a = g.view();
    expect(g.view()).toBe(a);
    w.money += 1;
    const b = g.view();
    expect(b).not.toBe(a);
    expect(g.view()).toBe(b);
    g.buy('upgrade:brakes');
    expect(g.view()).not.toBe(b);
  });

  test('every car has a full spec, paints and a description; prices rise along the catalogue', () => {
    let prev = -1;
    for (const c of CARS) {
      expect(c.paints.length).toBeGreaterThanOrEqual(3);
      expect(c.spec.gearRatios.length).toBeGreaterThanOrEqual(1);
      expect(c.price).toBeGreaterThan(prev);
      prev = c.price;
    }
  });
});
