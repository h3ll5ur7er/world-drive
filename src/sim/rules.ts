/**
 * Traffic rules as seen by road users: signals, signs, speed limits and
 * pedestrian crossings. Implemented by the signs module (src/signs); read by
 * AI traffic, pedestrians and the HUD. Everything is addressed through the
 * world road graph (src/world/graph.ts).
 */
import type { GraphEdge } from '../world/graph';

/** European sequence: red → red+amber → green → amber → red. 'off' = no signal for this approach. */
export type SignalColor = 'off' | 'green' | 'amber' | 'red' | 'redamber';

/** What governs an approach to a junction. */
export type Control =
  /** nothing posted: default right-of-way rules (rank, priority to the right, roundabout) */
  | 'none'
  /** give way / yield sign */
  | 'giveway'
  /** stop sign: come to a full stop, then give way */
  | 'stop'
  /** priority road sign: this approach has right of way */
  | 'priority'
  /** traffic light: see signalAt() */
  | 'signal';

export interface RoadRules {
  /** bumped whenever the rule set changes (chunks loaded/unloaded, map data arrived) */
  readonly version: number;
  /** Control for traffic arriving at node `nodeId` along edge `edgeId` (i.e. travelling towards that node). */
  controlAt(nodeId: number, edgeId: number): Control;
  /** Current light for that approach ('off' if it is not signal-controlled). */
  signalAt(nodeId: number, edgeId: number): SignalColor;
  /** Seconds until that approach's light changes next (Infinity if not signal-controlled). */
  signalChangeIn(nodeId: number, edgeId: number): number;
  /** Where to stop for that approach: distance (m) before the node along the edge (stop line / give-way line). */
  stopDistance(nodeId: number, edgeId: number): number;
  /** Speed limit in m/s at arclength `s` when travelling in direction `dir` (1 = a→b, -1 = b→a); 0 = no information. */
  speedLimit(edge: GraphEdge, s: number, dir: 1 | -1): number;
  /**
   * Marked pedestrian crossings (zebra / signalised) on an edge: arclengths, sorted. Vehicles must give way to
   * people on or stepping onto a zebra. Must return the same cached array for an edge until `version` changes
   * (callers read it every frame).
   */
  crossings(edge: GraphEdge): readonly number[];
  /**
   * Pedestrian light of the marked crossing at arclength `s` on `edge` (one of the values from crossings()):
   * 'off' = uncontrolled zebra (vehicles give way to people waiting), otherwise vehicles follow their own signal
   * and only wait for people actually on the carriageway. Optional: treat a missing method as 'off'.
   */
  crossingSignal?(edge: GraphEdge, s: number): SignalColor;
  /** Pedestrian light for crossing edge `edgeId` near node `nodeId` (or at a mid-block signalised crossing): 'off' if uncontrolled. */
  pedestrianSignal(nodeId: number, edgeId: number): SignalColor;
}

/** Rules that post nothing (used until the signs module is ready / if it is disabled). */
export const NO_RULES: RoadRules = {
  version: 0,
  controlAt: () => 'none',
  signalAt: () => 'off',
  signalChangeIn: () => Infinity,
  stopDistance: () => 0,
  speedLimit: () => 0,
  crossings: () => [],
  pedestrianSignal: () => 'off',
};
