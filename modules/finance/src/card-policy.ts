import type { CardSpendPolicy } from "./card-types.ts";
import type { UpdateSpendPolicyInput } from "./card-service.ts";
import type { WallesterCardLimitsInput, WallesterLimitScope } from "./wallester-transport.ts";

/**
 * WP-SECFIX34 (D-497): hva en endring av kortpolicyen sender til leverandøren, og hva den kan løsne der.
 * Jarvis vet bare det leverandøren har ekkoet (`applied_*`), det innsendingen sendte (`submitted_policy`) og - når ingenting ubekreftet ligger i raden - det Jarvis har bedt om. `requested_*` får derfor aldri et løft
 * før leverandøren har bekreftet det, og en push sender bare det eieren endrer pluss det leverandøren kjennes å ha.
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
  /** Kanalfeltene må sendes med neste push: en sperring leverandøren ikke har ekkoet som av (ikke dikt opp at den er av), eller en tillatt kanal uten ekko. */
  readonly resendChannels: boolean;
}
/** Det en innsending sender (`submitted_policy`, lagret før kallet); `null` = innsendt før kolonnen (den forsiktige regelen gjelder). */
export interface SentPolicy {
  readonly limits: Limits;
  readonly channels: Channels;
}

/** Den strengeste av to grenser (`null` = ingen grense). */
export const strictest = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));

export function sentPolicy(value: unknown): SentPolicy | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const amount = (x: unknown): number | null => (typeof x === "number" ? x : null);
  return {
    limits: { transaction: amount(v["transaction"]), daily: amount(v["daily"]), weekly: amount(v["weekly"]), monthly: amount(v["monthly"]) },
    channels: { atm: v["atm"] === true, online: v["online"] === true, contactless: v["contactless"] === true }
  };
}

/** Det en innsending sender til leverandøren. */
export const sentFromLimits = (l: WallesterCardLimitsInput): SentPolicy => ({
  limits: { transaction: l.transactionLimitOre, daily: l.dailyLimitOre, weekly: l.weeklyLimitOre, monthly: l.monthlyLimitOre },
  channels: { atm: l.atmEnabled, online: l.onlineEnabled, contactless: l.contactlessEnabled }
});

/** Lagret form (`submitted_policy`), den `sentPolicy` leser. */
export const storedSent = (sent: SentPolicy): string => JSON.stringify({ ...sent.limits, ...sent.channels });

/**
 * Grunnlaget for et nytt forsøk når et tidligere har uavklart utfall: det laveste av de to (strengeste grense, kanal på bare om den er på i begge). Leverandøren kan ha kortet fra hvilket som helst av forsøkene,
 * så et nytt forsøk gjør aldri grunnlaget løsere.
 */
export function lowestSent(earlier: SentPolicy | null, now: SentPolicy): SentPolicy {
  if (earlier === null) return now;
  return {
    limits: byKey(LIMIT_KEYS, (k) => strictest(earlier.limits[k], now.limits[k])),
    channels: byKey(CHANNEL_KEYS, (c) => earlier.channels[c] && now.channels[c])
  };
}

export const requestedLimits = (p: CardSpendPolicy): Limits => ({ transaction: p.requested_transaction_limit_ore, daily: p.requested_daily_limit_ore, weekly: p.requested_weekly_limit_ore, monthly: p.requested_monthly_limit_ore });
export const requestedChannels = (p: CardSpendPolicy): Channels => ({ atm: p.requested_atm_enabled, online: p.requested_online_enabled, contactless: p.requested_contactless_enabled });
const appliedLimits = (p: CardSpendPolicy): Limits => ({ transaction: p.applied_transaction_limit_ore, daily: p.applied_daily_limit_ore, weekly: p.applied_weekly_limit_ore, monthly: p.applied_monthly_limit_ore });
const inputLimits = (i: UpdateSpendPolicyInput): KnownLimits => ({ transaction: i.requested_transaction_limit_ore, daily: i.requested_daily_limit_ore, weekly: i.requested_weekly_limit_ore, monthly: i.requested_monthly_limit_ore });
const inputChannels = (i: UpdateSpendPolicyInput): Record<ChannelKey, boolean | undefined> => ({ atm: i.requested_atm_enabled, online: i.requested_online_enabled, contactless: i.requested_contactless_enabled });
const byKey = <K extends string, V>(keys: readonly K[], value: (key: K) => V): Record<K, V> => Object.fromEntries(keys.map((key) => [key, value(key)])) as Record<K, V>;

/** En grense leverandøren kan holde (ønsket, ekkoet eller sendt) kan ikke fjernes: et utelatt felt i PATCH står urørt hos leverandøren. */
export function removesHeldLimit(input: UpdateSpendPolicyInput, current: CardSpendPolicy, sent: SentPolicy | null): boolean {
  const limits = inputLimits(input);
  const requested = requestedLimits(current);
  const applied = appliedLimits(current);
  return LIMIT_KEYS.some((k) => limits[k] === null && [requested[k], applied[k], sent?.limits[k] ?? null].some((value) => value !== null));
}

/**
 * Det leverandøren kjennes å ha. Med et ekko teller det (aldri over det ønskede). Uten ekko teller det innsendingen sendte, der den strengeste av ønsket og sendt gjelder: en endring som kom mens innsendingen
 * pågikk ble aldri sendt. Kort uten lagret sendt policy: `trusted` = `requested_*` bærer bare bekreftede eller strengere verdier (et utkast, eller et kort Jarvis selv sendte inn og ikke endret før pakken);
 * ellers er verdien ukjent, også en tom (en grense «fjernet» før pakken ble utelatt i PATCH og kan stå hos leverandøren), og en kanal uten ekko regnes som av.
 */
export function knownPolicy(policy: CardSpendPolicy, trusted: boolean, sent: SentPolicy | null): KnownPolicy {
  const requested = requestedLimits(policy);
  const applied = appliedLimits(policy);
  const wanted = requestedChannels(policy);
  const echo: Record<ChannelKey, boolean | null> = { atm: policy.applied_atm_enabled, online: policy.applied_online_enabled, contactless: policy.applied_contactless_enabled };
  const channels = byKey(CHANNEL_KEYS, (c) => {
    if (echo[c] !== null) return wanted[c] && echo[c] === true;
    if (sent !== null) return wanted[c] && sent.channels[c];
    return trusted && wanted[c];
  });
  return {
    limits: byKey(LIMIT_KEYS, (k) => {
      const seen = applied[k];
      if (seen !== null) return Math.min(seen, requested[k] ?? seen);
      if (sent !== null) return strictest(requested[k], sent.limits[k]);
      return trusted ? requested[k] : undefined;
    }),
    channels,
    resendChannels: CHANNEL_KEYS.some((c) => (wanted[c] ? echo[c] === null && channels[c] : echo[c] !== false))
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
    scope: hasLimits ? (hasChannels || known.resendChannels ? "all" : "limits") : hasChannels ? "security" : "all",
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
  // Å fjerne en grense leverandøren kan holde er avslått før dette (`removesHeldLimit`), så en `null` her står alltid tom fra før.
  const tightenedLimit = (k: LimitKey): boolean => limits[k] !== undefined && !loosening.has(k);
  const tightenedChannel = (c: ChannelKey): boolean => channels[c] !== undefined && !loosening.has(c);
  return {
    before: {
      limits: byKey(LIMIT_KEYS, (k) => (tightenedLimit(k) ? (limits[k] as number | null) : stored[k])),
      channels: byKey(CHANNEL_KEYS, (c) => (tightenedChannel(c) ? (channels[c] as boolean) : wanted[c]))
    },
    tightened: {
      limits: byKey(LIMIT_KEYS, (k) => (tightenedLimit(k) ? (limits[k] as number | null) : null)),
      channels: byKey(CHANNEL_KEYS, (c) => (tightenedChannel(c) ? (channels[c] as boolean) : true))
    },
    loosened: loosening
  };
}
