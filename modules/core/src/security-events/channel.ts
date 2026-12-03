import { createHash } from "node:crypto";
import {
  SECURITY_CORRELATION_PATTERN, SECURITY_RISK_LEVELS, SECURITY_RULE_IDS, SecurityInstantSchema,
  type SecurityRisk, type SecurityRuleId
} from "@jarvis/contracts";
import type { AlertDeliveryOptions, AlertDeliveryResult, AlertSink, SecurityAlertNotification } from "./alert-sink.ts";
import { monotonicNowMs } from "./rate-limit.ts";

/**
 * WP-MC13a K6 (DV7, HF3 §11.2): UAVHENGIG VARSLINGSKANAL. Varselet til eieren trenger en kanal som er uavhengig av organisasjonstilkoblinger (de kan være brutt, tilbakekalt eller overtatt). Her er kanalen en PORT (`IndependentAlertChannel`) med en
 * leverandørnøytral adapter (`ProviderIndependentAlertChannel`) over en minimal transportport (`AlertTransport`); selve leverandørkallene (Twilio SMS og Telegram, via de EKSISTERENDE comms-/transport-adapterne, ingen ny leverandør eller SDK) ligger i
 * `apps/api/src/security-alert-channel.ts`. Kjernen kjenner ingen leverandør, har ingen nettverkskode og ingen database.
 *
 * KONTAKT OG HEMMELIGHETER (EKSTERN, D-64): mottaker (recovery-kontakt), avsender, konto og nøkkel leses fra MILJØ eller en HEMMELIGHETSLEVERANDØR (`AlertChannelConfigSource`), ALDRI fra tenantens tilkoblingsregister (ingen databasetabell, ingen
 * `ToolGateway`-tilkobling): en revokert eller kompromittert org-tilkobling kan derfor ikke slå kanalen ut. Verdiene pakkes i `RedactedValue`, som gjengis som `[redacted]` i `toJSON`, `toString`, mal-strenger og `util.inspect`, og avdekkes (`reveal()`)
 * kun i selve utsendelsen. Feil er KORTE KODER (`ChannelFailureCode`): aldri leverandørtekst, mottaker eller nøkkel.
 *
 * INNHOLD: en kort, FAST mal (alvor, type, tid, korrelasjons-id): ingen detaljer, ingen tenant, ingen aktør, ingen enhet, ingen hendelses-id. En feilende kanal er aldri stille: `deliver` svarer en feilkode, som recorderen gjør til `health_alert`.
 */

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Verdier som aldri skal gjengis
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const REDACTED = "[redacted]";

/** En verdi som aldri gjengis (telefonnummer, chat-id, konto, nøkkel). `reveal()` er den ENESTE veien ut og brukes kun i utsendelsen. Ingen tegn lekker via JSON, streng, mal-streng, `Object.keys` eller `util.inspect`. */
export class RedactedValue {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
    Object.freeze(this);
  }
  reveal(): string {
    return this.#value;
  }
  toJSON(): string {
    return REDACTED;
  }
  toString(): string {
    return REDACTED;
  }
  valueOf(): string {
    return REDACTED;
  }
  [Symbol.toPrimitive](): string {
    return REDACTED;
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return REDACTED;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kanalvalg og konfigurasjon
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Kanalene som er bygget (begge over eksisterende adaptere): SMS (Twilio) og Telegram. E-post er ikke bygget (ingen e-postadapter finnes; en ekstern e-postleverandør er utenfor denne pakken). */
export const INDEPENDENT_CHANNEL_KINDS = ["sms", "telegram"] as const;
export type IndependentChannelKind = (typeof INDEPENDENT_CHANNEL_KINDS)[number];

/** Navnene konfigurasjonen leses fra (miljø, og samme navn som referanser hos en hemmelighetsleverandør). `JARVIS_SECEVENTS_CHANNEL` velger kanal; usatt = ingen kanal er konfigurert. */
export const SECURITY_ALERT_CHANNEL_ENV = Object.freeze({
  kind: "JARVIS_SECEVENTS_CHANNEL",
  recipient: "JARVIS_SECEVENTS_RECIPIENT",
  sender: "JARVIS_SECEVENTS_SENDER",
  account: "JARVIS_SECEVENTS_ACCOUNT",
  credential: "JARVIS_SECEVENTS_CREDENTIAL"
});
export type SecurityAlertChannelEnvNames = Readonly<Record<keyof typeof SECURITY_ALERT_CHANNEL_ENV, string>>;

export interface IndependentChannelConfig {
  kind: IndependentChannelKind;
  /** SMS: telefonnummer (E.164). Telegram: chat-id. */
  recipient: RedactedValue;
  /** SMS: avsendernummer (E.164). Ikke brukt av Telegram. */
  sender: RedactedValue | null;
  /** SMS: kontoidentifikator hos leverandøren. Ikke brukt av Telegram. */
  account: RedactedValue | null;
  /** SMS: autentiseringsnøkkel. Telegram: bot-nøkkel. */
  credential: RedactedValue;
}

export type ChannelConfigCode =
  | "kind_invalid" | "recipient_missing" | "recipient_invalid" | "sender_missing" | "sender_invalid" | "account_missing" | "account_invalid" | "credential_missing" | "credential_invalid" | "secret_provider_unavailable";

export type ChannelConfigResult =
  | { status: "configured"; config: IndependentChannelConfig }
  | { status: "unconfigured" }
  | { status: "invalid"; code: ChannelConfigCode }
  | { status: "unavailable"; code: ChannelConfigCode };

export interface AlertChannelConfigSource {
  /** Kaster aldri (en feil er `unavailable`). Leses ved HVER utsendelse, så rotasjon av nøkkel/kontakt virker uten omstart. */
  resolve(): Promise<ChannelConfigResult>;
}

const E164 = /^\+[1-9][0-9]{6,14}$/;
const TELEGRAM_CHAT_ID = /^-?[0-9]{5,20}$/;
const ACCOUNT_ID = /^[A-Za-z0-9]{10,64}$/;
/**
 * Nøkkelens FORM per kanal (stram: den limes inn i en URL-sti (Telegram) eller en Basic-header (Twilio), så tegn utenfor formen avvises i stedet for å sendes): Telegram er `<bot-id>:<hemmelighet>` med tall før kolonet og URL-trygge tegn etter,
 * Twilio er en alfanumerisk token (autentiseringsnøkkel eller API-nøkkelens hemmelighet). Aldri blank, aldri multilinje, aldri mellomrom.
 */
const TELEGRAM_CREDENTIAL = /^[0-9]{5,15}:[A-Za-z0-9_-]{20,100}$/;
const TWILIO_CREDENTIAL = /^[A-Za-z0-9]{20,64}$/;

/** Rå verdier -> validert konfigurasjon. Ingen verdi gjengis i resultatet ved feil (kun en kode). */
export function parseChannelConfig(get: (name: keyof typeof SECURITY_ALERT_CHANNEL_ENV) => string | undefined | null): ChannelConfigResult {
  const text = (name: keyof typeof SECURITY_ALERT_CHANNEL_ENV): string | undefined => {
    const v = get(name);
    // En `.env`-linje eller en hemmelighetsverdi har gjerne en etterfølgende linjeskift/blank: kun ytre blanke tegn fjernes (en blank inni verdien avvises av formatkontrollen under).
    const trimmed = typeof v === "string" ? v.trim() : "";
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const kind = text("kind");
  if (kind === undefined) return { status: "unconfigured" };
  if (!(INDEPENDENT_CHANNEL_KINDS as readonly string[]).includes(kind)) return { status: "invalid", code: "kind_invalid" };
  const recipient = text("recipient");
  if (recipient === undefined) return { status: "invalid", code: "recipient_missing" };
  if (!(kind === "sms" ? E164 : TELEGRAM_CHAT_ID).test(recipient)) return { status: "invalid", code: "recipient_invalid" };
  const credential = text("credential");
  if (credential === undefined) return { status: "invalid", code: "credential_missing" };
  if (!(kind === "sms" ? TWILIO_CREDENTIAL : TELEGRAM_CREDENTIAL).test(credential)) return { status: "invalid", code: "credential_invalid" };
  let sender: RedactedValue | null = null;
  let account: RedactedValue | null = null;
  if (kind === "sms") {
    const s = text("sender");
    if (s === undefined) return { status: "invalid", code: "sender_missing" };
    if (!E164.test(s)) return { status: "invalid", code: "sender_invalid" };
    const a = text("account");
    if (a === undefined) return { status: "invalid", code: "account_missing" };
    if (!ACCOUNT_ID.test(a)) return { status: "invalid", code: "account_invalid" };
    sender = new RedactedValue(s);
    account = new RedactedValue(a);
  }
  return { status: "configured", config: { kind: kind as IndependentChannelKind, recipient: new RedactedValue(recipient), sender, account, credential: new RedactedValue(credential) } };
}

/**
 * Kilde 1: MILJØ (verdier i prosessens miljø; på NAS ligger de i `.env`, utenfor databasen og utenfor tilkoblingsregisteret). Miljøobjektet holdes i et ÆRLIG privat felt (`#`): en kilde som havner i en logglinje, `util.inspect`
 * eller `JSON.stringify` viser aldri verdiene.
 */
export class EnvAlertChannelConfigSource implements AlertChannelConfigSource {
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #names: SecurityAlertChannelEnvNames;
  constructor(env: Readonly<Record<string, string | undefined>>, names: SecurityAlertChannelEnvNames = SECURITY_ALERT_CHANNEL_ENV) {
    this.#env = env;
    this.#names = names;
  }
  resolve(): Promise<ChannelConfigResult> {
    return Promise.resolve(parseChannelConfig((name) => this.#env[this.#names[name]]));
  }
}

/** Kilde 2: HEMMELIGHETSLEVERANDØR bak en liten port (`get(ref)`; samme form som verktøygatewayens `SecretProvider`, uten at kjernen importerer den). Samme navn som referanser. En kastet feil er `unavailable`, aldri et unntak. */
export class SecretProviderAlertChannelConfigSource implements AlertChannelConfigSource {
  readonly #provider: { get(ref: string): Promise<string | null | undefined> };
  readonly #names: SecurityAlertChannelEnvNames;
  constructor(provider: { get(ref: string): Promise<string | null | undefined> }, names: SecurityAlertChannelEnvNames = SECURITY_ALERT_CHANNEL_ENV) {
    this.#provider = provider;
    this.#names = names;
  }
  async resolve(): Promise<ChannelConfigResult> {
    const values: Partial<Record<keyof typeof SECURITY_ALERT_CHANNEL_ENV, string | null | undefined>> = {};
    try {
      for (const name of Object.keys(this.#names) as Array<keyof typeof SECURITY_ALERT_CHANNEL_ENV>) values[name] = await this.#provider.get(this.#names[name]);
    } catch {
      return { status: "unavailable", code: "secret_provider_unavailable" };
    }
    return parseChannelConfig((name) => values[name]);
  }
}

/** Prøver kildene i rekkefølge: den første `configured` vinner; `invalid` STOPPER kjeden (en feilkonfigurert kilde skal ikke skjules av en neste); `unconfigured`/`unavailable` prøver neste. */
export class ChainedAlertChannelConfigSource implements AlertChannelConfigSource {
  constructor(private readonly sources: readonly AlertChannelConfigSource[]) {}
  async resolve(): Promise<ChannelConfigResult> {
    let unavailable: ChannelConfigResult | null = null;
    for (const source of this.sources) {
      let result: ChannelConfigResult;
      try {
        result = await source.resolve();
      } catch {
        result = { status: "unavailable", code: "secret_provider_unavailable" };
      }
      if (result.status === "configured" || result.status === "invalid") return result;
      if (result.status === "unavailable") unavailable = result;
    }
    return unavailable ?? { status: "unconfigured" };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Melding og mal
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type IndependentAlertMessage =
  | { kind: "alert"; severity: SecurityRisk; type: SecurityRuleId; occurred_at: string; correlation_id: string | null }
  | { kind: "test"; occurred_at: string };

const SEVERITY_LABEL: Readonly<Record<SecurityRisk, string>> = { low: "LAV", medium: "MIDDELS", high: "HOY", critical: "KRITISK" };
/** Antall hex-tegn av sporingsreferansen i meldingen (48 bit: nok til å finne saken igjen, for lite til å bære noe produsenten har skrevet). */
const REF_HEX_LENGTH = 12;

/** Sporingsreferansen i SMS-en: de første 12 hex-tegnene av sha256 over korrelasjons-id-en. ALDRI produsentens egen tekst: en domenelignende streng i en id når aldri eierens telefon (B LOW 3), og referansen kan slås opp av eieren ved å hashe id-en. */
export function independentAlertRef(correlationId: string): string {
  return createHash("sha256").update(correlationId, "utf8").digest("hex").slice(0, REF_HEX_LENGTH);
}

/** Kaster `message_invalid` (en kode) hvis meldingen ikke er i lukket form. Meldingen består kun av lukkede verdier (alvor, regel-ID), et kanonisk tidspunkt og en regex-låst korrelasjons-id. */
export class IndependentAlertMessageError extends Error {
  readonly code = "message_invalid";
  constructor() {
    super("independent_alert_message_invalid");
    this.name = "IndependentAlertMessageError";
  }
}

/**
 * Den FASTE malen (ren ASCII fra GSM-7-grunntabellen: én SMS-del, ingen tegn som tar to plasser; én linje; ingen detaljer som kan lekke): `JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: 2026-12-03T06:00:00Z; ref: <12 hex>`.
 * `ref` er «-» uten korrelasjon, ellers de 12 første hex-tegnene av sha256 over korrelasjons-id-en (aldri id-en selv: den er skrevet av en produsent). Lengste mulige melding er 118 tegn (godt under grensen på 160). Testvarselet har sin egen faste
 * tekst og ber ikke om noen handling.
 */
export function renderIndependentAlertText(message: IndependentAlertMessage): string {
  if (typeof message !== "object" || message === null || typeof message.occurred_at !== "string" || !SecurityInstantSchema.safeParse(message.occurred_at).success) throw new IndependentAlertMessageError();
  const time = `${message.occurred_at.slice(0, 19)}Z`;
  if (message.kind === "test") return `JARVIS SIKKERHETSVARSEL; TEST av varslingskanalen; tid: ${time}; ingen handling kreves`;
  if (message.kind !== "alert") throw new IndependentAlertMessageError();
  if (!(SECURITY_RISK_LEVELS as readonly string[]).includes(message.severity) || !(SECURITY_RULE_IDS as readonly string[]).includes(message.type)) throw new IndependentAlertMessageError();
  let ref = "-";
  if (message.correlation_id !== null) {
    if (typeof message.correlation_id !== "string" || !SECURITY_CORRELATION_PATTERN.test(message.correlation_id)) throw new IndependentAlertMessageError();
    ref = independentAlertRef(message.correlation_id);
  }
  return `JARVIS SIKKERHETSVARSEL; alvor: ${SEVERITY_LABEL[message.severity]}; type: ${message.type}; tid: ${time}; ref: ${ref}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Port og adapter
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Lukket feilvokabular (kort kode; passer `notify_last_error` i databasen). Aldri leverandørtekst, mottaker eller nøkkel. */
export const CHANNEL_FAILURE_CODES = [
  "channel_not_configured", "channel_config_invalid", "channel_config_unavailable", "channel_transport_missing", "transport_rejected", "transport_unreachable", "transport_outcome_unknown", "transport_error", "message_invalid", "delivery_rate_limited"
] as const;
export type ChannelFailureCode = (typeof CHANNEL_FAILURE_CODES)[number];

export type ChannelSendResult = { ok: true } | { ok: false; code: ChannelFailureCode };

export interface ChannelSelfTestResult {
  ok: boolean;
  /** Kanaltypen som ble testet (null hvis ingen er konfigurert). Aldri mottaker, konto eller nøkkel. */
  kind: IndependentChannelKind | null;
  code: ChannelFailureCode | null;
  tested_at: string;
}

/** Valgfritt avbruddssignal for én sending: kanalen gir det videre til transporten, som avbryter selve leverandørkallet (ikke bare slutter å vente). */
export interface ChannelSendOptions {
  signal?: AbortSignal;
}

/** Porten: send ÉN korthetsvarsling til eierens recovery-kontakt, og test kanalen FØR produksjon. Begge kaster aldri. */
export interface IndependentAlertChannel {
  send(message: IndependentAlertMessage, options?: ChannelSendOptions): Promise<ChannelSendResult>;
  selfTest(): Promise<ChannelSelfTestResult>;
}

export interface AlertTransportRequest {
  recipient: string;
  /** SMS: avsender. Telegram: null. */
  sender: string | null;
  /** SMS: konto. Telegram: null. */
  account: string | null;
  text: string;
}
/**
 * Transportporten, strukturelt kompatibel med de eksisterende adapterne (comms `ChannelAdapter.send` og Telegram-transporten) via en tynn innpakning i `apps/api`. Kontrakt: KASTER ALDRI; svarer en lukket kode.
 * `transport_outcome_unknown` betyr at meldingen KAN ha gått ut (aldri en vanlig feil som inviterer til blind retry uten at det er akseptert: utboksen prøver igjen, og en dobbel melding er bedre enn ingen).
 * `options.signal` er avbruddssignalet for sendingen: transporten MÅ la det avbryte leverandørkallet (et avbrudd gir `transport_outcome_unknown`, aldri en stille fullføring etter at kalleren har gitt opp).
 */
export interface AlertTransport {
  send(request: AlertTransportRequest, credential: string, options?: ChannelSendOptions): Promise<{ ok: true } | { ok: false; code: ChannelFailureCode }>;
}

const FAILURE_CODES: ReadonlySet<string> = new Set(CHANNEL_FAILURE_CODES);
const sanitizeCode = (code: unknown): ChannelFailureCode => (typeof code === "string" && FAILURE_CODES.has(code) ? (code as ChannelFailureCode) : "transport_error");

export interface ProviderIndependentAlertChannelOptions {
  source: AlertChannelConfigSource;
  transports: Partial<Record<IndependentChannelKind, AlertTransport>>;
  /** Millisekunder siden epoke (tidspunktet i testvarselet og resultatet). Injiserbar. */
  now?: () => number;
}

/** Kanalens beredskap uten at noe sendes: aldri en verdi, kun status og en kort kode. */
export type ChannelStatus =
  | { status: "configured"; kind: IndependentChannelKind }
  | { status: "unconfigured" }
  | { status: "invalid" | "unavailable"; code: ChannelConfigCode };

export class ProviderIndependentAlertChannel implements IndependentAlertChannel {
  private readonly now: () => number;
  constructor(private readonly options: ProviderIndependentAlertChannelOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  /** Er kanalen klar? Leser konfigurasjonen (som ved en sending) og sender ingenting. Kaster aldri. Brukes av oppstartsloggen: en kanal som ikke er klar skal ikke være en overraskelse først når et varsel skal ut. */
  async status(): Promise<ChannelStatus> {
    let resolved: ChannelConfigResult;
    try {
      resolved = await this.options.source.resolve();
    } catch {
      resolved = { status: "unavailable", code: "secret_provider_unavailable" };
    }
    if (resolved.status === "configured") return { status: "configured", kind: resolved.config.kind };
    if (resolved.status === "unconfigured") return { status: "unconfigured" };
    return { status: resolved.status, code: resolved.code };
  }

  async send(message: IndependentAlertMessage, options?: ChannelSendOptions): Promise<ChannelSendResult> {
    return (await this.sendInternal(message, options?.signal)).result;
  }

  async selfTest(): Promise<ChannelSelfTestResult> {
    const at = this.instant();
    const sent = await this.sendInternal({ kind: "test", occurred_at: at });
    return { ok: sent.result.ok, kind: sent.kind, code: sent.result.ok ? null : sent.result.code, tested_at: at };
  }

  /** Et kanonisk tidspunkt fra klokken; en ødelagt klokke (NaN) gir epoke i stedet for et unntak (kanalen kaster aldri). */
  private instant(): string {
    try {
      return new Date(this.now()).toISOString();
    } catch {
      return new Date(0).toISOString();
    }
  }

  private async sendInternal(message: IndependentAlertMessage, signal?: AbortSignal): Promise<{ result: ChannelSendResult; kind: IndependentChannelKind | null }> {
    let text: string;
    try {
      text = renderIndependentAlertText(message);
    } catch {
      return { result: { ok: false, code: "message_invalid" }, kind: null };
    }
    let resolved: ChannelConfigResult;
    try {
      resolved = await this.options.source.resolve();
    } catch {
      resolved = { status: "unavailable", code: "secret_provider_unavailable" };
    }
    if (resolved.status === "unconfigured") return { result: { ok: false, code: "channel_not_configured" }, kind: null };
    if (resolved.status === "invalid") return { result: { ok: false, code: "channel_config_invalid" }, kind: null };
    if (resolved.status === "unavailable") return { result: { ok: false, code: "channel_config_unavailable" }, kind: null };
    const { config } = resolved;
    const transport = this.options.transports[config.kind];
    if (transport === undefined) return { result: { ok: false, code: "channel_transport_missing" }, kind: config.kind };
    try {
      // Verdiene avdekkes KUN her, rett før utsendelsen, og holdes ikke i noe objekt, logg eller feil.
      const request = { recipient: config.recipient.reveal(), sender: config.sender?.reveal() ?? null, account: config.account?.reveal() ?? null, text };
      const outcome = signal === undefined ? await transport.send(request, config.credential.reveal()) : await transport.send(request, config.credential.reveal(), { signal });
      if (outcome.ok === true) return { result: { ok: true }, kind: config.kind };
      return { result: { ok: false, code: sanitizeCode(outcome.code) }, kind: config.kind };
    } catch {
      return { result: { ok: false, code: "transport_error" }, kind: config.kind };
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// AlertSink over den uavhengige kanalen
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface IndependentChannelAlertSinkOptions {
  channel: IndependentAlertChannel;
  /** GRUNNBUDSJETT: høyst så mange meldinger per time over kanalen (standard 30, 1-10 000). Tak for middels/lav; høy og kritisk har reserver UTOVER dette. Eierens telefon og regningen er ikke et sted en flom skal få lande. */
  maxPerHour?: number;
  /** Reserve (standard 10, 0-10 000) som KUN høy og kritisk kan bruke: taket for høy er `maxPerHour` + denne. Lavalvor kan aldri bruke den. */
  highReservePerHour?: number;
  /** Ekstra reserve (standard 10, 0-10 000) som KUN kritisk kan bruke: taket for kritisk er `maxPerHour` + begge reservene. */
  criticalReservePerHour?: number;
  /** Delbudsjett per tenant for middels/lav (standard 10 per time, 1-10 000): én tenants storm kan aldri tømme det globale. */
  perTenantLowPerHour?: number;
  /** Delbudsjett per tenant for høy (standard 15 per time, 1-10 000). To tenants kan ikke tømme høy-taket alene (2 x 15 < 40). */
  perTenantHighPerHour?: number;
  /** Delbudsjett per tenant for kritisk (standard 20 per time, 1-10 000). To tenants kan ikke tømme det kritiske taket alene (2 x 20 < 50). */
  perTenantCriticalPerHour?: number;
  /**
   * FØRSTE-VARSEL-RESERVEN for kritiske (NF-2; standard 10 per time, 0-10 000, 0 slår den av): en tenant som ikke selv er støyende (høyst `firstAlertsPerTenantPerHour` forskjellige kritiske varsler lagt frem siste time) kan overskride det kritiske taket med
   * inntil så mange plasser per time, delt av alle slike tenants. Støyende tenants kan aldri bruke den, så en storm i andre tenants kan ikke holde et tenants første kritiske varsel ute. Lavalvor bruker den aldri.
   */
  firstAlertReserveCriticalPerHour?: number;
  /** Samme for høye varsler mot høy-taket (standard 5 per time, 0-10 000, egen pulje: høy tar aldri plassene til kritiske). */
  firstAlertReserveHighPerHour?: number;
  /** Hvor mange forskjellige varsler av en klasse en tenant kan ha lagt frem siste time og fortsatt regnes som «ny» (standard 2, 1-10 000). Er også det høyeste antallet første-varsel-plasser én tenant kan bruke per klasse og time. */
  firstAlertsPerTenantPerHour?: number;
  /** Millisekunder (monoton klokke i standard; injiserbar i tester). Standard er IKKE veggklokken: et hopp i systemtiden hverken holder plasser lenger eller gir ekstra rom (NF-8). */
  now?: () => number;
}

type BudgetClass = "low" | "high" | "critical";
const BUDGET_WINDOW_MS = 3_600_000;
const budgetClass = (severity: SecurityRisk): BudgetClass => (severity === "critical" ? "critical" : severity === "high" ? "high" : "low");
/** Høyst så mange (tenant, klasse)-nøkler følges for «ny»-regelen før utløpte ryddes bort (hver nøkkel har høyst `firstAlertsPerTenantPerHour + 1` oppføringer, så minnet er begrenset). */
const PRESENTED_KEYS_SOFT_LIMIT = 4_096;

interface BudgetSlot {
  at: number;
  tenant: string;
  cls: BudgetClass;
  alertId: string;
  /** Plassen er tatt av første-varsel-reserven (utover klassetaket). */
  overdraft: boolean;
  /** Utfallet var ukjent (meldingen kan ha gått ut): plassen holdes, men høyst ÉN slik plass per varsel per vindu (NF-8). */
  unknown: boolean;
}

function boundedBudget(name: string, value: number | undefined, fallback: number, min: number): number {
  const v = value ?? fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > 10_000) throw new RangeError(`independent_channel_sink_${name}_invalid`);
  return v;
}

/**
 * `AlertSink` som sender varselet over den uavhengige kanalen. Både `notify_security_channel` og `notify_owner` går hit (ingen annen kanal er bygget; en egen eier-kanal er hook-/UI-pakken). Meldingen er den faste malen: alvor, regel-type, tid, korrelasjons-id.
 *
 * TIMEBUDSJETT (alvorsbevisst og rettferdig; standardene gir tak 30/40/50 per time, delbudsjett 10/15/20 per tenant og en første-varsel-reserve på 5 høye og 10 kritiske):
 *  - tredelte tak: middels og lav stopper på grunnbudsjettet (30), høy kan i tillegg bruke høy-reserven (taket 40), kritisk kan i tillegg bruke kritisk-reserven (taket 50). Lavalvor kan ALDRI bruke en reserve, så en lavalvor-flom lar alltid plass igjen til et kritisk varsel;
 *  - delbudsjett per tenant og klasse: én tenants storm (30 enhetsendringer, 150 innloggingsfeil) kan høyst ta sitt delbudsjett, og to tenants kan ikke tømme et tak alene (2 x 10 < 30, 2 x 15 < 40, 2 x 20 < 50);
 *  - FØRSTE-VARSEL-RESERVE (NF-2): taket gjelder støyende tenants. En tenant som IKKE er støyende i klassen (høyst `firstAlertsPerTenantPerHour` = 2 forskjellige varsler av klassen lagt frem siste time) kan overskride klassetaket med inntil 10 kritiske og 5 høye plasser per time
 *    (egne puljer, delt av alle slike tenants, høyst 2 per tenant og klasse). Antall støyende tenants er uten betydning: en tenant med flere varsler enn det kan aldri bruke reserven, så et tenants FØRSTE kritiske (og høye) varsel i vinduet leveres selv når taket er fullt av andre tenants' støy.
 *    Lavalvor bruker den aldri. Grensen er ærlig: bruker mer enn 10 (5) ulike tenants hver sin første plass samme time, må de neste vente på at plasser utløper (utsatt, aldri tapt). Maks per time er derfor 50 + 10 + 5 = 65;
 *  - en avvisning gir `delivery_rate_limited`: en UTSETTELSE (recorderen teller den ikke som et forsøk og prøver igjen ved neste sveip), aldri en feil og aldri et tap. Kanalen nås ikke og ingen plass brukes.
 * Vinduet er glidende og nøyaktig én time (alder lik vinduet er utløpt), regnet på en MONOTON klokke i standard (NF-8: veggklokken kan hoppe). En mislykket sending frigir plassen (det ble ikke sendt); et UKJENT utfall beholder den (meldingen kan ha gått ut),
 * men høyst ÉN slik plass per varsel per vindu (NF-8: et leverandøravbrudd brenner ikke en ny plass per forsøk). Plassen reserveres SYNKRONT før kanalen kalles, så samtidige leveranser aldri overstiger taket.
 * Tilstanden (plasser og «ny»-regnskapet) er i minnet: en omstart nullstiller den (som rate-limit-telleren, runbook §7).
 */
export class IndependentChannelAlertSink implements AlertSink {
  private readonly ceilings: Readonly<Record<BudgetClass, number>>;
  private readonly perTenant: Readonly<Record<BudgetClass, number>>;
  private readonly firstAlertReserve: Readonly<Record<BudgetClass, number>>;
  private readonly firstAlertsPerTenant: number;
  private readonly now: () => number;
  private sent: BudgetSlot[] = [];
  /** (klasse|tenant) -> de nyeste forskjellige varslene lagt frem siste time (høyst `firstAlertsPerTenant + 1`; mer enn `firstAlertsPerTenant` betyr «støyende»). */
  private readonly presented = new Map<string, Array<{ id: string; seen: number }>>();
  private nextPrune = PRESENTED_KEYS_SOFT_LIMIT;
  constructor(private readonly options: IndependentChannelAlertSinkOptions) {
    const base = boundedBudget("max_per_hour", options.maxPerHour, 30, 1);
    const highReserve = boundedBudget("high_reserve_per_hour", options.highReservePerHour, 10, 0);
    const criticalReserve = boundedBudget("critical_reserve_per_hour", options.criticalReservePerHour, 10, 0);
    this.ceilings = { low: base, high: base + highReserve, critical: base + highReserve + criticalReserve };
    this.perTenant = {
      low: boundedBudget("per_tenant_low_per_hour", options.perTenantLowPerHour, 10, 1),
      high: boundedBudget("per_tenant_high_per_hour", options.perTenantHighPerHour, 15, 1),
      critical: boundedBudget("per_tenant_critical_per_hour", options.perTenantCriticalPerHour, 20, 1)
    };
    this.firstAlertReserve = {
      low: 0,
      high: boundedBudget("first_alert_reserve_high_per_hour", options.firstAlertReserveHighPerHour, 5, 0),
      critical: boundedBudget("first_alert_reserve_critical_per_hour", options.firstAlertReserveCriticalPerHour, 10, 0)
    };
    this.firstAlertsPerTenant = boundedBudget("first_alerts_per_tenant_per_hour", options.firstAlertsPerTenantPerHour, 2, 1);
    this.now = options.now ?? monotonicNowMs;
  }

  async deliver(notification: SecurityAlertNotification, options?: AlertDeliveryOptions): Promise<AlertDeliveryResult> {
    // Et signal som allerede er avbrutt: ingenting sendes og ingen plass brukes.
    if (options?.signal?.aborted === true) return { ok: false, code: "delivery_timeout" };
    const nowMs = this.now();
    this.sent = this.sent.filter((s) => nowMs - s.at < BUDGET_WINDOW_MS);
    const cls = budgetClass(notification.severity);
    const tenant = notification.scope.kind === "org" ? `org:${notification.scope.tenant_id}` : "platform";
    // Hvert varsel som legges frem teller i tenantens «ny»-regnskap, også de som avvises (en tenant med mange ventende varsler er støyende selv om ingen av dem er sendt ennå).
    const fresh = cls === "low" ? false : this.present(tenant, cls, notification.alert_id, nowMs);
    if (this.sent.filter((s) => s.tenant === tenant && s.cls === cls).length >= this.perTenant[cls]) return { ok: false, code: "delivery_rate_limited" };
    let overdraft = false;
    if (this.sent.length >= this.ceilings[cls]) {
      // Klassetaket er nådd: bare en tenant som ikke er støyende kan bruke første-varsel-reserven (egen pulje per klasse, høyst `firstAlertsPerTenant` per tenant).
      if (!fresh || !this.firstAlertSlotOpen(tenant, cls)) return { ok: false, code: "delivery_rate_limited" };
      overdraft = true;
    }
    const slot: BudgetSlot = { at: nowMs, tenant, cls, alertId: notification.alert_id, overdraft, unknown: false };
    this.sent.push(slot);
    let result: ChannelSendResult;
    try {
      result = await this.options.channel.send(
        { kind: "alert", severity: notification.severity, type: notification.rule_id, occurred_at: notification.occurred_at, correlation_id: notification.correlation_id },
        options?.signal === undefined ? undefined : { signal: options.signal }
      );
    } catch {
      result = { ok: false, code: "transport_error" };
    }
    if (result.ok) return { ok: true };
    // Et mislykket forsøk frigir plassen (det ble ikke sendt): ellers ville en kanal som er nede spist hele timebudsjettet. Et UKJENT utfall beholder plassen (meldingen kan ha gått ut), men høyst ÉN slik
    // plass per varsel per vindu: et leverandøravbrudd (5xx, tidsavbrudd) skal ikke brenne en ny plass for hvert forsøk på samme varsel (NF-8).
    if (result.code === "transport_outcome_unknown" && !this.sent.some((s) => s !== slot && s.unknown && s.alertId === slot.alertId)) {
      slot.unknown = true;
    } else {
      const idx = this.sent.indexOf(slot);
      if (idx >= 0) this.sent.splice(idx, 1);
    }
    return { ok: false, code: result.code };
  }

  /**
   * Registrerer at varselet er lagt frem for sinken, og svarer om tenanten fortsatt er «ny» i klassen: høyst `firstAlertsPerTenant` FORSKJELLIGE varsler lagt frem siste time (samme varsel på nytt telles ikke dobbelt; en time uten fremlegg nullstiller regnskapet).
   * Beholder høyst `firstAlertsPerTenant + 1` oppføringer (de sist sette): nok til å vite at tenanten er støyende, med begrenset minne.
   */
  private present(tenant: string, cls: BudgetClass, alertId: string, nowMs: number): boolean {
    const key = `${cls}|${tenant}`;
    const kept = (this.presented.get(key) ?? []).filter((e) => nowMs - e.seen < BUDGET_WINDOW_MS);
    const known = kept.find((e) => e.id === alertId);
    if (known !== undefined) {
      known.seen = nowMs;
    } else {
      kept.push({ id: alertId, seen: nowMs });
      if (kept.length > this.firstAlertsPerTenant + 1) {
        let oldest = 0;
        for (let i = 1; i < kept.length; i += 1) if ((kept[i] as { seen: number }).seen < (kept[oldest] as { seen: number }).seen) oldest = i;
        kept.splice(oldest, 1);
      }
    }
    this.presented.set(key, kept);
    if (this.presented.size > this.nextPrune) {
      // Rydder utløpte nøkler når regnskapet har vokst over grensen; neste opprydding først når det er dobbelt så stort som det som er igjen (amortisert: aldri en gjennomgang per kall).
      for (const [k, entries] of this.presented) if (!entries.some((e) => nowMs - e.seen < BUDGET_WINDOW_MS)) this.presented.delete(k);
      this.nextPrune = Math.max(PRESENTED_KEYS_SOFT_LIMIT, this.presented.size * 2);
    }
    return kept.length <= this.firstAlertsPerTenant;
  }

  /** Er det en ledig første-varsel-plass for tenanten i klassen? Puljen er delt av alle tenants (høyst `firstAlertReserve[cls]` plasser per time), og én tenant kan høyst ha `firstAlertsPerTenant` av dem. */
  private firstAlertSlotOpen(tenant: string, cls: BudgetClass): boolean {
    const limit = this.firstAlertReserve[cls];
    if (limit <= 0) return false;
    let all = 0;
    let own = 0;
    for (const s of this.sent) {
      if (!s.overdraft || s.cls !== cls) continue;
      all += 1;
      if (s.tenant === tenant) own += 1;
    }
    return all < limit && own < this.firstAlertsPerTenant;
  }
}

/** Kjører kanaltesten og lar kalleren skrive resultatet (ok/feil, aldri innhold) til sitt eget spor. Kaster aldri: en feil i `record` gjør ikke testresultatet ugyldig (det returneres uansett). */
export async function runChannelSelfTest(args: { channel: IndependentAlertChannel; record?: (result: ChannelSelfTestResult) => Promise<void> }): Promise<ChannelSelfTestResult> {
  let result: ChannelSelfTestResult;
  try {
    result = await args.channel.selfTest();
  } catch {
    result = { ok: false, kind: null, code: "transport_error", tested_at: new Date(0).toISOString() };
  }
  if (args.record !== undefined) {
    try {
      await args.record(result);
    } catch {
      /* resultatet står uansett i returverdien; sporet er kallerens ansvar */
    }
  }
  return result;
}
