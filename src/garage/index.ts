/**
 * The garage: cars, upgrades and aircraft the player owns, and the shop.
 */
import { DEFAULT_CAR } from '../core/config';
import type { CarSpec } from '../core/types';
import type { VehicleTuning } from '../vehicle';
import type { GarageView, Wallet } from './types';

export * from './types';

export class Garage {
  /** called after a purchase or selection changed the car in use (the game rebuilds the car) or the aircraft */
  onCarChange: (() => void) | null = null;
  onChange: (() => void) | null = null;

  constructor(_storage?: Storage | null) {}

  /** The career's purse (changes with every game session). */
  setWallet(_wallet: Wallet | null): void {}

  /** Spec, tuning overrides and paint of the car in use (with its upgrades applied). */
  carSpec(): CarSpec {
    return DEFAULT_CAR;
  }
  carTuning(): Partial<VehicleTuning> {
    return {};
  }
  carColor(): number {
    return 0xc81e1e;
  }
  /** id of the aircraft type in use (see AIRCRAFT in src/flight); '' if the player owns none */
  planeId(): string {
    return '';
  }
  /** Effect of the car and its upgrades on passengers and fares. */
  modifiers(): { comfort: number; fareMultiplier: number; tipMultiplier: number } {
    return MODS;
  }
  view(): GarageView {
    return { cashText: '', cars: [], upgrades: [], planes: [] };
  }
  /** Buy an item or the next upgrade level. Returns a message for the player (e.g. 'Not enough cash'). */
  buy(_id: string): { ok: boolean; message: string } {
    return { ok: false, message: '' };
  }
  /** Switch to an owned car or aircraft. */
  select(_id: string): boolean {
    return false;
  }
}

const MODS = { comfort: 1, fareMultiplier: 1, tipMultiplier: 1 };
