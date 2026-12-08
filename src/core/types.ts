/**
 * Shared contracts between modules. Owned by the integrator — if you are a
 * module author and need a change here, add what you need in your own module
 * and mention it in your final report instead of editing this file.
 *
 * World frame: +X east, +Y up (metres above sea level), +Z south. See core/geo.ts.
 */
import type * as THREE from 'three';

// ───────────────────────────── Vector map data ─────────────────────────────

/** OpenMapTiles `transportation.class` values we care about. */
export type RoadClass =
  | 'motorway'
  | 'trunk'
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'minor'
  | 'service'
  | 'track'
  | 'path'
  | 'busway'
  | 'raceway'
  | 'rail'
  | 'transit'
  | 'ferry'
  | 'pier'
  | 'other';

export type Brunnel = 'none' | 'bridge' | 'tunnel' | 'ford';

export interface RoadFeature {
  /** index within the tile, stable for a given tile build */
  id: number;
  cls: RoadClass;
  /** OMT subclass, e.g. 'living_street', 'pedestrian', 'footway', 'cycleway', 'steps', 'parking_aisle', 'tram' */
  subclass: string;
  brunnel: Brunnel;
  /** 1 = one-way along point order, -1 = one-way against, 0 = two-way */
  oneway: -1 | 0 | 1;
  /** true for link roads / ramps */
  ramp: boolean;
  /** OSM layer (bridges usually 1, tunnels -1) */
  layer: number;
  surface: 'paved' | 'unpaved' | '';
  /** street name if the tile carries one for this geometry ('' otherwise) */
  name: string;
  /**
   * Polyline as flat [x0,z0,x1,z1,...] world metres. Clipped by the tile
   * server to the tile plus a buffer of ~1.5 % of the tile size, so the ends
   * of a road that continues into the next tile stick out a few metres beyond
   * `VectorChunk.bounds`.
   */
  points: Float32Array;
}

export interface BuildingFeature {
  id: number;
  /** rings as flat [x,z,...] world metres; rings[0] is the outer ring, the rest are holes. Not closed (last != first). */
  rings: Float32Array[];
  /** roof height above ground in metres (render_height; default applied if the tile had none) */
  height: number;
  /** height of the bottom of the part above ground (render_min_height), usually 0 */
  minHeight: number;
  /** CSS colour from OSM if tagged, else '' */
  colour: string;
  /** true if the feature centre lies inside the tile proper (use to avoid drawing buffer duplicates twice) */
  inCore: boolean;
}

export interface AreaFeature {
  id: number;
  /** layer-specific class: landcover → 'wood'|'grass'|'farmland'|'rock'|'ice'|'wetland'|'sand';
   *  landuse → 'residential'|'industrial'|'commercial'|'retail'|'cemetery'|'school'|...;
   *  water → 'lake'|'river'|'pond'|'ocean'|'dock'|'swimming_pool' */
  cls: string;
  subclass: string;
  /** polygons → rings → flat [x,z,...]; rings[0] outer, rest holes. Clipped to tile + small buffer. */
  polygons: Float32Array[][];
}

export interface LineFeature {
  id: number;
  cls: string;
  name: string;
  points: Float32Array;
}

export interface PlaceFeature {
  name: string;
  /** 'city' | 'town' | 'village' | 'suburb' | 'hamlet' | ... */
  cls: string;
  rank: number;
  x: number;
  z: number;
}

/** Everything decoded from one vector tile (chunk), in world coordinates. */
export interface VectorChunk {
  z: number;
  tx: number;
  ty: number;
  /** world bounds of the tile proper (without buffer) */
  bounds: { minX: number; minZ: number; maxX: number; maxZ: number };
  roads: RoadFeature[];
  buildings: BuildingFeature[];
  landcover: AreaFeature[];
  landuse: AreaFeature[];
  water: AreaFeature[];
  waterways: LineFeature[];
  places: PlaceFeature[];
  /** airport surfaces as polygons (OpenMapTiles `aeroway`): cls = 'runway' | 'taxiway' | 'apron' | 'helipad' | 'aerodrome' | … */
  aeroways?: AreaFeature[];
  /** runway / taxiway centrelines where the tile carries them as lines (cls as above, name = the `ref`, e.g. '14/32') */
  aerowayLines?: LineFeature[];
  /** airport labels in this tile */
  aerodromes?: AerodromeFeature[];
}

export interface AerodromeFeature {
  name: string;
  iata: string;
  icao: string;
  /** 'international' | 'public' | 'regional' | 'military' | 'private' | 'other' */
  cls: string;
  x: number;
  z: number;
}

// ───────────────────────────── Ground queries ─────────────────────────────

export const enum Surface {
  Asphalt = 0,
  Gravel = 1,
  Dirt = 2,
  Grass = 3,
  Rock = 4,
  Sand = 5,
  Water = 6,
  Snow = 7,
}

/** Result of a ground query. Reuse one instance to avoid allocations. */
export interface GroundHit {
  /** surface height (world Y, metres) */
  height: number;
  /** unit surface normal */
  nx: number;
  ny: number;
  nz: number;
  surface: Surface;
  /** true if the point is on a road ribbon */
  onRoad: boolean;
}

export function makeGroundHit(): GroundHit {
  return { height: 0, nx: 0, ny: 1, nz: 0, surface: Surface.Grass, onRoad: false };
}

/**
 * The single source of truth for "where is the ground" used by vehicle
 * physics, object placement and cameras. Must be cheap: the vehicle calls it
 * several times per wheel per 120 Hz physics step.
 */
export interface GroundSampler {
  /**
   * Fills `out`; returns false (and leaves a flat fallback in `out`) if no data is loaded at (x,z).
   * `yHint` disambiguates stacked surfaces (bridge over road, tunnel under a hill): the highest surface
   * at most ~0.6 m above `yHint` wins (what a wheel at that height stands on or can climb); if there is
   * none, the lowest surface within ~1.5 m above it. Omit it to get the topmost surface. To ask for what
   * lies below a point, pass `point − 1.5`.
   */
  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean;
  /** Convenience: height only (0 if not loaded). */
  heightAt(x: number, z: number): number;
}

// ───────────────────────────── Static colliders ─────────────────────────────

/** Extruded-polygon obstacle (building). The integrator turns these into Rapier colliders. */
export interface PrismCollider {
  /** outer ring, flat [x,z,...] world metres, not closed */
  ring: Float32Array;
  /** bottom / top world Y */
  y0: number;
  y1: number;
  /** diagnostics: what it is ('parapet', 'tube', 'portal', 'railing', 'guard', …) and the road edge it belongs to */
  kind?: string;
  edge?: number;
}

/** Vertical cylinder obstacle (tree trunk, pole, cone, bollard). */
export interface CylinderCollider {
  x: number;
  y: number; // base
  z: number;
  radius: number;
  height: number;
}

// ───────────────────────────── Vehicle ─────────────────────────────

/** Static description of the car shared by physics, visuals and audio. */
export interface CarSpec {
  name: string;
  /** kg */
  mass: number;
  /** m, body dimensions (width X, height Y, length Z) of the chassis box */
  width: number;
  height: number;
  length: number;
  /** m, distance between front and rear axle */
  wheelbase: number;
  /** m, distance between left and right wheel centres */
  track: number;
  wheelRadius: number;
  wheelWidth: number;
  /** m, height of the wheel centres above the bottom of the chassis box at rest */
  rideHeight: number;
  /** max steering angle at the front wheels, rad */
  maxSteer: number;
  /** steering wheel rotation lock-to-lock, rad */
  steeringWheelLock: number;
  /** rpm */
  idleRpm: number;
  redlineRpm: number;
  /** forward gear ratios, index 0 = 1st gear */
  gearRatios: number[];
  reverseRatio: number;
  finalDrive: number;
  /** 'fwd' | 'rwd' | 'awd' */
  drive: 'fwd' | 'rwd' | 'awd';
}

export type IndicatorState = 'off' | 'left' | 'right' | 'hazard';
export type TransmissionMode = 'manual' | 'manual-autoclutch' | 'automatic';

export interface WheelTelemetry {
  /** world position of the wheel centre */
  position: THREE.Vector3;
  /** accumulated spin angle about the axle, rad */
  spin: number;
  /** steering angle about the local up axis, rad (0 for rear wheels) */
  steer: number;
  /** 0 = fully extended, 1 = fully compressed */
  compression: number;
  onGround: boolean;
  surface: Surface;
  /** longitudinal slip ratio (-1..1, >0 = wheelspin) */
  slipRatio: number;
  /** lateral slip angle, rad */
  slipAngle: number;
  /** 0..1 how hard the tyre is sliding (for skid sound / marks / smoke) */
  skid: number;
}

/**
 * Live vehicle state, updated in place by the vehicle every frame after
 * physics (render-interpolated pose). Read-only for every other module.
 * Wheel order: 0 = front-left, 1 = front-right, 2 = rear-left, 3 = rear-right.
 */
export interface VehicleTelemetry {
  spec: CarSpec;
  /** chassis pose: origin at the centre of the chassis box, -Z local = forward, +X local = right */
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  velocity: THREE.Vector3;
  angularVelocity: THREE.Vector3;
  /** signed forward speed, m/s */
  speed: number;
  /** longitudinal / lateral acceleration in g (for camera + body effects) */
  accelLong: number;
  accelLat: number;

  rpm: number;
  /** -1 = reverse, 0 = neutral, 1..n forward */
  gear: number;
  engineRunning: boolean;
  /** true for the short moment after the engine stalled (HUD message / sound) */
  stalled: boolean;
  /** 0..1 engine load (throttle applied under load), for audio */
  engineLoad: number;
  transmission: TransmissionMode;

  /** driver inputs as actually applied (after smoothing/assists) */
  throttle: number;
  brake: number;
  /** clutch pedal: 0 = released (engaged), 1 = pressed (disengaged) */
  clutch: number;
  handbrake: number;
  /** -1 (full left) .. 1 (full right) */
  steer: number;

  indicators: IndicatorState;
  /** true during the "on" phase of the blinker */
  indicatorLit: boolean;
  headlights: boolean;
  brakeLights: boolean;
  reverseLights: boolean;
  horn: boolean;

  wheels: [WheelTelemetry, WheelTelemetry, WheelTelemetry, WheelTelemetry];
  /** m, total distance driven */
  odometer: number;
  /** magnitude of the last chassis impact this frame (m/s delta-v), 0 if none */
  impact: number;
}

/** Abstract driver input for one frame, produced by the input module. */
export interface DriveInput {
  /** 0..1 */
  throttle: number;
  brake: number;
  clutch: number;
  handbrake: number;
  /** -1 (left) .. 1 (right) target steering */
  steer: number;
  /** true if `steer` comes from an analogue device (no keyboard smoothing needed) */
  steerAnalog: boolean;
  /** edge-triggered actions, true only on the frame they were pressed (horn and lookBack are held levels) */
  shiftUp: boolean;
  shiftDown: boolean;
  /** direct gear selection (H-shifter / number keys): -1, 0, 1..n, or null for none */
  gearSelect: number | null;
  toggleEngine: boolean;
  indicatorLeft: boolean;
  indicatorRight: boolean;
  hazard: boolean;
  toggleLights: boolean;
  horn: boolean;
  cycleCamera: boolean;
  reset: boolean;
  cycleTransmission: boolean;
  /** get out of / into the vehicle (edge-triggered) */
  enterExit: boolean;
  lookBack: boolean;
  /** -1..1 free-look yaw / pitch from right stick or mouse */
  lookX: number;
  lookY: number;
  pause: boolean;
}

// ───────────────────────────── Settings ─────────────────────────────

export type ImageryChoice = 'auto' | 'swissimage' | 'esri' | 's2cloudless';
export type Quality = 'low' | 'medium' | 'high';
/** How many AI road users are around. */
export type Density = 'off' | 'light' | 'normal' | 'busy';

/** User settings, persisted in localStorage by the UI module. */
export interface Settings {
  transmission: TransmissionMode;
  units: 'kmh' | 'mph';
  imagery: ImageryChoice;
  quality: Quality;
  /** 0..1 */
  masterVolume: number;
  /** hours 0..24 (local solar time) */
  timeOfDay: number;
  showMinimap: boolean;
  /** show pedal / clutch / steering input bars in the HUD */
  showInputs: boolean;
  /** keyboard steering gets slower with speed */
  steeringAssist: boolean;
  /** render the rear-view / side mirrors (costs extra render passes) */
  mirrors: boolean;
  /** AI cars on the roads */
  traffic: Density;
  /** people on pavements, footpaths and crossings */
  pedestrians: Density;
  /** spoken turn-by-turn instructions while navigating */
  voiceGuidance: boolean;
  /** electronic stability control (ESC): brakes single wheels to stop slides */
  stabilityControl: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  transmission: 'manual-autoclutch',
  units: 'kmh',
  imagery: 'auto',
  quality: 'medium',
  masterVolume: 0.7,
  timeOfDay: 14,
  showMinimap: true,
  showInputs: true,
  steeringAssist: true,
  mirrors: true,
  traffic: 'normal',
  pedestrians: 'normal',
  voiceGuidance: true,
  stabilityControl: true,
};
