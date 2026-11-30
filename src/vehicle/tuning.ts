/**
 * Vehicle tuning parameters that are not part of the shared CarSpec contract.
 * `makeTuning(spec)` derives sensible defaults from the CarSpec; callers may
 * override any field (pass a Partial<VehicleTuning> to the Vehicle constructor).
 */
import type { CarSpec } from '../core/types';
import { Surface } from '../core/types';

export interface SurfaceProps {
  /** peak friction coefficient */
  mu: number;
  /** rolling resistance coefficient (force / normal load) */
  rolling: number;
  /** extra speed-proportional drag per wheel, N per (m/s) per kN of load (deep sand / water) */
  drag: number;
}

/** Indexed by `Surface`. */
export const SURFACES: SurfaceProps[] = [
  /* Asphalt */ { mu: 1.0, rolling: 0.012, drag: 0 },
  /* Gravel  */ { mu: 0.7, rolling: 0.02, drag: 0.01 },
  /* Dirt    */ { mu: 0.68, rolling: 0.022, drag: 0.01 },
  /* Grass   */ { mu: 0.6, rolling: 0.03, drag: 0.015 },
  /* Rock    */ { mu: 0.8, rolling: 0.02, drag: 0 },
  /* Sand    */ { mu: 0.5, rolling: 0.12, drag: 0.15 },
  /* Water   */ { mu: 0.35, rolling: 0.25, drag: 0.6 },
  /* Snow    */ { mu: 0.3, rolling: 0.03, drag: 0.03 },
];

export function surfaceProps(s: Surface): SurfaceProps {
  return SURFACES[s] ?? SURFACES[Surface.Asphalt];
}

export interface VehicleTuning {
  // ── mass distribution ──
  /** fraction of the static weight on the front axle */
  frontWeight: number;
  /** centre of mass height relative to the chassis box centre (local Y, m) */
  comY: number;
  /** principal inertia (kg m²) about local X (pitch), Y (yaw), Z (roll) */
  inertia: [number, number, number];

  // ── chassis collider ──
  /** the collider bottom is raised this much above the chassis box bottom (kerbs don't snag) */
  colliderLift: number;
  colliderFriction: number;
  colliderRestitution: number;

  // ── suspension ──
  /** wheel travel above the rest position (m) */
  bumpTravel: number;
  /** wheel travel below the rest position (m) */
  droopTravel: number;
  /** spring rates per wheel (N/m), front / rear */
  springFront: number;
  springRear: number;
  /** spring force at full droop, as a fraction of the static corner load */
  springPreloadFraction: number;
  /** resulting preload forces (N) */
  springPreloadFront: number;
  springPreloadRear: number;
  /** damper coefficients (N s/m) */
  damperBumpFront: number;
  damperReboundFront: number;
  damperBumpRear: number;
  damperReboundRear: number;
  /** anti-roll bar stiffness (N per m of compression difference) */
  arbFront: number;
  arbRear: number;
  /** bump stop: engages this far before the top of travel, progressive N/m² */
  bumpStopZone: number;
  bumpStopRate: number;
  /** damper knee speed (m/s) and the relative slope above it (digressive valving) */
  damperKnee: number;
  damperDigressive: number;
  /** same for the rebound (extension) side */
  damperDigressiveRebound: number;
  /** vertical tyre stiffness (N/m), in series with the suspension */
  tyreStiffness: number;
  /** max rate (per m travelled) at which the ground may push the wheel centre up (tyre enveloping) */
  envelopeSlope: number;
  /** highest step (m) above the current ground a wheel may climb; taller ones are walls */
  stepReach: number;
  /** stacked road ribbons (pavements, decks) more than this above the wheel's surface are ignored */
  ribbonReach: number;
  /** cap on the upward speed (m/s) the ground may impose on a wheel centre */
  maxWheelRise: number;
  /** cap on a single wheel's normal load (N) */
  maxWheelLoad: number;
  /** vertical tyre damping (N s/m) */
  tyreDamping: number;
  /** bump-stop force while extending, as a fraction of the compressing force (hysteresis) */
  bumpStopRebound: number;
  /** height above the contact patch where tyre friction forces act on the chassis (roll-centre-ish) */
  forceHeight: number;

  // ── tyres ──
  wheelInertia: number;
  /** longitudinal slip stiffness = coefficient × Fz (per unit slip ratio) */
  longStiffness: number;
  /** cornering stiffness = coefficient × Fz (per rad) */
  latStiffness: number;
  /** relaxation lengths (m) */
  relaxLong: number;
  relaxLat: number;
  /** low-speed bristle damping ratio and the speed (m/s) by which it has faded out */
  lowSpeedDamping: number;
  lowSpeedFade: number;
  /** sliding friction as a fraction of peak friction */
  slideRatio: number;
  /** load sensitivity: mu = mu0 * (1 - loadSens * (Fz/Fz0 - 1)) */
  loadSensitivity: number;

  // ── engine ──
  /** [rpm, Nm] full-load torque curve */
  torqueCurve: [number, number][];
  engineInertia: number;
  /** engine friction / pumping drag (Nm) = a + b * rpm */
  engineDragA: number;
  engineDragB: number;
  /** engine-off static breakaway torque (compression), Nm */
  engineBreakaway: number;
  /** below this rpm a running engine stalls */
  stallRpm: number;
  /** maximum throttle the idle controller may use */
  idleMaxThrottle: number;
  idleKp: number;
  idleKi: number;
  starterTorque: number;
  revLimitRpm: number;

  // ── clutch / gearbox ──
  clutchMaxTorque: number;
  /** pedal position (0 = released, 1 = pressed) above which the clutch is fully open */
  clutchDisengaged: number;
  /** pedal position below which the clutch is fully closed */
  clutchEngaged: number;
  /** keyboard pedal rates (1/s): press, release outside the bite zone, release through the bite zone */
  clutchPressRate: number;
  clutchReleaseFast: number;
  clutchReleaseBite: number;
  /** gearbox input shaft + clutch disc inertia */
  gearboxInertia: number;
  driveEfficiency: number;
  /** pedal travel at which manual shifts are accepted */
  shiftClutchThreshold: number;
  /** automated shift timing (s): open, gear swap / rev match, close */
  autoShiftOpen: number;
  autoShiftHold: number;
  autoShiftClose: number;

  // ── brakes ──
  brakeTorqueFront: number;
  brakeTorqueRear: number;
  handbrakeTorque: number;
  absEnabled: boolean;
  /** trims throttle when a driven wheel spins (all transmission modes) */
  tractionControl: boolean;
  /** electronic stability control (yaw-rate / side-slip, brakes single wheels, trims throttle) */
  stabilityControl: boolean;
  escUndersteerGradient: number;
  escYawDeadband: number;
  escSlipDeadband: number;
  escGain: number;
  escMaxBrake: number;
  /** TCS torque limit: drive torque ≤ margin × μ × driven-axle load × r */
  tcsGripMargin: number;
  /** auto-clutch launch: engine speed target above idle at full throttle (rpm) */
  launchRpm: number;

  // ── aero ──
  dragArea: number;
  airDensity: number;

  // ── steering ──
  /** keyboard steering rates (normalised steer units per s) */
  steerRateLow: number;
  steerRateHigh: number;
  steerReturnRate: number;
  /** fraction of full Ackermann kept at speed (> 12 m/s); 1 at parking speed */
  ackermannAtSpeed: number;
  /** analogue stick / touch joystick: centre dead-zone and smoothing time constant (s) at speed */
  stickDeadZone: number;
  stickSmoothing: number;
  /** assisted keyboard steering: max angle = kinematic angle for (grip × μ × g) + slip */
  steerAssistGrip: number;
  steerAssistSlip: number;

  // ── chassis ground contact (rollover / bottoming) ──
  groundPenaltyK: number;
  groundPenaltyC: number;
  groundFriction: number;
  /** a chassis corner this far (m) below the sampled ground is hitting a wall, not a floor */
  wallDepth: number;
}

export function makeTuning(spec: CarSpec, o: Partial<VehicleTuning> = {}): VehicleTuning {
  const m = spec.mass;
  const g = 9.81;
  const frontWeight = spec.drive === 'fwd' ? 0.6 : spec.drive === 'rwd' ? 0.5 : 0.55;
  const droop = 0.12;
  const cornerF = (m * g * frontWeight) / 2;
  const cornerR = (m * g * (1 - frontWeight)) / 2;
  // the spring is preloaded at full droop (so an unloaded wheel extends briskly) and
  // reaches the static corner load after `droop` of compression
  const pre = o.springPreloadFraction ?? 0.22;
  const kF = (cornerF * (1 - pre)) / droop;
  const kR = (cornerR * (1 - pre)) / droop;
  const crit = (k: number, mm: number) => 2 * Math.sqrt(k * mm);
  const mF = cornerF / g;
  const mR = cornerR / g;
  const L = spec.length, W = spec.width, H = spec.height;
  const t: VehicleTuning = {
    frontWeight,
    comY: -0.17,
    inertia: [
      (0.75 * m * (L * L + H * H)) / 12,
      (0.8 * m * (L * L + W * W)) / 12,
      (0.9 * m * (W * W + H * H)) / 12,
    ],
    colliderLift: 0.12,
    colliderFriction: 0.4,
    colliderRestitution: 0.05,
    bumpTravel: 0.11,
    droopTravel: droop,
    springFront: kF,
    springRear: kR,
    springPreloadFraction: pre,
    springPreloadFront: pre * cornerF,
    springPreloadRear: pre * cornerR,
    damperBumpFront: 0.45 * crit(kF, mF),
    damperReboundFront: 0.75 * crit(kF, mF),
    damperBumpRear: 0.45 * crit(kR, mR),
    damperReboundRear: 0.75 * crit(kR, mR),
    arbFront: 0.7 * kF,
    arbRear: 0.3 * kR,
    bumpStopZone: 0.05,
    bumpStopRate: 1.0e7,
    damperKnee: 0.2,
    damperDigressive: 0.2,
    damperDigressiveRebound: 0.5,
    tyreStiffness: 220000,
    tyreDamping: 2000,
    envelopeSlope: 0.5,
    stepReach: 0.25,
    ribbonReach: 0.2,
    maxWheelRise: 1.5,
    maxWheelLoad: 40000,
    bumpStopRebound: 0.1,
    forceHeight: 0.12,
    wheelInertia: 1.0,
    longStiffness: 24,
    latStiffness: 22,
    relaxLong: 0.12,
    relaxLat: 0.25,
    lowSpeedDamping: 0.5,
    lowSpeedFade: 4,
    slideRatio: 0.8,
    loadSensitivity: 0.08,
    torqueCurve: [
      [0, 0],
      [500, 95],
      [850, 130],
      [1300, 190],
      [1700, 250],
      [3900, 250],
      [4600, 230],
      [5500, 192],
      [6500, 160],
      [7200, 110],
    ],
    engineInertia: 0.18,
    engineDragA: 12,
    engineDragB: 0.0048,
    engineBreakaway: 75,
    stallRpm: 450,
    idleMaxThrottle: 0.5,
    idleKp: 0.0012,
    idleKi: 0.003,
    starterTorque: 70,
    revLimitRpm: spec.redlineRpm + 150,
    clutchMaxTorque: 360,
    clutchDisengaged: 0.72,
    clutchEngaged: 0.22,
    clutchPressRate: 8,
    clutchReleaseFast: 5,
    clutchReleaseBite: 0.55,
    gearboxInertia: 0.02,
    driveEfficiency: 0.92,
    shiftClutchThreshold: 0.65,
    autoShiftOpen: 0.08,
    autoShiftHold: 0.12,
    autoShiftClose: 0.18,
    brakeTorqueFront: 1900,
    brakeTorqueRear: 950,
    handbrakeTorque: 2200,
    absEnabled: true,
    tractionControl: true,
    tcsGripMargin: 0.92,
    stabilityControl: true,
    escUndersteerGradient: 0.0025,
    escYawDeadband: 0.04,
    escSlipDeadband: 0.07,
    escGain: 5000,
    escMaxBrake: 1600,
    launchRpm: 1700,
    dragArea: 0.32 * 2.2,
    airDensity: 1.225,
    steerRateLow: 2.6,
    steerRateHigh: 0.9,
    steerReturnRate: 3.2,
    ackermannAtSpeed: 0.3,
    stickDeadZone: 0.06,
    stickSmoothing: 0.12,
    steerAssistGrip: 0.8,
    steerAssistSlip: 0.04,
    groundPenaltyK: 1.5e5,
    groundPenaltyC: 9000,
    groundFriction: 0.5,
    wallDepth: 0.03,
  };
  return Object.assign(t, o);
}
