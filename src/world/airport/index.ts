/**
 * Airport surfaces: runways, taxiways and aprons — drawn, flattened into the
 * terrain and drivable / landable.
 */
import type * as THREE from 'three';
import type { GeoFrame } from '../../core/geo';
import type { GroundHit, Quality, VectorChunk } from '../../core/types';
import type { ElevationSource } from '../../data/elevation';
import type { Airport } from '../../flight/airports';

export interface AirportChunk {
  readonly group: THREE.Group;
  /** If (x,z) is on a runway / taxiway / apron: fill `out` (height, normal, surface = Asphalt, onRoad = true) and return true. */
  sample(x: number, z: number, out: GroundHit, yHint?: number): boolean;
  /** Terrain deformation: flatten the ground under and around airport surfaces. Position-based, seamless across chunks. */
  deform(x: number, z: number, rawH: number): number;
  dispose(): void;
}

/** Build the airport surfaces of one chunk; null if the chunk has none. */
export function buildAirportChunk(
  _vc: VectorChunk,
  _elevation: ElevationSource,
  _frame: GeoFrame,
  _opts: { terrainCellSize: number; quality: Quality },
): AirportChunk | null {
  return null;
}

/** A runway end in world coordinates. */
export interface RunwayEnd {
  ident: string;
  /** threshold position (on the centreline) and the far end */
  x: number;
  z: number;
  endX: number;
  endZ: number;
  /** compass radians of the take-off / landing direction from this end */
  heading: number;
  length: number;
  width: number;
}

/** Where things are at an airport, from the airport dataset alone (no map tiles needed). */
export interface AirportLayout {
  airport: Airport;
  /** both ends of every runway, longest runway first */
  runwayEnds: RunwayEnd[];
  /** a parking position for the player's aircraft beside the longest runway (clear of the runway strip), and its heading */
  stand: { x: number; z: number; heading: number };
}

export function airportLayout(_airport: Airport, _frame: GeoFrame): AirportLayout | null {
  return null;
}
