/**
 * Shared contracts of the garage / shop (owned by the integrator): "money buys
 * car upgrades, new faster cars, planes".
 */

/** One purchasable thing as the shop screen shows it. */
export interface ShopItemView {
  id: string;
  kind: 'car' | 'upgrade' | 'plane';
  name: string;
  description: string;
  /** price of the next purchase in the local currency, formatted ('' if owned / fully upgraded) */
  priceText: string;
  /** owned (cars, planes) or at least level 1 (upgrades) */
  owned: boolean;
  /** the car / plane currently in use */
  active: boolean;
  /** enough cash for the next purchase */
  affordable: boolean;
  /** upgrades: current / maximum level (cars and planes: 0 / 0) */
  level: number;
  maxLevel: number;
  /** comparison bars, e.g. Speed, Acceleration, Handling, Comfort — value 0..1 */
  stats: { label: string; value: number }[];
  /** why it cannot be bought yet ('' if it can), e.g. 'Needs rank: Intercity' */
  locked: string;
}

export interface GarageView {
  /** formatted cash, e.g. 'CHF 12 480' */
  cashText: string;
  cars: ShopItemView[];
  /** upgrades for the active car */
  upgrades: ShopItemView[];
  planes: ShopItemView[];
}

/** Implemented by the UI: the garage screen (pause menu → Garage). */
export interface GarageUi {
  /** Current shop contents; `buy` purchases the next level / the item, `select` switches to an owned car or plane. */
  setGarage(view: GarageView, actions: { buy(id: string): void; select(id: string): void }): void;
}

/** What the garage needs from the career to take payments. */
export interface Wallet {
  /** cash in the local currency */
  cash(): number;
  /** pay in the local currency; false (and nothing changes) if there is not enough */
  spend(amount: number, reason: string): boolean;
  /** convert a catalogue price in USD to the local currency */
  toLocal(usd: number): number;
  /** currency sign / code */
  currency(): string;
  /** career tier index (0 = Rookie …) for items that need a rank */
  tier(): number;
  tierName(index: number): string;
}
