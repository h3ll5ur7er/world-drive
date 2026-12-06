/**
 * The garage: cars, upgrades and aircraft the player owns, and the shop.
 *
 * Item ids (as used by `buy` / `select` and in `GarageView`):
 *   car:<id>        a car of the catalogue (catalog.ts), e.g. car:saloon
 *   upgrade:<kind>  the next level of an upgrade for the car in use (engine, tyres, brakes, suspension, equipment)
 *   paint:<id>      a free respray of the car in use (select or buy)
 *   plane:<id>      an aircraft type of the flight module's AIRCRAFT list
 * Bare car / plane ids are accepted too.
 */
import type { CarSpec } from '../core/types';
import type { VehicleTuning } from '../vehicle/tuning';
import { buildModifiers, buildSpec, buildTuning, noUpgrades, type Modifiers, type UpgradeLevels } from './build';
import { CARS, MAX_LEVEL, STARTER_CAR, UPGRADES, UPGRADE_KINDS, carById, niceRound, upgradePrice, type CarModel, type UpgradeKind } from './catalog';
import { CAR_STAT_LABELS, carStats, figures, statRanges, type CarFigures, type StatLabel, type StatRanges } from './perf';
import { RENTAL_FEE_USD, planeModels, type PlaneModel } from './planes';
import type { GarageView, ShopItemView, Wallet } from './types';

export * from './types';
export { CARS } from './catalog';

export const GARAGE_STORAGE_KEY = 'taxi-worldwide.garage';

interface CarState {
  up: UpgradeLevels;
  paint: string;
}

interface State {
  car: string;
  cars: Record<string, CarState>;
  planes: string[];
  plane: string;
}

export interface FlyCheck {
  /** the player may take off now (owns an aircraft, or can pay the rental) */
  ok: boolean;
  /** text for the player ('' when an owned aircraft is ready) */
  reason: string;
  /** aircraft type to fly ('' if none) */
  planeId: string;
  /** true when the flight would be with the rented starter aircraft */
  rental: boolean;
  /** formatted rental fee ('' when not renting) */
  feeText: string;
}

/** Group thousands with a space: 12480 → '12 480'. */
export function groupThousands(v: number): string {
  const n = Math.round(Math.abs(v));
  const s = String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return v < 0 && n > 0 ? '-' + s : s;
}

export function formatMoney(v: number, currency: string): string {
  return `${currency} ${groupThousands(v)}`.trim();
}

function defaultStorage(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

function freshState(): State {
  return { car: STARTER_CAR, cars: { [STARTER_CAR]: { up: noUpgrades(), paint: carById(STARTER_CAR)!.paints[0].id } }, planes: [], plane: '' };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const level = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(MAX_LEVEL, Math.floor(v))) : 0);

/** Validate / migrate a stored state. Never throws; unknown ids are dropped; the starter car is always owned. */
export function sanitizeState(raw: unknown, planeIds: readonly string[]): State {
  const s = freshState();
  if (!isObj(raw)) return s;
  if (isObj(raw.cars)) {
    for (const [id, v] of Object.entries(raw.cars)) {
      const car = carById(id);
      if (!car) continue;
      const up = noUpgrades();
      let paint = car.paints[0].id;
      if (isObj(v)) {
        if (isObj(v.up)) for (const k of UPGRADE_KINDS) up[k] = level(v.up[k]);
        if (typeof v.paint === 'string' && car.paints.some((p) => p.id === v.paint)) paint = v.paint;
      }
      s.cars[id] = { up, paint };
    }
  } else if (Array.isArray(raw.cars)) {
    // a plain list of owned car ids
    for (const id of raw.cars) {
      const car = typeof id === 'string' ? carById(id) : undefined;
      if (car && !s.cars[car.id]) s.cars[car.id] = { up: noUpgrades(), paint: car.paints[0].id };
    }
  }
  if (typeof raw.car === 'string' && s.cars[raw.car]) s.car = raw.car;
  if (Array.isArray(raw.planes)) {
    for (const id of raw.planes) if (typeof id === 'string' && planeIds.includes(id) && !s.planes.includes(id)) s.planes.push(id);
  }
  if (typeof raw.plane === 'string' && s.planes.includes(raw.plane)) s.plane = raw.plane;
  else s.plane = s.planes[0] ?? '';
  return s;
}

type Result = { ok: boolean; message: string };

export class Garage {
  /** called after a purchase or selection changed the car in use (the game rebuilds the car) or the aircraft */
  onCarChange: (() => void) | null = null;
  onChange: (() => void) | null = null;
  /** optional: called when the aircraft in use changed (bought or selected) */
  onPlaneChange: (() => void) | null = null;

  private storage: Storage | null;
  private wallet: Wallet | null = null;
  private state: State;
  private readonly planes: PlaneModel[];
  private readonly ranges: StatRanges;
  private version = 0;
  private cacheKey = '';
  private cache: GarageView | null = null;
  private built: { key: string; spec: CarSpec; tuning: VehicleTuning } | null = null;

  constructor(storage?: Storage | null, planes: PlaneModel[] = planeModels()) {
    this.storage = storage === undefined ? defaultStorage() : storage;
    this.planes = planes;
    this.ranges = statRanges();
    this.state = this.load();
  }

  /** The career's purse (changes with every game session). */
  setWallet(wallet: Wallet | null): void {
    this.wallet = wallet;
    this.version++;
  }

  // ── what the game uses ────────────────────────────────────────────────

  /** Spec, tuning overrides and paint of the car in use (with its upgrades applied). */
  carSpec(): CarSpec {
    return this.build().spec;
  }
  carTuning(): Partial<VehicleTuning> {
    return this.build().tuning;
  }
  carColor(): number {
    const car = this.activeCar();
    const id = this.state.cars[car.id]?.paint;
    return (car.paints.find((p) => p.id === id) ?? car.paints[0]).color;
  }
  /** id of the aircraft type in use (see AIRCRAFT in src/flight); '' if the player owns none */
  planeId(): string {
    return this.state.plane;
  }
  /** Effect of the car and its upgrades on passengers and fares. */
  modifiers(): Modifiers {
    return buildModifiers(this.activeCar(), this.levels(this.activeCar().id));
  }

  /** id of the car in use (catalogue id, e.g. 'hatch') */
  carId(): string {
    return this.state.car;
  }
  /** Measured performance of the car in use with its upgrades (0–100, top speed, braking, cornering g, comfort). */
  carFigures(): CarFigures | undefined {
    return figures(this.activeCar(), this.levels(this.state.car));
  }

  /**
   * May the player fly now? With an owned aircraft always; otherwise the cheapest aircraft can be
   * rented for a fee per flight (charge it with `payForFlight()` at take-off / when the flight starts).
   */
  canFly(): FlyCheck {
    if (this.state.plane) return { ok: true, reason: '', planeId: this.state.plane, rental: false, feeText: '' };
    const starter = this.planes[0];
    if (!starter) return { ok: false, reason: 'No aircraft available.', planeId: '', rental: false, feeText: '' };
    const w = this.wallet;
    if (!w) return { ok: false, reason: 'Start a taxi shift to rent or buy an aircraft.', planeId: '', rental: false, feeText: '' };
    const fee = this.localPrice(RENTAL_FEE_USD);
    const feeText = formatMoney(fee, w.currency());
    if (w.cash() < fee) return { ok: false, reason: `Renting the ${starter.name} costs ${feeText} per flight — not enough cash yet.`, planeId: starter.id, rental: true, feeText };
    return { ok: true, reason: `Rented ${starter.name}: ${feeText} per flight. Buy an aircraft in the garage to fly for free.`, planeId: starter.id, rental: true, feeText };
  }

  /** Charge the rental fee when the flight starts (nothing to pay with an owned aircraft). */
  payForFlight(): Result & { planeId: string } {
    const c = this.canFly();
    if (!c.ok) return { ok: false, message: c.reason, planeId: '' };
    if (!c.rental) return { ok: true, message: '', planeId: c.planeId };
    const w = this.wallet!;
    if (!w.spend(this.localPrice(RENTAL_FEE_USD), 'Aircraft rental')) return { ok: false, message: 'Not enough cash for the aircraft rental.', planeId: '' };
    this.changed(false);
    return { ok: true, message: `Aircraft rental: ${c.feeText} paid.`, planeId: c.planeId };
  }

  // ── dev cheats ────────────────────────────────────────────────────────

  /** Dev cheat: own every car (all upgrades fitted) and every aircraft. The car in use stays selected. */
  devUnlockAll(): void {
    for (const c of CARS) {
      const cs = this.state.cars[c.id] ?? (this.state.cars[c.id] = { up: noUpgrades(), paint: c.paints[0].id });
      for (const k of UPGRADE_KINDS) cs.up[k] = MAX_LEVEL;
    }
    for (const p of this.planes) if (!this.state.planes.includes(p.id)) this.state.planes.push(p.id);
    if (!this.state.plane) this.state.plane = this.planes[0]?.id ?? '';
    this.changed(true);
    this.onPlaneChange?.();
  }

  /** Dev cheat: own and use a car or an aircraft without paying ('saloon', 'plane:bizjet' …). */
  devUse(id: string): Result {
    const t = this.resolve(id);
    if (!t || (t.kind !== 'car' && t.kind !== 'plane')) return { ok: false, message: `Unknown car or aircraft "${id}". Cars: ${CARS.map((c) => c.id).join(', ')}. Aircraft: ${this.planes.map((p) => p.id).join(', ')}.` };
    if (t.kind === 'car') {
      if (!this.state.cars[t.car.id]) this.state.cars[t.car.id] = { up: noUpgrades(), paint: t.car.paints[0].id };
      if (this.state.car === t.car.id) return { ok: true, message: `You already drive the ${t.car.name}.` };
      this.state.car = t.car.id;
      this.changed(true);
      return { ok: true, message: `${t.car.name} is being delivered.` };
    }
    if (!this.state.planes.includes(t.plane.id)) this.state.planes.push(t.plane.id);
    this.state.plane = t.plane.id;
    this.changed(false);
    this.onPlaneChange?.();
    return { ok: true, message: `${t.plane.name} is waiting at the airport.` };
  }

  // ── shop ──────────────────────────────────────────────────────────────

  view(): GarageView {
    const w = this.wallet;
    const key = w ? `${this.version}|${w.cash()}|${w.tier()}|${w.currency()}|${w.toLocal(1000)}` : `${this.version}|-`;
    if (this.cache && key === this.cacheKey) return this.cache;
    const cash = w ? w.cash() : 0;
    const v: GarageView = {
      cashText: w ? formatMoney(cash, w.currency()) : '',
      cars: CARS.map((c) => this.carItem(c, cash)),
      upgrades: this.upgradeItems(cash),
      planes: this.planes.map((p) => this.planeItem(p, cash)),
    };
    this.cache = v;
    this.cacheKey = key;
    return v;
  }

  /** Buy an item or the next upgrade level. Returns a message for the player (e.g. 'Not enough cash'). */
  buy(id: string): Result {
    const t = this.resolve(id);
    if (!t) return { ok: false, message: 'That item is not in the shop.' };
    if (t.kind === 'paint') {
      const ok = this.select(id);
      return { ok, message: ok ? `Resprayed in ${t.name}.` : 'Your car already has that colour.' };
    }
    const w = this.wallet;
    if (!w) return { ok: false, message: 'The garage takes payments during a taxi shift — start driving first.' };

    if (t.kind === 'car') {
      const car = t.car;
      if (this.state.cars[car.id]) {
        if (this.state.car === car.id) return { ok: false, message: `You already drive the ${car.name}.` };
        this.select(car.id);
        return { ok: true, message: `You already own the ${car.name} — it is on its way.` };
      }
      const lock = this.lockReason(car.minTier);
      if (lock) return { ok: false, message: `${car.name}: ${lock}.` };
      const pay = this.pay(car.price, `Car: ${car.name}`, car.name);
      if (!pay.ok) return pay;
      this.state.cars[car.id] = { up: noUpgrades(), paint: car.paints[0].id };
      this.state.car = car.id;
      this.changed(true);
      return { ok: true, message: `You bought the ${car.name}! It is being delivered.` };
    }

    if (t.kind === 'upgrade') {
      const car = this.activeCar();
      const up = this.levels(car.id);
      const cur = up[t.upgrade];
      const info = UPGRADES[t.upgrade];
      if (cur >= MAX_LEVEL) return { ok: false, message: `${info.name} is fully upgraded on your ${car.name}.` };
      const pay = this.pay(upgradePrice(car, t.upgrade, cur + 1), `Upgrade: ${info.name} ${cur + 1} (${car.name})`, `${info.name} level ${cur + 1}`);
      if (!pay.ok) return pay;
      this.state.cars[car.id].up[t.upgrade] = cur + 1;
      // taxi equipment only changes fares and tips; everything else changes the physics
      const physics = t.upgrade !== 'equipment';
      this.changed(physics);
      return { ok: true, message: `${info.levels[cur]} fitted to your ${car.name}.${physics ? ' Your car is being prepared.' : ''}` };
    }

    // plane
    const p = t.plane;
    if (this.state.planes.includes(p.id)) {
      if (this.state.plane === p.id) return { ok: false, message: `You already fly the ${p.name}.` };
      this.select('plane:' + p.id);
      return { ok: true, message: `You already own the ${p.name} — selected.` };
    }
    const lock = this.lockReason(p.minTier);
    if (lock) return { ok: false, message: `${p.name}: ${lock}.` };
    const pay = this.pay(p.price, `Aircraft: ${p.name}`, p.name);
    if (!pay.ok) return pay;
    this.state.planes.push(p.id);
    this.state.plane = p.id;
    this.changed(false);
    this.onPlaneChange?.();
    return { ok: true, message: `You bought the ${p.name}! It is waiting at the airport.` };
  }

  /** Switch to an owned car or aircraft (or a paint colour of the car in use). */
  select(id: string): boolean {
    const t = this.resolve(id);
    if (!t) return false;
    if (t.kind === 'car') {
      if (!this.state.cars[t.car.id] || this.state.car === t.car.id) return false;
      this.state.car = t.car.id;
      this.changed(true);
      return true;
    }
    if (t.kind === 'paint') {
      const cs = this.state.cars[this.state.car];
      if (!cs || cs.paint === t.paint) return false;
      cs.paint = t.paint;
      this.changed(true);
      return true;
    }
    if (t.kind === 'plane') {
      if (!this.state.planes.includes(t.plane.id) || this.state.plane === t.plane.id) return false;
      this.state.plane = t.plane.id;
      this.changed(false);
      this.onPlaneChange?.();
      return true;
    }
    return false;
  }

  // ── internals ─────────────────────────────────────────────────────────

  private activeCar(): CarModel {
    return carById(this.state.car) ?? carById(STARTER_CAR)!;
  }

  private levels(carId: string): UpgradeLevels {
    return this.state.cars[carId]?.up ?? noUpgrades();
  }

  private build(): { spec: CarSpec; tuning: VehicleTuning } {
    const car = this.activeCar();
    const up = this.levels(car.id);
    const key = car.id + JSON.stringify(up);
    if (!this.built || this.built.key !== key) this.built = { key, spec: buildSpec(car, up), tuning: buildTuning(car, up) };
    return this.built;
  }

  private resolve(
    id: string,
  ):
    | { kind: 'car'; car: CarModel }
    | { kind: 'plane'; plane: PlaneModel }
    | { kind: 'upgrade'; upgrade: UpgradeKind }
    | { kind: 'paint'; paint: string; name: string }
    | null {
    if (typeof id !== 'string') return null;
    const [pre, rest] = id.includes(':') ? [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)] : ['', id];
    if (pre === 'car' || pre === '') {
      const car = carById(rest);
      if (car) return { kind: 'car', car };
    }
    if (pre === 'plane' || pre === '') {
      const plane = this.planes.find((p) => p.id === rest);
      if (plane) return { kind: 'plane', plane };
    }
    if (pre === 'upgrade' && (UPGRADE_KINDS as string[]).includes(rest)) return { kind: 'upgrade', upgrade: rest as UpgradeKind };
    if (pre === 'paint') {
      const p = this.activeCar().paints.find((x) => x.id === rest);
      if (p) return { kind: 'paint', paint: p.id, name: p.name };
    }
    return null;
  }

  /** catalogue price (USD) in the local currency, rounded to a price-like number */
  private localPrice(usd: number): number {
    const w = this.wallet;
    return w ? niceRound(w.toLocal(usd)) : niceRound(usd);
  }

  private priceText(usd: number): string {
    return formatMoney(this.localPrice(usd), this.wallet ? this.wallet.currency() : 'USD');
  }

  private lockReason(minTier: number): string {
    const w = this.wallet;
    if (!w || minTier <= 0 || w.tier() >= minTier) return '';
    return `Needs rank: ${w.tierName(minTier)}`;
  }

  private pay(usd: number, reason: string, what: string): Result {
    const w = this.wallet!;
    const amount = this.localPrice(usd);
    if (w.cash() < amount || !w.spend(amount, reason)) {
      return { ok: false, message: `Not enough cash: ${what} costs ${formatMoney(amount, w.currency())} (you have ${formatMoney(w.cash(), w.currency())}).` };
    }
    return { ok: true, message: '' };
  }

  private changed(car: boolean): void {
    this.version++;
    this.save();
    this.onChange?.();
    if (car) this.onCarChange?.();
  }

  private statList(s: Record<StatLabel, number>): { label: string; value: number }[] {
    return CAR_STAT_LABELS.map((label) => ({ label, value: s[label] }));
  }

  private carItem(car: CarModel, cash: number): ShopItemView {
    const owned = !!this.state.cars[car.id];
    const up = owned ? this.levels(car.id) : noUpgrades();
    const f = figures(car, up);
    const lock = owned ? '' : this.lockReason(car.minTier);
    const price = this.localPrice(car.price);
    const facts = f ? ` 0–100 km/h in ${f.t100.toFixed(1)} s, ${f.vmax} km/h, stops from 100 in ${Math.round(f.brake100)} m.` : '';
    return {
      id: 'car:' + car.id,
      kind: 'car',
      name: car.name,
      description: car.description + facts,
      priceText: owned ? '' : car.price > 0 ? this.priceText(car.price) : 'Free',
      owned,
      active: this.state.car === car.id,
      affordable: owned || (!!this.wallet && cash >= price),
      level: 0,
      maxLevel: 0,
      stats: this.statList(carStats(f, this.ranges)),
      locked: lock,
    };
  }

  private upgradeItems(cash: number): ShopItemView[] {
    const car = this.activeCar();
    const up = this.levels(car.id);
    const now = carStats(figures(car, up), this.ranges);
    const mods = buildModifiers(car, up);
    const items: ShopItemView[] = UPGRADE_KINDS.map((kind) => {
      const info = UPGRADES[kind];
      const cur = up[kind];
      const maxed = cur >= MAX_LEVEL;
      const usd = maxed ? 0 : upgradePrice(car, kind, cur + 1);
      const nextUp = { ...up, [kind]: Math.min(MAX_LEVEL, cur + 1) };
      const next = carStats(figures(car, nextUp), this.ranges);
      const stats: { label: string; value: number }[] = [];
      for (const label of info.stats as StatLabel[]) {
        stats.push({ label, value: now[label] });
        if (!maxed) stats.push({ label: `${label} after upgrade`, value: next[label] });
      }
      if (kind === 'equipment') {
        const nm = buildModifiers(car, nextUp);
        const fareBar = (m: number) => Math.round(Math.min(1, Math.max(0.08, (m - 0.9) / 0.6)) * 1000) / 1000;
        stats.push({ label: 'Fares', value: fareBar(mods.fareMultiplier) });
        if (!maxed) stats.push({ label: 'Fares after upgrade', value: fareBar(nm.fareMultiplier) });
        stats.push({ label: 'Tips', value: fareBar(mods.tipMultiplier) });
        if (!maxed) stats.push({ label: 'Tips after upgrade', value: fareBar(nm.tipMultiplier) });
      }
      const done = info.levels.slice(0, cur);
      return {
        id: 'upgrade:' + kind,
        kind: 'upgrade',
        name: info.name,
        description: maxed ? `Fully upgraded: ${info.levels[MAX_LEVEL - 1]}.` : `Next: ${info.levels[cur]}.${done.length ? ` Fitted: ${done[done.length - 1]}.` : ''}`,
        priceText: maxed ? '' : this.priceText(usd),
        owned: cur > 0,
        active: false,
        affordable: !maxed && !!this.wallet && cash >= this.localPrice(usd),
        level: cur,
        maxLevel: MAX_LEVEL,
        stats,
        locked: '',
      };
    });
    const paint = this.state.cars[car.id]?.paint;
    for (const p of car.paints) {
      items.push({
        id: 'paint:' + p.id,
        kind: 'upgrade',
        name: `Paint: ${p.name}`,
        description: p.id === paint ? 'Current colour.' : 'Free respray.',
        priceText: '',
        owned: true,
        active: p.id === paint,
        affordable: true,
        level: 0,
        maxLevel: 0,
        stats: [],
        locked: '',
      });
    }
    return items;
  }

  private planeItem(p: PlaneModel, cash: number): ShopItemView {
    const owned = this.state.planes.includes(p.id);
    const all = this.planes;
    const rel = (v: number, key: (q: PlaneModel) => number) => {
      const vals = all.map(key);
      const hi = Math.max(...vals);
      return hi > 0 ? Math.round(Math.max(0.08, v / hi) * 1000) / 1000 : 0.08;
    };
    const price = this.localPrice(p.price);
    return {
      id: 'plane:' + p.id,
      kind: 'plane',
      name: p.name,
      description: `${p.description} Needs about ${Math.round(p.runway / 50) * 50} m of runway to lift off.`,
      priceText: owned ? '' : this.priceText(p.price),
      owned,
      active: this.state.plane === p.id,
      affordable: owned || (!!this.wallet && cash >= price),
      level: 0,
      maxLevel: 0,
      stats: [
        { label: 'Speed', value: rel(p.cruiseKmh, (q) => q.cruiseKmh) },
        { label: 'Altitude', value: rel(p.ceiling, (q) => q.ceiling) },
        { label: 'Runway needed', value: rel(p.runway, (q) => q.runway) },
        { label: 'Seats', value: rel(p.seats, (q) => q.seats) },
      ],
      locked: owned ? '' : this.lockReason(p.minTier),
    };
  }

  private load(): State {
    const ids = this.planes.map((p) => p.id);
    try {
      const txt = this.storage?.getItem(GARAGE_STORAGE_KEY);
      if (!txt) return freshState();
      return sanitizeState(JSON.parse(txt), ids);
    } catch {
      return freshState();
    }
  }

  private save(): void {
    try {
      this.storage?.setItem(GARAGE_STORAGE_KEY, JSON.stringify({ v: 1, ...this.state }));
    } catch {
      /* storage full / blocked: the garage still works for this page load */
    }
  }
}
