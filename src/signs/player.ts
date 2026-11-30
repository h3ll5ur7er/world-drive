/**
 * Checks of the player's driving against the rule set: red lights, stop
 * signs, speeding, one-way streets, zebra crossings. Produces the HUD state
 * (PlayerRuleState) and friendly, rate-limited driving-instructor toasts.
 * Allocation-free per frame.
 */
import type { Actor, ActorRegistry } from '../sim/actors';
import type { Control, SignalColor } from '../sim/rules';
import type { GraphEdge, WorldGraph } from '../world/graph';

export interface PlayerRuleState {
  speedLimit: number;
  speeding: boolean;
  infringement: string;
  infringements: number;
}

export interface RulesView {
  readonly graph: WorldGraph;
  controlAt(nodeId: number, edgeId: number): Control;
  signalAt(nodeId: number, edgeId: number): SignalColor;
  stopDistance(nodeId: number, edgeId: number): number;
  speedLimit(edge: GraphEdge, s: number, dir: 1 | -1): number;
  crossings(edge: GraphEdge): readonly number[];
}

/** Minimal telemetry the checks need (VehicleTelemetry satisfies it). */
export interface PlayerTel {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  velocity: { x: number; z: number };
  speed: number;
  spec: { length: number };
}

export type ToastFn = (text: string, ms?: number, kind?: 'info' | 'warn') => void;

const KMH = 1 / 3.6;
const STOP_SPEED = 3 * KMH;
const STOP_WINDOW = 10;
const SHOW_MS = 4000;

const P = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };

export class PlayerChecks {
  readonly state: PlayerRuleState = { speedLimit: 0, speeding: false, infringement: '', infringements: 0 };
  /** detailed diagnostics */
  readonly debug = { edge: 0, s: 0, dir: 0 as 0 | 1 | -1, target: 0, targetEdge: 0, dist: Infinity, control: 'none' as Control, color: 'off' as SignalColor };

  private time = 0;
  private near: GraphEdge[] = [];
  private actorsNear: Actor[] = [];
  // current position on the graph
  private edge: GraphEdge | null = null;
  private s = 0;
  private dir: 1 | -1 = 1;
  private findT = 0;
  // upcoming controlled line
  private tNode = 0;
  private tEdge = 0;
  private tDist = Infinity;
  private tControl: Control = 'none';
  private redSince = -1;
  private stopMin = Infinity;
  private stopValid = false;
  // speeding
  private overT = 0;
  private underT = 0;
  private speedingT = 0;
  private egregT = 0;
  private toastedEpisode = false;
  private grace = 0;
  private lastLimit = 0;
  // wrong way
  private wrongT = 0;
  private wrongEdge = -1;
  // zebra
  private zebraKey = -1;
  // toasts
  private infrUntil = 0;
  private lastToast = -1e9;
  private cool = new Map<string, number>();

  constructor(
    private rules: RulesView,
    private actors: ActorRegistry | null,
    private toast: ToastFn,
  ) {}

  reset(): void {
    this.edge = null;
    this.tNode = 0;
    this.tEdge = 0;
    this.tDist = Infinity;
    this.redSince = -1;
    this.stopValid = false;
    this.stopMin = Infinity;
    this.overT = 0;
    this.underT = 0;
    this.speedingT = 0;
    this.egregT = 0;
    this.toastedEpisode = false;
    this.state.speeding = false;
    this.wrongT = 0;
    this.wrongEdge = -1;
    this.zebraKey = -1;
    this.grace = 2;
    this.findT = 0;
  }

  update(tel: PlayerTel, dt: number): void {
    this.time += dt;
    const st = this.state;
    if (st.infringement && this.time * 1000 > this.infrUntil) st.infringement = '';
    const q = tel.quaternion;
    // forward = q · (0,0,-1)
    let fx = -2 * (q.x * q.z + q.w * q.y);
    let fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const fl = Math.hypot(fx, fz) || 1;
    fx /= fl;
    fz /= fl;
    const half = tel.spec.length / 2;
    const px = tel.position.x + fx * half;
    const pz = tel.position.z + fz * half;
    const v = Math.abs(tel.speed);

    this.locate(tel.position.x, tel.position.z, fx, fz, tel.speed < -0.3 ? -1 : 1, dt);
    const e = this.edge;
    if (!e) {
      st.speedLimit = 0;
      this.speeding(0, v, dt);
      this.tNode = 0;
      return;
    }
    // arclength of the car's front
    const sf = this.s + this.dir * half * (tel.speed < -0.3 ? -1 : 1);
    void px;
    void pz;

    // ── speed limit
    const L = this.rules.speedLimit(e, this.s, this.dir);
    st.speedLimit = L;
    this.speeding(L, v, dt);

    // ── wrong way on a one-way street
    if (e.oneway && this.dir === -1 && tel.speed > 2) {
      this.wrongT += dt;
      if (this.wrongT > 1.5 && this.wrongEdge !== e.id) {
        this.wrongEdge = e.id;
        this.infringe('Wrong way', e.roundabout ? 'Round the roundabout the other way — you are going against the traffic.' : 'This is a one-way street — you are driving against the traffic. Turn round when it is safe.', 'wrong');
      }
    } else {
      this.wrongT = 0;
      if (!e.oneway || this.dir === 1) this.wrongEdge = -1;
    }

    // ── upcoming controlled line
    this.lookahead(e, sf, this.dir);
    const prevNode = this.debug.target;
    const prevEdge = this.debug.targetEdge;
    const prevDist = this.debug.dist;
    const same = this.tNode !== 0 && this.tNode === prevNode && this.tEdge === prevEdge;
    const color = this.tNode ? this.rules.signalAt(this.tNode, this.tEdge) : 'off';
    if (color === 'red') {
      if (this.redSince < 0 || !same) this.redSince = this.time;
    } else this.redSince = -1;
    if (!same) {
      // a stop line was just behind us when the target changed (passed the node quickly)
      this.stopValid = false;
      this.stopMin = Infinity;
    }
    const d = this.tDist;
    if (this.tControl === 'stop') {
      if (d <= STOP_WINDOW && d > -3) {
        if (!this.stopValid && d > STOP_WINDOW - 4 && (!same || prevDist > STOP_WINDOW - 4)) {
          this.stopValid = true;
          this.stopMin = Infinity;
        }
        if (this.stopValid) this.stopMin = Math.min(this.stopMin, v);
      }
      if (same && this.stopValid && prevDist > -3 && d <= -3 && tel.speed > 0) {
        if (this.stopMin > STOP_SPEED)
          this.infringe('Stop sign', 'Stop sign: bring the car to a complete stop at the line before you pull out.', 'stop');
        this.stopValid = false;
      }
    }
    if (this.tControl === 'signal' && same && prevDist > 0 && d <= 0 && prevDist - d < 8 && tel.speed > 0.5) {
      if (color === 'red' && this.redSince >= 0 && this.time - this.redSince > 0.4)
        this.infringe('Red light', 'That light was red — wait behind the line until it turns green.', 'red');
    }
    this.debug.target = this.tNode;
    this.debug.targetEdge = this.tEdge;
    this.debug.dist = this.tNode ? d : Infinity;
    this.debug.control = this.tControl;
    this.debug.color = color;

    // ── zebra crossings: driving through while someone is on it
    const cr = this.rules.crossings(e);
    if (cr.length && v > 2.5 && this.actors) {
      for (let i = 0; i < cr.length; i++) {
        const c = cr[i];
        if (Math.abs(c - sf) > 2) continue;
        const k = e.id * 64 + i;
        if (k === this.zebraKey) continue;
        this.rules.graph.pointAt(e, c, 0, P);
        this.actorsNear.length = 0;
        this.actors.near(P.x, P.z, e.halfWidth + 2, this.actorsNear);
        let busy = false;
        for (let j = 0; j < this.actorsNear.length; j++) {
          const a = this.actorsNear[j];
          if (a.kind !== 'pedestrian') continue;
          const along = Math.abs((a.x - P.x) * P.tx + (a.z - P.z) * P.tz);
          if (along < 2.2) busy = true;
        }
        if (busy) {
          this.zebraKey = k;
          this.infringe('Pedestrian crossing', 'Someone was on the crossing — stop and let pedestrians cross first.', 'zebra');
        }
      }
    }
  }

  private speeding(L: number, v: number, dt: number): void {
    const st = this.state;
    if (L > 0 && this.lastLimit > 0 && L < this.lastLimit - 0.5) this.grace = 4;
    this.lastLimit = L;
    if (this.grace > 0) this.grace -= dt;
    if (L <= 0) {
      this.overT = 0;
      this.speedingT = 0;
      st.speeding = false;
      return;
    }
    const thr = L * 1.1 + 3 * KMH;
    if (v > thr && this.grace <= 0) this.overT += dt;
    else this.overT = Math.max(0, this.overT - 2 * dt);
    if (!st.speeding && this.overT > 3) {
      st.speeding = true;
      this.underT = 0;
      this.speedingT = 0;
      this.egregT = 0;
      this.toastedEpisode = false;
    }
    if (st.speeding) {
      this.speedingT += dt;
      this.egregT = v > L + 20 * KMH ? this.egregT + dt : 0;
      if (v < L + 2 * KMH) this.underT += dt;
      else this.underT = 0;
      if (this.underT > 1) {
        st.speeding = false;
        this.overT = 0;
      }
      if (!this.toastedEpisode && (this.speedingT > 12 || this.egregT > 2.5)) {
        this.toastedEpisode = true;
        const shown = this.limitText(L);
        this.infringe('Speeding', `Watch your speed — the limit here is ${shown}.`, 'speed', 45);
      }
    }
  }

  /** limit as printed for the toast (set by the owner: km/h or mph) */
  limitText: (ms: number) => string = (ms) => `${Math.round(ms * 3.6)} km/h`;

  private infringe(short: string, text: string, kind: string, cooldown = 8): void {
    const st = this.state;
    st.infringements++;
    st.infringement = short;
    this.infrUntil = this.time * 1000 + SHOW_MS;
    const last = this.cool.get(kind) ?? -1e9;
    if (this.time - last < cooldown || this.time - this.lastToast < 4) return;
    this.cool.set(kind, this.time);
    this.lastToast = this.time;
    this.toast(text, 4500, 'warn');
  }

  /** Find the edge under the player (every frame while close to the last one, a full search at most 10×/s). */
  private locate(x: number, z: number, fx: number, fz: number, sgn: number, dt: number): void {
    this.findT -= dt;
    const g = this.rules.graph;
    if (this.edge && !this.edge.alive) this.edge = null;
    // quick re-projection on the current edge
    if (this.edge && this.findT > 0) {
      if (this.project(this.edge, x, z, fx, fz, sgn) < this.edge.halfWidth + 1.5) return;
    }
    this.findT = 0.1;
    this.near.length = 0;
    g.edgesNear(x, z, 14, this.near);
    let best: GraphEdge | null = null;
    let bc = Infinity, bs = 0, bd: 1 | -1 = 1;
    for (let i = 0; i < this.near.length; i++) {
      const e = this.near[i];
      if (e.kind !== 'road') continue;
      const d = this.project(e, x, z, fx, fz, sgn);
      if (d > e.halfWidth + 3) continue;
      // prefer the edge we are aligned with (junction areas), and the current one
      const al = Math.abs(P.tx * fx + P.tz * fz);
      const c = d + (al < 0.6 ? 3 : 0) + (e === this.edge ? -0.5 : 0);
      if (c < bc) {
        bc = c;
        best = e;
        bs = this.s;
        bd = this.dir;
      }
    }
    this.edge = best;
    if (best) {
      this.project(best, x, z, fx, fz, sgn);
      void bs;
      void bd;
    }
    this.debug.edge = best ? best.id : 0;
  }

  /** project onto edge e: sets s/dir (as a side effect) and P = point, returns distance */
  private project(e: GraphEdge, x: number, z: number, fx: number, fz: number, sgn: number): number {
    let best = Infinity, bs = 0, btx = 1, btz = 0;
    for (let k = 0; k + 1 < e.n; k++) {
      const ax = e.x[k], az = e.z[k];
      const dx = e.x[k + 1] - ax, dz = e.z[k + 1] - az;
      const l2 = dx * dx + dz * dz;
      if (l2 <= 0) continue;
      let t = ((x - ax) * dx + (z - az) * dz) / l2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = ax + dx * t - x, qz = az + dz * t - z;
      const d = qx * qx + qz * qz;
      if (d < best) {
        best = d;
        bs = e.s[k] + (e.s[k + 1] - e.s[k]) * t;
        const l = Math.sqrt(l2);
        btx = dx / l;
        btz = dz / l;
      }
    }
    this.s = bs;
    P.tx = btx;
    P.tz = btz;
    const dot = (btx * fx + btz * fz) * sgn;
    this.dir = dot >= 0 ? 1 : -1;
    this.debug.s = bs;
    this.debug.dir = this.dir;
    return Math.sqrt(best);
  }

  /** next posted line ahead (through plain joints, ≤ 120 m): sets tNode/tEdge/tDist/tControl */
  private lookahead(e0: GraphEdge, s: number, dir0: 1 | -1): void {
    const g = this.rules.graph;
    let e = e0;
    let dir = dir0;
    let d = dir === 1 ? e.length - s : s;
    this.tNode = 0;
    this.tControl = 'none';
    this.tDist = Infinity;
    for (let hop = 0; hop < 6 && d < 120; hop++) {
      const n = dir === 1 ? e.b : e.a;
      const c = this.rules.controlAt(n, e.id);
      if (c === 'signal' || c === 'stop' || c === 'giveway') {
        this.tNode = n;
        this.tEdge = e.id;
        this.tControl = c;
        this.tDist = d - this.rules.stopDistance(n, e.id);
        return;
      }
      const node = g.nodes.get(n);
      if (!node) return;
      // continue only through a plain joint (exactly one other road edge)
      let next: GraphEdge | null = null;
      let count = 0;
      for (let i = 0; i < node.edges.length; i++) {
        const f = g.edges.get(node.edges[i]);
        if (!f || f.kind !== 'road' || f === e) continue;
        count++;
        next = f;
      }
      if (count !== 1 || !next) return;
      dir = next.a === n ? 1 : -1;
      e = next;
      d += e.length;
    }
  }
}
