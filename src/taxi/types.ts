/**
 * Shared contracts of the taxi career ("Taxi Worldwide"): owned by the
 * integrator. The taxi game logic (src/taxi), the driving exam (src/exam), the
 * pedestrians (fares on the street) and the UI all code against these.
 */
import type * as THREE from 'three';

// ───────────────────────────── passengers on the street ─────────────────────────────

/** A pedestrian who wants a taxi. Handed out by the pedestrians module. */
export interface FareHandle {
  readonly id: number;
  /** live position (updated in place by the pedestrians module) */
  readonly position: THREE.Vector3;
  /** 'waiting' = standing at the kerb, waving; 'approaching' = walking to the car; 'gone' = boarded or released */
  readonly state: 'waiting' | 'approaching' | 'gone';
  /** stable seed for this person's look (use it to derive a name / portrait colour) */
  readonly seed: number;
  /** Walk to this spot (beside the taxi's door). */
  approach(x: number, z: number): void;
  /** true once the person stands within ~1 m of the approach target */
  readonly arrived: boolean;
  /** Got into the car: disappears from the street. */
  board(): void;
  /** No longer a fare (cancelled / driver left): carries on as an ordinary pedestrian. */
  release(): void;
}

/** Implemented by the pedestrians module. */
export interface FareApi {
  /**
   * People hailing a taxi: up to `count` pedestrians standing at the kerb of a car road between `minDist` and
   * `maxDist` metres from (x,z), at spots where a car can stop next to them (not on bridges, in tunnels or at
   * junction mouths). Existing pedestrians are recruited where possible, otherwise new ones appear out of sight.
   */
  requestFares(x: number, z: number, minDist: number, maxDist: number, count: number): FareHandle[];
  /** A passenger gets out at (x,z) (beside the car, kerb side) and walks off as an ordinary pedestrian. */
  alight(x: number, z: number, heading: number, seed: number): void;
}

// ───────────────────────────── career state ─────────────────────────────

export type FareTrait = 'hurry' | 'nervous' | 'strict' | 'relaxed' | 'tourist' | 'vip';

export interface PassengerInfo {
  name: string;
  trait: FareTrait;
  /** e.g. 'In a hurry' */
  traitLabel: string;
  /** 0 (furious) .. 1 (delighted) */
  mood: number;
  /** what they are saying right now ('' if nothing) */
  say: string;
}

export type TaxiPhase =
  /** no taxi licence yet (driving exam not taken) */
  | 'off'
  /** licensed, looking for fares */
  | 'cruising'
  /** a fare has been accepted: drive to / wait for the passenger */
  | 'pickup'
  /** passenger on board, meter running */
  | 'ride'
  /** at the destination: paying, receipt shown */
  | 'arrived';

export interface TripReceipt {
  fare: number;
  tip: number;
  total: number;
  /** stars the passenger gave for this ride, 1..5 */
  stars: number;
  /** change of the driver rating caused by this ride */
  ratingDelta: number;
  comment: string;
  distance: number;
  time: number;
  destination: string;
}

/** Everything the HUD shows about the taxi job. Updated in place every frame by the taxi game. */
export interface TaxiHudState {
  phase: TaxiPhase;
  /** driver rating, 0..5 */
  rating: number;
  /** career tier, e.g. 'Rookie', 'City driver', 'Intercity', 'Airport VIP' */
  rank: string;
  /** progress to the next tier, 0..1 */
  rankProgress: number;
  cash: number;
  /** currency sign / code to show, e.g. 'CHF' */
  currency: string;
  /** running meter of the current ride */
  fare: number;
  tripDistance: number;
  tripTime: number;
  passenger: PassengerInfo | null;
  /** where the passenger wants to go ('' if none) */
  destination: string;
  /** metres to the pickup point or the destination (0 if none) */
  distanceToGo: number;
  /** one-line status, e.g. 'Passenger waving 120 m ahead — stop next to them' ('' for none) */
  banner: string;
  /** summary of the ride that just ended, shown for a few seconds (null otherwise) */
  receipt: TripReceipt | null;
}

export interface VisitedPlace {
  name: string;
  lat: number;
  lon: number;
  /** rides finished here */
  trips: number;
}

/** Persistent career (localStorage). */
export interface CareerProfile {
  version: 1;
  /** passed (or skipped) the driving exam */
  licensed: boolean;
  /** exam score 0..100, or -1 if skipped */
  examScore: number;
  rating: number;
  ratedTrips: number;
  cash: number;
  trips: number;
  distanceKm: number;
  /** cities the driver has worked in: fast-travel destinations */
  visited: VisitedPlace[];
}

// ───────────────────────────── driving exam ─────────────────────────────

export interface ExamItem {
  label: string;
  /** points awarded / maximum */
  score: number;
  max: number;
  /** short examiner remark ('' if none) */
  note: string;
}

export interface ExamResult {
  /** 0..100 */
  score: number;
  passed: boolean;
  /** initial driver rating the result translates to, 0..5 */
  rating: number;
  items: ExamItem[];
  /** examiner's closing sentence */
  verdict: string;
}

/** What the HUD shows while the exam runs. */
export interface ExamHudState {
  active: boolean;
  /** heading of the card (default 'Driving test'); the flight school sets 'Flight school' */
  title?: string;
  /** current task, e.g. 'Follow the route to Seestrasse' */
  task: string;
  /** examiner remark shown for a few seconds ('' if none) */
  remark: string;
  /** 0..1 progress through the exam */
  progress: number;
  /** running faults */
  faults: number;
}

// ───────────────────────────── UI ─────────────────────────────

/** Implemented by the UI. */
export interface TaxiUi {
  /** taxi HUD (meter, passenger, rating); null hides it */
  setTaxi(state: TaxiHudState | null): void;
  /** exam HUD; null hides it */
  setExam(state: ExamHudState | null): void;
  /** modal: explain the exam, offer "Start the test" / "Skip (start with a low rating)" */
  showExamIntro(onStart: () => void, onSkip: () => void): void;
  /** modal: result sheet with the items and the resulting rating */
  showExamResult(result: ExamResult, onClose: () => void): void;
  /** career data for the pause-menu career panel and the fast-travel list */
  setCareer(profile: CareerProfile): void;
  /** on-foot prompt near things you can use, e.g. 'Press F to get in' ('' hides it) */
  setPrompt(text: string): void;
}

// ───────────────────────────── passengers who fly ─────────────────────────────

/**
 * A passenger who flies ("charter"): hailed near an airport, driven to the player's aircraft, flown to another
 * airport and driven to an address there. Plain JSON data: the world is rebuilt at the destination, so the game
 * carries this object from the old TaxiGame to the new one (`TaxiGame.resumeCharter`).
 */
export interface CharterTrip {
  passenger: PassengerInfo;
  /** stable seed of the person (look / name), for letting them out at the end */
  seed: number;
  fromIata: string;
  toIata: string;
  /** destination for display, e.g. 'Nice' */
  toName: string;
  distanceKm: number;
  /** agreed air fare in USD (paid at the very end together with the meter) */
  airFareUsd: number;
  /** meter of the ground legs so far, USD */
  groundFareUsd: number;
  /**
   * 'to-aircraft' = in the taxi on the way to the aircraft stand;
   * 'boarding' = at the stand, waiting for the driver to walk over and board the aircraft;
   * 'flying' = on board the aircraft (from boarding until it has landed and stopped at the destination airport);
   * 'landed' = at the destination airport, waiting for the driver to get into the taxi for the last leg
   */
  stage: 'to-aircraft' | 'boarding' | 'flying' | 'landed';
}

/** The airport whose stand the player's aircraft waits at (world coordinates of the stand), as the game reports it. */
export interface Airfield {
  iata: string;
  name: string;
  lat: number;
  lon: number;
  /** aircraft stand */
  x: number;
  z: number;
}

/** What the game tells the taxi career about the flight. */
export type FlightEvent =
  /** the driver took the pilot's seat (a charter passenger in stage 'boarding' boards too) */
  | { type: 'boarded' }
  /** the aircraft has landed and come to a stop: `iata` = airport it stands on ('' if not on an airport), `score` 0..100 */
  | { type: 'landed'; iata: string; score: number }
  | { type: 'crashed' };
