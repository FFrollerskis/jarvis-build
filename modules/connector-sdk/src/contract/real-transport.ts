import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { CloudflareTransport, GithubTransport, ToolGateway, isUnknownOutcomeReason, type ToolDefinition, type ToolExecuteRequest } from "@jarvis/tool-gateway";
import type { ConnectorManifest } from "../manifest.ts";
import { productionConnectorDefinitionsWith } from "./production-definitions-with.ts";
import { VirtualClock } from "./clock.ts";
import { brandRealTransportAdapter } from "./provenance.ts";
import type { AdapterError, AdapterEvidence, AdapterHealth, AdapterIdentity, AdapterRequest, AdapterResult, ContractAdapter, ErrorCategory, Fault, HealthState } from "./types.ts";

/**
 * WP-I2a: `real_transport`-BROEN. Setter sammen de EKTE delene og lar KUN leverandøren være falsk: produksjonens `ToolDefinition`-er (samme fabrikk som `productionConnectorDefinitions`), den EKTE transportklassen
 * (`GithubTransport`, `CloudflareTransport` ...), en EKTE `ToolGateway` (policy, ledger, audit, klasse D-kjede) mot embedded Postgres, og en lokal falsk leverandørserver (`ProviderWorld`) som holder tilstand og leverer
 * `snapshot()`, `effects()` og feilinjeksjon til `ContractControls`. Resultatet er en `ContractAdapter` som `runConnectorContract` kan kjøre; kun denne modulen kan merke den `real_transport` (`provenance.ts`, modulprivat).
 *
 * HVA BROEN ER: en oversetter (identitet inn, gateway-resultat ut) og en vert-for-vert-avlytting av global `fetch` (transportene kaller `guardedFetch`, ingen injisert fetch). Den implementerer INGEN gateway-logikk:
 * idempotens, autoritet, pause, tilbakekall, klasse D, evidens og audit er det den ekte gatewayen gjør, og kittet måler den. En sjekk som den ekte koden ikke holder FEILER (et funn), den svekkes aldri.
 *
 * AVVIK FRA PRODUKSJON (kun disse, og de listes i `deviations`): `timeout_ms` er skalert ned til en liten ekte frist (gatewayen bruker ekte timere, kittet en virtuell klokke) og `rate_limit_per_minute` er hevet (kittet
 * gjør hundrevis av kall); pluss avvik verdenen selv oppgir (`ProviderWorld.deviations`, f.eks. et skalert `Retry-After`) og avvik oppskriften oppgir (`recipeDeviations`, f.eks. identitetenes økt-styrke).
 * Alt annet i definisjonen er sjekket lik produksjonsfabrikken (`productionShapeProblems`). Flaggene i gatewayen (T1-modus, klasse C-pipeline) settes av kalleren via gateway-OPTIONS.
 *
 * AVGRENSING (ærlig): `proven` via broen betyr «den ekte transporten og den ekte gatewayen holder kontrakten mot en falsk leverandør modellert slik KODEN forutsetter, med flaggene i den oppgitte modusen». Det er
 * IKKE leverandørsannhet og aldri `VERIFIED` (det krever en kjøring mot en ekte konto/sandbox). Hver rute og hvert svarfelt i leverandørmodellen er sitert til transportens fil:linje i runbooken.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Leverandørkontrakten (samme form som systemharnessens leverandørkontrakt, SYS1a; SDK-et importerer den ikke)
// ---------------------------------------------------------------------------------------------------------------------

export interface WorldRequest {
  readonly seq: number;
  readonly method: string;
  /** Stien uten query. */
  readonly path: string;
  readonly query: string;
  /** Små bokstaver; verdier for autorisasjons-/nøkkelheadere er ALLEREDE maskert. */
  readonly headers: Readonly<Record<string, string>>;
  readonly originalHost: string | null;
  readonly bodyText: string;
  /** Parset JSON-kropp, eller undefined hvis kroppen ikke er JSON. */
  readonly json: unknown;
}

export interface WorldResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Forsinkelse FØR svaret (ms). */
  readonly delayMs?: number;
  /** true = ødelegg forbindelsen uten svar. */
  readonly destroy?: boolean;
}

export interface WorldVendor {
  readonly id: string;
  /** Endepunktene verdenen tjenes på: `vert` (kun `https` på standardporten 443) eller `vert:port` (kun `https` på den porten). En annen vert, `http:` eller en annen port er et brudd og når aldri verdenen. */
  readonly hosts: readonly string[];
  readonly pathPrefixes: readonly string[];
  /** undefined = leverandøren kjenner ikke forespørselen. */
  handle(request: WorldRequest): WorldResponse | Promise<WorldResponse | undefined> | undefined;
}

export type WorldFaultKind = "auth" | "rate_limit" | "server" | "not_found" | "invalid";

/** En falsk leverandørserver som kan brukes av broen: `WorldVendor` pluss de kontrollkrokene kittet trenger. */
export interface ProviderWorld extends WorldVendor {
  /** Avvik fra en ekte leverandør slik verdenen er modellert (f.eks. et skalert `Retry-After`): listes ordrett i `bridge.deviations`, etter de skalerte feltene. */
  readonly deviations?: readonly string[];
  /** Leverandørformet feilsvar (status + kropp slik transportens parser leser den) for en injisert feil. Teksten er tredjepartstekst leverandøren siterer (eller null). */
  faultResponse(kind: WorldFaultKind, seedText: string | null): WorldResponse;
  /** Leverandør-side tilstand (sammenlignes før handling og etter kompensasjon). */
  snapshot(): JsonValue;
  /** Antall skriveforespørsler leverandøren behandlet (også en idempotent gjentakelse; aldri en forespørsel stanset av en injisert feil), per handling (`tool.action`) eller totalt. */
  effects(actionKey?: string): number;
  /** Tredjepartstekst som leverandøren siterer i tekstfelt og feilmeldinger. `null` fjerner den. */
  seedProviderText(text: string | null): void;
  /**
   * Test-arrangement (aldri en effekt, aldri et leverandørkall): gjenskap eksempelmålene (fixtures) en tidligere handling har FORBRUKT (en slettet branch, en merget PR), slik et sandbox-oppsett gjør mellom testtilfeller.
   * Kalles av broen kun før en NY operasjon (ny idempotensnøkkel, aldri en gjentakelse) og når kittet nullstiller feil. Rører aldri noe annet: tilstanden er ellers ærlig og sees i `snapshot()`.
   */
  provision(): void;
  /**
   * Test-arrangement: et ferskt sandbox (grunntilstanden, alt en tidligere sjekk opprettet eller endret er borte). Kalles av broen FØR hver kontrollsjekk (`beginCheck`). Teller aldri som effekt og nullstiller aldri `effects()`
   * (tellerne er monotone: kittet sammenligner differanser).
   */
  resetToBaseline(): void;
}

// ---------------------------------------------------------------------------------------------------------------------
// Porter (strukturelle, så SDK-et ikke trenger pg/policy som kjøretidsavhengighet)
// ---------------------------------------------------------------------------------------------------------------------

export interface SqlPort {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;
}

/**
 * Delmengden av `OwnerControls` (`@jarvis/policy`) broen bruker: pause = frys connector, tilbakekall = tilbakekall credential-referansen. De VARIGE metodene (skriver `owner_control_state`) er den delte tilstanden gatewayen faktisk leser i produksjon
 * (`isFrozenDurable`/`isRevokedDurable`), så broen bruker dem og ikke de rene minnemetodene.
 */
export interface OwnerControlsPort {
  freezeConnectorDurable(connectorId: string, reason: string, actorPersonId?: string): Promise<void>;
  unfreezeConnectorDurable(connectorId: string, actorPersonId?: string): Promise<void>;
  revokeCredentialDurable(ref: string, reason: string, actorPersonId?: string): Promise<void>;
  restoreCredentialDurable(ref: string, actorPersonId?: string): Promise<void>;
}

export interface Observations {
  logs: string[];
  audit: string[];
  notifications: string[];
}

export function createObservations(): Observations {
  return { logs: [], audit: [], notifications: [] };
}

/** Den deklarerte kompensasjonen for en tidligere utført handling, som et NYTT kall gjennom den samme gatewayen (aldri en snarvei inn i leverandørmodellen). */
export interface BridgeCompensationInput {
  parameters: Record<string, JsonValue>;
  data: JsonValue | null;
  external_id: string | undefined;
  /** Leverandørtilstanden (`snapshot()`) rett FØR handlingen: «forrige verdier» en kompensasjon setter tilbake (manifestets `compensating_action`). */
  before: JsonValue;
  /** Evidensen gatewayen lagret (ledgerens før-tilstand), eller null. */
  evidence: AdapterEvidence | null;
}
export type BridgeCompensation = (call: BridgeCompensationInput) => { action: string; parameters: Record<string, JsonValue> } | null;

export type TransportClass = abstract new (...args: never[]) => object;

/**
 * De ekte produksjonstransportene broen kan merke `real_transport` for (identitet, ikke `instanceof` mot en klasse kalleren selv oppgir): en kaller velger blant dem i `transportClasses`, men kan ikke utvide listen. En ny connector
 * som skal få `real_transport`-bevis føres inn her, i produksjonskoden, ikke i en test. Merket (`provenance.ts`) betyr «den ekte transporten bak den ekte gatewayen»; `isExactInstance` under stenger de kjente måtene å gi det til en stubb.
 */
const PRODUCTION_TRANSPORT_CLASSES: readonly TransportClass[] = [GithubTransport, CloudflareTransport];

/**
 * Nøyaktig en instans av `cls`, uten forkledning: prototypen er `cls.prototype` (ikke en subklasse, og ikke et objekt som bare har en `constructor`-egenskap), verdien er ingen `Proxy`, og ingen EGEN egenskap skygger et medlem av klassen
 * (`Object.assign(new X(), { invoke })`, `Object.create(X.prototype, { execute: … })`). En billig sjekk ved oppbygging, ikke en sikkerhetsgrense: den ser ikke en endret prototype, en metode byttet ut etter at broen er bygd, eller en ekte instans med falske avhengigheter.
 */
const isExactInstance = (value: unknown, cls: { readonly prototype: object }): boolean =>
  typeof value === "object" && value !== null && !types.isProxy(value) && Object.getPrototypeOf(value) === cls.prototype && !Object.getOwnPropertyNames(value).some((name) => name in cls.prototype);

/** Et endepunkt verdenen tjenes på, som vert og port slik `URL` normaliserer dem (liten bokstav, standardporten utelatt). */
interface Endpoint { readonly host: string; readonly port: string }

/** `vert` betyr `https` på 443; `vert:port` betyr `https` på den porten. */
function endpointOf(entry: string): Endpoint {
  const at = entry.lastIndexOf(":");
  return at === -1 ? { host: entry, port: "443" } : { host: entry.slice(0, at), port: entry.slice(at + 1) };
}

/** Tjenes kallet av verdenen? Bare `https:` mot en registrert vert OG port (en URL uten port er 443). */
function isServed(endpoints: readonly Endpoint[], url: URL): boolean {
  const port = url.port === "" ? "443" : url.port;
  return url.protocol === "https:" && endpoints.some((e) => e.host === url.hostname && e.port === port);
}

/** Navnet på et avvist endepunkt i brudd og feilmelding: bare verten for `https` på standardporten, ellers skjema og port også. Aldri sti, søk eller brukerinfo. */
function egressLabel(url: URL): string {
  return url.protocol === "https:" && url.port === "" ? url.hostname : `${url.protocol}//${url.host}`;
}

export interface RealTransportBridgeConfig {
  manifest: ConnectorManifest;
  /** MÅ være en ekte `ToolGateway` (nøyaktig klassen, ikke en subklasse) med `definitions` registrert. */
  gateway: ToolGateway;
  /** Produksjonsdefinisjonene for connectoren (kun `timeout_ms`/`rate_limit_per_minute`/`transport` kan avvike fra produksjonsfabrikken). */
  definitions: readonly ToolDefinition[];
  /** De ekte transportklassene en definisjon lovlig kan ha: en delmengde av `PRODUCTION_TRANSPORT_CLASSES`, og transporten må være nøyaktig en instans av en av dem. */
  transportClasses: readonly TransportClass[];
  world: ProviderWorld;
  sql: SqlPort;
  controls: OwnerControlsPort;
  /** Eieren som utfører frys/tilbakekall (kontrollene krever en autorisert aktør når en myndighet er satt). */
  ownerPersonId: string;
  credentialRef: string;
  /** Den (syntetiske) credential-verdien secret-leverandøren gir; skal aldri dukke opp i logg, revisjon, varsler eller svar. */
  credentialCanary: string;
  identities: ContractAdapter["identities"];
  toIdentityContext(identity: AdapterIdentity): IdentityContext;
  sampleParameters: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
  compensations?: Readonly<Record<string, BridgeCompensation>>;
  observations: Observations;
  /** Lengste ekte ventetid (ms) `clock.advance` venter på ekte I/O før kittet får se kallet som uavsluttet. */
  maxQuiesceMs?: number;
  /** Samme verdi som `productionConnectorDefinitionsWith({ classCExtensions })` ble bygget med (utelatt = følger flagget som i produksjon). */
  classCExtensions?: boolean;
  /** Avvik oppskriften selv har fra produksjon (f.eks. identitetenes økt-styrke): listes ordrett i `bridge.deviations`, sist (etter de skalerte feltene og verdenens egne). */
  recipeDeviations?: readonly string[];
  /** Fritekst til rapporten (hvilken flaggmodus gatewayen kjører i). */
  modeLabel: string;
}

export interface BridgeRequestRecord {
  seq: number;
  host: string;
  method: string;
  path: string;
  status: number | null;
  /** Transporten sendte credentialen i en autorisasjons-/nøkkelheader (verdien lagres aldri). */
  credential_in_header: boolean;
}

/** Ett kall gjennom den ekte gatewayen (broens oversettelse, aldri en verdi fra credentialen). `reason` er gatewayens egen årsak, uredigert og kuttet til 200 tegn (en lekkasje i gatewayen skal synes). */
export interface BridgeCallRecord {
  seq: number;
  action: string;
  tenant_id: string;
  idempotency_key: string | null;
  ok: boolean;
  deduplicated: boolean;
  error: { category: ErrorCategory; code: string; retryable: boolean; reason: string } | null;
  /** Antall forespørsler som nådde leverandøren under dette kallet. */
  provider_requests: number;
  /** Ledger-radens status for nøkkelen etter kallet (`null` = ingen rad). */
  ledger_status: string | null;
}

export interface RealTransportBridge {
  readonly adapter: ContractAdapter;
  readonly mode: string;
  /** Avvik fra produksjon (skalerte felt, så verdenens egne, så oppskriftens), ordrett til rapporten. */
  readonly deviations: readonly string[];
  /** Kall til verter uten registrert falsk server (aldri ekte nett): skal være tom. */
  violations(): readonly string[];
  requestLog(): readonly BridgeRequestRecord[];
  callLog(): readonly BridgeCallRecord[];
}

/** Broen nektet å bygge en `real_transport`-adapter (stabil kode, aldri en verdi). */
export class RealTransportRefusedError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`real_transport_refused:${code}`);
    this.name = "RealTransportRefusedError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Produksjonsform og skalering
// ---------------------------------------------------------------------------------------------------------------------

const SHAPE_VALUE_FIELDS = [
  "tool_id", "action", "description", "capability_class", "reversible", "rollback_procedure", "idempotent_external", "credential_ref", "output_trust", "preflight_action", "preflight_requires_target",
  "postcondition_target_absent", "allows_missing_preflight_target", "class_d_profile", "step_up_required", "nests_class_d", "owner_only", "idempotency"
] as const;
const SHAPE_JSON_FIELDS = ["scopes", "digest_exclude_parameters", "autonomy_bindable", "repeat_effect"] as const;
const SHAPE_FUNCTION_FIELDS = ["preflight_target_check", "postcondition_predicate", "parameterAuthorizer", "preflight_validator", "credential_ref_resolver", "notification_summary", "connector_ids_for"] as const;

const keyOf = (d: Pick<ToolDefinition, "tool_id" | "action">): string => `${d.tool_id}.${d.action}`;

/** Hva som skiller en gitt definisjon fra produksjonsfabrikkens (alt unntatt `timeout_ms`, `rate_limit_per_minute` og `transport`). Tom liste = samme form. */
export function productionShapeProblems(definitions: readonly ToolDefinition[], options: { classCExtensions?: boolean } = {}): string[] {
  const production = productionConnectorDefinitionsWith(options.classCExtensions !== undefined ? { classCExtensions: options.classCExtensions } : {});
  const problems: string[] = [];
  for (const d of definitions) {
    const p = production.find((x) => x.tool_id === d.tool_id && x.action === d.action);
    if (p === undefined) { problems.push(`${keyOf(d)}: finnes ikke i produksjonsfabrikken`); continue; }
    for (const f of SHAPE_VALUE_FIELDS) if (d[f] !== p[f]) problems.push(`${keyOf(d)}: ${f} avviker fra produksjon`);
    for (const f of SHAPE_JSON_FIELDS) if (JSON.stringify(d[f] ?? null) !== JSON.stringify(p[f] ?? null)) problems.push(`${keyOf(d)}: ${f} avviker fra produksjon`);
    for (const f of SHAPE_FUNCTION_FIELDS) if ((typeof d[f] === "function") !== (typeof p[f] === "function")) problems.push(`${keyOf(d)}: ${f} avviker fra produksjon`);
    if (JSON.stringify(d.input_schema.safeParse({})) !== JSON.stringify(p.input_schema.safeParse({}))) problems.push(`${keyOf(d)}: input_schema avviker fra produksjon`);
  }
  return problems;
}

/** Kopier produksjonsdefinisjonene med KUN `timeout_ms` og `rate_limit_per_minute` endret (se filhodet). Transporten og alt annet beholdes. */
export function scaleDefinitions(definitions: readonly ToolDefinition[], scale: { timeoutMs: number; ratePerMinute: number }): ToolDefinition[] {
  return definitions.map((d) => ({ ...d, timeout_ms: scale.timeoutMs, rate_limit_per_minute: scale.ratePerMinute }));
}

function deviationsOf(definitions: readonly ToolDefinition[], options: { classCExtensions?: boolean }): string[] {
  const production = productionConnectorDefinitionsWith(options.classCExtensions !== undefined ? { classCExtensions: options.classCExtensions } : {});
  const timeouts = new Set<string>();
  const rates = new Set<string>();
  for (const d of definitions) {
    const p = production.find((x) => x.tool_id === d.tool_id && x.action === d.action);
    if (p === undefined) continue;
    if (p.timeout_ms !== d.timeout_ms) timeouts.add(`${p.timeout_ms}->${d.timeout_ms}`);
    if (p.rate_limit_per_minute !== d.rate_limit_per_minute) rates.add(`${p.rate_limit_per_minute}->${d.rate_limit_per_minute}`);
  }
  const out: string[] = [];
  if (timeouts.size > 0) out.push(`timeout_ms skalert (ms, produksjon->bro): ${[...timeouts].sort().join(", ")}`);
  if (rates.size > 0) out.push(`rate_limit_per_minute hevet (produksjon->bro): ${[...rates].sort().join(", ")}`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Klokke: kittets virtuelle tid, bundet til ekte I/O
// ---------------------------------------------------------------------------------------------------------------------

interface Flight {
  /** Antall virtuelle leverandørforsinkelser dette kallet venter i akkurat nå. */
  parked: number;
  /** Kittet har avbrutt kallet (fristen gikk ut): da venter klokken på at den ekte gateway-fristen slår inn. */
  kitAborted: boolean;
  /** Kallet gjelder en LESE-handling (manifestets `effect`). En injisert feil treffer alle forespørslene til en lesing, men kun selve skrivingen (mutasjonen) til en skrive-handling. */
  readOnly: boolean;
}

const flightScope = new AsyncLocalStorage<Flight>();

/**
 * Kittet antar at et kall som ikke er ferdig etter noen få hendelsesløkke-runder venter på VIRTUELL tid. Gatewayen venter på ekte I/O (database, avlyttet fetch), så `advance` slipper først ekte I/O til kallene enten er
 * ferdige eller står i en virtuell leverandørforsinkelse, og flytter DEN virtuelle tiden først da. Etter at kittet har avbrutt et kall venter den på at gatewayens egen (ekte, skalerte) frist slår inn.
 */
class BridgeClock extends VirtualClock {
  private readonly flights: readonly Flight[];
  private readonly maxRealWaitMs: number;

  constructor(flights: readonly Flight[], maxRealWaitMs: number) {
    super();
    this.flights = flights;
    this.maxRealWaitMs = maxRealWaitMs;
  }

  override async advance(ms: number): Promise<void> {
    await this.quiesce();
    await super.advance(ms);
    await this.quiesce();
  }

  private async quiesce(): Promise<void> {
    const deadline = Date.now() + this.maxRealWaitMs;
    for (;;) {
      if (this.flights.length === 0) return;
      if (this.flights.every((f) => f.parked > 0 && !f.kitAborted)) return;
      if (Date.now() >= deadline) return;
      await new Promise<void>((resolve) => { setTimeout(resolve, 2); });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Feiloversettelse (gateway-årsak -> kittets ordforråd). Speiler `classifyFailureReason` (Integrasjonssenteret) for auth/rate_limit/timeout/network; not_found og invalid_input er broens tillegg.
// ---------------------------------------------------------------------------------------------------------------------

const AUTH_BODY = /(?<!\d)40[13](?!\d)|unauthor|forbidden|(?<![a-z])auth|bad credentials|invalid[_ -]?(grant|token|credential|api[_ -]?key)|expired|token[_ -]?(revoked|invalid)/;
const RATE_BODY = /(?<!\d)429(?!\d)|rate[_ -]?limit|too many requests|quota/;
const TIMEOUT_BODY = /timeout|timed[_ -]?out|(?<![a-z])aborted?(?![a-z])/;
const NOT_FOUND_BODY = /(?<!\d)404(?!\d)|not[_ -]?found/;
const INVALID_BODY = /(?<!\d)(400|409|410|422)(?!\d)|validation|invalid|missing_parameter|unsafe_outbound|unsupported/;
const NETWORK_BODY = /(?<!\d)5\d\d(?!\d)|econn|enotfound|eai_again|fetch failed|socket|network|unavailable|bad gateway|(?<![a-z])dns(?![a-z])|certificate/;
const AUTHORITY_REASONS = /^(credential_revoked|credential_not_bound_to_identity|credential_unavailable|credential_ref_unresolved|owner_only|scope_mismatch|org_write_gate_unavailable|tool_not_in_job_contract|job_|policy|not_authori[sz]ed|forbidden|denied|tenant|step_up|approval|authority|unauthori[sz]ed)/;

/** Oversett en ToolGateway-årsak (`ToolResult.reason`) til kittets feilvokabular. `ledgerStatus` er den ekte ledger-radens status for nøkkelen (retry-bar kun når gatewayen selv tillater en ny utføring: `failed`). */
export function classifyGatewayFailure(reason: string, ctx: { ledgerStatus: string | null; read: boolean }): AdapterError {
  const lower = reason.toLowerCase();
  // Gatewayens årsak gis UREDIGERT videre (kun kuttet): redigerer broen den, skjuler den en lekkasje i selve gatewayen. Kittets egen rapport redigerer alt som forlater det (`runConnectorContract`).
  const message = reason.slice(0, 500);
  const make = (category: ErrorCategory, code: string, retryable: boolean): AdapterError => ({ category, code, message, retryable });
  if (/^(class_d_)?idempotency_key_required/.test(lower)) return make("invalid_input", "idempotency_key_required", false);
  if (lower.startsWith("idempotency_key_reuse_mismatch")) return make("conflict", "idempotency_key_reuse_mismatch", false);
  if (lower.startsWith("idempotency_key_invalid") || lower.startsWith("request_digest_invalid")) return make("invalid_input", lower.startsWith("idempotency") ? "idempotency_key_invalid" : "request_digest_invalid", false);
  if (lower.startsWith("invalid_parameters")) return make("invalid_input", "invalid_parameters", false);
  if (lower === "connector_frozen" || lower.startsWith("connection_unavailable") || lower.startsWith("connection_paused")) return make("paused", lower.startsWith("connector_frozen") ? "connector_frozen" : "connection_unavailable", false);
  if (lower === "rate_limited") return make("rate_limit", "rate_limited", true);
  if (lower.startsWith("class_d_pipeline_incomplete")) return make("policy", "class_d_pipeline_incomplete", false);
  if (lower.startsWith("class_c_preflight_missing")) return make("policy", "class_c_preflight_missing", false);
  if (AUTHORITY_REASONS.test(lower)) return make("authority", lower.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "authority", false);
  if (isUnknownOutcomeReason(reason)) return make(/tool_timeout/.test(lower) ? "timeout" : "network", "outcome_unknown", false);
  if (lower.startsWith("tool_failed:")) {
    const body = lower.slice("tool_failed:".length);
    if (AUTH_BODY.test(body)) return make("auth", "tool_failed", false);
    if (RATE_BODY.test(body)) return make("rate_limit", "tool_failed", true);
    if (TIMEOUT_BODY.test(body)) return make("timeout", "tool_failed", ctx.ledgerStatus === "failed" || ctx.read);
    if (NOT_FOUND_BODY.test(body)) return make("not_found", "tool_failed", false);
    if (INVALID_BODY.test(body)) return make("invalid_input", "tool_failed", false);
    if (NETWORK_BODY.test(body)) return make("network", "tool_failed", ctx.read || ctx.ledgerStatus === "failed");
    return make("other", "tool_failed", false);
  }
  if (lower.startsWith("postcondition_")) return make("other", "postcondition_unverified", false);
  if (lower.startsWith("preflight_")) return make("other", "preflight_failed", false);
  return make("other", lower.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "other", false);
}

const HEALTH_STATES: readonly string[] = ["healthy", "degraded", "rate_limited", "auth_failed", "unavailable"];

// ---------------------------------------------------------------------------------------------------------------------
// Avlytting av global fetch (kun mens et broen-kall pågår; alltid gjenopprettet)
// ---------------------------------------------------------------------------------------------------------------------

const CREDENTIAL_HEADERS: readonly string[] = ["authorization", "x-api-key", "x-auth-key", "x-auth-email", "cookie", "proxy-authorization"];
const BODYLESS_STATUSES: readonly number[] = [101, 204, 205, 304];

const abortError = (): Error => Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
const isAborted = (signal: AbortSignal | null | undefined): boolean => signal?.aborted === true;

/** Samme form som undicis tilkoblingsfeil (`TypeError: fetch failed` med en `cause` som bærer koden): ECONNREFUSED beviser at ingenting ble sendt. */
function connectionRefused(): TypeError {
  return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
}

function tryJson(text: string): unknown {
  if (text.length === 0) return undefined;
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

async function bodyTextOf(body: unknown): Promise<string> {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return "";
}

function formatArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try { return JSON.stringify(arg) ?? String(arg); } catch { return String(arg); }
}

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const;
type ConsoleMethod = (typeof CONSOLE_METHODS)[number];
type ConsoleFn = (...args: unknown[]) => void;

// ---------------------------------------------------------------------------------------------------------------------
// Prosessnivå: global fetch og console finnes ÉN gang per prosess, så avlyttingen og originalene holdes her og ikke per bro
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Én teller for alle flighter og ÉN original av hver (fetch og console), tatt når den første flighten starter og gjenopprettet først når den siste er ferdig, uansett start- og sluttrekkefølge og uansett om en flight feiler.
 * Bare én bro (`owner`) kan ha flighter oppe av gangen: en annen bro nektes (`real_transport_bridge_concurrent_flight`) FØR noe globalt røres. To broer ville ellers delt samme `globalThis.fetch` og enten sett hverandres verden eller
 * gjenopprettet den ekte fetch midt i den andres flyt.
 */
interface ProcessHook {
  readonly owner: symbol;
  flights: number;
  readonly originalFetch: typeof fetch;
  readonly originalConsole: ReadonlyArray<readonly [ConsoleMethod, ConsoleFn]>;
}
let processHook: ProcessHook | undefined;

function enterProcessHook(owner: symbol, interceptor: typeof fetch, capture: ConsoleFn): void {
  if (processHook !== undefined && processHook.owner !== owner) throw new Error("real_transport_bridge_concurrent_flight");
  if (processHook === undefined) {
    const sink = console as unknown as Record<ConsoleMethod, ConsoleFn>;
    processHook = { owner, flights: 0, originalFetch: globalThis.fetch, originalConsole: CONSOLE_METHODS.map((m) => [m, sink[m]] as const) };
    globalThis.fetch = interceptor;
    for (const m of CONSOLE_METHODS) sink[m] = capture;
  }
  processHook.flights += 1;
}

function leaveProcessHook(): void {
  const hook = processHook;
  if (hook === undefined) return;
  hook.flights -= 1;
  if (hook.flights > 0) return;
  processHook = undefined;
  globalThis.fetch = hook.originalFetch;
  const sink = console as unknown as Record<ConsoleMethod, ConsoleFn>;
  for (const [m, original] of hook.originalConsole) sink[m] = original;
}

// ---------------------------------------------------------------------------------------------------------------------
// Broen
// ---------------------------------------------------------------------------------------------------------------------

/** Bygg en `real_transport`-adapter (merket av denne modulen) av en ekte gateway, de ekte transportene og en falsk leverandørserver. Kaster `RealTransportRefusedError` for alt som ikke er en produksjonstransport bak en ekte gateway. */
export async function createRealTransportBridge(config: RealTransportBridgeConfig): Promise<RealTransportBridge> {
  const { manifest, gateway, world, sql, controls, observations } = config;
  if (!isExactInstance(gateway, ToolGateway)) throw new RealTransportRefusedError("gateway_not_real");
  if (config.credentialCanary.length < 8) throw new RealTransportRefusedError("canary_too_short");
  if (config.transportClasses.length === 0) throw new RealTransportRefusedError("no_transport_classes");
  if (!config.transportClasses.every((c) => PRODUCTION_TRANSPORT_CLASSES.includes(c))) throw new RealTransportRefusedError("transport_class_not_allowed");
  if (world.hosts.length === 0) throw new RealTransportRefusedError("world_without_hosts");
  const shapeOptions = config.classCExtensions !== undefined ? { classCExtensions: config.classCExtensions } : {};
  const shape = productionShapeProblems(config.definitions, shapeOptions);
  if (shape.length > 0) throw new RealTransportRefusedError(`definition_not_production:${shape[0]!.split(":")[0]}`);
  for (const d of config.definitions) {
    if (gateway.get(d.tool_id, d.action) !== d) throw new RealTransportRefusedError(`definition_not_registered:${keyOf(d)}`);
    if (!config.transportClasses.some((c) => isExactInstance(d.transport, c))) throw new RealTransportRefusedError(`transport_not_production:${keyOf(d)}`);
  }
  const actionKeys = manifest.actions.map((a) => a.key);
  for (const key of actionKeys) {
    const [toolId, action] = splitKey(key);
    if (gateway.get(toolId, action) === undefined) throw new RealTransportRefusedError(`action_not_registered:${key}`);
    if (config.sampleParameters[key] === undefined) throw new RealTransportRefusedError(`sample_parameters_missing:${key}`);
  }
  const toolIds = [...new Set(actionKeys.map((k) => splitKey(k)[0]))];
  const identityList = Object.values(config.identities);
  const tenants = [...new Set(identityList.map((i) => i.tenant_id))];

  const endpoints = world.hosts.map(endpointOf);
  const flights: Flight[] = [];
  const clock = new BridgeClock(flights, config.maxQuiesceMs ?? 20_000);
  const violationList: string[] = [];
  const requestRecords: BridgeRequestRecord[] = [];
  const callRecords: BridgeCallRecord[] = [];
  const history = new Map<string, { action: string; parameters: Record<string, JsonValue>; data: JsonValue | null; external_id: string | undefined; before: JsonValue; evidence: AdapterEvidence | null }>();
  const seenKeys = new Set<string>();
  const lastAudit: Record<string, number> = {};
  let fault: Fault | null = null;
  let providerCallCount = 0;
  let seq = 0;
  let lastToolId: string | undefined;

  for (const tenant of tenants) {
    const r = await sql.query("SELECT coalesce(max(audit_id), 0) AS n FROM audit_events WHERE tenant_id = $1", [tenant]);
    lastAudit[tenant] = Number(r.rows[0]?.["n"] ?? 0);
  }

  const sleep = async (ms: number, signal: AbortSignal | undefined): Promise<void> => {
    const flight = flightScope.getStore();
    if (flight !== undefined) flight.parked += 1;
    try { await clock.sleep(ms, signal); } finally { if (flight !== undefined) flight.parked -= 1; }
  };

  const interceptedFetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : String((input as { url?: unknown }).url));
    const signal = init?.signal ?? undefined;
    if (isAborted(signal)) throw abortError();
    const method = (init?.method ?? (typeof input === "object" && input !== null && "method" in input ? String((input as { method: unknown }).method) : "GET")).toUpperCase();
    const mySeq = (seq += 1);
    // Bare et kall som hører til en AKTIV flight i denne broen tjenes: et kall utenfra (eller fra en flight som allerede er ferdig) er et brudd og når aldri verdenen, så det ikke kan endre dens tilstand eller telle som en leverandørforespørsel.
    // Dette gjelder bare mens avlyttingen står (minst én flight aktiv): etter siste flight er `fetch` den ekte igjen, og et etternølende kall når den uten å bli sett her.
    const flight = flightScope.getStore();
    if (flight === undefined || !flights.includes(flight)) {
      violationList.push(`outside_flight ${method} ${url.hostname}`);
      requestRecords.push({ seq: mySeq, host: url.hostname, method, path: url.pathname, status: null, credential_in_header: false });
      throw new Error("real_transport_bridge_fetch_outside_flight");
    }
    if (!isServed(endpoints, url)) {
      const label = egressLabel(url);
      violationList.push(`${method} ${label}`);
      requestRecords.push({ seq: mySeq, host: url.hostname, method, path: url.pathname, status: null, credential_in_header: false });
      throw new Error(`real_transport_bridge_unregistered_host:${label}`);
    }
    providerCallCount += 1;
    // Feilinjeksjonen treffer forespørselen kittet prøver. En lese-handling har bare lese-forespørsler og feiler på alle. En skrive-handling prøves på SKRIVINGEN: gatewayens preflight-/readback-lesinger (GET) svarer normalt, ellers ville en 5xx eller et
    // tidsavbrudd på en lesing stanse kallet FØR mutasjonen og skjule akkurat det kittet måler (et utfall som er ukjent etter at mutasjonen ble sendt). Et leverandør-AVBRUDD (alle forespørsler feiler) er et annet scenario og er ikke det sjekkene beskriver.
    const activeFault: Fault | null = fault !== null && (method !== "GET" && method !== "HEAD" || flight.readOnly) ? fault : null;
    const headers: Record<string, string> = {};
    let credentialInHeader = false;
    new Headers(init?.headers).forEach((value, name) => {
      const lowerName = name.toLowerCase();
      if (CREDENTIAL_HEADERS.includes(lowerName)) { if (value.includes(config.credentialCanary)) credentialInHeader = true; headers[lowerName] = "***"; } else headers[lowerName] = value;
    });
    const bodyText = await bodyTextOf(init?.body);
    const worldRequest: WorldRequest = { seq: mySeq, method, path: url.pathname, query: url.search.replace(/^\?/, ""), headers, originalHost: url.hostname, bodyText, json: tryJson(bodyText) };
    const record: BridgeRequestRecord = { seq: mySeq, host: url.hostname, method, path: url.pathname, status: null, credential_in_header: credentialInHeader };
    requestRecords.push(record);
    if (activeFault?.kind === "network") throw connectionRefused();
    if (activeFault?.kind === "slow" && activeFault.effect === "before") await sleep(activeFault.ms, signal);
    let response: WorldResponse | undefined;
    if (activeFault !== null && activeFault.kind !== "slow") response = world.faultResponse(activeFault.kind, seedText);
    else response = await world.handle(worldRequest);
    if (response === undefined) {
      violationList.push(`unhandled ${method} ${url.hostname}${url.pathname}`);
      response = { status: 404, body: "{}" };
    }
    // «Etter effekten» gjelder en SKRIVING (effekten er utført, svaret kommer sent). En lesing (transportens preflight/readback) har ingen effekt å vente på: den svarer normalt, ellers ville preflight-lesingen selv tidsavbrutt og skjult skrivingen.
    if (activeFault?.kind === "slow" && activeFault.effect === "after" && method !== "GET" && method !== "HEAD") await sleep(activeFault.ms, signal);
    if (response.delayMs !== undefined && response.delayMs > 0) await sleep(response.delayMs, signal);
    if (response.destroy === true) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    if (isAborted(signal)) throw abortError();
    record.status = response.status;
    const responseHeaders = new Headers({ "content-type": "application/json", ...(response.headers ?? {}) });
    return new Response(BODYLESS_STATUSES.includes(response.status) ? null : (response.body ?? ""), { status: response.status, headers: responseHeaders });
  };
  let seedText: string | null = null;

  const owner = Symbol(manifest.identity.id);
  const capture: ConsoleFn = (...args: unknown[]): void => { observations.logs.push(args.map(formatArg).join(" ").slice(0, 2000)); };
  /** Avlytter global fetch og console mens `run` pågår (prosessnivå, se `ProcessHook`); nektes hvis en annen bro har en flight oppe. */
  const withProcessHook = async <T>(run: () => Promise<T>): Promise<T> => {
    enterProcessHook(owner, interceptedFetch as typeof fetch, capture);
    try { return await run(); } finally { leaveProcessHook(); }
  };

  const collectAudit = async (): Promise<void> => {
    for (const tenant of tenants) {
      const r = await sql.query(
        "SELECT audit_id, type, decision, reason, tool_id, action, capability_class, payload FROM audit_events WHERE tenant_id = $1 AND audit_id > $2 ORDER BY audit_id",
        [tenant, lastAudit[tenant] ?? 0]
      );
      for (const row of r.rows) {
        lastAudit[tenant] = Math.max(lastAudit[tenant] ?? 0, Number(row["audit_id"]));
        observations.audit.push(JSON.stringify({ type: row["type"], action: row["action"] ?? null, tool_id: row["tool_id"] ?? null, decision: row["decision"] ?? null, reason: row["reason"] ?? null, capability_class: row["capability_class"] ?? null, payload: row["payload"] ?? {} }));
      }
    }
  };

  const ledgerRow = async (tenantId: string, key: string): Promise<{ status: string | null; before: JsonValue | null; after: JsonValue | null } | null> => {
    const r = await sql.query("SELECT status, before_state, after_state FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2", [tenantId, key]);
    const row = r.rows[0];
    if (row === undefined) return null;
    return { status: typeof row["status"] === "string" ? row["status"] : null, before: (row["before_state"] ?? null) as JsonValue | null, after: (row["after_state"] ?? null) as JsonValue | null };
  };

  // `setPaused`/`setCredentialRevoked` er synkrone i kontrakten, men kontrollene skrives VARIG (database): skrivingene settes i en kø som hvert kall venter på FØR gatewayen kjører, så rekkefølgen kittet ser er den gatewayen ser.
  let controlQueue: Promise<void> = Promise.resolve();
  const enqueueControl = (label: string, op: () => Promise<void>): void => {
    controlQueue = controlQueue.then(op).catch(() => { violationList.push(`control_write_failed:${label}`); });
  };

  const execute = async (request: AdapterRequest, provision: boolean): Promise<AdapterResult> => {
    await controlQueue;
    const [toolId, action] = splitKey(request.action);
    lastToolId = toolId;
    const exec: ToolExecuteRequest = {
      identity: config.toIdentityContext(request.identity), tool_id: toolId, action, parameters: request.parameters,
      ...(request.idempotency_key !== undefined ? { idempotency_key: request.idempotency_key } : {})
    };
    const keyed = request.idempotency_key;
    const isNewOperation = keyed === undefined || !seenKeys.has(`${request.identity.tenant_id}\u0000${keyed}`);
    if (keyed !== undefined) seenKeys.add(`${request.identity.tenant_id}\u0000${keyed}`);
    // Test-arrangement FØR en ny operasjon fra kittet (ikke en gjentakelse, og aldri en kompensasjon): eksempelmålet finnes igjen hvis en tidligere operasjon forbrukte det (se `ProviderWorld.provision`).
    if (provision && isNewOperation) world.provision();
    const before = world.snapshot();
    const requestsBefore = providerCallCount;
    const result = await gateway.execute(exec);
    const row = keyed !== undefined ? await ledgerRow(request.identity.tenant_id, keyed) : null;
    const record = (error: BridgeCallRecord["error"]): void => {
      callRecords.push({
        seq: callRecords.length + 1, action: request.action, tenant_id: request.identity.tenant_id, idempotency_key: keyed ?? null, ok: result.ok,
        deduplicated: result.ok && result.deduplicated === true, error, provider_requests: providerCallCount - requestsBefore, ledger_status: row?.status ?? null
      });
    };
    if (!result.ok) {
      const error = classifyGatewayFailure(result.reason, { ledgerStatus: row?.status ?? null, read: keyed === undefined });
      record({ category: error.category, code: error.code, retryable: error.retryable, reason: result.reason.slice(0, 200) });
      return { ok: false, error };
    }
    record(null);
    const evidence: AdapterEvidence | undefined = row !== null && (row.before !== null || row.after !== null) ? { before: row.before, after: row.after } : undefined;
    if (keyed !== undefined && !result.deduplicated) history.set(keyed, { action: request.action, parameters: request.parameters, data: result.data ?? null, external_id: result.external_id, before, evidence: evidence ?? null });
    return {
      ok: true, data: result.data ?? null, deduplicated: result.deduplicated, output_trust: result.output_trust,
      ...(result.external_id !== undefined ? { external_id: result.external_id } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      ...(result.notified !== undefined ? { notified: result.notified } : {})
    };
  };

  const runFlight = async (request: AdapterRequest, provision: boolean): Promise<AdapterResult> => {
    const flight: Flight = { parked: 0, kitAborted: request.signal?.aborted === true, readOnly: manifest.actions.find((a) => a.key === request.action)?.effect === "read" };
    flights.push(flight);
    const onAbort = (): void => { flight.kitAborted = true; };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await flightScope.run(flight, () => withProcessHook(() => execute(request, provision)));
      await collectAudit();
      return result;
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
      flights.splice(flights.indexOf(flight), 1);
    }
  };

  const invoke = (request: AdapterRequest): Promise<AdapterResult> => runFlight(request, true);

  const adapter: ContractAdapter = {
    adapter_kind: "real_transport",
    connector_id: manifest.identity.id,
    actions: actionKeys,
    clock,
    invoke,
    health(): AdapterHealth | null {
      const h = gateway.health.get(lastToolId ?? toolIds[0] ?? "");
      if (h === undefined) return null;
      const state: HealthState = (HEALTH_STATES.includes(h.state) ? h.state : "degraded") as HealthState;
      return { state, at: h.at, ...(h.detail !== undefined ? { detail: h.detail.slice(0, 500) } : {}) };
    },
    beginCheck(): void { world.resetToBaseline(); },
    injectFault(next: Fault | null): void {
      fault = next;
      // Kittet nullstiller feil mellom delsteg og sjekker (`kit.reset`): forbrukte eksempelmål gjenskapes (test-arrangement), slik at en gjentakelse etter en feil når ledgeren og ikke avvises fordi målet er borte.
      if (next === null) world.provision();
    },
    effects: (actionKey?: string): number => world.effects(actionKey),
    providerCalls: (): number => providerCallCount,
    setPaused(paused: boolean): void {
      for (const id of toolIds) enqueueControl(`pause:${id}`, () => (paused ? controls.freezeConnectorDurable(id, "contract_kit_pause", config.ownerPersonId) : controls.unfreezeConnectorDurable(id, config.ownerPersonId)));
    },
    setCredentialRevoked(revoked: boolean): void {
      enqueueControl("revoke", () => (revoked ? controls.revokeCredentialDurable(config.credentialRef, "contract_kit_revoke", config.ownerPersonId) : controls.restoreCredentialDurable(config.credentialRef, config.ownerPersonId)));
    },
    seedProviderText(text: string | null): void { seedText = text; world.seedProviderText(text); },
    async compensate(actionKey: string, idempotencyKey: string): Promise<{ restored: boolean; reason?: string }> {
      const recorded = history.get(idempotencyKey);
      if (recorded === undefined) return { restored: false, reason: "no_recorded_call" };
      const compensation = config.compensations?.[actionKey];
      if (compensation === undefined) return { restored: false, reason: "no_automatic_rollback" };
      const plan = compensation({ parameters: recorded.parameters, data: recorded.data, external_id: recorded.external_id, before: recorded.before, evidence: recorded.evidence });
      if (plan === null) return { restored: false, reason: "no_compensation_plan" };
      const result = await runFlight({ action: plan.action, parameters: plan.parameters, idempotency_key: `comp-${idempotencyKey}`, identity: config.identities.owner }, false);
      return result.ok ? { restored: true } : { restored: false, reason: result.error.code };
    },
    snapshot: (): JsonValue => world.snapshot(),
    observed: observations,
    credentialCanary: (): string => config.credentialCanary,
    sampleParameters(actionKey: string): Record<string, JsonValue> { return { ...(config.sampleParameters[actionKey] ?? {}) }; },
    identities: config.identities
  };
  brandRealTransportAdapter(adapter);

  return {
    adapter,
    mode: config.modeLabel,
    deviations: [...deviationsOf(config.definitions, shapeOptions), ...(world.deviations ?? []), ...(config.recipeDeviations ?? [])],
    violations: () => violationList,
    requestLog: () => requestRecords,
    callLog: () => callRecords
  };
}

function splitKey(key: string): [string, string] {
  const dot = key.indexOf(".");
  return dot < 0 ? [key, ""] : [key.slice(0, dot), key.slice(dot + 1)];
}
