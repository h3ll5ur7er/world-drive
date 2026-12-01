/**
 * The garage catalogue: cars (full CarSpec + physics tuning + paint + passenger effects),
 * upgrade kinds and the aircraft list. Prices are in USD (the career's cash unit) and are
 * converted to the local currency by the wallet.
 *
 * Performance figures shown in the shop come from headless measurements (see perf.ts /
 * perf.test.ts), not from these inputs directly.
 */
import { DEFAULT_CAR } from '../core/config';
import type { CarSpec } from '../core/types';
import type { VehicleTuning } from '../vehicle/tuning';

export interface Paint {
  id: string;
  name: string;
  color: number;
}

export interface CarModel {
  id: string;
  name: string;
  description: string;
  /** USD; 0 = owned from the start */
  price: number;
  /** career tier index needed to buy it (0 = Rookie) */
  minTier: number;
  spec: CarSpec;
  tuning: Partial<VehicleTuning>;
  paints: Paint[];
  /** passengers' mood loss from g-forces / bumps is divided by this */
  comfort: number;
  fareMultiplier: number;
  tipMultiplier: number;
  /** price of the first upgrade level (USD); later levels cost more (see UPGRADE_PRICE_STEPS) */
  upgradeBase: number;
}

const TAXI_YELLOW: Paint = { id: 'yellow', name: 'Taxi yellow', color: 0xf2b705 };
const BLACK: Paint = { id: 'black', name: 'Black', color: 0x111214 };
const WHITE: Paint = { id: 'white', name: 'White', color: 0xe9eaec };
const SILVER: Paint = { id: 'silver', name: 'Silver', color: 0x9aa0a6 };
const RED: Paint = { id: 'red', name: 'Red', color: 0xc81e1e };
const BLUE: Paint = { id: 'blue', name: 'Deep blue', color: 0x1d3a78 };
const GREEN: Paint = { id: 'green', name: 'Racing green', color: 0x1f4d2e };
const ORANGE: Paint = { id: 'orange', name: 'Orange', color: 0xe8611a };

/** constant-power falloff above `knee` rpm for an electric motor */
function motorCurve(peakNm: number, knee: number, maxRpm: number): [number, number][] {
  const out: [number, number][] = [[0, peakNm], [knee, peakNm]];
  for (let r = knee + 1000; r <= maxRpm; r += 1500) out.push([r, Math.round((peakNm * knee) / r)]);
  out.push([maxRpm + 400, Math.round((peakNm * knee) / maxRpm) * 0.5]);
  return out;
}

/** a combustion-engine torque curve with a plateau from `lo` to `hi` rpm */
function engineCurve(peakNm: number, lo: number, hi: number, redline: number): [number, number][] {
  return [
    [0, 0],
    [500, peakNm * 0.38],
    [850, peakNm * 0.52],
    [Math.min(lo - 400, 1300), peakNm * 0.76],
    [lo, peakNm],
    [hi, peakNm],
    [hi + (redline - hi) * 0.45, peakNm * 0.9],
    [redline, peakNm * 0.72],
    [redline + 700, peakNm * 0.42],
  ];
}

/**
 * Combustion engine: torque curve plus the drivetrain fields that must scale with it.
 * Inertia and friction scale with the peak torque (a bigger engine has a heavier flywheel
 * and more friction, so the torque/inertia ratio stays that of the default car, which the
 * automated clutch's shift logic is tuned for), and the rev limiter sits well above the
 * automatic's upshift point so the engine does not hit the cut-off while the clutch closes
 * again after a big ratio step (it would never re-engage: see the report on the vehicle module).
 */
function engine(peakNm: number, lo: number, hi: number, redline: number): Partial<VehicleTuning> {
  const k = peakNm / 250;
  return {
    torqueCurve: engineCurve(peakNm, lo, hi, redline),
    engineInertia: 0.18 * k,
    engineDragA: 12 * k,
    engineDragB: 0.0048 * k,
    engineBreakaway: 75 * Math.sqrt(k),
    clutchMaxTorque: Math.round(peakNm * 1.4),
    revLimitRpm: redline + 700,
  };
}

export const CARS: CarModel[] = [
  {
    id: 'hatch',
    name: 'Compact hatchback',
    description: 'Where every driver starts: nimble, frugal, a bit cramped for the passengers.',
    price: 0,
    minTier: 0,
    spec: DEFAULT_CAR,
    tuning: {},
    paints: [RED, TAXI_YELLOW, WHITE, BLUE],
    comfort: 1,
    fareMultiplier: 1,
    tipMultiplier: 1,
    upgradeBase: 900,
  },
  {
    id: 'saloon',
    name: 'Taxi saloon',
    description: 'The classic diesel taxi: roomy, soft and calm. Happier passengers tip better.',
    price: 16_000,
    minTier: 0,
    spec: {
      name: 'Taxi saloon',
      mass: 1580,
      width: 1.84,
      height: 1.08,
      length: 4.9,
      wheelbase: 2.88,
      track: 1.58,
      wheelRadius: 0.33,
      wheelWidth: 0.225,
      rideHeight: 0.15,
      maxSteer: 0.6,
      steeringWheelLock: Math.PI * 2.9,
      idleRpm: 780,
      redlineRpm: 4800,
      gearRatios: [4.38, 2.86, 1.92, 1.37, 1.0, 0.82],
      reverseRatio: 3.42,
      finalDrive: 2.82,
      drive: 'rwd',
    },
    tuning: {
      ...engine(380, 1600, 2600, 4800),
      launchRpm: 1500,
      springPreloadFraction: 0.2,
      dragArea: 0.29 * 2.25,
      brakeTorqueFront: 2400,
      brakeTorqueRear: 1300,
    },
    paints: [TAXI_YELLOW, BLACK, WHITE, SILVER],
    comfort: 1.35,
    fareMultiplier: 1,
    tipMultiplier: 1.12,
    upgradeBase: 1400,
  },
  {
    id: 'van',
    name: 'People carrier',
    description: 'Seven seats and a huge boot: groups and airport luggage pay more. Leans in corners.',
    price: 24_000,
    minTier: 1,
    spec: {
      name: 'People carrier',
      mass: 1820,
      width: 1.9,
      height: 1.38,
      length: 4.95,
      wheelbase: 3.0,
      track: 1.63,
      wheelRadius: 0.34,
      wheelWidth: 0.225,
      rideHeight: 0.13,
      maxSteer: 0.6,
      steeringWheelLock: Math.PI * 2.9,
      idleRpm: 800,
      redlineRpm: 5200,
      gearRatios: [4.6, 2.72, 1.86, 1.46, 1.0, 0.79],
      reverseRatio: 3.6,
      finalDrive: 3.1,
      drive: 'fwd',
    },
    tuning: {
      ...engine(400, 1750, 2750, 5200),
      launchRpm: 1600,
      comY: -0.12,
      dragArea: 0.33 * 2.9,
      brakeTorqueFront: 2900,
      brakeTorqueRear: 1300,
    },
    paints: [WHITE, BLACK, TAXI_YELLOW, SILVER],
    comfort: 1.2,
    fareMultiplier: 1.12,
    tipMultiplier: 1.05,
    upgradeBase: 1600,
  },
  {
    id: 'ev',
    name: 'Electric saloon',
    description: 'Silent, smooth and quick off the line: instant torque, single-speed drive.',
    price: 48_000,
    minTier: 2,
    spec: {
      name: 'Electric saloon',
      mass: 1900,
      width: 1.88,
      height: 1.06,
      length: 4.75,
      wheelbase: 2.88,
      track: 1.6,
      wheelRadius: 0.335,
      wheelWidth: 0.235,
      rideHeight: 0.16,
      maxSteer: 0.6,
      steeringWheelLock: Math.PI * 2.6,
      idleRpm: 700,
      redlineRpm: 14000,
      gearRatios: [1],
      reverseRatio: 1,
      finalDrive: 9.0,
      drive: 'rwd',
    },
    tuning: {
      torqueCurve: motorCurve(420, 5200, 14000),
      engineInertia: 0.06,
      engineDragA: 4,
      engineDragB: 0.0008,
      engineBreakaway: 20,
      clutchMaxTorque: 650,
      launchRpm: 1200,
      // battery low in the floor
      comY: -0.27,
      frontWeight: 0.48,
      dragArea: 0.23 * 2.3,
      brakeTorqueFront: 2900,
      brakeTorqueRear: 1600,
    },
    paints: [WHITE, BLUE, SILVER, BLACK],
    comfort: 1.3,
    fareMultiplier: 1,
    tipMultiplier: 1.15,
    upgradeBase: 2200,
  },
  {
    id: 'sport',
    name: 'Sports saloon',
    description: 'Twin-turbo four-door: very fast, firm ride. Passengers in a hurry love it, the others less so.',
    price: 72_000,
    minTier: 2,
    spec: {
      name: 'Sports saloon',
      mass: 1650,
      width: 1.88,
      height: 1.03,
      length: 4.8,
      wheelbase: 2.85,
      track: 1.6,
      wheelRadius: 0.34,
      wheelWidth: 0.255,
      rideHeight: 0.18,
      maxSteer: 0.6,
      steeringWheelLock: Math.PI * 2.4,
      idleRpm: 800,
      redlineRpm: 7000,
      gearRatios: [4.11, 2.32, 1.54, 1.18, 1.0, 0.85, 0.69],
      reverseRatio: 3.7,
      finalDrive: 3.15,
      drive: 'rwd',
    },
    tuning: {
      ...engine(560, 1900, 5300, 7000),
      launchRpm: 2200,
      comY: -0.2,
      springPreloadFraction: 0.28,
      dragArea: 0.3 * 2.2,
      brakeTorqueFront: 3200,
      brakeTorqueRear: 1700,
    },
    paints: [BLACK, BLUE, RED, WHITE],
    comfort: 0.8,
    fareMultiplier: 1.05,
    tipMultiplier: 0.95,
    upgradeBase: 3200,
  },
  {
    id: 'limo',
    name: 'Luxury limousine',
    description: 'Long-wheelbase V8 limousine: whisper-quiet and pillow-soft. VIPs pay a premium.',
    price: 145_000,
    minTier: 3,
    spec: {
      name: 'Luxury limousine',
      mass: 2250,
      width: 1.95,
      height: 1.13,
      length: 5.3,
      wheelbase: 3.2,
      track: 1.65,
      wheelRadius: 0.35,
      wheelWidth: 0.255,
      rideHeight: 0.16,
      maxSteer: 0.62,
      steeringWheelLock: Math.PI * 2.8,
      idleRpm: 650,
      redlineRpm: 6300,
      gearRatios: [5.0, 3.2, 2.14, 1.72, 1.31, 1.0, 0.82, 0.64],
      reverseRatio: 3.46,
      finalDrive: 2.82,
      drive: 'awd',
    },
    tuning: {
      ...engine(760, 1800, 4000, 6300),
      launchRpm: 1700,
      springPreloadFraction: 0.18,
      dragArea: 0.28 * 2.5,
      brakeTorqueFront: 4000,
      brakeTorqueRear: 2200,
    },
    paints: [BLACK, SILVER, WHITE, BLUE],
    comfort: 1.75,
    fareMultiplier: 1.15,
    tipMultiplier: 1.3,
    upgradeBase: 6000,
  },
  {
    id: 'super',
    name: 'Supercar',
    description: 'Mid-engined, all-wheel drive, 300+ km/h. Two seats, rock-hard ride, big tips from thrill-seekers only.',
    price: 340_000,
    minTier: 4,
    spec: {
      name: 'Supercar',
      mass: 1520,
      width: 1.96,
      height: 0.86,
      length: 4.55,
      wheelbase: 2.65,
      track: 1.66,
      wheelRadius: 0.35,
      wheelWidth: 0.295,
      rideHeight: 0.24,
      maxSteer: 0.56,
      steeringWheelLock: Math.PI * 2.1,
      idleRpm: 950,
      redlineRpm: 8500,
      gearRatios: [3.13, 2.12, 1.6, 1.27, 1.03, 0.84, 0.69],
      reverseRatio: 2.9,
      finalDrive: 3.9,
      drive: 'awd',
    },
    tuning: {
      ...engine(720, 3000, 6500, 8500),
      launchRpm: 3000,
      frontWeight: 0.43,
      comY: -0.12,
      springPreloadFraction: 0.32,
      dragArea: 0.33 * 2.0,
      brakeTorqueFront: 4000,
      brakeTorqueRear: 2600,
    },
    paints: [ORANGE, RED, GREEN, BLACK],
    comfort: 0.6,
    fareMultiplier: 1,
    tipMultiplier: 1.05,
    upgradeBase: 12_000,
  },
];

export const STARTER_CAR = 'hatch';

export function carById(id: string): CarModel | undefined {
  return CARS.find((c) => c.id === id);
}

// ── upgrades ──────────────────────────────────────────────────────────────

export type UpgradeKind = 'engine' | 'tyres' | 'brakes' | 'suspension' | 'transmission' | 'equipment';
export const UPGRADE_KINDS: UpgradeKind[] = ['engine', 'tyres', 'brakes', 'suspension', 'transmission', 'equipment'];
export const MAX_LEVEL = 3;
/** price of level n = upgradeBase × factor (× kind factor) */
export const UPGRADE_PRICE_STEPS = [1, 2.6, 6.5];

export interface UpgradeInfo {
  kind: UpgradeKind;
  name: string;
  /** what each level does, index 0 = level 1 */
  levels: string[];
  /** relative price of this kind */
  priceFactor: number;
  /** labels of the stats bars it changes */
  stats: string[];
}

export const UPGRADES: Record<UpgradeKind, UpgradeInfo> = {
  engine: {
    kind: 'engine',
    name: 'Engine tune',
    levels: ['Stage 1 remap: +10 % power', 'Stage 2 intake & exhaust: +20 % power', 'Stage 3 turbo upgrade: +32 % power'],
    priceFactor: 1.4,
    stats: ['Acceleration', 'Speed'],
  },
  tyres: {
    kind: 'tyres',
    name: 'Tyres',
    levels: ['Premium touring tyres', 'Performance tyres', 'Semi-slicks'],
    priceFactor: 0.7,
    stats: ['Handling', 'Braking'],
  },
  brakes: {
    kind: 'brakes',
    name: 'Brakes',
    levels: ['Performance pads', 'Bigger discs & calipers', 'Race brake kit'],
    priceFactor: 0.6,
    stats: ['Braking'],
  },
  suspension: {
    kind: 'suspension',
    name: 'Comfort suspension',
    levels: ['Comfort dampers: +10 % comfort', 'Adaptive dampers: +20 % comfort', 'Air suspension: +32 % comfort'],
    priceFactor: 1,
    stats: ['Comfort', 'Handling'],
  },
  transmission: {
    kind: 'transmission',
    name: 'Transmission',
    levels: ['Quicker shifts', 'Short-ratio final drive', 'Dual-clutch shift program'],
    priceFactor: 0.9,
    stats: ['Acceleration'],
  },
  equipment: {
    kind: 'equipment',
    name: 'Taxi equipment',
    levels: ['Card terminal: +6 % tips', 'Calibrated meter & roof sign: +5 % fares', 'Premium cabin kit: +10 % fares, +12 % tips'],
    priceFactor: 0.8,
    stats: [],
  },
};

/** engine torque factor per level (index = level) */
export const ENGINE_TORQUE = [1, 1.1, 1.2, 1.32];
export const COMFORT_GAIN = [1, 1.1, 1.2, 1.32];
export const EQUIP_FARE = [1, 1, 1.05, 1.1];
export const EQUIP_TIP = [1, 1.06, 1.06, 1.12];

/** single-speed cars (EVs) have no transmission upgrade */
export function upgradeAvailable(car: CarModel, kind: UpgradeKind): boolean {
  return kind !== 'transmission' || car.spec.gearRatios.length > 1;
}

export function upgradePrice(car: CarModel, kind: UpgradeKind, level: number): number {
  const step = UPGRADE_PRICE_STEPS[level - 1];
  if (step === undefined) return 0;
  return niceRound(car.upgradeBase * UPGRADES[kind].priceFactor * step);
}

/** round to 2–3 significant digits so prices look like prices */
export function niceRound(v: number): number {
  if (!(v > 0)) return 0;
  const mag = Math.pow(10, Math.floor(Math.log10(v)) - (v >= 10_000 ? 2 : 1));
  return Math.round(v / mag) * mag;
}
