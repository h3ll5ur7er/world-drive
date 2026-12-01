/**
 * Turns a catalogue car + its upgrade levels into the CarSpec / VehicleTuning the physics uses
 * and the passenger modifiers the taxi logic uses. Pure functions (no Rapier, no DOM).
 */
import type { CarSpec } from '../core/types';
import { makeTuning, type VehicleTuning } from '../vehicle/tuning';
import { COMFORT_GAIN, ENGINE_TORQUE, EQUIP_FARE, EQUIP_TIP, MAX_LEVEL, type CarModel, type UpgradeKind } from './catalog';

export type UpgradeLevels = Record<UpgradeKind, number>;

export function noUpgrades(): UpgradeLevels {
  return { engine: 0, tyres: 0, brakes: 0, suspension: 0, transmission: 0, equipment: 0 };
}

const lv = (n: number): number => Math.max(0, Math.min(MAX_LEVEL, Math.floor(n) || 0));

export function buildSpec(car: CarModel, up: UpgradeLevels): CarSpec {
  const t = lv(up.transmission);
  if (t < 2 || car.spec.gearRatios.length < 2) return car.spec;
  // level 2+: shorter final drive (quicker in every gear, slightly lower top speed)
  return { ...car.spec, finalDrive: Math.round(car.spec.finalDrive * 1.07 * 1000) / 1000 };
}

/** Full tuning (every field) for the car with its upgrades. */
export function buildTuning(car: CarModel, up: UpgradeLevels): VehicleTuning {
  const spec = buildSpec(car, up);
  const base = makeTuning(spec, car.tuning);
  const o: Partial<VehicleTuning> = {};

  const e = lv(up.engine);
  if (e > 0) {
    const f = ENGINE_TORQUE[e];
    o.torqueCurve = base.torqueCurve.map(([r, nm]) => [r, Math.round(nm * f * 10) / 10] as [number, number]);
    o.clutchMaxTorque = base.clutchMaxTorque * f;
    // keep the torque / inertia ratio: the automated clutch needs it to re-engage after a shift
    o.engineInertia = base.engineInertia * f;
  }

  const ty = lv(up.tyres);
  if (ty > 0) {
    o.loadSensitivity = base.loadSensitivity * (1 - 0.25 * ty);
    o.slideRatio = Math.min(0.95, base.slideRatio + 0.04 * ty);
    o.latStiffness = base.latStiffness * (1 + 0.07 * ty);
    o.longStiffness = base.longStiffness * (1 + 0.07 * ty);
    o.steerAssistGrip = base.steerAssistGrip + 0.04 * ty;
  }

  const b = lv(up.brakes);
  if (b > 0) {
    const f = 1 + 0.15 * b;
    o.brakeTorqueFront = base.brakeTorqueFront * f;
    o.brakeTorqueRear = base.brakeTorqueRear * f;
    o.escMaxBrake = base.escMaxBrake * f;
  }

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

  const tr = lv(up.transmission);
  if (tr > 0 && spec.gearRatios.length > 1) {
    const f = tr >= 3 ? 0.45 : 0.72;
    o.autoShiftOpen = base.autoShiftOpen * f;
    o.autoShiftHold = base.autoShiftHold * f;
    o.autoShiftClose = base.autoShiftClose * f;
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
