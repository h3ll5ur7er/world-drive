/**
 * Taxi career: fares, meter, passenger moods, rating and progression.
 *
 * Phases: off (no licence / exam running) → cruising (fares waving nearby) → pickup (stopped next to one; they walk
 * to the kerb-side rear door) → ride (meter running, sat-nav to the destination) → arrived (receipt ~6 s) → cruising.
 */
import type { GeoFrame } from '../core/geo';
import type { Settings, VehicleTelemetry } from '../core/types';
import type { NavPlace } from '../nav';
import type { PlayerRuleState } from '../signs';
import type { RoadSpawn } from '../world/roads';
import {
  defaultStorage,
  examRating,
  JOB_PAY,
  geoDistance,
  Ledger,
  loadProfile,
  recordVisit,
  saveProfile,
  tierIndex,
  tierProgress,
  TIERS,
  updateRating,
  type JobType,
  type KeyValueStore,
  type Tier,
} from './career';
import { formatDistance, pickDestination, roadPlaceName, type DestEnv, type Destination } from './destinations';
import {
  airportLabel,
  CHARTER,
  charterDestLabel,
  charterFareUsd,
  landingMoodDelta,
  pickCharterDestination,
  type CharterOffer,
} from './charter';
import { arrivalBonus, makePassenger, Mood, newMoodInput, receiptComment, starsFromMood, tipFor, TRAITS, type Passenger } from './passenger';
import { regionAt, roundCash, WAIT_SPEED, type Region, type Tariff } from './region';
import { pickWeighted } from './rng';
import type { Airfield, CareerProfile, CharterTrip, ExamResult, FareApi, FareHandle, FlightEvent, TaxiHudState, TripReceipt } from './types';

export * from './types';
export { TIERS, JOB_RANGE, JOB_PAY, STORAGE_KEY, type JobType, type Tier, type LedgerEntry } from './career';
export { TRAITS } from './passenger';
export { TARIFFS, regionAt, type Tariff } from './region';
export { pickAirportDestination, type Destination } from './destinations';
export { CHARTER, charterBand, charterFareUsd, pickCharterDestination, type CharterOffer } from './charter';

export interface TaxiContext {
  frame: GeoFrame;
  /** passengers on the street */
  fares: FareApi;
  /** nearest drivable road point (lane position + heading); used to pick destinations and stopping places */
  nearestRoad(x: number, z: number, maxDist: number, streetsOnly?: boolean): RoadSpawn | null;
  /** name of the town / quarter at a position ('' if unknown) */
  placeNameAt(x: number, z: number): string;
  /** sat-nav: route to a destination (null cancels) */
  navigate(place: NavPlace | null): void;
  /** the player's rule infringements as counted by the signs module */
  rules: PlayerRuleState;
  settings(): Settings;
  toast(text: string, ms?: number, kind?: 'info' | 'warn'): void;

  // ── optional extras (tests / integration) ──
  /** random source for job + destination choice (default Math.random) */
  rng?: () => number;
  /** clock in ms (default performance.now) */
  now?: () => number;
  /** persistence (default localStorage; null = none) */
  storage?: KeyValueStore | null;
  /** true while the driving exam runs: the taxi job pauses ('off') */
  examActive?: () => boolean;
  /** upgrades / car: comfort scales passenger discomfort (2 = half the upset), fare and tip multipliers. Defaults 1. */
  modifiers?: () => TaxiModifiers;
  /** flying: the airport whose stand the player's aircraft waits at, if one is in range (null if none). Types in ./types: Airfield */
  airfield?: () => Airfield | null;
  /** true if the player could fly now (owns or can rent an aircraft) */
  canFly?: () => boolean;
}

export interface TaxiModifiers {
  comfort: number;
  fareMultiplier: number;
  tipMultiplier: number;
}
const NO_MODIFIERS: TaxiModifiers = { comfort: 1, fareMultiplier: 1, tipMultiplier: 1 };

// ── tuning ──
/** stop within this distance of a waving fare to pick them up */
const PICKUP_RADIUS = 9;
/** no fare requests while a tracked fare is this close (the request could drop them) */
const FARE_CLOSE = 80;
/** "stopped" */
const STOP_SPEED = 1;
/** driving further than this from the pickup spot cancels the pickup */
const PICKUP_ABANDON = 25;
/** a fare who has not reached the door after this long just gets in */
const PICKUP_TIMEOUT = 25;
const FARE_REQUEST_EVERY = 1.5;
const FARE_REQUEST_EMPTY = 3;
const FARE_DROP_DIST = 600;
const FARE_DROP_BEHIND = 250;
/** arrival radius around the stopping point */
const ARRIVE_RADIUS = 25;
/** a passenger whose mood has been at rock bottom this long (s) wants out */
const LOW_MOOD_GIVE_UP = 20;
const ARRIVE_RADIUS_RAW = 45;
/** finalise far destinations within this distance */
const FINALISE_DIST = 300;
/** off-street destinations (airports): finalise from this distance, snapping up to OFFSTREET_SNAP to any road */
const OFFSTREET_FINALISE_DIST = 1500;
const OFFSTREET_SNAP = 1500;
const RECEIPT_TIME = 6;
const SAVE_DEBOUNCE_MS = 1500;
/** expected average speed (m/s) and detour factor by job, for the passenger's ETA */
const JOB_SPEED: Record<JobType, number> = { local: 7, crosstown: 9, intercity: 16, airport: 16 };
const DETOUR = 1.4;
/** airport runs: meter surcharge */
const AIRPORT_MUL = 1.25;

export class TaxiGame {
  /** HUD state, updated in place */
  readonly hud: TaxiHudState = {
    phase: 'off',
    rating: 0,
    rank: '',
    rankProgress: 0,
    cash: 0,
    currency: '',
    fare: 0,
    tripDistance: 0,
    tripTime: 0,
    passenger: null,
    destination: '',
    distanceToGo: 0,
    banner: '',
    receipt: null,
  };
  /** cash book (cash is in USD inside the profile; hud.cash is converted to the local currency) */
  readonly ledger: Ledger;

  private readonly ctx: TaxiContext;
  private readonly rng: () => number;
  private readonly now: () => number;
  private readonly store: KeyValueStore | null;
  private readonly data: CareerProfile;
  private saveAt = 0;
  private region: Region;

  // car pose (filled per frame, no allocations)
  private cx = 0;
  private cz = 0;
  private fx = 0;
  private fz = -1;
  private rx = 1;
  private rz = 0;
  private speed = 0;
  private lastOdo = NaN;

  // cruising
  private readonly waiting: FareHandle[] = [];
  private requestIn = 1;
  private bannerIn = 0;

  // pickup
  private target: FareHandle | null = null;
  private stopX = 0;
  private stopZ = 0;
  private pickupTime = 0;
  private apX = 0;
  private apZ = 0;
  private approachIn = 0;

  // ride
  private passenger: Passenger | null = null;
  private mood: Mood | null = null;
  private dest: Destination | null = null;
  private tariff: Tariff;
  private rateMul = 1;
  private waitTime = 0;
  private expected = 60;
  private bestDist = 0;
  private awayTime = 0;
  private lowMoodTime = 0;
  private finaliseIn = 0;
  private giveUp = false;
  private giveUpTime = 0;
  private lastInfr = 0;
  private seed = 0;
  private readonly moodIn = newMoodInput();

  // arrived
  private receiptIn = 0;

  // charter (passengers who fly)
  /** the waving fare who is a charter passenger (at most one) and where they want to fly */
  private charterFare: FareHandle | null = null;
  private charterOffer: CharterOffer | null = null;
  /** fare ids already rolled for being a charter passenger */
  private readonly charterSeen = new Set<number>();
  /** the trip in progress (live, JSON-serialisable) */
  private trip: CharterTrip | null = null;
  private standX = 0;
  private standZ = 0;
  private standName = '';
  /** stage 'landed': the last leg (normal ride with the charter passenger) is running */
  private lastLeg = false;
  /** meter offset (local currency) carried over from earlier legs */
  private fareBase = 0;
  private wrongAirport = '';
  /** stage 'flying': metres driven in the taxi (the flight was abandoned if this grows) */
  private flyDrive = 0;

  constructor(ctx: TaxiContext) {
    this.ctx = ctx;
    this.rng = ctx.rng ?? Math.random;
    this.now = ctx.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.store = ctx.storage === undefined ? defaultStorage() : ctx.storage;
    this.data = loadProfile(this.store);
    const o = ctx.frame.toLatLon(0, 0);
    this.region = regionAt(o.lat, o.lon);
    this.tariff = this.region.tariff;
    this.ledger = new Ledger(() => this.data, this.now, () => {
      this.saveNow();
      this.refreshCareerHud();
    });
    this.refreshCareerHud();
    this.hud.phase = this.data.licensed ? 'cruising' : 'off';
  }

  /** persistent career (also the fast-travel list). Live object: treat as read-only. */
  get profile(): CareerProfile {
    return this.data;
  }

  /** current tier */
  get tier(): Tier {
    return TIERS[tierIndex(this.data.rating, this.data.ratedTrips)];
  }

  /** current destination (null when no passenger) */
  get destination(): Readonly<Destination> | null {
    return this.dest;
  }

  /** current tariff (local currency) */
  get currentTariff(): Readonly<Tariff> {
    return this.tariff;
  }

  /** Add cash (amount in the local currency shown on the HUD). Persisted at once. */
  earn(amount: number, reason: string): void {
    this.ledger.earn(this.toUsd(amount), reason);
  }

  /** Pay for something (local currency). false, and nothing booked, if the cash is not enough. Persisted at once. */
  spend(amount: number, reason: string): boolean {
    return this.ledger.spend(this.toUsd(amount), reason);
  }

  /** USD (the profile's cash unit) → local currency, and back. */
  toLocal(usd: number): number {
    return usd * this.tariff.perUsd;
  }
  toUsd(local: number): number {
    return Math.round((local / this.tariff.perUsd) * 100) / 100;
  }

  private mods(): TaxiModifiers {
    const m = this.ctx.modifiers?.() ?? NO_MODIFIERS;
    return m;
  }

  /** Dev cheat: passengers stay delighted whatever the driver does, and never walk off. */
  alwaysHappy = false;

  /** Dev cheat: set parts of the career directly (rating 0..5, number of rated rides, licence). */
  devSetCareer(patch: { rating?: number; ratedTrips?: number; licensed?: boolean }): void {
    const p = this.data;
    if (patch.rating !== undefined && Number.isFinite(patch.rating)) p.rating = Math.min(5, Math.max(0, patch.rating));
    if (patch.ratedTrips !== undefined && Number.isFinite(patch.ratedTrips)) {
      p.ratedTrips = Math.max(0, Math.round(patch.ratedTrips));
      if (p.trips < p.ratedTrips) p.trips = p.ratedTrips;
    }
    if (patch.licensed !== undefined) {
      p.licensed = patch.licensed;
      if (p.licensed && p.examScore < 0 && p.rating <= 0) p.rating = examRating(null);
    }
    this.refreshCareerHud();
    this.saveNow();
    if (p.licensed && this.hud.phase === 'off' && !this.ctx.examActive?.()) this.toCruising();
  }

  /** Dev cheat: the ride ends here and now as if the destination had been reached. False if nobody is on board. */
  devFinishRide(): boolean {
    if (this.hud.phase !== 'ride' || !this.passenger || !this.mood) return false;
    if (this.trip && !this.lastLeg) return false;
    this.finishRide(true);
    return true;
  }

  /** The exam was taken (or skipped: pass null): grants the licence and sets the initial rating. */
  setExamResult(result: ExamResult | null): void {
    const p = this.data;
    p.licensed = true;
    p.examScore = result ? Math.round(Math.min(100, Math.max(0, result.score))) : -1;
    // a retake only resets the rating while no passenger has rated the driver yet
    if (p.ratedTrips === 0) p.rating = examRating(result);
    this.refreshCareerHud();
    this.saveNow();
    if (this.hud.phase === 'off') this.toCruising();
  }

  /** Per rendered frame while not paused. `onFoot`: the driver is out of the car (meter keeps running, no pickups). */
  update(tel: VehicleTelemetry, dt: number, onFoot: boolean): void {
    if (this.saveAt && this.now() >= this.saveAt) this.saveNow();
    if (!(dt > 0)) return;
    if (dt > 0.25) dt = 0.25;
    if (!this.data.licensed || this.ctx.examActive?.()) {
      if (this.hud.phase !== 'off') {
        this.dropJob();
        this.hud.phase = 'off';
      }
      this.lastOdo = NaN;
      return;
    }
    if (this.hud.phase === 'off') this.toCruising();
    this.readPose(tel);
    let dOdo = tel.odometer - this.lastOdo;
    if (!(dOdo >= 0 && dOdo < 100)) dOdo = 0;
    this.lastOdo = tel.odometer;
    this.bannerIn -= dt;

    switch (this.hud.phase) {
      case 'cruising':
        this.updateCruising(dt, onFoot);
        break;
      case 'pickup':
        this.updatePickup(dt, onFoot);
        break;
      case 'ride':
        if (this.trip && !this.lastLeg && this.trip.stage !== 'to-aircraft') this.updateCharterWait(onFoot, dOdo);
        else this.updateRide(tel, dt, onFoot, dOdo);
        break;
      case 'arrived':
        this.receiptIn -= dt;
        if (this.receiptIn <= 0) this.toCruising();
        break;
    }
  }

  /** The player teleported / the world was reloaded: drop the current job without penalty. */
  reset(): void {
    this.lastOdo = NaN;
    const t = this.trip;
    if (t && (t.stage === 'flying' || t.stage === 'landed') && this.passenger) {
      // a charter passenger in the air / at the destination airport stays with the driver across world reloads
      if (this.target) {
        this.target.release();
        this.target = null;
      }
      this.releaseAll();
      this.clearCharterOffer();
      if (this.lastLeg) {
        // the last leg restarts from where the taxi is now (meter so far kept in groundFareUsd)
        this.ctx.navigate(null);
        this.lastLeg = false;
        this.dest = null;
        this.fareBase = 0;
      }
      this.showCharterHud();
      return;
    }
    this.dropJob();
    if (this.data.licensed && this.hud.phase !== 'off') this.toCruising();
  }

  // ───────────────────────────── charter (passengers who fly) ─────────────────────────────

  /** The charter trip in progress (live plain object, JSON-serialisable), null if none. */
  get charter(): CharterTrip | null {
    return this.trip;
  }

  /** What happened to the aircraft (called by the game). */
  flightEvent(e: FlightEvent): void {
    const t = this.trip;
    if (!t) return;
    if (e.type === 'boarded') {
      // tolerate parking near (not quite at) the stand
      if (t.stage === 'to-aircraft' && !this.lastLeg && Math.hypot(this.cx - this.standX, this.cz - this.standZ) <= CHARTER.abandonDist) {
        this.enterBoarding();
      }
      if (t.stage !== 'boarding') return;
      t.stage = 'flying';
      t.passenger.say = '';
      this.wrongAirport = '';
      this.flyDrive = 0;
      this.hud.distanceToGo = 0;
      this.bannerIn = 0;
      this.hud.banner = `Fly ${t.passenger.name} to ${charterDestLabel(t)}`;
      return;
    }
    if (t.stage !== 'flying') return;
    if (e.type === 'crashed') {
      t.passenger.mood = 0;
      t.passenger.say = '';
      this.finishRide(false, {
        alight: false,
        comment: 'The flight ended in a crash.',
        banner: `Crash — ${t.passenger.name}'s charter failed`,
      });
      return;
    }
    // landed
    const iata = (e.iata || '').trim().toUpperCase();
    if (iata !== t.toIata.toUpperCase()) {
      if (iata !== this.wrongAirport || !this.wrongAirport) {
        this.wrongAirport = iata || '?';
        this.ctx.toast(`${t.passenger.name} wants to go to ${charterDestLabel(t)} — this is not the destination`, 4000, 'warn');
      }
      return;
    }
    t.stage = 'landed';
    const p = this.passenger;
    if (p) {
      const delta = landingMoodDelta(p.spec, e.score);
      p.info.mood = Math.min(1, Math.max(0, p.info.mood + delta));
      p.info.say = delta > 0 ? 'What a smooth landing!' : delta < 0 ? (p.info.trait === 'nervous' ? 'I thought we were going to die!' : 'That was a rough landing…') : 'We made it.';
    }
    this.bannerIn = 0;
    this.hud.banner = `Get into your taxi — ${t.passenger.name} still needs a ride into town`;
  }

  /**
   * Continue a charter on a fresh TaxiGame (new world at the destination). `trip` is the object read from the old
   * instance's `charter` (stage 'flying' or 'landed'; other stages are ignored).
   */
  resumeCharter(trip: CharterTrip): void {
    if (!trip || (trip.stage !== 'flying' && trip.stage !== 'landed') || !trip.passenger) return;
    this.dropJob();
    const t: CharterTrip = { ...trip, passenger: { ...trip.passenger } };
    t.toIata = String(t.toIata || '').toUpperCase();
    if (!Number.isFinite(t.groundFareUsd)) t.groundFareUsd = 0;
    if (!Number.isFinite(t.airFareUsd)) t.airFareUsd = 0;
    const base = makePassenger(t.seed | 0, this.region.names, 0);
    const trait = t.passenger.trait in TRAITS ? t.passenger.trait : base.info.trait;
    t.passenger.trait = trait;
    t.passenger.traitLabel = TRAITS[trait].label;
    t.passenger.mood = Number.isFinite(t.passenger.mood) ? Math.min(1, Math.max(0, t.passenger.mood)) : TRAITS[trait].startMood;
    const p: Passenger = { info: t.passenger, spec: TRAITS[trait], generosity: base.generosity, rng: base.rng };
    this.trip = t;
    this.passenger = p;
    this.mood = new Mood(p);
    this.seed = t.seed;
    this.lastLeg = false;
    this.fareBase = 0;
    this.wrongAirport = '';
    this.flyDrive = 0;
    this.showCharterHud();
  }

  /** HUD while the charter passenger is with the driver but no ground leg runs (boarding / flying / landed). */
  private showCharterHud(): void {
    const t = this.trip;
    if (!t) return;
    const hud = this.hud;
    hud.phase = 'ride';
    hud.passenger = t.passenger;
    hud.destination = this.charterText(t.toName, t.toIata, t.distanceKm);
    hud.currency = this.tariff.sign;
    hud.cash = this.localCash();
    hud.fare = this.toLocal(t.groundFareUsd);
    hud.distanceToGo = 0;
    hud.receipt = null;
    this.bannerIn = 0;
  }

  /** '✈ Nice (NCE) — 640 km by air' */
  private charterText(toName: string, iata: string, km: number): string {
    return `✈ ${toName} (${iata}) — ${formatDistance(km * 1000, this.units())} by air`;
  }

  /** Charter passengers may hail now: near the aircraft stand, able to fly, City driver or better, none in progress. */
  private charterAirfield(): Airfield | null {
    if (this.trip || !this.ctx.airfield) return null;
    if (tierIndex(this.data.rating, this.data.ratedTrips) < CHARTER.minTier) return null;
    if (this.ctx.canFly?.() === false) return null;
    const af = this.ctx.airfield();
    if (!af || !(Math.hypot(af.x - this.cx, af.z - this.cz) <= CHARTER.offerRadius)) return null;
    return af;
  }

  private clearCharterOffer(): void {
    this.charterFare = null;
    this.charterOffer = null;
  }

  /** Mark (about one in three) newly hailing fares as a charter passenger, at most one at a time. */
  private updateCharterOffer(list: readonly FareHandle[]): void {
    const af = this.charterAirfield();
    if (!af) {
      if (this.charterFare) this.clearCharterOffer();
      return;
    }
    if (this.charterFare && (this.charterFare.state === 'gone' || !list.includes(this.charterFare))) this.clearCharterOffer();
    if (this.charterFare) return;
    if (this.charterSeen.size > 500) this.charterSeen.clear();
    for (const h of list) {
      if (h.state !== 'waiting' || this.charterSeen.has(h.id)) continue;
      this.charterSeen.add(h.id);
      if (this.rng() >= CHARTER.chance) continue;
      const offer = pickCharterDestination(af, tierIndex(this.data.rating, this.data.ratedTrips), this.rng);
      if (!offer) return;
      this.charterFare = h;
      this.charterOffer = offer;
      return;
    }
  }

  /** At the stand: the meter stops, the passenger waits for the driver to walk over and board. */
  private enterBoarding(): void {
    const t = this.trip;
    if (!t) return;
    t.stage = 'boarding';
    t.groundFareUsd = Math.round((this.hud.fare / this.tariff.perUsd) * 100) / 100;
    if (this.dest) this.ctx.navigate(null);
    this.dest = null;
    this.hud.distanceToGo = 0;
    this.hud.destination = this.charterText(t.toName, t.toIata, t.distanceKm);
    this.bannerIn = 0;
    this.hud.banner = `Get out (F), walk to the aircraft and board — ${t.passenger.name} comes along`;
  }

  /** Stages 'boarding' / 'flying' / 'landed' (before the last leg): nothing runs on the meter. */
  private updateCharterWait(onFoot: boolean, dOdo: number): void {
    const t = this.trip!;
    const hud = this.hud;
    const name = t.passenger.name;
    hud.distanceToGo = 0;
    if (t.stage === 'boarding') {
      if (!onFoot && Math.hypot(this.cx - this.standX, this.cz - this.standZ) > CHARTER.abandonDist) {
        t.passenger.mood = Math.min(t.passenger.mood, 0.1);
        t.passenger.say = 'You’re leaving without me?';
        this.ctx.toast('You drove off — your charter passenger is not flying with you', 3000, 'warn');
        this.finishRide(false);
        return;
      }
      if (this.bannerIn <= 0) {
        this.bannerIn = 0.25;
        hud.banner = `Get out (F), walk to the aircraft and board — ${name} comes along`;
      }
      return;
    }
    if (t.stage === 'flying' && !onFoot) {
      // the driver left the aircraft somewhere else (wrong airport / aborted flight) and drives off in the taxi
      this.flyDrive += dOdo;
      if (this.flyDrive > CHARTER.flyingDriveOff) {
        t.passenger.mood = Math.min(t.passenger.mood, 0.1);
        this.ctx.toast(`${name} gave up on the charter to ${charterDestLabel(t)}`, 3500, 'warn');
        this.finishRide(false, { alight: false, comment: 'Never got to fly where I wanted.' });
        return;
      }
    }
    if (t.stage === 'landed' && !onFoot && this.speed < CHARTER.lastLegSpeed) {
      this.startLastLeg();
      return;
    }
    if (this.bannerIn <= 0) {
      this.bannerIn = 0.25;
      hud.banner = t.stage === 'flying' ? `Fly ${name} to ${charterDestLabel(t)}` : `Get into your taxi — ${name} still needs a ride into town`;
    }
  }

  /** Stage 'landed', driver in the taxi: a normal ride into town with the charter passenger already on board. */
  private startLastLeg(): void {
    const t = this.trip;
    const p = this.passenger;
    if (!t || !p) return;
    const ll = this.ctx.frame.toLatLon(this.cx, this.cz);
    this.region = regionAt(ll.lat, ll.lon);
    this.tariff = this.region.tariff;
    const dest = pickDestination(this.destEnv(), 'crosstown', this.cx, this.cz, this.rng, this.data.visited);
    this.lastLeg = true;
    this.fareBase = this.toLocal(t.groundFareUsd);
    this.beginRide(p, dest, p.spec.payMul * JOB_PAY.crosstown, 'crosstown', this.seed);
    p.info.say = 'Thanks for the flight! Now into town, please.';
  }


  dispose(): void {
    this.releaseAll();
    if (this.target) {
      this.target.release();
      this.target = null;
    }
    if (this.saveAt) this.saveNow();
  }

  // ───────────────────────────── phases ─────────────────────────────

  private updateCruising(dt: number, onFoot: boolean): void {
    const list = this.waiting;
    // forget fares that left or fell far behind
    for (let i = list.length - 1; i >= 0; i--) {
      const h = list[i];
      if (h.state === 'gone') {
        list.splice(i, 1);
        continue;
      }
      const dx = h.position.x - this.cx;
      const dz = h.position.z - this.cz;
      const d = Math.sqrt(dx * dx + dz * dz);
      const along = dx * this.fx + dz * this.fz;
      if (d > FARE_DROP_DIST || (this.speed > 3 && along < -FARE_DROP_BEHIND)) {
        h.release();
        list.splice(i, 1);
      }
    }
    const maxFares = this.tier.maxFares;
    this.requestIn -= dt;
    // requestFares is an idempotent top-up around the query point (it releases waiting fares outside its range or
    // beyond `count`), so never call it while a fare is close: it would drop the person we are stopping for.
    if (this.requestIn <= 0 && !onFoot && !this.fareClose(list)) {
      const ahead = this.speed > 2 ? Math.min(150, this.speed * 8) : 0;
      const got = this.ctx.fares.requestFares(this.cx + this.fx * ahead, this.cz + this.fz * ahead, 60, 350, maxFares);
      for (const h of list) if (h.state !== 'gone' && !got.includes(h)) h.release();
      list.length = 0;
      for (const h of got) if (h.state !== 'gone' && list.length < maxFares) list.push(h);
      this.requestIn = list.length > 0 ? FARE_REQUEST_EVERY : FARE_REQUEST_EMPTY;
    }
    if (this.ctx.airfield || this.charterFare) this.updateCharterOffer(list);
    // nearest waving fare
    let best: FareHandle | null = null;
    let bestD = Infinity;
    for (const h of list) {
      if (h.state !== 'waiting') continue;
      const d = Math.hypot(h.position.x - this.cx, h.position.z - this.cz);
      if (d < bestD) {
        bestD = d;
        best = h;
      }
    }
    this.hud.distanceToGo = 0;
    if (best && !onFoot && this.speed < STOP_SPEED && bestD <= PICKUP_RADIUS) {
      this.startPickup(best);
      return;
    }
    if (this.bannerIn <= 0) {
      this.bannerIn = 0.25;
      const cf = this.charterFare && this.charterOffer && this.charterFare.state === 'waiting' ? this.charterFare : null;
      const offer = this.charterOffer;
      this.hud.destination = cf && offer ? this.charterText(offer.toName, offer.iata, offer.km) : '';
      // a waving charter passenger takes the banner unless another fare is right here
      const show = cf && !(best && best !== cf && bestD <= PICKUP_RADIUS + 3) ? cf : best;
      const showD = show ? Math.hypot(show.position.x - this.cx, show.position.z - this.cz) : 0;
      const who = show && show === cf ? 'Charter passenger' : 'Passenger';
      const fly = show && show === cf && offer ? ` (charter fare: wants to fly to ${offer.toName} (${offer.iata}))` : '';
      if (!show || onFoot) this.hud.banner = '';
      else if (showD <= PICKUP_RADIUS + 3) this.hud.banner = `${who} right here — stop next to them${fly}`;
      else {
        const along = (show.position.x - this.cx) * this.fx + (show.position.z - this.cz) * this.fz;
        const where = along > 0.5 * showD ? 'ahead' : along < -0.5 * showD ? 'behind' : 'nearby';
        this.hud.banner = `${who} waving ${formatDistance(showD, this.units())} ${where} — stop next to them${fly}`;
      }
    }
  }

  /** a tracked fare within FARE_CLOSE of the car */
  private fareClose(list: readonly FareHandle[]): boolean {
    for (const h of list) {
      if (h.state === 'gone') continue;
      if (Math.hypot(h.position.x - this.cx, h.position.z - this.cz) < FARE_CLOSE) return true;
    }
    return false;
  }

  private startPickup(h: FareHandle): void {
    this.target = h;
    const i = this.waiting.indexOf(h);
    if (i >= 0) this.waiting.splice(i, 1);
    this.stopX = this.cx;
    this.stopZ = this.cz;
    this.pickupTime = 0;
    this.approachIn = 0;
    this.sendApproach();
    this.hud.phase = 'pickup';
    this.hud.banner = h === this.charterFare ? 'Charter passenger getting in…' : 'Passenger getting in…';
  }

  private sendApproach(): void {
    if (!this.target) return;
    // passengers may stand on either kerb (two-way roads): use the door on their side
    this.doorSide = (this.target.position.x - this.cx) * this.rx + (this.target.position.z - this.cz) * this.rz >= 0 ? 1 : -1;
    this.doorPoint();
    this.apX = this.doorX;
    this.apZ = this.doorZ;
    this.target.approach(this.apX, this.apZ);
    this.approachIn = 1;
  }

  private updatePickup(dt: number, onFoot: boolean): void {
    const h = this.target;
    if (!h || h.state === 'gone') {
      this.target = null;
      this.ctx.toast('The passenger changed their mind', 2500);
      this.toCruising();
      return;
    }
    const moved = Math.hypot(this.cx - this.stopX, this.cz - this.stopZ);
    if (moved > PICKUP_ABANDON) {
      h.release();
      this.target = null;
      this.ctx.toast('You drove off without your passenger', 2500, 'warn');
      this.toCruising();
      return;
    }
    this.pickupTime += dt;
    this.approachIn -= dt;
    if (this.approachIn <= 0) {
      this.doorPoint();
      if (Math.hypot(this.doorX - this.apX, this.doorZ - this.apZ) > 1.5) this.sendApproach();
    }
    this.hud.distanceToGo = Math.hypot(h.position.x - this.cx, h.position.z - this.cz);
    if (onFoot) {
      this.hud.banner = 'Get back in the taxi — your passenger is waiting';
      return;
    }
    if (this.speed < 1.5 && (h.arrived || this.pickupTime > PICKUP_TIMEOUT)) {
      this.startRide(h);
      return;
    }
    const who = h === this.charterFare ? 'Charter passenger' : 'Passenger';
    this.hud.banner = this.speed < STOP_SPEED ? `${who} getting in…` : 'Wait for your passenger to get in';
  }

  private destEnv(): DestEnv {
    let airfield: Airfield | null = null;
    try {
      airfield = this.ctx.airfield?.() ?? null;
    } catch {
      airfield = null;
    }
    return {
      frame: this.ctx.frame,
      nearestRoad: (x, z, m, s) => this.ctx.nearestRoad(x, z, m, s),
      placeNameAt: (x, z) => this.ctx.placeNameAt(x, z),
      units: this.units(),
      airfield,
    };
  }

  private startRide(h: FareHandle): void {
    h.board();
    this.target = null;
    this.releaseAll();
    const ll = this.ctx.frame.toLatLon(this.cx, this.cz);
    this.region = regionAt(ll.lat, ll.lon);
    this.tariff = this.region.tariff;
    const tier = this.tier;
    const offer = h === this.charterFare ? this.charterOffer : null;
    this.clearCharterOffer();
    const af = offer ? this.charterAirfield() : null;
    this.fareBase = 0;
    this.lastLeg = false;
    if (offer && af) {
      this.startCharterRide(h, offer, af);
      return;
    }
    const job = pickWeighted(this.rng, tier.jobs);
    const p = makePassenger(h.seed, this.region.names, tier.vipChance, job === 'airport' && this.rng() < 0.8);
    const dest = pickDestination(this.destEnv(), job, this.cx, this.cz, this.rng, this.data.visited);
    this.beginRide(p, dest, p.spec.payMul * JOB_PAY[dest.job] * (dest.airport ? AIRPORT_MUL : 1), job, h.seed);
  }

  /** A charter passenger got in: drive them to the aircraft stand. */
  private startCharterRide(h: FareHandle, offer: CharterOffer, af: Airfield): void {
    const p = makePassenger(h.seed, this.region.names, this.tier.vipChance);
    this.trip = {
      passenger: p.info,
      seed: h.seed,
      fromIata: af.iata.toUpperCase(),
      toIata: offer.iata,
      toName: offer.toName,
      distanceKm: offer.km,
      airFareUsd: charterFareUsd(offer.km, p.spec.payMul),
      groundFareUsd: 0,
      stage: 'to-aircraft',
    };
    this.wrongAirport = '';
    this.standX = af.x;
    this.standZ = af.z;
    this.standName = af.name || airportLabel(af);
    const ll = this.ctx.frame.toLatLon(af.x, af.z);
    const dest: Destination = {
      job: 'crosstown',
      x: af.x,
      z: af.z,
      lat: ll.lat,
      lon: ll.lon,
      name: `Aircraft stand, ${this.standName}`,
      finalised: true,
      generic: false,
      airport: true,
      distance: Math.hypot(af.x - this.cx, af.z - this.cz),
      arriveRadius: CHARTER.standRadius,
      iata: af.iata,
    };
    this.beginRide(p, dest, p.spec.payMul * JOB_PAY.crosstown, 'crosstown', h.seed);
    this.hud.destination = this.charterText(offer.toName, offer.iata, offer.km);
    this.hud.banner = `Charter passenger: drive to your aircraft at ${this.standName}`;
  }

  /** Common start of a ground leg (passenger on board, meter from `fareBase`). */
  private beginRide(p: Passenger, dest: Destination, rateMul: number, job: JobType, seed: number): void {
    const greet = this.passenger !== p || !this.mood;
    this.passenger = p;
    if (!this.mood || this.mood.p !== p) this.mood = new Mood(p);
    this.dest = dest;
    this.seed = seed;
    this.rateMul = rateMul;
    this.waitTime = 0;
    this.expected = 30 + (dest.distance * DETOUR) / JOB_SPEED[job];
    this.bestDist = dest.distance;
    this.awayTime = 0;
    this.lowMoodTime = 0;
    this.finaliseIn = 0;
    this.giveUp = false;
    this.giveUpTime = 0;
    this.lastInfr = this.ctx.rules.infringements;
    const ll = this.ctx.frame.toLatLon(this.cx, this.cz);
    const place = this.ctx.placeNameAt(this.cx, this.cz);
    if (recordVisit(this.data.visited, place, ll.lat, ll.lon, false)) this.markDirty();

    const hud = this.hud;
    hud.phase = 'ride';
    hud.currency = this.tariff.sign;
    hud.cash = this.localCash();
    hud.passenger = p.info;
    hud.destination = dest.name;
    hud.tripDistance = 0;
    hud.tripTime = 0;
    hud.fare = this.fareBase + this.meter(0, 0);
    hud.distanceToGo = dest.distance;
    hud.receipt = null;
    this.bannerIn = 0;
    if (greet) this.mood.say('greet');
    this.ctx.navigate({ lat: dest.lat, lon: dest.lon, name: dest.name });
  }

  private meter(distance: number, wait: number): number {
    const t = this.tariff;
    const fm = this.mods().fareMultiplier;
    return (t.flag + (t.perKm * distance) / 1000 + (t.perMin * wait) / 60) * this.rateMul * (fm > 0 ? fm : 1);
  }

  private updateRide(tel: VehicleTelemetry, dt: number, onFoot: boolean, dOdo: number): void {
    const hud = this.hud;
    const dest = this.dest;
    const mood = this.mood;
    const p = this.passenger;
    if (!dest || !mood || !p) {
      this.toCruising();
      return;
    }
    // meter: distance always, time while waiting / crawling (or the driver is out)
    hud.tripTime += dt;
    if (!onFoot) hud.tripDistance += dOdo;
    if (onFoot || this.speed < WAIT_SPEED) this.waitTime += dt;
    hud.fare = this.fareBase + this.meter(hud.tripDistance, this.waitTime);
    const trip = this.trip;
    if (trip) trip.groundFareUsd = Math.round((hud.fare / this.tariff.perUsd) * 100) / 100;

    // destination
    let dx = dest.x - this.cx;
    let dz = dest.z - this.cz;
    let d = Math.sqrt(dx * dx + dz * dz);
    if (!dest.finalised && d < (dest.offStreet ? OFFSTREET_FINALISE_DIST : FINALISE_DIST)) {
      this.finaliseIn -= dt;
      if (this.finaliseIn <= 0) {
        this.finaliseIn = 2;
        this.finalise(dest);
        dx = dest.x - this.cx;
        dz = dest.z - this.cz;
        d = Math.sqrt(dx * dx + dz * dz);
      }
    }
    hud.distanceToGo = d;
    // heading away from the destination
    if (d < this.bestDist) {
      this.bestDist = d;
      this.awayTime = Math.max(0, this.awayTime - dt * 2);
    } else if (d > this.bestDist + Math.max(150, 0.1 * this.bestDist)) this.awayTime += dt;

    // passenger
    const mi = this.moodIn;
    mi.speed = this.speed;
    mi.speedLimit = this.ctx.rules.speedLimit;
    mi.accelLong = onFoot ? 0 : tel.accelLong;
    mi.accelLat = onFoot ? 0 : tel.accelLat;
    mi.impact = tel.impact;
    mi.horn = !onFoot && tel.horn;
    mi.speeding = !onFoot && this.ctx.rules.speeding;
    const inf = this.ctx.rules.infringements;
    mi.infringements = inf > this.lastInfr ? inf - this.lastInfr : 0;
    this.lastInfr = inf;
    mi.onFoot = onFoot;
    mi.elapsed = hud.tripTime;
    mi.expected = this.expected;
    mi.away = this.awayTime > 20;
    mood.comfort = this.mods().comfort;
    mood.step(mi, dt);
    if (this.alwaysHappy) {
      p.info.mood = 1;
      this.lowMoodTime = 0;
      this.awayTime = 0;
      this.giveUp = false;
    }

    if (!this.giveUp && !this.alwaysHappy) {
      this.lowMoodTime = p.info.mood <= 0.02 ? this.lowMoodTime + dt : 0;
      const tooLong = hud.tripTime > this.expected * p.spec.patience * 2.5 + 120;
      if (tooLong || this.awayTime > 120 || this.lowMoodTime > LOW_MOOD_GIVE_UP) {
        this.giveUp = true;
        p.info.mood = Math.min(p.info.mood, 0.1);
        p.info.say = 'That’s it — let me out here!';
        hud.banner = 'Your passenger has had enough — stop and let them out';
      }
    }
    if (this.giveUp) {
      this.giveUpTime += dt;
      if (this.speed < STOP_SPEED || onFoot || this.giveUpTime > 30) this.finishRide(false);
      return;
    }
    if (!onFoot && this.speed < STOP_SPEED && d <= (dest.arriveRadius ?? (dest.finalised ? ARRIVE_RADIUS : ARRIVE_RADIUS_RAW))) {
      if (trip && !this.lastLeg && trip.stage === 'to-aircraft') this.enterBoarding();
      else this.finishRide(true);
      return;
    }
    if (this.bannerIn <= 0) {
      this.bannerIn = 0.25;
      const dist = formatDistance(d, this.units());
      const toAircraft = trip && !this.lastLeg && trip.stage === 'to-aircraft';
      hud.banner = onFoot
        ? 'Meter running — get back in the taxi'
        : toAircraft
          ? d < 60
            ? `Stop at your aircraft — ${p.info.name} is flying with you`
            : `Charter passenger: drive to your aircraft at ${this.standName}`
          : d < 60
            ? `Stop here to drop off ${p.info.name}`
            : `To ${dest.name} — ${dist}`;
    }
  }

  /** Snap a far destination to a kerb-side stopping place once the streamed map knows the area. */
  private finalise(dest: Destination): void {
    // off-street points (airport reference point): the nearest drivable road of any kind (service road, car park)
    const road = dest.offStreet ? this.ctx.nearestRoad(dest.x, dest.z, OFFSTREET_SNAP, false) : this.ctx.nearestRoad(dest.x, dest.z, 250, true);
    if (!road) return;
    const moved = Math.hypot(road.x - dest.x, road.z - dest.z);
    dest.x = road.x;
    dest.z = road.z;
    const ll = this.ctx.frame.toLatLon(road.x, road.z);
    dest.lat = ll.lat;
    dest.lon = ll.lon;
    dest.finalised = true;
    if (dest.generic) {
      const name = roadPlaceName(road, this.ctx.placeNameAt(road.x, road.z));
      if (name) {
        dest.name = name;
        dest.generic = false;
        this.hud.destination = name;
      }
    }
    // one more routing request only if the point really moved
    if (moved > 40) this.ctx.navigate({ lat: dest.lat, lon: dest.lon, name: dest.name });
  }

  /**
   * End of a ride (or of a charter trip): pay (ok) or not, stars, rating, receipt. A charter's agreed air fare is added
   * to the meter so the receipt shows the whole trip.
   */
  private finishRide(ok: boolean, opts: { alight?: boolean; comment?: string; banner?: string } = {}): void {
    const p = this.passenger;
    const mood = this.mood;
    const dest = this.dest;
    const trip = this.trip;
    if (!p || !mood || (!dest && !trip)) {
      this.trip = null;
      this.lastLeg = false;
      this.fareBase = 0;
      this.toCruising();
      return;
    }
    const hud = this.hud;
    if (opts.alight !== false) {
      this.doorSide = 1;
      this.doorPoint();
      this.ctx.fares.alight(this.doorX, this.doorZ, Math.atan2(this.fx, -this.fz), this.seed);
    }
    this.ctx.navigate(null);
    const destName = trip
      ? dest && this.lastLeg
        ? `${dest.name} (✈ ${trip.fromIata} → ${trip.toIata})`
        : `✈ ${charterDestLabel(trip)}`
      : dest!.name;

    const onTime = hud.tripTime <= this.expected * p.spec.patience;
    if (ok) p.info.mood = Math.min(1, p.info.mood + arrivalBonus(p.info.trait, onTime));
    const stars = ok ? starsFromMood(p.info.mood) : 1;
    const air = ok && trip ? this.toLocal(trip.airFareUsd) : 0;
    const fare = ok ? roundCash(hud.fare + air, this.tariff) : 0;
    const tm = this.mods().tipMultiplier;
    const tip = ok ? roundCash(tipFor(hud.fare + air, p.info.mood, p) * (tm > 0 ? tm : 1), this.tariff) : 0;
    const d = this.data;
    const oldRating = d.rating;
    const oldTier = tierIndex(d.rating, d.ratedTrips);
    d.rating = updateRating(d.rating, d.ratedTrips, stars);
    d.ratedTrips++;
    if (ok) d.trips++;
    d.distanceKm += hud.tripDistance / 1000;
    const ll = this.ctx.frame.toLatLon(this.cx, this.cz);
    recordVisit(d.visited, this.ctx.placeNameAt(this.cx, this.cz), ll.lat, ll.lon, ok);
    this.markDirty();
    if (fare + tip > 0) this.ledger.earn(this.toUsd(fare + tip), trip ? `Charter ${trip.fromIata} → ${trip.toIata}, ride to ${dest?.name ?? trip.toName}` : `Ride to ${destName}`);

    const receipt: TripReceipt = {
      fare,
      tip,
      total: Math.round((fare + tip) * 100) / 100,
      stars,
      ratingDelta: d.rating - oldRating,
      comment: ok ? receiptComment(mood, stars) : (opts.comment ?? 'Walked off without paying.'),
      distance: hud.tripDistance,
      time: hud.tripTime,
      destination: destName,
    };
    hud.receipt = receipt;
    hud.phase = 'arrived';
    hud.banner = ok ? `${p.info.name} paid ${receipt.total} ${this.tariff.sign}` : (opts.banner ?? `${p.info.name} left without paying`);
    hud.distanceToGo = 0;
    p.info.say = ok ? (stars >= 4 ? 'Thanks, have a nice day!' : stars <= 2 ? 'Finally.' : 'Thanks.') : p.info.say;
    this.receiptIn = RECEIPT_TIME;
    this.refreshCareerHud();
    const newTier = tierIndex(d.rating, d.ratedTrips);
    if (newTier > oldTier) this.ctx.toast(`Promoted: ${TIERS[newTier].name}!`, 4000);
    else if (newTier < oldTier) this.ctx.toast(`Rating dropped — back to ${TIERS[newTier].name}`, 4000, 'warn');
    this.passenger = null;
    this.mood = null;
    this.dest = null;
    this.trip = null;
    this.lastLeg = false;
    this.fareBase = 0;
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private toCruising(): void {
    const hud = this.hud;
    hud.phase = 'cruising';
    hud.fare = 0;
    hud.tripDistance = 0;
    hud.tripTime = 0;
    hud.passenger = null;
    hud.destination = '';
    hud.distanceToGo = 0;
    hud.banner = '';
    hud.receipt = null;
    this.requestIn = Math.min(this.requestIn, 1);
    this.bannerIn = 0;
  }

  /** Drop any job (no penalty, nobody rates anything). */
  private dropJob(): void {
    if (this.target) {
      this.target.release();
      this.target = null;
    }
    if (this.dest) this.ctx.navigate(null);
    this.passenger = null;
    this.mood = null;
    this.dest = null;
    this.trip = null;
    this.lastLeg = false;
    this.fareBase = 0;
    this.clearCharterOffer();
    this.releaseAll();
    const hud = this.hud;
    hud.fare = 0;
    hud.tripDistance = 0;
    hud.tripTime = 0;
    hud.passenger = null;
    hud.destination = '';
    hud.distanceToGo = 0;
    hud.banner = '';
    hud.receipt = null;
    this.requestIn = 2;
  }

  private releaseAll(): void {
    for (const h of this.waiting) if (h.state !== 'gone') h.release();
    this.waiting.length = 0;
  }

  private readPose(tel: VehicleTelemetry): void {
    this.cx = tel.position.x;
    this.cz = tel.position.z;
    this.speed = Math.abs(tel.speed);
    const { x, y, z, w } = tel.quaternion;
    // local -Z = forward, +X = right
    let fx = -(2 * (x * z + w * y));
    let fz = -(1 - 2 * (x * x + y * y));
    const fl = Math.sqrt(fx * fx + fz * fz);
    if (fl > 1e-6) {
      fx /= fl;
      fz /= fl;
    } else {
      fx = 0;
      fz = -1;
    }
    this.fx = fx;
    this.fz = fz;
    // right = forward rotated 90° clockwise seen from above: (−fz, fx)
    this.rx = -fz;
    this.rz = fx;
  }

  private doorX = 0;
  private doorZ = 0;
  /** +1 = right (kerb side: traffic drives on the right in the road model), -1 = left */
  private doorSide = 1;
  /** rear door on `doorSide`, a step out from the body */
  private doorPoint(): void {
    const k = 1.6 * this.doorSide;
    this.doorX = this.cx + this.rx * k - this.fx * 0.6;
    this.doorZ = this.cz + this.rz * k - this.fz * 0.6;
  }

  private units(): 'kmh' | 'mph' {
    try {
      return this.ctx.settings().units === 'mph' ? 'mph' : 'kmh';
    } catch {
      return 'kmh';
    }
  }

  private localCash(): number {
    return Math.round(this.data.cash * this.tariff.perUsd * 100) / 100;
  }

  private refreshCareerHud(): void {
    const d = this.data;
    const hud = this.hud;
    hud.rating = Math.round(d.rating * 100) / 100;
    hud.rank = TIERS[tierIndex(d.rating, d.ratedTrips)].name;
    hud.rankProgress = tierProgress(d.rating, d.ratedTrips);
    hud.currency = this.tariff.sign;
    hud.cash = this.localCash();
  }

  private markDirty(): void {
    if (!this.saveAt) this.saveAt = this.now() + SAVE_DEBOUNCE_MS;
  }

  private saveNow(): void {
    this.saveAt = 0;
    saveProfile(this.store, this.data);
  }
}

/** Distance helper re-exported for UI (fast-travel list sorting). */
export { geoDistance };
