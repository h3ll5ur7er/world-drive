/**
 * Flying, as the game sees it: where the player's aircraft stands, boarding and
 * leaving it, the flight plan, approach guidance, the fast-forwarded cruise to
 * another airport, landing scores. The aircraft itself (physics, visuals,
 * controls, camera) lives in src/flight; airport surfaces in src/world/airport.
 */
import * as THREE from 'three';
import type { GeoFrame } from '../core/geo';
import { makeGroundHit, type GroundHit, type GroundSampler } from '../core/types';
import {
  AIRCRAFT,
  Aircraft,
  aircraftById,
  airportsNear,
  bearingDeg,
  distanceKm,
  findAirport,
  type Airport,
  type AutopilotTarget,
  type FlightGuide,
  type FlightHudState,
  type FlightUi,
} from '../flight';
import { FlightLesson, LINEUP_OFFSET, fillLessonInput, lessonPose, newLessonInput, type LessonInput, type LessonPlacement, type LessonRunway } from '../flightschool';
import type { Airfield, ExamHudState, ExamResult, FlightEvent } from '../taxi/types';
import { airportLayout, refineStand, type AirportLayout, type RunwayEnd } from '../world/airport';
import type { World } from '../world/world';
import { angleDiff, approachGuide, destinationGuide, emptyGuide, landingScore } from './flightGuide';

const RAD = Math.PI / 180;
const GLIDE = Math.tan(3 * RAD);
/** a cruise arrival starts this far before the runway threshold */
const FINAL_LENGTH = 6000;
/** the player's aircraft is kept at an airport within this distance (km) */
const AIRFIELD_RANGE_KM = 12;
/** board from within this distance of the door (m) */
export const BOARD_RADIUS = 4.5;
/** fast-forward is offered beyond this distance to the destination (km) */
const CRUISE_MIN_KM = 25;
const CRUISE_MIN_AGL = 250;
/** autopilot approach: aim point beyond the threshold (m), flare height (m above ground) and sink rate in the flare (m/s) */
const AIM_PAST_THRESHOLD = 200;
const FLARE_HEIGHT = 9;
const FLARE_SINK = 1.2;
/** sink rate the aircraft's altitude hold commands per metre of altitude error (measured: all three types) */
const AP_SINK_GAIN = 0.12;


/** How the aircraft arrives in a freshly built world. */
export interface FlightArrival {
  planeId: string;
  /** destination airport code ('' = none) */
  destIata: string;
  /** true: fast-forwarded, put the aircraft on final for the destination; false: same flight, new world frame */
  cruise: boolean;
  /** state to restore when not a cruise arrival */
  lat: number;
  lon: number;
  altitude: number;
  heading: number;
  airspeed: number;
  gearDown: boolean;
  flaps: number;
  autopilot: AutopilotTarget | null;
  /** course flown towards the destination (compass radians): decides the runway end */
  course: number;
  rentalPaid: boolean;
  /** the flight has been in the air (so a landing counts) */
  airborne: boolean;
}

export interface CruiseInfo {
  fromName: string;
  toName: string;
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  km: number;
  /** speed for the time shown, m/s */
  speed: number;
}

export interface FlightOpsContext {
  frame: GeoFrame;
  scene: THREE.Scene;
  world: World;
  camera: THREE.PerspectiveCamera;
  /** element for the pilot's touch controls */
  overlay: HTMLElement;
  ui: Partial<FlightUi>;
  /** may the player fly, and which aircraft type (owned, or the rented starter) */
  canFly(): { ok: boolean; reason: string; planeId: string; rental: boolean; feeText: string };
  /** charge the rental (nothing for an owned aircraft) */
  payForFlight(): { ok: boolean; message: string };
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;
  /** leave this world by air: the game rebuilds it elsewhere and hands `a` to the new FlightOps.arrive() */
  travel(a: FlightArrival, cruise: CruiseInfo | null): void;
  /** the pilot tapped the touch EXIT button */
  requestLeave(): void;
  /** boarded / landed / crashed, for the career */
  onEvent(e: FlightEvent): void;
  isNight(): boolean;
  volume(): number;
  /** flight school: the lesson card (null hides it) */
  showLesson?(state: ExamHudState | null): void;
  /** flight school: the lesson is over (null = broken off) */
  lessonDone?(result: ExamResult | null): void;
  /** the player uses touch controls (the lesson then names the on-screen buttons) */
  touch?(): boolean;
  /** units of the instruments (the lesson quotes speeds and heights in them) */
  units?(): 'kmh' | 'mph';
}

interface Field {
  airport: Airport;
  layout: AirportLayout;
  refined: boolean;
}

const _hit: GroundHit = makeGroundHit();
const _v = new THREE.Vector3();

export class FlightOps {
  aircraft: Aircraft | null = null;
  /** the player is in the pilot's seat */
  flying = false;
  /** destination of the flight plan */
  dest: Airport | null = null;
  readonly guide: FlightGuide = emptyGuide();
  readonly hud: FlightHudState;

  private readonly ctx: FlightOpsContext;
  private readonly ground: GroundSampler;
  /** airport the aircraft is kept at (the one near the player) */
  private field: Field | null = null;
  /** code of the airport the aircraft stands on ('' = somewhere else / in the air) */
  private aircraftAt = '';
  private fieldTimer = 0;
  private announced = '';
  private destLayout: AirportLayout | null = null;
  private rw: RunwayEnd | null = null;
  private rwTimer = 0;
  private near = true;
  private rentalPaid = false;
  /** the approach is flown by the autopilot until short final (after a fast-forward) */
  private approachAssist = false;
  // landing bookkeeping
  private airTime = 0;
  private airborne = false;
  private completed = false;
  private touch: { x: number; z: number; heading: number; rate: number } | null = null;
  private score = -1;
  private crashedTold = false;
  private landedAt = '';
  private arrivalNote = '';
  /** flight school lesson in progress */
  school: FlightLesson | null = null;
  private schoolRw: RunwayEnd | null = null;
  private lessonRw: LessonRunway | null = null;
  /** the aircraft is the flight school's trainer (goes back to the school when the pilot gets out) */
  private trainer = false;
  private lessonIn: LessonInput | null = null;
  private schoolStarting = false;
  /** the autopilot was on in the last frame (switching it on during an approach starts an automatic landing) */
  private apWasOn = false;
  private readonly beacon: THREE.Mesh;
  private disposed = false;

  constructor(ctx: FlightOpsContext) {
    this.ctx = ctx;
    const world = ctx.world;
    this.ground = {
      sample: (x, z, out, yHint) => world.sampleForFlight(x, z, out, yHint),
      heightAt: (x, z) => (world.sampleForFlight(x, z, _hit) ? _hit.height : 0),
    };
    this.hud = {
      tel: null as unknown as FlightHudState['tel'],
      guide: this.guide,
      stallSpeed: 30,
      rotateSpeed: 35,
      maxSpeed: 90,
      phase: 'parked',
      landingScore: -1,
    };
    // a light column over the parked aircraft, so it can be found from the road
    const geo = new THREE.CylinderGeometry(1.2, 1.2, 260, 10, 1, true);
    geo.translate(0, 138, 0);
    this.beacon = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({ color: 0x5fd0ff, transparent: true, opacity: 0.32, depthWrite: false, side: THREE.DoubleSide, fog: false }),
    );
    this.beacon.name = 'aircraft-beacon';
    this.beacon.visible = false;
    this.beacon.renderOrder = 5;
    ctx.scene.add(this.beacon);
  }

  // ───────────── the aircraft on the ground ─────────────

  private planeSpec() {
    return aircraftById(this.ctx.canFly().planeId) ?? AIRCRAFT[0];
  }

  private spawn(specId?: string): Aircraft {
    this.aircraft?.dispose();
    if (this.aircraft) this.ctx.scene.remove(this.aircraft.group);
    const spec = (specId ? aircraftById(specId) : null) ?? this.planeSpec();
    const a = new Aircraft({ scene: this.ctx.scene, ground: this.ground, camera: this.ctx.camera, overlay: this.ctx.overlay }, spec);
    a.setVolume(this.ctx.volume());
    a.onExit = () => this.ctx.requestLeave();
    this.aircraft = a;
    this.hud.tel = a.telemetry;
    this.hud.stallSpeed = a.stallSpeed;
    this.hud.rotateSpeed = a.rotateSpeed;
    this.hud.maxSpeed = a.maxSpeed;
    return a;
  }

  /** The player bought / selected another aircraft: swap the parked one. */
  refreshAircraft(): void {
    const a = this.aircraft;
    if (!a || this.flying) return;
    const spec = this.planeSpec();
    if (spec.id === a.spec.id) return;
    const p = a.telemetry.position.clone();
    const h = a.telemetry.heading;
    const y = p.y - a.model.gearHeight;
    this.spawn().placeOnGround(p.x, p.z, h, y);
    this.rentalPaid = false;
  }

  /** The airport the aircraft waits at, once it actually stands there (for the career). */
  airfield(): Airfield | null {
    const f = this.field;
    const a = this.aircraft;
    if (!f || !a || this.flying || this.aircraftAt !== f.airport.iata) return null;
    const p = a.telemetry.position;
    return { iata: f.airport.iata, name: f.airport.name, lat: f.airport.lat, lon: f.airport.lon, x: p.x, z: p.z };
  }

  private pins(): void {
    const pts: { x: number; z: number }[] = [];
    if (this.field) pts.push(this.field.layout.stand);
    const sr = this.schoolRw;
    if (sr) {
      const n = Math.max(2, Math.ceil(sr.length / 700));
      for (let k = 0; k <= n; k++) pts.push({ x: sr.x + ((sr.endX - sr.x) * k) / n, z: sr.z + ((sr.endZ - sr.z) * k) / n });
    }
    const d = this.destLayout;
    if (d) {
      pts.push(d.stand);
      for (let i = 0; i < d.runwayEnds.length; i += 2) {
        const e = d.runwayEnds[i];
        const n = Math.max(2, Math.ceil(e.length / 700));
        for (let k = 0; k <= n; k++) pts.push({ x: e.x + ((e.endX - e.x) * k) / n, z: e.z + ((e.endZ - e.z) * k) / n });
      }
    }
    this.ctx.world.setPinned(pts);
  }

  /** Look for an airport near the player and keep the aircraft on its stand. */
  private updateField(pos: THREE.Vector3, dt: number): void {
    const { frame, world } = this.ctx;
    this.fieldTimer -= dt;
    if (this.fieldTimer <= 0) {
      this.fieldTimer = 3;
      const ll = frame.toLatLon(pos.x, pos.z);
      const near = airportsNear(ll.lat, ll.lon, AIRFIELD_RANGE_KM);
      let found: Field | null = null;
      for (const n of near) {
        if (this.field && this.field.airport.iata === n.airport.iata) {
          found = this.field;
          break;
        }
        const layout = airportLayout(n.airport, frame);
        if (layout) {
          found = { airport: n.airport, layout, refined: false };
          break;
        }
      }
      if (found !== this.field) {
        this.field = found;
        this.pins();
      }
    }
    const f = this.field;
    if (!f) return;
    const st = f.layout.stand;
    if (!f.refined && world.isLoaded(st.x, st.z)) {
      // move the stand onto a real apron if the map has one
      const vc = world.vectorChunkAt(st.x, st.z);
      if (vc) f.layout = refineStand(f.layout, vc, frame);
      f.refined = true;
      this.pins();
    }
    if (!f.refined || !world.isLoaded(f.layout.stand.x, f.layout.stand.z)) return;
    const a = this.aircraft;
    if (a && this.aircraftAt === f.airport.iata) return;
    // the aircraft is brought here unless the player left it close by
    if (a && a.telemetry.position.distanceTo(pos) < 2500 && this.aircraftAt === '') return;
    this.park(f);
    if (this.announced !== f.airport.iata) {
      this.announced = f.airport.iata;
      const c = this.ctx.canFly();
      this.ctx.toast(
        `✈ Your ${c.rental ? 'rental ' : ''}aircraft waits at ${airportName(f.airport)} — look for the blue light column, walk up to it and press F`,
        8000,
      );
    }
  }

  private park(f: Field): void {
    const st = f.layout.stand;
    const a = this.aircraft && this.aircraft.spec.id === this.planeSpec().id && !this.aircraft.telemetry.crashed ? this.aircraft : this.spawn();
    const y = this.ctx.world.sample(st.x, st.z, _hit) ? _hit.height : undefined;
    a.placeOnGround(st.x, st.z, st.heading, y);
    a.setEngines(false);
    this.aircraftAt = f.airport.iata;
    this.resetFlightState();
  }

  private resetFlightState(): void {
    this.airTime = 0;
    this.airborne = false;
    this.touch = null;
    this.score = -1;
    this.crashedTold = false;
    this.approachAssist = false;
  }

  // ───────────── boarding / leaving ─────────────

  /** Distance from `pos` to the aircraft door (Infinity without an aircraft). */
  doorDistance(pos: THREE.Vector3): number {
    const a = this.aircraft;
    if (!a || this.flying) return Infinity;
    return a.doorPosition(_v).distanceTo(pos);
  }

  /** Text for the boarding prompt. */
  boardLabel(): string {
    const a = this.aircraft;
    if (!a) return '';
    const c = this.ctx.canFly();
    return `F — board the ${a.spec.name}${c.rental && !this.rentalPaid && c.feeText ? ` (rental ${c.feeText})` : ''}`;
  }

  /** Take the pilot's seat. False (with a message) if the player may not fly. */
  board(): boolean {
    let a = this.aircraft;
    if (!a || this.flying) return false;
    const c = this.ctx.canFly();
    if (!c.ok) {
      this.ctx.toast(c.reason || 'You cannot fly yet.', 5000, 'warn');
      return false;
    }
    if (!this.rentalPaid) {
      const r = this.ctx.payForFlight();
      if (!r.ok) {
        this.ctx.toast(r.message || 'You cannot pay for this flight.', 5000, 'warn');
        return false;
      }
      if (r.message) this.ctx.toast(r.message, 4000);
      this.rentalPaid = true;
    }
    if (a.telemetry.crashed) {
      // a wreck: a replacement is rolled out on the same spot
      const p = a.telemetry.position.clone();
      const h = a.telemetry.heading;
      a = this.spawn(a.spec.id);
      a.placeOnGround(p.x, p.z, h);
      this.resetFlightState();
    }
    a.setPiloted(true);
    a.setVolume(this.ctx.volume());
    this.flying = true;
    this.beacon.visible = false;
    this.completed = false;
    this.score = -1;
    this.landedAt = '';
    this.ctx.onEvent({ type: 'boarded' });
    return true;
  }

  /** Get out (only when stopped on the ground). Fills `out` with where the pilot stands and returns the aircraft heading, or NaN. */
  leave(out: THREE.Vector3, force = false): number {
    let a = this.aircraft;
    if (!a || !this.flying) return NaN;
    let t = a.telemetry;
    if (!force && !t.crashed && (!t.onGround || t.groundSpeed > 1.5)) {
      this.ctx.toast(t.onGround ? 'Stop the aircraft before getting out (B brakes)' : 'Land first', 2500, 'warn');
      return NaN;
    }
    a.setThrottle(0);
    a.setParkingBrake(true);
    a.setEngines(false);
    a.setAutopilot(null);
    a.setPiloted(false);
    this.flying = false;
    this.approachAssist = false;
    this.ctx.ui.setFlight?.(null);
    this.ctx.world.setNearStreaming(true);
    this.near = true;
    if (this.trainer) {
      // the trainer stays with the school: the pilot is back at the stand, beside their own aircraft
      const broken = !!this.school;
      this.endSchool();
      this.trainer = false;
      const f = this.field;
      if (f) {
        this.park(f);
        a = this.aircraft!;
        t = a.telemetry;
      }
      if (broken) this.ctx.lessonDone?.(null);
    } else if (this.completed) this.rentalPaid = false;
    a.doorPosition(out);
    return t.heading;
  }

  /** Backspace while flying: a fresh aircraft on the nearest stand, or back in the air if no airport is near. */
  reset(): void {
    const a = this.aircraft;
    if (!a || !this.flying) return;
    if (this.school) {
      // flight school: the current part again, in a fresh trainer
      this.spawn(a.spec.id).setPiloted(true);
      this.resetFlightState();
      this.school.retry();
      return;
    }
    const { frame, world } = this.ctx;
    const p = a.telemetry.position;
    const ll = frame.toLatLon(p.x, p.z);
    const near = airportsNear(ll.lat, ll.lon, 8)[0];
    const layout = near ? (this.field && this.field.airport === near.airport ? this.field.layout : airportLayout(near.airport, frame)) : null;
    const id = a.spec.id;
    const fresh = this.spawn(id);
    this.resetFlightState();
    if (layout && near) {
      const st = layout.stand;
      const y = world.sampleForFlight(st.x, st.z, _hit) ? _hit.height : near.airport.elevation;
      fresh.placeOnGround(st.x, st.z, st.heading, y);
      this.aircraftAt = near.airport.iata;
    } else {
      const g = world.sampleForFlight(p.x, p.z, _hit) ? _hit.height : 0;
      fresh.placeInAir(p.x, g + 600, p.z, a.telemetry.heading, fresh.cruiseSpeed * 0.7);
      fresh.holdCurrent();
      this.aircraftAt = '';
      this.airborne = true;
    }
    fresh.setPiloted(true);
  }

  // ───────────── flight plan / cruise ─────────────

  setDestination(dest: Airport | null): void {
    this.dest = dest;
    this.destLayout = null;
    this.rw = null;
    this.approachAssist = false;
    this.pins();
  }

  /** G while flying: choose where to fly. */
  openPlanner(): void {
    const a = this.aircraft;
    if (!a || !this.flying || !this.ctx.ui.showFlightPlanner) return;
    if (this.school) {
      this.ctx.toast('Finish the lesson first (pause menu → Flight school ends it)', 3500, 'warn');
      return;
    }
    const p = a.telemetry.position;
    const ll = this.ctx.frame.toLatLon(p.x, p.z);
    const here = airportsNear(ll.lat, ll.lon, 6)[0];
    this.ctx.ui.showFlightPlanner({ lat: ll.lat, lon: ll.lon, iata: here ? here.airport.iata : '' }, (iata) => {
      if (!iata) return;
      const d = findAirport(iata);
      if (!d) return;
      this.setDestination(d);
      this.ctx.toast(`Flight plan: ${airportName(d)} (${d.iata})`, 4000);
    });
  }

  private canCruise(): string {
    const a = this.aircraft;
    if (!a || !this.flying) return 'x';
    if (this.school) return 'Not during the lesson.';
    if (!this.dest) return 'Choose a destination first (G)';
    const t = a.telemetry;
    if (t.crashed) return 'x';
    if (t.onGround || t.agl < CRUISE_MIN_AGL) return `Take off and climb ${CRUISE_MIN_AGL} m above the ground first`;
    if (this.guide.distanceKm < CRUISE_MIN_KM) return 'Almost there — fly the approach';
    return '';
  }

  /** J while flying: fast-forward to the destination. */
  cruise(): void {
    const why = this.canCruise();
    if (why) {
      if (why !== 'x') this.ctx.toast(why, 3000, 'warn');
      return;
    }
    const a = this.aircraft!;
    const d = this.dest!;
    const t = a.telemetry;
    const ll = this.ctx.frame.toLatLon(t.position.x, t.position.z);
    const here = airportsNear(ll.lat, ll.lon, 40)[0];
    const arr = this.snapshot(true);
    arr.course = bearingDeg(ll.lat, ll.lon, d.lat, d.lon) * RAD;
    this.ctx.travel(arr, {
      fromName: here ? airportName(here.airport) : 'Departure',
      toName: airportName(d),
      fromLat: ll.lat,
      fromLon: ll.lon,
      toLat: d.lat,
      toLon: d.lon,
      km: distanceKm(ll.lat, ll.lon, d.lat, d.lon),
      speed: a.cruiseSpeed,
    });
  }

  /** The flight as it is now, to continue it in a rebuilt world. */
  snapshot(cruise: boolean): FlightArrival {
    const a = this.aircraft!;
    const t = a.telemetry;
    const ll = this.ctx.frame.toLatLon(t.position.x, t.position.z);
    return {
      planeId: a.spec.id,
      destIata: this.dest ? this.dest.iata : '',
      cruise,
      lat: ll.lat,
      lon: ll.lon,
      altitude: t.altitude,
      heading: t.heading,
      airspeed: Math.max(t.airspeed, a.stallSpeed * 1.3),
      gearDown: t.gearDown,
      flaps: a.model.flapNotch,
      autopilot: a.autopilot ? { ...a.autopilot } : null,
      course: t.heading,
      rentalPaid: this.rentalPaid,
      airborne: this.airborne || !t.onGround,
    };
  }

  /** Continue a flight in this (new) world. Resolves when the aircraft is in place. */
  async arrive(arr: FlightArrival): Promise<void> {
    const { frame, world } = this.ctx;
    const a = this.spawn(arr.planeId);
    this.rentalPaid = arr.rentalPaid;
    this.flying = true;
    this.aircraftAt = '';
    this.resetFlightState();
    this.airborne = arr.airborne;
    this.dest = arr.destIata ? findAirport(arr.destIata) : null;
    this.destLayout = this.dest ? airportLayout(this.dest, frame) : null;
    this.rw = null;
    // nothing is built under the aircraft until it is low (update() switches this back on)
    this.near = false;
    world.setNearStreaming(false);
    let x: number;
    let y: number;
    let z: number;
    if (arr.cruise && this.dest && this.destLayout) {
      const rw = this.chooseRunway(this.destLayout, arr.course);
      this.rw = rw;
      x = rw.x - Math.sin(rw.heading) * FINAL_LENGTH;
      z = rw.z + Math.cos(rw.heading) * FINAL_LENGTH;
      this.pins();
      world.beginAt(x, z);
      await Promise.all([world.loadCoarse(x, z), world.loadCoarse(rw.x, rw.z)]);
      if (this.disposed) return;
      const th = world.coarseHeight(rw.x, rw.z);
      const thY = th === th ? th : this.dest.elevation;
      y = thY + (FINAL_LENGTH + AIM_PAST_THRESHOLD) * GLIDE;
      const g = world.coarseHeight(x, z);
      if (g === g && g + 300 > y) y = g + 300;
      const speed = a.stallSpeed * 1.45;
      a.placeInAir(x, y, z, rw.heading, speed);
      a.setAutopilot({ heading: rw.heading, altitude: y, speed });
      this.approachAssist = true;
      this.arrivalNote = `On final for runway ${rw.ident} at ${airportName(this.dest)} — the autopilot flies the approach and lands; take the stick any time to land yourself`;
    } else {
      const p = frame.toLocal(arr.lat, arr.lon);
      x = p.x;
      z = p.z;
      y = arr.altitude;
      world.beginAt(x, z);
      await world.loadCoarse(x, z);
      if (this.disposed) return;
      const g = world.coarseHeight(x, z);
      if (g === g && g + 60 > y) y = g + 60;
      a.placeInAir(x, y, z, arr.heading, arr.airspeed, { gearDown: arr.gearDown, flaps: arr.flaps });
      if (arr.autopilot) a.setAutopilot(arr.autopilot);
      if (this.dest) this.pins();
    }
    this.near = false;
    world.setNearStreaming(false);
    a.setPiloted(true);
  }

  /** True once the runway of a cruise arrival is built (or was never asked for). */
  runwayLoaded(): boolean {
    const rw = this.rw;
    return !rw || this.ctx.world.isLoaded(rw.x + Math.sin(rw.heading) * 150, rw.z - Math.cos(rw.heading) * 150);
  }

  private chooseRunway(layout: AirportLayout, course: number): RunwayEnd {
    const a = layout.runwayEnds[0];
    const b = layout.runwayEnds[1];
    return angleDiff(a.heading, course) <= angleDiff(b.heading, course) ? a : b;
  }

  // ───────────── per frame ─────────────

  setPaused(p: boolean): void {
    this.aircraft?.setPaused(p);
  }
  setVolume(v: number): void {
    this.aircraft?.setVolume(v);
  }

  /** `pos` = where the player is (the aircraft while flying). */
  update(dt: number, pos: THREE.Vector3, paused: boolean): void {
    if (this.disposed) return;
    if (!this.flying) this.updateField(pos, dt);
    const a = this.aircraft;
    if (!a) return;
    if (!paused) {
      a.update(dt);
      if (this.arrivalNote) {
        // said once the en-route screen is gone
        this.ctx.toast(this.arrivalNote, 9000);
        this.arrivalNote = '';
      }
    }
    if (!this.flying) {
      const p = a.telemetry.position;
      const far = p.distanceTo(pos) > 40;
      this.beacon.visible = far && !a.telemetry.crashed;
      if (far) this.beacon.position.set(p.x, p.y, p.z);
      return;
    }
    const { world, frame } = this.ctx;
    const t = a.telemetry;
    const p = t.position;
    world.ensureCoarse(p.x, p.z);
    // detailed chunks only when low or slow
    if (this.near && t.agl > 750 && t.groundSpeed > 45) this.near = false;
    else if (!this.near && (t.agl < 520 || t.groundSpeed < 40)) this.near = true;
    world.setNearStreaming(this.near);

    // ── destination and approach ──
    const g = this.guide;
    const ll = frame.toLatLon(p.x, p.z);
    destinationGuide(g, ll.lat, ll.lon, this.dest);
    g.runway = '';
    g.thresholdDistance = 0;
    g.lateralDeviation = 0;
    g.glideDeviation = 0;
    const d = this.dest;
    if (d) {
      if (!this.destLayout && g.distanceKm < 40) {
        this.destLayout = airportLayout(d, frame);
        this.pins();
      }
      const lay = this.destLayout;
      if (lay && g.distanceKm < 35) {
        this.rwTimer -= dt;
        if (!this.rw || (this.rwTimer <= 0 && !this.approachAssist && !this.school && !t.onGround && g.distanceKm > 5)) {
          this.rwTimer = 2;
          const want = this.chooseRunway(lay, g.bearingDeg * RAD);
          // switch ends only when the other one is clearly better
          if (!this.rw || (want !== this.rw && angleDiff(this.rw.heading, g.bearingDeg * RAD) - angleDiff(want.heading, g.bearingDeg * RAD) > 25 * RAD))
            this.rw = want;
        }
        const rw = this.rw!;
        const thY = world.sampleForFlight(rw.x, rw.z, _hit) ? _hit.height : d.elevation;
        approachGuide(g, rw, p.x, p.y, p.z, thY);
        if (g.distanceKm < 25) {
          // steer for a point on the extended centreline, then for the threshold
          const lead = Math.min(4000, Math.max(0, g.thresholdDistance - 1500));
          const ax = rw.x - Math.sin(rw.heading) * lead;
          const az = rw.z + Math.cos(rw.heading) * lead;
          g.bearingDeg = ((Math.atan2(ax - p.x, -(az - p.z)) / RAD) + 360) % 360;
        }
        // switching the autopilot on while lined up on final hands it the landing
        const apOn = !!a.autopilot;
        if (apOn && !this.apWasOn && !this.approachAssist && !t.onGround && this.canAutoland()) {
          this.approachAssist = true;
          // the autopilot also configures the aircraft for landing
          a.setGear(true);
          if (a.model.flapNotch < 2) a.setFlaps(2);
          a.autopilot!.speed = a.stallSpeed * 1.45;
          this.ctx.toast(`Autopilot landing, runway ${g.runway} — move the stick to take over`, 5000);
        }
        if (this.approachAssist) this.flyApproach(a, rw, thY);
      }
    }
    this.apWasOn = !!a.autopilot;

    // ── take-off / landing bookkeeping ──
    if (t.crashed) {
      if (!this.crashedTold) {
        this.crashedTold = true;
        this.approachAssist = false;
        if (this.school) this.ctx.toast('Crashed — press Backspace to fly this part of the lesson again', 8000, 'warn');
        else {
          this.ctx.toast('Crashed. Press Backspace for a new aircraft, or F to get out.', 8000, 'warn');
          this.ctx.onEvent({ type: 'crashed' });
        }
      }
    } else if (!t.onGround) {
      this.airTime += dt;
      if (this.airTime > 3) {
        if (!this.airborne) this.aircraftAt = '';
        this.airborne = true;
        this.touch = null;
        this.score = -1;
      }
    } else {
      if (this.airborne) {
        if (!this.touch) this.touch = { x: p.x, z: p.z, heading: t.heading, rate: t.touchdownRate };
        else if (t.touchdownRate > this.touch.rate) this.touch.rate = t.touchdownRate;
        if (t.groundSpeed < 2) this.finishLanding(a, ll.lat, ll.lon);
      }
      this.airTime = 0;
    }

    this.hud.landingScore = this.score;
    this.hud.phase = this.phase(a);
    g.message = this.school ? '' : this.message(a);
    if (this.school) {
      // the lesson card says what to do; "to BRN 0.9 km" would only be noise in the circuit
      g.iata = '';
      g.name = '';
    }
    this.ctx.ui.setFlight?.(this.hud);
    if (this.school) this.updateSchool(this.school, dt, paused);
  }

  /** Lined up on final, far enough out for the autopilot to settle on the glide path. */
  private canAutoland(): boolean {
    const g = this.guide;
    return !!g.runway && g.thresholdDistance > 1200 && g.thresholdDistance < 15000 && Math.abs(g.lateralDeviation) < 1500 && g.glideDeviation > -150 && g.glideDeviation < 500;
  }

  // ───────────── flight school ─────────────

  /** Why a lesson cannot start here and now ('' if it can). */
  schoolBlocked(): string {
    if (this.school || this.schoolStarting) return 'The lesson is already running.';
    if (!this.field) return 'There is no airport within 12 km.';
    const a = this.aircraft;
    if (this.flying && a && !a.telemetry.onGround) return 'Land first.';
    return '';
  }

  /** An airport is in range (the flight school can run here). */
  get hasField(): boolean {
    return !!this.field;
  }

  /**
   * Start the flying lesson at the airport in range: the school's trainer is lined up on the runway with the player
   * in the pilot's seat, free of charge. Resolves to '' once the lesson runs, otherwise to the reason it cannot.
   */
  async startSchool(): Promise<string> {
    const why = this.schoolBlocked();
    if (why) return why;
    const f = this.field!;
    const { world } = this.ctx;
    this.schoolStarting = true;
    try {
      const rw = await this.schoolRunway(f.layout);
      // the runway has to exist before an aircraft can stand on it
      this.schoolRw = rw;
      this.pins();
      const sx = rw.x + Math.sin(rw.heading) * LINEUP_OFFSET;
      const sz = rw.z - Math.cos(rw.heading) * LINEUP_OFFSET;
      for (let i = 0; i < 300 && !this.disposed && !world.isLoaded(sx, sz); i++) await new Promise((r) => setTimeout(r, 100));
      if (this.disposed) return 'The world changed.';
      if (!world.isLoaded(sx, sz)) {
        this.schoolRw = null;
        this.pins();
        return 'The runway could not be loaded — try again in a moment.';
      }
      if (this.flying && this.aircraft && !this.aircraft.telemetry.onGround) {
        this.schoolRw = null;
        this.pins();
        return 'Land first.';
      }
      const thY = world.sample(rw.x, rw.z, _hit) ? _hit.height : f.airport.elevation;
      const a = this.spawn(AIRCRAFT[0].id);
      this.trainer = true;
      this.lessonRw = { x: rw.x, z: rw.z, heading: rw.heading, length: rw.length, width: rw.width, elevation: thY, name: rw.ident };
      this.school = new FlightLesson({ runway: this.lessonRw, touch: this.ctx.touch?.() ?? false, units: this.ctx.units?.() ?? 'kmh' });
      this.school.hud.title = 'Flight school';
      this.dest = f.airport;
      this.destLayout = f.layout;
      this.rw = rw;
      this.aircraftAt = '';
      this.resetFlightState();
      // taking the seat starts the engines: the lesson wants them off, so the aircraft is placed afterwards
      a.setPiloted(true);
      a.setVolume(this.ctx.volume());
      this.placeForLesson(a, 'runway');
      this.school.placed();
      this.flying = true;
      this.beacon.visible = false;
      this.completed = false;
      this.score = -1;
      this.landedAt = '';
      return '';
    } finally {
      this.schoolStarting = false;
    }
  }

  /** The end of the longest runway whose final approach has the most room above the terrain. */
  private async schoolRunway(layout: AirportLayout): Promise<RunwayEnd> {
    const { world } = this.ctx;
    const ends = layout.runwayEnds.slice(0, 2);
    if (ends.length < 2) return ends[0];
    let best = ends[0];
    let bestRoom = -Infinity;
    for (const e of ends) {
      const sin = Math.sin(e.heading);
      const cos = Math.cos(e.heading);
      const pts: { x: number; z: number; d: number }[] = [];
      for (let d = 1000; d <= FINAL_LENGTH; d += 1000) pts.push({ x: e.x - sin * d, z: e.z + cos * d, d });
      try {
        await Promise.all([world.loadCoarse(e.x, e.z), ...pts.map((q) => world.loadCoarse(q.x, q.z))]);
      } catch {
        // no terrain data: judge by what is there
      }
      const th = world.coarseHeight(e.x, e.z);
      let room = Infinity;
      for (const q of pts) {
        const g = world.coarseHeight(q.x, q.z);
        if (g === g && th === th) room = Math.min(room, th + (q.d + AIM_PAST_THRESHOLD) * GLIDE - g);
      }
      if (room > bestRoom) {
        bestRoom = room;
        best = e;
      }
    }
    return best;
  }

  /** Put the trainer where the lesson wants it. False while the ground there is not loaded. */
  private placeForLesson(a: Aircraft, where: LessonPlacement): boolean {
    const rw = this.lessonRw;
    if (!rw) return true;
    const { world } = this.ctx;
    const pose = lessonPose(where, rw, a.stallSpeed);
    if (pose.onGround) {
      if (!world.sample(pose.x, pose.z, _hit)) return false;
      this.resetFlightState();
      a.setAutopilot(null);
      a.placeOnGround(pose.x, pose.z, pose.heading, _hit.height);
      a.setEngines(false);
      a.setThrottle(0);
      a.setFlaps(0);
      a.setParkingBrake(true);
      return true;
    }
    this.resetFlightState();
    a.setAutopilot(null);
    let y = pose.y;
    const g = world.coarseHeight(pose.x, pose.z);
    if (g === g && g + 150 > y) y = g + 150;
    a.placeInAir(pose.x, y, pose.z, pose.heading, pose.airspeed, { gearDown: pose.gearDown, flaps: pose.flaps });
    this.airborne = true;
    this.airTime = 4;
    return true;
  }

  private updateSchool(sc: FlightLesson, dt: number, paused: boolean): void {
    const a = this.aircraft;
    if (!a) return;
    if (sc.placement) {
      if (this.placeForLesson(a, sc.placement)) sc.placed();
    } else if (!paused) sc.update(dt, fillLessonInput((this.lessonIn ??= newLessonInput(a.telemetry, this.guide)), a, this.guide, this.score));
    this.ctx.showLesson?.(sc.hud);
    if (sc.finished) {
      const r = sc.result;
      this.endSchool();
      this.ctx.lessonDone?.(r);
    }
  }

  private endSchool(): void {
    if (!this.school && !this.schoolRw) return;
    this.school = null;
    this.schoolRw = null;
    this.lessonRw = null;
    this.ctx.showLesson?.(null);
    this.setDestination(null);
  }

  /**
   * Approach flown by the autopilot after a fast-forward: glide path and centreline down to the flare,
   * touchdown, brakes. A firm stick input disengages the autopilot and hands the landing to the pilot.
   */
  private flyApproach(a: Aircraft, rw: RunwayEnd, thY: number): void {
    const ap = a.autopilot;
    const t = a.telemetry;
    if (!ap) {
      this.approachAssist = false;
      this.ctx.toast('Your landing — aim for the touchdown marks, throttle to idle (End) over the threshold, brake with B', 7000);
      return;
    }
    if (t.onGround) {
      this.approachAssist = false;
      a.setAutopilot(null);
      a.setThrottle(0);
      a.setParkingBrake(true);
      return;
    }
    const p = t.position;
    const sin = Math.sin(rw.heading);
    const cos = Math.cos(rw.heading);
    // metres before the threshold (negative once past it)
    const along = -((p.x - rw.x) * sin - (p.z - rw.z) * cos);
    const target = thY + Math.max(0, along + AIM_PAST_THRESHOLD) * GLIDE;
    let sink: number;
    if (t.agl > FLARE_HEIGHT || along > 600) sink = Math.max(0.3, Math.min(7, t.groundSpeed * GLIDE + 0.2 * (t.altitude - target)));
    else {
      sink = FLARE_SINK;
      ap.speed = a.stallSpeed * 1.2;
    }
    // the autopilot's altitude hold sinks at AP_SINK_GAIN m/s per metre of altitude error
    ap.altitude = t.altitude - sink / AP_SINK_GAIN;
    const corr = Math.max(-0.5, Math.min(0.5, Math.atan(this.guide.lateralDeviation / 900)));
    const h = rw.heading - corr;
    ap.heading = ((h % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  }

  private finishLanding(a: Aircraft, lat: number, lon: number): void {
    const t = a.telemetry;
    const touch = this.touch!;
    const near = airportsNear(lat, lon, 5)[0];
    let score: number;
    let where = '';
    if (near) {
      const layout = this.destLayout && this.destLayout.airport === near.airport ? this.destLayout : airportLayout(near.airport, this.ctx.frame);
      let best: { lateral: number; along: number; end: RunwayEnd } | null = null;
      for (const e of layout ? layout.runwayEnds : []) {
        if (angleDiff(e.heading, touch.heading) > Math.PI / 2) continue;
        const rx = touch.x - e.x;
        const rz = touch.z - e.z;
        const lateral = rx * Math.cos(e.heading) + rz * Math.sin(e.heading);
        if (!best || Math.abs(lateral) < Math.abs(best.lateral)) {
          const sx = t.position.x - e.x;
          const sz = t.position.z - e.z;
          best = { lateral, along: sx * Math.sin(e.heading) - sz * Math.cos(e.heading), end: e };
        }
      }
      score = best
        ? landingScore({ touchdownRate: touch.rate, lateral: best.lateral, along: best.along, runwayLength: best.end.length, runwayWidth: best.end.width, crashed: false })
        : landingScore({ touchdownRate: touch.rate, lateral: 1e6, along: 0, runwayLength: 1, runwayWidth: 1, crashed: false });
      where = near.airport.iata;
      this.aircraftAt = near.km < 4 ? near.airport.iata : '';
      this.ctx.toast(`Landed at ${airportName(near.airport)} — landing ${score}/100${score >= 85 ? ', smooth!' : score < 45 ? ', rough' : ''}`, 7000);
    } else {
      score = landingScore({ touchdownRate: touch.rate, lateral: 1e6, along: 0, runwayLength: 1, runwayWidth: 1, crashed: false });
      this.ctx.toast(`Off-airport landing — ${score}/100`, 6000);
    }
    this.score = score;
    this.landedAt = where;
    this.airborne = false;
    this.completed = true;
    this.touch = null;
    this.approachAssist = false;
    if (this.school) return;
    if (this.dest && where === this.dest.iata) this.setDestination(null);
    this.ctx.onEvent({ type: 'landed', iata: where, score });
  }

  private phase(a: Aircraft): string {
    const t = a.telemetry;
    if (t.crashed) return 'crashed';
    if (t.onGround) {
      if (this.score >= 0 && t.groundSpeed < 3) return 'landed';
      if (t.groundSpeed < 0.5 && (t.throttle < 0.1 || !t.engineRunning)) return 'parked';
      if (this.airborne) return 'landing';
      if (t.throttle > 0.7) return 'takeoff';
      return 'taxi';
    }
    const g = this.guide;
    if (g.runway && g.thresholdDistance > 0 && g.thresholdDistance < 15000 && Math.abs(g.lateralDeviation) < 2500) return 'approach';
    if (t.verticalSpeed > 1.5) return 'climb';
    if (t.verticalSpeed < -1.5) return 'descent';
    return 'cruise';
  }

  private message(a: Aircraft): string {
    const t = a.telemetry;
    const g = this.guide;
    if (t.crashed) return 'Backspace — new aircraft';
    if (t.onGround) {
      if (this.score >= 0 && t.groundSpeed < 3) return `Landing ${this.score}/100 — F to get out`;
      if (this.airborne) return 'Brake (B)';
      if (!t.engineRunning) return 'Engines starting…';
      if (!this.dest) return 'G — flight plan · Shift = throttle, pull up (S) at rotate speed';
      return `To ${this.dest.iata}: full throttle (Shift), pull up (S) at rotate speed`;
    }
    if (!this.dest) return t.agl < 150 && !t.gearDown ? 'Gear up — X lowers it for landing' : 'G — flight plan';
    if (g.distanceKm >= CRUISE_MIN_KM) return t.agl < CRUISE_MIN_AGL ? `Climb — fast-forward to ${this.dest.iata} from ${CRUISE_MIN_AGL} m above ground` : `J — fast-forward to ${this.dest.iata}`;
    if (this.approachAssist) return `Autopilot landing, runway ${g.runway} — move the stick to take over`;
    if (g.runway) {
      if (g.thresholdDistance > 0 && g.thresholdDistance < 9000 && !t.gearDown) return `Runway ${g.runway}: gear down (X), flaps (])`;
      return this.canAutoland() && !a.autopilot ? `Runway ${g.runway}: follow the needles — or Z: the autopilot lands` : `Runway ${g.runway}: follow the needles`;
    }
    return '';
  }

  /** What the tappable prompt offers while flying. */
  prompt(): { text: string; kind: 'leave' | 'plan' | 'cruise' } | null {
    const a = this.aircraft;
    if (!a || !this.flying) return null;
    const t = a.telemetry;
    const stopped = t.onGround && t.groundSpeed < 1.5;
    if (this.school) return null;
    if (t.crashed || (stopped && this.score >= 0)) return { text: 'F — get out', kind: 'leave' };
    if (stopped && !this.dest && !this.airborne && this.ctx.ui.showFlightPlanner) return { text: 'G — flight plan', kind: 'plan' };
    if (!t.onGround && !this.canCruise()) return { text: `J — fast-forward to ${this.dest!.iata}`, kind: 'cruise' };
    return null;
  }

  /** Where the last landing ended ('' if not on an airport). */
  get lastLanding(): string {
    return this.landedAt;
  }

  dispose(): void {
    this.disposed = true;
    this.ctx.ui.setFlight?.(null);
    this.aircraft?.dispose();
    if (this.aircraft) this.ctx.scene.remove(this.aircraft.group);
    this.aircraft = null;
    this.ctx.scene.remove(this.beacon);
    this.beacon.geometry.dispose();
    (this.beacon.material as THREE.Material).dispose();
  }
}

/** 'Bern Airport' → as is; avoids 'Airport Airport'. */
export function airportName(a: Airport): string {
  return a.city && !a.name.toLowerCase().includes(a.city.toLowerCase()) ? `${a.name} (${a.city})` : a.name;
}
