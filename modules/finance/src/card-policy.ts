import type { CardSpendPolicy } from "./card-types.ts";
import type { UpdateSpendPolicyInput } from "./card-service.ts";
import type { WallesterCardLimitsInput, WallesterLimitScope } from "./wallester-transport.ts";

/**
 * WP-SECFIX34 (D-497): hva en endring av kortpolicyen sender til leverandøren, og hva den kan løsne der.
 * Jarvis vet bare det leverandøren har ekkoet (`applied_*`) og - når ingenting ubekreftet ligger i raden - det Jarvis har bedt om. `requested_*` får derfor aldri et løft før leverandøren har bekreftet det, og en
 * push sender bare det eieren endrer pluss det leverandøren kjennes å ha.
 */

export type LimitKey = "transaction" | "daily" | "weekly" | "monthly";
export type ChannelKey = "atm" | "online" | "contactless";
export const LIMIT_KEYS: readonly LimitKey[] = ["transaction", "daily", "weekly", "monthly"];
export const CHANNEL_KEYS: readonly ChannelKey[] = ["atm", "online", "contactless"];
const PERIOD_KEYS: readonly LimitKey[] = ["daily", "weekly", "monthly"];

export type Limits = Record<LimitKey, number | null>;
export type Channels = Record<ChannelKey, boolean>;
/** Det LAVESTE leverandøren kan ha pr grense: et tall, `null` = aldri satt (ubegrenset), `undefined` = ukjent. */
export type KnownLimits = Record<LimitKey, number | null | undefined>;
export interface KnownPolicy {
  readonly limits: KnownLimits;
  readonly channels: Channels;
  /** En kanal leverandøren har ekkoet på, men eieren siden har bedt om å få av: sperringen er uavklart og sendes på nytt med neste push. */
  readonly unconfirmedBlock: boolean;
}

export const requestedLimits = (p: CardSpendPolicy): Limits => ({ transaction: p.requested_transaction_limit_ore, daily: p.requested_daily_limit_ore, weekly: p.requested_weekly_limit_ore, monthly: p.requested_monthly_limit_ore });
export const requestedChannels = (p: CardSpendPolicy): Channels => ({ atm: p.requested_atm_enabled, online: p.requested_online_enabled, contactless: p.requested_contactless_enabled });
const appliedLimits = (p: CardSpendPolicy): Limits => ({ transaction: p.applied_transaction_limit_ore, daily: p.applied_daily_limit_ore, weekly: p.applied_weekly_limit_ore, monthly: p.applied_monthly_limit_ore });
const inputLimits = (i: UpdateSpendPolicyInput): KnownLimits => ({ transaction: i.requested_transaction_limit_ore, daily: i.requested_daily_limit_ore, weekly: i.requested_weekly_limit_ore, monthly: i.requested_monthly_limit_ore });
const inputChannels = (i: UpdateSpendPolicyInput): Record<ChannelKey, boolean | undefined> => ({ atm: i.requested_atm_enabled, online: i.requested_online_enabled, contactless: i.requested_contactless_enabled });
const byKey = <K extends string, V>(keys: readonly K[], value: (key: K) => V): Record<K, V> => Object.fromEntries(keys.map((key) => [key, value(key)])) as Record<K, V>;

/**
 * Det leverandøren kjennes å ha. `trusted` = `requested_*` bærer bare bekreftede eller strengere verdier (et utkast, et kort sendt inn og aldri endret, eller bare endret av denne koden). Ellers teller kun ekkoet:
 * en verdi uten ekko er ukjent, også en tom (en grense «fjernet» før pakken ble utelatt i PATCH og kan stå hos leverandøren), og en kanal uten ekko regnes som av.
 */
export function knownPolicy(policy: CardSpendPolicy, trusted: boolean): KnownPolicy {
  const requested = requestedLimits(policy);
  const applied = appliedLimits(policy);
  const wanted = requestedChannels(policy);
  const echo: Record<ChannelKey, boolean | null> = { atm: policy.applied_atm_enabled, online: policy.applied_online_enabled, contactless: policy.applied_contactless_enabled };
  return {
    limits: byKey(LIMIT_KEYS, (k) => {
      const seen = applied[k];
      if (seen !== null) return Math.min(seen, requested[k] ?? seen);
      return trusted ? requested[k] : undefined;
    }),
    channels: byKey(CHANNEL_KEYS, (c) => (echo[c] !== null ? wanted[c] && echo[c] === true : trusted && wanted[c])),
    unconfirmedBlock: CHANNEL_KEYS.some((c) => !wanted[c] && echo[c] === true)
  };
}

/** Kan verdien løsne noe leverandøren har? En ukjent verdi regnes alltid som en mulig løsning; å «fjerne» en ukjent sender ingenting. */
const loosens = (value: number | null | undefined, known: number | null | undefined): boolean => {
  if (value === undefined || known === null) return false;
  if (value === null) return known !== undefined;
  return known === undefined || value > known;
};

export interface PushPlan {
  readonly scope: WallesterLimitScope;
  /** Det som sendes: det eieren endrer, ellers det leverandøren kjennes å ha. Ukjent og uendret utelates. */
  readonly payload: WallesterCardLimitsInput;
  /** Feltene som kan løsne noe hos leverandøren. Tom = ren innstramming. */
  readonly loosening: ReadonlySet<LimitKey | ChannelKey>;
  readonly touchesPeriod: boolean;
  /** En periodegrense settes uten at Jarvis vet hva leverandøren har: hele den nye rammen må telle. */
  readonly setsUnknownPeriod: boolean;
}

export function planPush(input: UpdateSpendPolicyInput, known: KnownPolicy): PushPlan {
  const limits = inputLimits(input);
  const channels = inputChannels(input);
  const hasLimits = LIMIT_KEYS.some((k) => limits[k] !== undefined);
  const hasChannels = CHANNEL_KEYS.some((c) => channels[c] !== undefined);
  const limit = (k: LimitKey): number | null => {
    const value = limits[k];
    return value !== undefined ? value : (known.limits[k] ?? null);
  };
  const channel = (c: ChannelKey): boolean => channels[c] ?? known.channels[c];
  return {
    scope: hasLimits ? (hasChannels || known.unconfirmedBlock ? "all" : "limits") : hasChannels ? "security" : "all",
    payload: {
      transactionLimitOre: limit("transaction"), dailyLimitOre: limit("daily"), weeklyLimitOre: limit("weekly"), monthlyLimitOre: limit("monthly"),
      atmEnabled: channel("atm"), onlineEnabled: channel("online"), contactlessEnabled: channel("contactless")
    },
    loosening: new Set<LimitKey | ChannelKey>([...LIMIT_KEYS.filter((k) => loosens(limits[k], known.limits[k])), ...CHANNEL_KEYS.filter((c) => channels[c] === true && !known.channels[c])]),
    touchesPeriod: PERIOD_KEYS.some((k) => limits[k] !== undefined),
    setsUnknownPeriod: PERIOD_KEYS.some((k) => limits[k] !== undefined && limits[k] !== null && known.limits[k] === undefined)
  };
}

/** Ønsket policy slik eieren ba om den (det gitte, ellers det som står). */
export function mergedPolicy(input: UpdateSpendPolicyInput, current: CardSpendPolicy): { limits: Limits; channels: Channels } {
  const limits = inputLimits(input);
  const channels = inputChannels(input);
  const stored = requestedLimits(current);
  const wanted = requestedChannels(current);
  return {
    limits: byKey(LIMIT_KEYS, (k) => (limits[k] !== undefined ? (limits[k] as number | null) : stored[k])),
    channels: byKey(CHANNEL_KEYS, (c) => channels[c] ?? wanted[c])
  };
}

/** Hvordan en endring skrives til «ønsket» rundt leverandørkallet. */
export interface RequestedWrites {
  /** Skrevet før kallet: det som strammer eller er uendret. */
  readonly before: { readonly limits: Limits; readonly channels: Channels };
  /** Feltene skrevet før kallet med ny verdi - de eneste et ukjent utfall holder på den strengeste verdien av (`null`/`true` = ikke skrevet). */
  readonly tightened: { readonly limits: Limits; readonly channels: Channels };
  /** Løsningene, skrevet først når leverandøren har bekreftet dem. */
  readonly loosened: ReadonlySet<LimitKey | ChannelKey>;
}

export function requestedWrites(input: UpdateSpendPolicyInput, current: CardSpendPolicy, loosening: ReadonlySet<LimitKey | ChannelKey>): RequestedWrites {
  const limits = inputLimits(input);
  const channels = inputChannels(input);
  const stored = requestedLimits(current);
  const wanted = requestedChannels(current);
  // En fjernet grense (null) utelates i PATCH og står fortsatt hos leverandøren: den skrives derfor aldri som fjernet på et sendt kort.
  const removed = (k: LimitKey): boolean => limits[k] === null;
  const tightenedLimit = (k: LimitKey): boolean => limits[k] !== undefined && !removed(k) && !loosening.has(k);
  const tightenedChannel = (c: ChannelKey): boolean => channels[c] !== undefined && !loosening.has(c);
  return {
    before: {
      limits: byKey(LIMIT_KEYS, (k) => (tightenedLimit(k) ? (limits[k] as number) : stored[k])),
      channels: byKey(CHANNEL_KEYS, (c) => (tightenedChannel(c) ? (channels[c] as boolean) : wanted[c]))
    },
    tightened: {
      limits: byKey(LIMIT_KEYS, (k) => (tightenedLimit(k) ? (limits[k] as number) : null)),
      channels: byKey(CHANNEL_KEYS, (c) => (tightenedChannel(c) ? (channels[c] as boolean) : true))
    },
    loosened: new Set([...loosening].filter((key) => !(LIMIT_KEYS.includes(key as LimitKey) && removed(key as LimitKey))))
  };
}
