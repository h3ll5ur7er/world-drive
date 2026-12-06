/**
 * Passengers: generation (deterministic from the pedestrian's seed), personality traits and the mood model.
 */
import { regionalName, type NameSet } from './region';
import { hashSeed, mulberry32, pick, pickWeighted } from './rng';
import type { FareTrait, PassengerInfo } from './types';

export interface TraitSpec {
  label: string;
  /** mood when getting in */
  startMood: number;
  /** tip as a fraction of the fare for a delighted passenger (× a personal factor 0.6..1.4) */
  generosity: number;
  /** total horizontal g tolerated before it hurts */
  gThreshold: number;
  /** mood lost per second per g above the threshold */
  gSens: number;
  /** mood lost per second while speeding */
  speeding: number;
  /** mood lost per rule infringement (red light, stop sign, wrong way, speeding ticket …) */
  infringement: number;
  /** mood lost per m/s of collision delta-v */
  impact: number;
  /** mood lost per second of horn */
  horn: number;
  /** mood lost per second once the ride takes longer than expected × patience */
  late: number;
  /** mood gained per second of smooth, legal driving */
  smooth: number;
  /** mood gained per second of brisk (close to the limit, legal) driving */
  brisk: number;
  /** allowed time = expected time × patience */
  patience: number;
  /** mood lost per second while the driver is out of the car (after a short grace) */
  onFoot: number;
  /** meter multiplier (premium service) */
  payMul: number;
  /** charter flights: how strongly the landing (good or rough) moves the mood (1 = average) */
  flightSens: number;
}

/**
 * Tuned for a keyboard (throttle, brake and steering are all-or-nothing) and for bumpy real-world roads: full
 * throttle in the starter car (about 0.45 g), a firm stop (up to 1 g for a second or two) and brisk cornering are
 * part of every ride. They cost the sensitive passengers a little; only a ride that is rough throughout ends badly.
 * The g-force the passenger feels is smoothed (FELT_G_TAU), so a kerb or a pothole does not count as rough driving.
 */
export const TRAITS: Readonly<Record<FareTrait, TraitSpec>> = {
  hurry: { label: 'In a hurry', startMood: 0.7, generosity: 0.15, gThreshold: 0.8, gSens: 0.008, speeding: 0, infringement: 0.02, impact: 0.02, horn: 0, late: 0.006, smooth: 0.002, brisk: 0.006, patience: 1.3, onFoot: 0.02, payMul: 1, flightSens: 0.8 },
  nervous: { label: 'Easily scared', startMood: 0.72, generosity: 0.1, gThreshold: 0.55, gSens: 0.04, speeding: 0.008, infringement: 0.05, impact: 0.045, horn: 0.03, late: 0.002, smooth: 0.005, brisk: 0, patience: 1.8, onFoot: 0.006, payMul: 1, flightSens: 2.5 },
  strict: { label: 'Stickler for rules', startMood: 0.72, generosity: 0.08, gThreshold: 0.7, gSens: 0.015, speeding: 0.006, infringement: 0.12, impact: 0.03, horn: 0.004, late: 0.003, smooth: 0.003, brisk: 0, patience: 1.7, onFoot: 0.008, payMul: 1, flightSens: 1 },
  relaxed: { label: 'Relaxed', startMood: 0.8, generosity: 0.12, gThreshold: 0.85, gSens: 0.006, speeding: 0.001, infringement: 0.012, impact: 0.012, horn: 0.001, late: 0.0015, smooth: 0.004, brisk: 0, patience: 2.0, onFoot: 0.003, payMul: 1, flightSens: 0.5 },
  tourist: { label: 'Tourist', startMood: 0.76, generosity: 0.25, gThreshold: 0.65, gSens: 0.02, speeding: 0.003, infringement: 0.025, impact: 0.025, horn: 0.003, late: 0.001, smooth: 0.005, brisk: 0, patience: 2.4, onFoot: 0.004, payMul: 1, flightSens: 1.2 },
  vip: { label: 'VIP', startMood: 0.72, generosity: 0.3, gThreshold: 0.6, gSens: 0.03, speeding: 0.005, infringement: 0.06, impact: 0.04, horn: 0.01, late: 0.003, smooth: 0.004, brisk: 0, patience: 1.5, onFoot: 0.015, payMul: 2, flightSens: 1.5 },
};

/** Ordinary (non-VIP) trait mix. */
const TRAIT_MIX: Readonly<Partial<Record<FareTrait, number>>> = { hurry: 0.22, nervous: 0.18, strict: 0.18, relaxed: 0.24, tourist: 0.18 };

export interface Passenger {
  info: PassengerInfo;
  spec: TraitSpec;
  /** personal factor applied to the trait's generosity (0.6..1.4) */
  generosity: number;
  /** per-passenger rng (line choice) */
  rng: () => number;
}

/**
 * A passenger from the pedestrian's seed (same seed → same person). `vipChance` comes from the tier;
 * `forceVip` for premium (airport) jobs.
 */
export function makePassenger(seed: number, names: NameSet, vipChance: number, forceVip = false): Passenger {
  const rng = mulberry32(hashSeed(seed, 0x7a11));
  const name = regionalName(names, rng);
  const vipRoll = rng();
  const trait: FareTrait = forceVip || vipRoll < vipChance ? 'vip' : pickWeighted(rng, TRAIT_MIX);
  const spec = TRAITS[trait];
  const generosity = 0.6 + rng() * 0.8;
  return {
    info: { name, trait, traitLabel: spec.label, mood: spec.startMood, say: '' },
    spec,
    generosity,
    rng,
  };
}

// ───────────────────────────── mood model ─────────────────────────────

/** What the passenger senses this frame (reused object, filled by the game). */
export interface MoodInput {
  /** m/s */
  speed: number;
  /** speed limit m/s (0 = unknown) */
  speedLimit: number;
  accelLong: number;
  accelLat: number;
  /** collision delta-v this frame (m/s) */
  impact: number;
  horn: boolean;
  speeding: boolean;
  /** new rule infringements since last frame */
  infringements: number;
  onFoot: boolean;
  /** seconds since boarding */
  elapsed: number;
  /** expected ride time, seconds */
  expected: number;
  /** the driver has been heading away from the destination for a while */
  away: boolean;
}

export function newMoodInput(): MoodInput {
  return { speed: 0, speedLimit: 0, accelLong: 0, accelLat: 0, impact: 0, horn: false, speeding: false, infringements: 0, onFoot: false, elapsed: 0, expected: 60, away: false };
}

export type SayEvent = 'greet' | 'hardG' | 'speeding' | 'infringement' | 'impact' | 'horn' | 'late' | 'stopped' | 'onFoot' | 'away' | 'chat' | 'smooth';

const LINES: Readonly<Record<SayEvent, readonly string[]>> = {
  greet: ['Hi! Thanks for stopping.', 'Hello there!', 'Evening! Well, whatever time it is.'],
  hardG: ['Whoa, easy!', 'My coffee!', 'Gently, please.', 'Are we in a rally?'],
  speeding: ['Bit fast, no?', 'Mind the limit!', 'I can see the speedometer, you know.'],
  infringement: ['Was that allowed?', 'That was a red, surely.', 'Hmm. Rules exist for a reason.'],
  impact: ['Ouch!', 'What was THAT?', 'I felt that one.', 'Is the car OK?'],
  horn: ['No need to honk…', 'That horn is loud!'],
  late: ['Are we nearly there?', 'This is taking a while.', 'I really should be there by now.'],
  stopped: ['Come on, come on…', 'Can we go?'],
  onFoot: ['Hello? Where are you going?', 'Er… are you coming back?', 'The meter is still running, you know.'],
  away: ['Isn’t it the other way?', 'I think we’re going the wrong way.', 'Is this a shortcut?'],
  chat: ['What a view!', 'Is that the old town over there?', 'I love this place.', 'Do you drive here every day?'],
  smooth: ['Lovely smooth ride.', 'You drive well!', 'Nice and easy, I like it.'],
};

const TRAIT_LINES: Partial<Record<FareTrait, Partial<Record<SayEvent, readonly string[]>>>> = {
  hurry: { greet: ['Quick, I’m late!', 'Step on it — sensibly!'], late: ['I’m going to miss it!', 'Faster, please!'] },
  nervous: { greet: ['Hello… please drive carefully.'], hardG: ['Aaah!', 'Please, slower!', 'My heart!'] },
  strict: { infringement: ['That will cost you a star.', 'I saw that.', 'Unacceptable.'] },
  tourist: { greet: ['Hello! First time here!', 'Hi! Can you show me the sights?'] },
  vip: { greet: ['Good day. I trust this will be smooth.'], late: ['I don’t pay for waiting.'], hardG: ['I beg your pardon?'] },
};

/** Seconds between any two lines (urgent events: impact). */
const SAY_GAP = 7;
const SAY_GAP_URGENT = 2.5;
/** Same event again only after this many seconds. */
const EVENT_COOLDOWN = 25;
/** How long a line stays up. */
const SAY_SHOW = 4;
const ON_FOOT_GRACE = 15;
/** time constant (s) of the g-force as the passenger feels it: bumps and one-frame spikes do not register */
const FELT_G_TAU = 0.6;
/** a bump below this delta-v (m/s) is a kerb or a pothole, not a crash */
const IMPACT_MIN = 2.5;
/** the most one crash can cost */
const IMPACT_MAX_LOSS = 0.3;
/** "smooth" driving: felt g below this */
const SMOOTH_G = 0.3;

export class Mood {
  private sayAge = 1e9;
  private lastSaid = -1e9;
  private readonly cooldown: Record<SayEvent, number> = {
    greet: -1e9, hardG: -1e9, speeding: -1e9, infringement: -1e9, impact: -1e9, horn: -1e9,
    late: -1e9, stopped: -1e9, onFoot: -1e9, away: -1e9, chat: -1e9, smooth: -1e9,
  };
  private clock = 0;
  private onFootTime = 0;
  private stoppedTime = 0;
  private smoothTime = 0;
  private impactCool = 0;
  /** smoothed g-force */
  private feltG = 0;
  /** total infringements noticed (for the receipt comment) */
  infringements = 0;
  impacts = 0;
  harsh = 0;
  late = false;
  /** comfort modifier (upgrades / luxury car): divides discomfort losses, multiplies smooth-ride gains. 1 = stock */
  comfort = 1;

  constructor(readonly p: Passenger) {}

  /** Say something (rate-limited). Returns true if spoken. */
  say(ev: SayEvent, urgent = false): boolean {
    if (this.clock - this.lastSaid < (urgent ? SAY_GAP_URGENT : SAY_GAP)) return false;
    if (this.clock - this.cooldown[ev] < EVENT_COOLDOWN) return false;
    const own = TRAIT_LINES[this.p.info.trait]?.[ev];
    const list = own && this.p.rng() < 0.7 ? own : LINES[ev];
    this.p.info.say = pick(this.p.rng, list);
    this.lastSaid = this.clock;
    this.cooldown[ev] = this.clock;
    this.sayAge = 0;
    return true;
  }

  /** Advance the mood by dt seconds. */
  step(i: MoodInput, dt: number): void {
    const s = this.p.spec;
    const info = this.p.info;
    this.clock += dt;
    this.sayAge += dt;
    if (info.say && this.sayAge > SAY_SHOW) info.say = '';
    let m = info.mood;
    const c = this.comfort > 0.1 ? this.comfort : 0.1;

    if (i.onFoot) {
      this.onFootTime += dt;
      if (this.onFootTime > ON_FOOT_GRACE) {
        m -= s.onFoot * dt;
        this.say('onFoot');
      }
    } else {
      this.onFootTime = 0;
      // g-forces (as felt: smoothed)
      const raw = Math.sqrt(i.accelLong * i.accelLong + i.accelLat * i.accelLat);
      this.feltG += ((raw < 2.5 ? raw : 2.5) - this.feltG) * (1 - Math.exp(-dt / FELT_G_TAU));
      const g = this.feltG;
      const excess = g - s.gThreshold;
      if (excess > 0) {
        m -= (excess * s.gSens * dt) / c;
        this.harsh += excess * dt;
        if (excess > 0.15) this.say('hardG');
      }
      if (i.speeding) {
        m -= (s.speeding * dt) / c;
        if (s.speeding >= 0.01) this.say('speeding');
      }
      if (i.horn && s.horn > 0) {
        m -= (s.horn * dt) / c;
        this.say('horn');
      }
      // smooth / brisk driving rewards
      const legal = !i.speeding;
      if (i.speed > 3 && g < SMOOTH_G && legal) {
        m += s.smooth * dt * c;
        this.smoothTime += dt;
        if (this.smoothTime > 45 && s.smooth >= 0.003 && m > 0.7) {
          if (this.p.info.trait === 'tourist' ? this.say('chat') : this.say('smooth')) this.smoothTime = 0;
        }
      } else if (g > 0.5) this.smoothTime = 0;
      if (s.brisk > 0 && legal && i.speedLimit > 0 && i.speed > 0.75 * i.speedLimit) m += s.brisk * dt;
      // a hurried passenger hates standing still
      if (i.speed < 1 && i.elapsed > 5) {
        this.stoppedTime += dt;
        if (this.p.info.trait === 'hurry' && this.stoppedTime > 8) {
          m -= 0.004 * dt;
          this.say('stopped');
        }
      } else this.stoppedTime = 0;
    }
    // collisions (count one event per bump; the impact can span a few frames)
    this.impactCool -= dt;
    if (i.impact > IMPACT_MIN && this.impactCool <= 0) {
      m -= Math.min(IMPACT_MAX_LOSS, ((i.impact - IMPACT_MIN * 0.5) * s.impact) / c);
      this.impacts++;
      this.impactCool = 0.6;
      this.say('impact', true);
    }
    if (i.infringements > 0) {
      m -= s.infringement * i.infringements;
      this.infringements += i.infringements;
      this.say('infringement', true);
    }
    if (i.elapsed > i.expected * s.patience) {
      this.late = true;
      m -= s.late * dt;
      this.say('late');
    }
    if (i.away) {
      m -= 0.004 * dt;
      this.say('away');
    }
    info.mood = m < 0 ? 0 : m > 1 ? 1 : m;
  }
}

// ───────────────────────────── outcome ─────────────────────────────

export function starsFromMood(mood: number): number {
  if (mood >= 0.85) return 5;
  if (mood >= 0.65) return 4;
  if (mood >= 0.45) return 3;
  if (mood >= 0.25) return 2;
  return 1;
}

/** Tip (unrounded, local currency) for a fare, from mood × generosity. */
export function tipFor(fare: number, mood: number, p: Passenger): number {
  const f = (mood - 0.4) / 0.6;
  if (f <= 0) return 0;
  return fare * p.spec.generosity * p.generosity * Math.min(1, f);
}

/** Bonus mood at the door for being on time (hurry / VIP care most). */
export function arrivalBonus(trait: FareTrait, onTime: boolean): number {
  if (!onTime) return 0;
  return trait === 'hurry' ? 0.12 : trait === 'vip' ? 0.08 : 0.04;
}

export function receiptComment(m: Mood, stars: number): string {
  const t = m.p.info.trait;
  if (stars >= 5) return t === 'tourist' ? 'Wonderful ride, thank you so much!' : t === 'vip' ? 'Impeccable. I will ask for you again.' : 'Perfect ride, thanks!';
  if (m.impacts > 0 && stars <= 2) return 'You hit something. Twice the stress, half the stars.';
  if (m.infringements > 0 && (t === 'strict' || stars <= 2)) return 'Please learn the traffic rules.';
  if (m.harsh > 0.4 && (t === 'nervous' || t === 'vip')) return 'Far too rough for my taste.';
  if (m.late && (t === 'hurry' || t === 'vip')) return 'Too slow, I’m late now.';
  if (stars === 4) return 'Nice ride.';
  if (stars === 3) return 'It was OK.';
  return 'Not great, to be honest.';
}
