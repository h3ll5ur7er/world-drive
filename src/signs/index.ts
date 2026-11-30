/**
 * Traffic lights, road signs and road markings that go with them (stop lines,
 * zebra crossings), plus the rule set they imply (see sim/rules.ts) and checks
 * of the player's driving against it.
 */
import type * as THREE from 'three';
import type { GeoFrame } from '../core/geo';
import type { GroundSampler, Quality, VehicleTelemetry } from '../core/types';
import type { ActorRegistry } from '../sim/actors';
import type { Control, RoadRules, SignalColor } from '../sim/rules';
import type { GraphEdge, WorldGraph } from '../world/graph';

export interface SignsContext {
  scene: THREE.Scene;
  frame: GeoFrame;
  graph: WorldGraph;
  ground: GroundSampler;
  actors: ActorRegistry;
  quality: Quality;
  /** traffic drives on the left here (signs go on the left, mirrored layouts) */
  leftHandTraffic: boolean;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
}

/** What the HUD shows about the rules at the player's position. */
export interface PlayerRuleState {
  /** speed limit here in m/s, 0 = unknown */
  speedLimit: number;
  /** true while the player is noticeably over the limit */
  speeding: boolean;
  /** short text of the most recent infringement ('' if none / expired), e.g. 'Red light' */
  infringement: string;
  /** running count of infringements this session */
  infringements: number;
}

export class RoadSigns implements RoadRules {
  version = 0;
  readonly player: PlayerRuleState = { speedLimit: 0, speeding: false, infringement: '', infringements: 0 };

  constructor(_ctx: SignsContext) {}

  controlAt(_nodeId: number, _edgeId: number): Control {
    return 'none';
  }
  signalAt(_nodeId: number, _edgeId: number): SignalColor {
    return 'off';
  }
  signalChangeIn(_nodeId: number, _edgeId: number): number {
    return Infinity;
  }
  stopDistance(_nodeId: number, _edgeId: number): number {
    return 0;
  }
  speedLimit(_edge: GraphEdge, _s: number, _dir: 1 | -1): number {
    return 0;
  }
  crossings(_edge: GraphEdge): readonly number[] {
    return [];
  }
  pedestrianSignal(_nodeId: number, _edgeId: number): SignalColor {
    return 'off';
  }

  setNight(_on: boolean): void {}
  /** Per rendered frame while driving: signal phases, streaming of signs around the player, player rule checks. */
  update(_tel: VehicleTelemetry, _dt: number, _camera: THREE.Camera): void {}
  /** Forget the player's approach state (after a teleport / reset). */
  resetPlayer(): void {}
  dispose(): void {}
}
