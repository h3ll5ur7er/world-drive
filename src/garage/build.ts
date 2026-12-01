/**
 * Turns a catalogue car + its upgrade levels into the CarSpec / VehicleTuning the physics uses
 * and the passenger modifiers the taxi logic uses. Pure functions (no Rapier, no DOM).
 */
import type { CarSpec } from '../core/types';
import { makeTuning, type VehicleTuning } from '../vehicle/tuning';
import { COMFORT_GAIN, ENGINE_TORQUE, EQUIP_FARE, EQUIP_TIP, MAX_LEVEL, type CarModel, type UpgradeKind } from './catalog';

export type UpgradeLevels = Record<UpgradeKind, number>;

export function noUpgrades(): UpgradeLevels {
  return { engine: 0, tyres: 0, brakes: 0, suspension: 0, equipment: 0 };
}

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const lv = (n: number): number => Math.max(0, Math.min(MAX_LEVEL, Math.floor(n) || 0));

export function buildSpec(car: CarModel, _up?: UpgradeLevels): CarSpec {
  return car.spec;
}

/** Full tuning (every field) for the car with its upgrades. */
export function buildTuning(car: CarModel, up: UpgradeLevels): VehicleTuning {
  const spec = buildSpec(car, up);
  const base = makeTuning(spec, car.tuning);
  const o: Partial<VehicleTuning> = {};

  const e = lv(up.engine);
  if (e > 0) {
    const f = ENGINE_TORQUE[e];
    // more power in the upper half of the rev range; the launch (traction-limited anyway) stays as it was
    o.torqueCurve = base.torqueCurve.map(([r, nm]) => {
      const k = 1 + (f - 1) * smooth(0.45 * spec.redlineRpm, 0.7 * spec.redlineRpm, r);
      return [r, Math.round(nm * k * 10) / 10] as [number, number];
    });
    o.clutchMaxTorque = base.clutchMaxTorque * f;
    // keep the torque / inertia ratio: the automated clutch needs it to re-engage after a shift
    o.engineInertia = base.engineInertia * f;
  }

  const ty = lv(up.tyres);
  if (ty > 0) {
    // the model's peak friction comes from the surface; better tyres lose less of it on heavily
    // loaded wheels (outside of a corner, front axle under braking): measurably more grip
    o.loadSensitivity = Math.max(-0.2, base.loadSensitivity - 0.05 * ty);
    o.slideRatio = Math.min(0.95, base.slideRatio + 0.04 * ty);
    o.latStiffness = base.latStiffness * (1 + 0.07 * ty);
    o.longStiffness = base.longStiffness * (1 + 0.07 * ty);
    o.steerAssistGrip = base.steerAssistGrip + 0.04 * ty;
  }

  // brakes: the car's stock brake ratio, +13 % torque per level (a torque-limited car stops much shorter;
  // once the tyres are the limit, ABS keeps it there)
  const b = lv(up.brakes);
  const total = car.brakeRatio * (1 + 0.13 * b) * spec.mass * 9.81 * spec.wheelRadius;
  o.brakeTorqueFront = Math.round(total / 3);
  o.brakeTorqueRear = Math.round(total / 6);
  o.escMaxBrake = base.escMaxBrake * Math.sqrt(spec.mass / 1250);

  const s = lv(up.suspension);
  if (s > 0) {
    // softer springs and bump damping (a smoother ride), stiffer anti-roll bars keep the roll in check
    const soft = 1 - 0.06 * s;
    const bump = 1 - 0.1 * s;
    o.springFront = base.springFront * soft;
    o.springRear = base.springRear * soft;
    o.damperBumpFront = base.damperBumpFront * bump;
    o.damperBumpRear = base.damperBumpRear * bump;
    o.damperDigressive = base.damperDigressive * (1 - 0.15 * s);
    o.arbFront = base.arbFront * (1 + 0.12 * s);
    o.arbRear = base.arbRear * (1 + 0.12 * s);
  }

  return Object.assign(base, o);
}

export interface Modifiers {
  comfort: number;
  fareMultiplier: number;
  tipMultiplier: number;
}

export function buildModifiers(car: CarModel, up: UpgradeLevels): Modifiers {
  const s = lv(up.suspension), q = lv(up.equipment);
  return {
    comfort: car.comfort * COMFORT_GAIN[s],
    fareMultiplier: car.fareMultiplier * EQUIP_FARE[q],
    tipMultiplier: car.tipMultiplier * EQUIP_TIP[q],
  };
}
