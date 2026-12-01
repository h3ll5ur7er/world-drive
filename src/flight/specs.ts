/**
 * Purchasable aircraft types. Everything the flight model (model.ts) and the
 * procedural visuals (visual.ts) need is in the spec, so a new type is data only.
 *
 * Aircraft local frame: −Z = nose, +X = right wing, +Y = up; origin = centre of gravity.
 * Lengths in metres, masses in kg, forces in N, angles in radians.
 */

export type EngineKind = 'piston' | 'turboprop' | 'jet';

export interface AircraftSpec {
  id: string;
  name: string;
  /** shop price (game money) */
  price: number;
  /** passenger seats (pilot not counted) */
  seats: number;
  kind: EngineKind;
  /** one-line description for the shop */
  blurb: string;

  // ── mass ──
  /** operating mass incl. a typical load */
  mass: number;
  /** principal moments of inertia about the body axes: pitch (x), yaw (y), roll (z) */
  inertia: [pitch: number, yaw: number, roll: number];

  // ── aerodynamics ──
  wingArea: number;
  span: number;
  /** mean aerodynamic chord */
  chord: number;
  /** lift coefficient at zero body angle of attack (camber + incidence) */
  cl0: number;
  /** lift curve slope, 1/rad */
  liftSlope: number;
  /** maximum lift coefficient, flaps up */
  clMax: number;
  /** extra CL0 / CLmax per flap notch 0..3 */
  flapCl: [number, number, number, number];
  /** extra CD0 per flap notch */
  flapCd: [number, number, number, number];
  /** pitching moment per flap notch (negative = nose down) */
  flapCm: [number, number, number, number];
  /** Oswald efficiency */
  oswald: number;
  /** zero-lift drag, clean */
  cd0: number;
  /** extra CD0 with the gear down */
  gearCd: number;
  /** extra CD0 with the engines stopped (windmilling) */
  deadEngineCd: number;
  /** Mach where the compressibility drag rise starts */
  dragRiseMach: number;
  /** side force per rad of sideslip */
  cyBeta: number;
  /** static stability / damping / control power (per rad, per unit control) */
  cm0: number;
  cmAlpha: number;
  cmq: number;
  cmElevator: number;
  clBeta: number;
  clp: number;
  clAileron: number;
  cnBeta: number;
  cnr: number;
  cnRudder: number;

  // ── propulsion (all engines together) ──
  /** sea-level static thrust */
  staticThrust: number;
  /** propeller engines: shaft power × propeller efficiency, W (thrust ≤ power / speed); 0 for jets */
  propPower: number;
  /** jets: thrust falls by this fraction per m/s of airspeed */
  thrustSpeedLapse: number;
  /** thrust ∝ (ρ/ρ0)^thrustDensityExp */
  thrustDensityExp: number;
  /** engine response, 1/s (fraction of full range per second) */
  spoolRate: number;
  /** seconds from start to idle */
  startTime: number;

  // ── reference speeds (m/s, true airspeed at sea level) and ceiling (m) ──
  rotateSpeed: number;
  cruiseSpeed: number;
  /** protected maximum (overspeed protection starts a little below) */
  maxSpeed: number;
  serviceCeiling: number;
  /** typical cruise altitude for the game's autopilot cruise */
  cruiseAltitude: number;

  // ── landing gear (tricycle) ──
  gear: {
    /** nose wheel contact point z (negative = ahead of the CG) */
    noseZ: number;
    mainZ: number;
    /** half track of the main gear */
    mainX: number;
    /** CG height above the wheel bottoms with the gear extended and unloaded */
    height: number;
    noseWheelR: number;
    mainWheelR: number;
    /** spring rate N/m and damping N·s/m per main wheel / nose wheel */
    kMain: number;
    cMain: number;
    kNose: number;
    cNose: number;
    /** strut travel before bottoming */
    travel: number;
    /** main gear retracts forward into the nacelles, or inward into the wing root */
    retract: 'forward' | 'inward';
    /** nose wheel steering lock at taxi speed, rad */
    steerLock: number;
  };

  // ── visual geometry ──
  fuselage: {
    /** nose tip / tail tip z */
    z0: number;
    z1: number;
    width: number;
    height: number;
    /** centre line height of the cabin section */
    y: number;
    /** z where the cabin cross-section is reached / where the tail taper starts */
    noseEnd: number;
    tailStart: number;
    /** how far the tail cone sweeps up (centre at z1) */
    tailUp: number;
    /** windscreen position (z of its lower front edge) */
    windscreenZ: number;
    /** cabin windows per side and their first z / spacing */
    windows: number;
    windowZ: number;
    windowStep: number;
    /** left cabin door: centre z */
    doorZ: number;
  };
  wing: {
    rootChord: number;
    tipChord: number;
    /** root leading edge z, root height */
    z: number;
    y: number;
    /** leading-edge sweep and dihedral, rad */
    sweep: number;
    dihedral: number;
    /** relative thickness at the root / tip */
    thickness: number;
    /** span fraction (of the half span) of the flap end / aileron start */
    flapEnd: number;
    winglet: number;
  };
  tail: {
    kind: 'T' | 'conventional';
    finHeight: number;
    finRootChord: number;
    finTipChord: number;
    finSweep: number;
    /** z of the fin root leading edge */
    finZ: number;
    stabSpan: number;
    stabRootChord: number;
    stabTipChord: number;
    stabSweep: number;
    stabDihedral: number;
  };
  engines: {
    /** nacelle centre x (±), y, nacelle front z, length, radius */
    x: number;
    y: number;
    z: number;
    length: number;
    radius: number;
    /** propeller: radius and blade count (0 = jet) */
    propRadius: number;
    blades: number;
    /** 'wing' = nacelles on the wing, 'rear' = pods on the rear fuselage */
    mount: 'wing' | 'rear';
  };
  livery: {
    /** main body colour, trim (chequers, stripes, tips), and secondary (belly / nacelles) */
    base: string;
    trim: string;
    second: string;
    /** chequer band rows (0 = a plain stripe) */
    chequerRows: number;
    registration: string;
  };
}

const G = 9.81;
const RHO0 = 1.225;

/** 1-g stall speed at sea level, m/s (flap notch 0..3) */
export function stallSpeedOf(spec: AircraftSpec, flapNotch = 0): number {
  const cl = spec.clMax + spec.flapCl[Math.max(0, Math.min(3, flapNotch | 0))];
  return Math.sqrt((2 * spec.mass * G) / (RHO0 * spec.wingArea * cl));
}

/** Light piston twin: the starter. Slow, short-field, low ceiling. */
export const PISTON_TWIN: AircraftSpec = {
  id: 'piston-twin',
  name: 'Kestrel 58 piston twin',
  price: 150_000,
  seats: 4,
  kind: 'piston',
  blurb: 'Light piston twin. Slow and forgiving, lands anywhere with a short strip.',
  mass: 2000,
  inertia: [5200, 8500, 4200],
  wingArea: 20,
  span: 11.5,
  chord: 1.75,
  cl0: 0.22,
  liftSlope: 4.9,
  clMax: 1.75,
  flapCl: [0, 0.3, 0.5, 0.7],
  flapCd: [0, 0.007, 0.02, 0.05],
  flapCm: [0, -0.01, -0.02, -0.03],
  oswald: 0.75,
  cd0: 0.029,
  gearCd: 0.02,
  deadEngineCd: 0.006,
  dragRiseMach: 0.6,
  cyBeta: 0.9,
  cm0: 0.02,
  cmAlpha: -0.9,
  cmq: -20,
  cmElevator: 0.45,
  clBeta: -0.09,
  clp: -0.5,
  clAileron: 0.1,
  cnBeta: 0.12,
  cnr: -0.18,
  cnRudder: 0.075,
  staticThrust: 5600,
  propPower: 330_000,
  thrustSpeedLapse: 0,
  thrustDensityExp: 1.3,
  spoolRate: 1.6,
  startTime: 2.0,
  rotateSpeed: 33,
  cruiseSpeed: 85,
  maxSpeed: 100,
  serviceCeiling: 5500,
  cruiseAltitude: 2500,
  gear: {
    noseZ: -2.9, mainZ: 0.45, mainX: 1.75, height: 1.38, noseWheelR: 0.2, mainWheelR: 0.27,
    kMain: 85_000, cMain: 15_000, kNose: 45_000, cNose: 8_000, travel: 0.3, retract: 'forward', steerLock: 0.6,
  },
  fuselage: {
    z0: -4.0, z1: 5.3, width: 1.22, height: 1.38, y: 0, noseEnd: -2.2, tailStart: 1.2, tailUp: 0.35,
    windscreenZ: -2.25, windows: 3, windowZ: -0.95, windowStep: 0.78, doorZ: 0.05,
  },
  wing: { rootChord: 2.05, tipChord: 1.15, z: -0.9, y: -0.42, sweep: 0.02, dihedral: 0.1, thickness: 0.15, flapEnd: 0.55, winglet: 0 },
  tail: {
    kind: 'conventional', finHeight: 1.75, finRootChord: 1.6, finTipChord: 0.8, finSweep: 0.65, finZ: 3.4,
    stabSpan: 4.4, stabRootChord: 1.05, stabTipChord: 0.7, stabSweep: 0.08, stabDihedral: 0.03,
  },
  engines: { x: 1.75, y: -0.22, z: -2.35, length: 3.1, radius: 0.3, propRadius: 0.95, blades: 3, mount: 'wing' },
  livery: { base: '#f7c600', trim: '#111111', second: '#f3f3f0', chequerRows: 1, registration: 'TX-KST' },
};

/** Twin turboprop business aircraft: the all-rounder. */
export const TURBOPROP: AircraftSpec = {
  id: 'turboprop',
  name: 'Air Taxi 350 turboprop',
  price: 650_000,
  seats: 7,
  kind: 'turboprop',
  blurb: 'Twin turboprop. Fast, climbs well, happy on short and high runways.',
  mass: 3400,
  inertia: [14000, 22000, 10000],
  wingArea: 30,
  span: 15,
  chord: 2,
  cl0: 0.2,
  liftSlope: 5.0,
  clMax: 1.7,
  flapCl: [0, 0.3, 0.5, 0.7],
  flapCd: [0, 0.006, 0.018, 0.045],
  flapCm: [0, -0.01, -0.02, -0.03],
  oswald: 0.75,
  cd0: 0.024,
  gearCd: 0.018,
  deadEngineCd: 0.004,
  dragRiseMach: 0.62,
  cyBeta: 0.9,
  cm0: 0.02,
  cmAlpha: -0.9,
  cmq: -22,
  cmElevator: 0.4,
  clBeta: -0.09,
  clp: -0.5,
  clAileron: 0.09,
  cnBeta: 0.12,
  cnr: -0.18,
  cnRudder: 0.07,
  staticThrust: 10_000,
  propPower: 1_000_000,
  thrustSpeedLapse: 0,
  thrustDensityExp: 0.7,
  spoolRate: 0.7,
  startTime: 3.5,
  rotateSpeed: 40,
  cruiseSpeed: 120,
  maxSpeed: 145,
  serviceCeiling: 9000,
  cruiseAltitude: 5000,
  gear: {
    noseZ: -4.1, mainZ: 0.5, mainX: 2.9, height: 1.75, noseWheelR: 0.25, mainWheelR: 0.33,
    kMain: 140_000, cMain: 24_000, kNose: 70_000, cNose: 12_000, travel: 0.35, retract: 'forward', steerLock: 0.6,
  },
  fuselage: {
    z0: -6.0, z1: 7.2, width: 1.6, height: 1.78, y: 0, noseEnd: -3.0, tailStart: 2.4, tailUp: 0.5,
    windscreenZ: -3.35, windows: 5, windowZ: -1.7, windowStep: 0.95, doorZ: 3.0,
  },
  wing: { rootChord: 2.6, tipChord: 1.25, z: -1.25, y: -0.55, sweep: 0.04, dihedral: 0.09, thickness: 0.15, flapEnd: 0.58, winglet: 0 },
  tail: {
    kind: 'T', finHeight: 2.3, finRootChord: 2.3, finTipChord: 1.3, finSweep: 0.62, finZ: 4.5,
    stabSpan: 5.6, stabRootChord: 1.3, stabTipChord: 0.85, stabSweep: 0.12, stabDihedral: 0,
  },
  engines: { x: 2.9, y: -0.28, z: -3.5, length: 5.0, radius: 0.42, propRadius: 1.12, blades: 4, mount: 'wing' },
  livery: { base: '#f7c600', trim: '#111111', second: '#1b1b1b', chequerRows: 2, registration: 'TX-350' },
};

/** Light business jet: swept wing, rear engines, high and fast; needs a longer runway. */
export const BUSINESS_JET: AircraftSpec = {
  id: 'bizjet',
  name: 'Citylink 600 business jet',
  price: 2_400_000,
  seats: 8,
  kind: 'jet',
  blurb: 'Business jet. Crosses continents at 850 km/h and 12 000 m — needs a proper runway.',
  mass: 7400,
  inertia: [38000, 58000, 24000],
  wingArea: 32,
  span: 16,
  chord: 2.2,
  cl0: 0.18,
  liftSlope: 4.6,
  clMax: 1.55,
  flapCl: [0, 0.3, 0.55, 0.8],
  flapCd: [0, 0.008, 0.022, 0.05],
  flapCm: [0, -0.01, -0.02, -0.035],
  oswald: 0.75,
  cd0: 0.019,
  gearCd: 0.016,
  deadEngineCd: 0.002,
  dragRiseMach: 0.76,
  cyBeta: 0.9,
  cm0: 0.02,
  cmAlpha: -0.9,
  cmq: -22,
  cmElevator: 0.4,
  clBeta: -0.1,
  clp: -0.5,
  clAileron: 0.08,
  cnBeta: 0.13,
  cnr: -0.18,
  cnRudder: 0.07,
  staticThrust: 27_000,
  propPower: 0,
  thrustSpeedLapse: 0.0007,
  thrustDensityExp: 0.75,
  spoolRate: 0.35,
  startTime: 5,
  rotateSpeed: 58,
  cruiseSpeed: 230,
  maxSpeed: 255,
  serviceCeiling: 12500,
  cruiseAltitude: 11000,
  gear: {
    noseZ: -5.0, mainZ: 0.65, mainX: 1.85, height: 1.6, noseWheelR: 0.24, mainWheelR: 0.33,
    kMain: 290_000, cMain: 50_000, kNose: 140_000, cNose: 24_000, travel: 0.32, retract: 'inward', steerLock: 0.55,
  },
  fuselage: {
    z0: -7.4, z1: 8.4, width: 1.78, height: 1.88, y: 0.05, noseEnd: -3.6, tailStart: 2.6, tailUp: 0.75,
    windscreenZ: -4.6, windows: 6, windowZ: -2.7, windowStep: 0.9, doorZ: -3.25,
  },
  wing: { rootChord: 3.2, tipChord: 1.05, z: -1.6, y: -0.6, sweep: 0.44, dihedral: 0.06, thickness: 0.12, flapEnd: 0.6, winglet: 0.9 },
  tail: {
    kind: 'T', finHeight: 2.6, finRootChord: 2.7, finTipChord: 1.5, finSweep: 0.85, finZ: 5.2,
    stabSpan: 6.0, stabRootChord: 1.5, stabTipChord: 0.8, stabSweep: 0.5, stabDihedral: 0,
  },
  engines: { x: 1.55, y: 0.6, z: 2.4, length: 3.3, radius: 0.48, propRadius: 0, blades: 0, mount: 'rear' },
  livery: { base: '#f4f4f1', trim: '#111111', second: '#f7c600', chequerRows: 2, registration: 'TX-600' },
};

/** All purchasable types, cheapest first. */
export const AIRCRAFT: AircraftSpec[] = [PISTON_TWIN, TURBOPROP, BUSINESS_JET];

export function aircraftById(id: string): AircraftSpec | undefined {
  return AIRCRAFT.find((a) => a.id === id);
}
