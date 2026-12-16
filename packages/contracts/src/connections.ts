/**
 * WP-MC6a (HF3 MC-6 del a, D-MC-15/D-MC-18, D-497): CONNECTIONS-REGISTER per organisasjon. REN logikk (ingen I/O, ingen leverandør, ingen SDK): tilkoblingsmodellen (`service_connections`), livssyklusen (pending/active/degraded/suspended/revoked/retired),
 * regelen som avgjør om et verktøykall treffer en REGISTRERT tilkobling, og evaluatoren for provider-verifisering (`provider_verifications`). Alt her er DORMANT bak flagget `JARVIS_MC_CONNECTIONS` (`off` standard; `observe` beregner og reviderer
 * `connection.would_deny` men bruker den eldre stien; `enforce` nekter). Registeret er Jarvis-kanonisk (D-64: `JARVIS_CANONICAL`); leverandørene er kilder/adaptere bak eksisterende `ConnectorTransport`/connector-sdk, og ingen ny leverandør eller SDK finnes her.
 *
 * Eier-suverenitet (D-41): kun REGISTRERTE tilkoblinger styres. En uregistrert connector (eierens egne, eksisterende) går den eldre stien UENDRET for alltid. A-D styrer HVORDAN en handling utføres, aldri OM eieren har kapabiliteten; registeret er en
 * ekstra, org-scopet sperre og et revisjonsspor, ikke et tak på eierens leverandørkapabilitet. `degraded` (rotasjon/verifisering) er en MÅLING og nekter aldri.
 *
 * Fail closed overalt: en ukjent verdi, status eller kode gir aldri mer tilgang enn en kjent, og ugyldig input gir en avvisning - aldri en stille korreksjon. INGEN secret-verdi finnes i noen type her: kun referanser og metadata.
 * Se docs/runbooks/WPMC6A_CONNECTIONS.md.
 */
import { z } from "zod";
import { DataSensitivitySchema, type DataSensitivity } from "./model.ts";
import { TENANT_ID_PATTERN } from "./org-session.ts";
import { SECRET_REF_ACTOR_RE, SECRET_REF_CORRELATION_RE, SECRET_REF_ID_RE, VAULT_ENVIRONMENTS, VaultEnvironmentSchema, parseVaultEnvironment, type VaultEnvironment } from "./vault-v2.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg (K9)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** ÉN ny miljøvariabel for hele pakken. Leses ÉN gang per prosess (`apps/api/src/connections-wiring.ts`; api og worker). */
export const MC_CONNECTIONS_ENV = "JARVIS_MC_CONNECTIONS";

export const CONNECTIONS_MODES = ["off", "observe", "enforce"] as const;
export type ConnectionsMode = (typeof CONNECTIONS_MODES)[number];

/**
 * Modusen fra miljøet. EKSAKT streng (ingen trim, ingen store/små bokstaver): `observe` og `enforce` slår på; usatt og TOM streng (compose sender tom streng for en usatt variabel) er `off`. En ukjent verdi gir også `off` HER, men er en
 * OPPSTARTSFEIL: kalleren MÅ først sjekke `connectionsConfigProblems` (api og worker nekter å starte; kun koden i meldingen, aldri verdien). En skrivefeil blir aldri en stille `off` eller en stille `enforce`.
 */
export function connectionsMode(env: Env = process.env): ConnectionsMode {
  const raw = env[MC_CONNECTIONS_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

export type ConnectionsConfigProblem = "connections_mode_invalid" | "connections_environment_missing" | "connections_environment_invalid";

/**
 * Konfigurasjonsfeil som skal stoppe oppstarten (api OG worker). AV (usatt, tom, `off`): ingen kontroll (default-oppførselen er uendret). PÅ (observe/enforce): `JARVIS_ENV` MÅ være et lukket miljø (`dev|staging|prod|recovery`), fordi miljøet er en del av hva en
 * tilkobling styrer (en `prod`-tilkobling styrer aldri en `dev`-prosess). Meldingene bærer aldri verdien.
 */
export function connectionsConfigProblems(env: Env = process.env): readonly ConnectionsConfigProblem[] {
  const raw: unknown = env[MC_CONNECTIONS_ENV];
  if (raw === undefined || raw === "" || raw === "off") return [];
  if (raw !== "observe" && raw !== "enforce") return ["connections_mode_invalid"];
  const jarvisEnv = env["JARVIS_ENV"];
  if (jarvisEnv === undefined || jarvisEnv === "") return ["connections_environment_missing"];
  return parseVaultEnvironment(jarvisEnv) === null ? ["connections_environment_invalid"] : [];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lukkede lister (K2)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Miljøvokabularet er det samme som i vault v2 (`VAULT_ENVIRONMENTS`): ÉN liste i hele programmet. */
export const CONNECTION_ENVIRONMENTS = VAULT_ENVIRONMENTS;
export type ConnectionEnvironment = VaultEnvironment;

/** HF3 §8: organization-owned, delegated user, restricted finance, AI provider. */
export const CONNECTION_MODES = ["organization_owned", "delegated_user", "restricted_finance", "ai_provider"] as const;
export const ConnectionModeSchema = z.enum(CONNECTION_MODES);
export type ConnectionMode = z.infer<typeof ConnectionModeSchema>;

export const CONNECTION_STATUSES = ["pending", "active", "degraded", "suspended", "revoked", "retired"] as const;
export const ConnectionStatusSchema = z.enum(CONNECTION_STATUSES);
export type ConnectionStatus = z.infer<typeof ConnectionStatusSchema>;

export function isConnectionStatus(value: unknown): value is ConnectionStatus {
  return typeof value === "string" && (CONNECTION_STATUSES as readonly string[]).includes(value);
}

export function isConnectionMode(value: unknown): value is ConnectionMode {
  return typeof value === "string" && (CONNECTION_MODES as readonly string[]).includes(value);
}

/** Verifiseringsstatus på selve tilkoblingen (resultatet av en probe/verifisering, ikke provider-verifiseringen). */
export const CONNECTION_VERIFICATION_STATUSES = ["unverified", "verified", "failed", "expired"] as const;
export type ConnectionVerificationStatus = (typeof CONNECTION_VERIFICATION_STATUSES)[number];

/**
 * Lovlige statusoverganger (`service_connection_events` bindes til nøyaktig disse av databasevakten; en tabelltest holder TS og SQL i takt og beviser at ingen overgang mangler eller er ekstra). `revoked` kommer aldri tilbake til bruk (kun `retired`);
 * `retired` er terminal. `suspended` kan gjenopptas til `active` (eller `pending` hvis tilkoblingen aldri var aktivert). `degraded` er en måling og kan gå tilbake til `active`.
 */
export const CONNECTION_TRANSITIONS: Readonly<Record<ConnectionStatus, readonly ConnectionStatus[]>> = Object.freeze({
  pending: ["active", "suspended", "revoked", "retired"],
  active: ["degraded", "suspended", "revoked", "retired"],
  degraded: ["active", "suspended", "revoked", "retired"],
  suspended: ["pending", "active", "revoked", "retired"],
  revoked: ["retired"],
  retired: []
});

export function isConnectionTransition(from: ConnectionStatus, to: ConnectionStatus): boolean {
  return Object.hasOwn(CONNECTION_TRANSITIONS, from) && CONNECTION_TRANSITIONS[from].includes(to);
}

/** Statuser der en tilkobling ennå kan endres av en handling (alt unntatt `revoked`/`retired`, som kun kan avvikles/er ferdig). */
export const CONNECTION_LIVE_STATUSES: readonly ConnectionStatus[] = ["pending", "active", "degraded", "suspended"];

/** Hendelsestypen for en overgang. Ikke-statushendelser (`linked`, `verified`, `verification_failed`, `verification_expired`) har fra = til. */
export const CONNECTION_EVENT_TYPES = [
  "registered", "activated", "recovered", "degraded", "suspended", "resumed", "revoked", "retired", "linked", "verified", "verification_failed", "verification_expired"
] as const;
export type ConnectionEventType = (typeof CONNECTION_EVENT_TYPES)[number];

/** Ikke-statushendelsene: gyldige i alle ikke-terminale statuser (fra = til). */
export const CONNECTION_NON_STATUS_EVENT_TYPES = ["linked", "verified", "verification_failed", "verification_expired"] as const;
export type ConnectionNonStatusEventType = (typeof CONNECTION_NON_STATUS_EVENT_TYPES)[number];

/** `null` = ikke en lovlig overgang. Opprettelsen (`from === null`) er alltid `registered` og alltid til `pending`. En overgang til samme status er IKKE en statusovergang (bruk en ikke-statushendelse). */
export function connectionEventTypeFor(from: ConnectionStatus | null, to: ConnectionStatus): ConnectionEventType | null {
  if (from === null) return to === "pending" ? "registered" : null;
  if (!isConnectionTransition(from, to)) return null;
  if (to === "active") return from === "degraded" ? "recovered" : from === "suspended" ? "resumed" : "activated";
  if (to === "pending") return "resumed";
  if (to === "degraded") return "degraded";
  if (to === "suspended") return "suspended";
  if (to === "revoked") return "revoked";
  return "retired";
}

/** `fra>til:type`-tripplene (samme tekst som CHECK-listen i migrasjon for `service_connection_events`). Statusovergangene først, så ikke-statushendelsene for hver ikke-terminal status. */
export const CONNECTION_EVENT_TRIPLES: readonly string[] = Object.freeze([
  ">pending:registered",
  ...CONNECTION_STATUSES.flatMap((from) => CONNECTION_TRANSITIONS[from].map((to) => `${from}>${to}:${connectionEventTypeFor(from, to) as string}`)),
  ...CONNECTION_LIVE_STATUSES.flatMap((s) => CONNECTION_NON_STATUS_EVENT_TYPES.map((t) => `${s}>${s}:${t}`))
]);

/**
 * Lukket årsakskodeliste for registerhendelser (aldri fritekst). Hvilke koder som er lov til hvilken hendelsestype står i `CONNECTION_EVENT_REASONS` (databasen binder paret `type:årsak`, så en tilbakekalling aldri kan bære årsaken `verified`).
 */
export const CONNECTION_REASON_CODES = [
  "registered", "owner_decision", "verified", "verification_failed", "verification_expired", "secret_ref_linked", "secret_ref_replaced", "recovered",
  "member_unusable", "org_suspended", "org_offboarding", "org_not_active", "rotation_required", "rotation_overdue", "secret_ref_revoked",
  "leak", "incident_suspected", "permission_change", "offboarding", "owner_change", "tenant_change", "superseded", "no_longer_needed"
] as const;
export type ConnectionReasonCode = (typeof CONNECTION_REASON_CODES)[number];

export function isConnectionReasonCode(value: unknown): value is ConnectionReasonCode {
  return typeof value === "string" && (CONNECTION_REASON_CODES as readonly string[]).includes(value);
}

/** Hvilke årsaker hver hendelsestype tillater (aldri en bredere liste enn her). Tjenesten avviser en annen årsak FØR databasen, og databasen bindes til de samme parene. */
export const CONNECTION_EVENT_REASONS: Readonly<Record<ConnectionEventType, readonly ConnectionReasonCode[]>> = Object.freeze({
  registered: ["registered"],
  activated: ["verified", "owner_decision"],
  recovered: ["recovered"],
  degraded: ["rotation_required", "rotation_overdue", "secret_ref_revoked", "verification_failed", "verification_expired"],
  suspended: ["owner_decision", "incident_suspected", "permission_change", "tenant_change", "org_suspended", "member_unusable"],
  resumed: ["owner_decision", "recovered"],
  revoked: ["owner_decision", "leak", "incident_suspected", "permission_change", "offboarding", "owner_change", "tenant_change", "org_offboarding", "org_not_active", "member_unusable"],
  retired: ["owner_decision", "superseded", "no_longer_needed"],
  linked: ["secret_ref_linked", "secret_ref_replaced"],
  verified: ["verified"],
  verification_failed: ["verification_failed"],
  verification_expired: ["verification_expired"]
});

/** `type:årsak`-parene (samme tekst som CHECK-listen i migrasjonen). */
export const CONNECTION_EVENT_REASON_PAIRS: readonly string[] = Object.freeze(CONNECTION_EVENT_TYPES.flatMap((type) => CONNECTION_EVENT_REASONS[type].map((reason) => `${type}:${reason}`)));

export function connectionReasonAllowed(type: ConnectionEventType, reason: unknown): reason is ConnectionReasonCode {
  return Object.hasOwn(CONNECTION_EVENT_REASONS, type) && (CONNECTION_EVENT_REASONS[type] as readonly unknown[]).includes(reason);
}

/** Opak, stabil id: `conn_` + 26 tegn base32 (a-z, 2-7) fra 16 tilfeldige byte. ALDRI utledet av tenanten, connectoren eller en label. */
export const CONNECTION_ID_RE = /^conn_[a-z2-7]{26}$/;
export function isConnectionId(value: unknown): value is string {
  return typeof value === "string" && CONNECTION_ID_RE.test(value);
}

/** Connector-id: samme form som connector-registeret (`google_calendar`, `stripe`, ...). Kjent-sjekk mot en injisert liste gjøres av tjenesten. */
export const CONNECTION_CONNECTOR_ID_RE = /^[a-z][a-z0-9_]{1,39}$/;
/**
 * Konto-label: ikke-hemmelig, pseudonym-/formatbundet (liten slug). Aldri e-post (`@` er utenfor tegnsettet), aldri et telefonnummer (7 eller flere sifre på rad avvises) og aldri et personnavn som tekst (formatet er en slug, ikke fritekst;
 * eieren velger en rolle-/formålsbetegnelse som `support_inbox`). Hemmelighetsskanneren og en lengde-på-rad-sjekk kjøres i tillegg av tjenesten.
 */
export const CONNECTION_ACCOUNT_LABEL_RE = /^[a-z][a-z0-9_-]{1,39}$/;
const PHONE_LIKE = /\d{7,}/;
/** Omfang (scope) fra leverandøren: lukket tegnsett (URL-lignende omfang er lov), tak på lengde og antall. Aldri en verdi. */
export const CONNECTION_SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$/;
export const CONNECTION_SCOPES_MAX = 32;
/** Aktørreferanse og korrelasjon: samme former som i `secret_ref_events` (`person:<id>` eller `system:<kilde>`). */
export const CONNECTION_ACTOR_RE = SECRET_REF_ACTOR_RE;
export const CONNECTION_CORRELATION_RE = SECRET_REF_CORRELATION_RE;
/** En persons id (delegert tilkobling): kort, lukket tegnsett. */
export const CONNECTION_PERSON_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Datakasse og persondata (A7)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * `data_class` bruker det EKSISTERENDE sensitivitetsvokabularet (`DataSensitivity`, D-79; ikke et nytt). HF3 sine S2/S3 (konfidensielt/begrenset; persondata) tilsvarer `PRIVATE`, `BUSINESS_CONFIDENTIAL` og `SECRET_RESTRICTED`: alt utenom
 * `PUBLIC_OR_LOW_SENSITIVITY` regnes som persondata-nivå for provider-verifisering (§13.3). Antakelse A-data-class (D-forslag): gradene er ikke en 1:1-avbildning av S0-S3, og strengeste lesning er trygg standard.
 */
export const CONNECTION_PERSON_DATA_CLASSES: readonly DataSensitivity[] = Object.freeze(["PRIVATE", "BUSINESS_CONFIDENTIAL", "SECRET_RESTRICTED"] as const);

export function isPersonDataClass(value: unknown): boolean {
  return typeof value === "string" && (CONNECTION_PERSON_DATA_CLASSES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Raden og registreringen (K2/K3)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Raden slik koden ser den. INGEN verdi, ingen leverandørtekst. `secret_ref_id` er en PEKER til `secret_refs` (MC5b). */
export interface ConnectionRow {
  readonly connection_id: string;
  readonly tenant_id: string;
  readonly environment: ConnectionEnvironment;
  readonly mode: ConnectionMode;
  readonly connector_id: string;
  readonly account_label: string;
  readonly secret_ref_id: string | null;
  readonly scopes: readonly string[];
  readonly status: ConnectionStatus;
  readonly data_class: DataSensitivity;
  readonly delegated_person_id: string | null;
  readonly verification_status: ConnectionVerificationStatus;
  readonly verified_at: string | null;
  readonly verification_expires_at: string | null;
  readonly created_by: string;
  readonly created_at: string;
  readonly status_changed_at: string;
}

export const ConnectionRegistrationSchema = z
  .object({
    tenant_id: z.string().regex(TENANT_ID_PATTERN),
    environment: VaultEnvironmentSchema,
    mode: ConnectionModeSchema,
    connector_id: z.string().regex(CONNECTION_CONNECTOR_ID_RE),
    account_label: z.string().regex(CONNECTION_ACCOUNT_LABEL_RE),
    secret_ref_id: z.string().regex(SECRET_REF_ID_RE).nullable().optional(),
    scopes: z.array(z.string().regex(CONNECTION_SCOPE_RE)).max(CONNECTION_SCOPES_MAX).optional(),
    data_class: DataSensitivitySchema,
    delegated_person_id: z.string().regex(CONNECTION_PERSON_ID_RE).nullable().optional()
  })
  .strict();
export type ConnectionRegistrationInput = z.input<typeof ConnectionRegistrationSchema>;

export type ConnectionRegistrationProblem =
  | "input_invalid" | "account_label_invalid" | "scopes_duplicate" | "delegated_person_required" | "delegated_person_forbidden" | "delegated_data_class_invalid" | "finance_data_class_invalid"
  | "connector_unknown" | "connector_mode_mismatch";

export interface ValidatedConnection {
  readonly tenant_id: string;
  readonly environment: ConnectionEnvironment;
  readonly mode: ConnectionMode;
  readonly connector_id: string;
  readonly account_label: string;
  readonly secret_ref_id: string | null;
  readonly scopes: readonly string[];
  readonly data_class: DataSensitivity;
  readonly delegated_person_id: string | null;
}

/**
 * Ren validering av en registrering (samme regler som databasens CHECK-er, slik at CLI, tjenesten og databasen deler dem): `delegated_user` har ALLTID en person og ingen annen modus har en; en delegert tilkobling bærer persondata (aldri `PUBLIC_OR_LOW_SENSITIVITY`);
 * `restricted_finance` er alltid `SECRET_RESTRICTED` (finansdata, D-378) og en finans-connector er alltid `restricted_finance` (en finansnøkkel kan ikke merkes svakere); `catalog` (valgfri) avgjør kjent connector og kategori. Returnerer ALLE problemer (kun koder).
 */
export function validateConnectionRegistration(input: unknown, catalog?: ConnectorCatalog): { ok: true; value: ValidatedConnection } | { ok: false; problems: readonly ConnectionRegistrationProblem[] } {
  const parsed = ConnectionRegistrationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, problems: ["input_invalid"] };
  const v = parsed.data;
  const problems: ConnectionRegistrationProblem[] = [];
  if (PHONE_LIKE.test(v.account_label)) problems.push("account_label_invalid");
  const scopes = v.scopes ?? [];
  if (new Set(scopes).size !== scopes.length) problems.push("scopes_duplicate");
  const person = v.delegated_person_id ?? null;
  if (v.mode === "delegated_user") {
    if (person === null) problems.push("delegated_person_required");
    if (!isPersonDataClass(v.data_class)) problems.push("delegated_data_class_invalid");
  } else if (person !== null) problems.push("delegated_person_forbidden");
  if (v.mode === "restricted_finance" && v.data_class !== "SECRET_RESTRICTED") problems.push("finance_data_class_invalid");
  if (catalog !== undefined) {
    const entry = catalog.entries.get(v.connector_id);
    if (entry === undefined) problems.push("connector_unknown");
    else if ((entry.category === "finance") !== (v.mode === "restricted_finance")) problems.push("connector_mode_mismatch");
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: {
      tenant_id: v.tenant_id, environment: v.environment, mode: v.mode, connector_id: v.connector_id, account_label: v.account_label, secret_ref_id: v.secret_ref_id ?? null, scopes: [...scopes],
      data_class: v.data_class, delegated_person_id: person
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Katalogen: hvilke tilkoblinger et kall treffer (K4, A1)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ConnectorCatalogEntry {
  readonly id: string;
  /** Kategorien i connector-registeret (`finance`, `tool_gateway`, `model_provider`, ...). */
  readonly category: string;
  /** NAVNENE (påkrevde og valgfrie) connectoren bruker; aldri verdier. */
  readonly credential_refs: readonly string[];
  /** Verktøy-id-ene connectorens kall går via (`calendar`, `finance_stripe`, ...). Brukes til å skille connectorer som deler en ref, og til å utløpe ventende bekreftelser. */
  readonly tool_ids: readonly string[];
}

export interface ConnectorCatalog {
  readonly entries: ReadonlyMap<string, ConnectorCatalogEntry>;
  /** Interne markører uten leverandør-secret (`JARVIS_BUSINESS_INTERNAL_TOKEN`): treffer ALDRI en tilkobling. */
  readonly internal_refs: ReadonlySet<string>;
  readonly by_ref: ReadonlyMap<string, readonly string[]>;
  readonly by_tool: ReadonlyMap<string, readonly string[]>;
}

/** Bygger katalogen fra rene data (id-liste uten duplikater; to like id-er er en programmeringsfeil). */
export function buildConnectorCatalog(entries: readonly ConnectorCatalogEntry[], internalRefs: Iterable<string> = []): ConnectorCatalog {
  const map = new Map<string, ConnectorCatalogEntry>();
  const byRef = new Map<string, string[]>();
  const byTool = new Map<string, string[]>();
  for (const entry of entries) {
    if (map.has(entry.id)) throw new Error("connector_catalog_duplicate_id");
    map.set(entry.id, entry);
    for (const ref of new Set(entry.credential_refs)) byRef.set(ref, [...(byRef.get(ref) ?? []), entry.id]);
    for (const tool of new Set(entry.tool_ids)) byTool.set(tool, [...(byTool.get(tool) ?? []), entry.id]);
  }
  return { entries: map, internal_refs: new Set(internalRefs), by_ref: byRef, by_tool: byTool };
}

/**
 * Hvilke connectorer et kall (verktøy + den LØSTE credential-referansen) hører til. Reglene i fast rekkefølge:
 *  (1) en intern markør treffer aldri;
 *  (2) refen står hos NØYAKTIG én connector: den;
 *  (3) refen står hos flere (`JARVIS_GOOGLE_TOKEN` deles av kalender og disk): de av dem som PÅSTÅR verktøyet; påstår ingen det, alle (fail closed);
 *  (4) refen er ukjent for katalogen: connectorene som påstår verktøyet.
 * Resultatet er sortert (deterministisk). Tomt = kallet treffer ingen connector (en intern eller ukatalogisert vei): ingen tilkobling styrer det.
 */
export function connectorIdsForCall(catalog: ConnectorCatalog, call: { readonly tool_id: string; readonly credential_ref: string }): readonly string[] {
  if (catalog.internal_refs.has(call.credential_ref)) return [];
  const byRef = catalog.by_ref.get(call.credential_ref) ?? [];
  if (byRef.length === 1) return byRef;
  if (byRef.length > 1) {
    const claimed = byRef.filter((id) => catalog.entries.get(id)?.tool_ids.includes(call.tool_id) === true);
    return [...(claimed.length > 0 ? claimed : byRef)].sort();
  }
  return [...(catalog.by_tool.get(call.tool_id) ?? [])].sort();
}

/** Verktøy-id-ene en connector eier (til utløp av ventende bekreftelser og telling av berørte jobber). Ukjent connector = tom liste. */
export function connectorToolIds(catalog: ConnectorCatalog, connectorId: string): readonly string[] {
  return catalog.entries.get(connectorId)?.tool_ids ?? [];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Provider-verifisering (K6, AI5/D-MC-18)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const PROVIDER_VERIFICATION_KINDS = ["legal", "technical"] as const;
export type ProviderVerificationKind = (typeof PROVIDER_VERIFICATION_KINDS)[number];

export const PROVIDER_VERIFICATION_STATUSES = ["not_started", "pending", "passed", "failed", "expired", "waived"] as const;
export type ProviderVerificationStatus = (typeof PROVIDER_VERIFICATION_STATUSES)[number];

/**
 * De funksjonene en verifisering kan sperre (lukket liste; en verifisering sperrer KUN det den oppgir i `blocks`, D-MC-18: «blokkerer bare relevante»):
 *  - `ai_data_egress`: persondata (S2/S3) sendes til en AI-provider (en `ai_provider`-tilkobling);
 *  - `delegated_person_data`: en ansatts persondata leses/behandles gjennom en delegert tilkobling.
 * Alt annet (finans, kalender for eierens egne tenanter, ...) berøres ikke.
 */
export const PROVIDER_GATED_FUNCTIONS = ["ai_data_egress", "delegated_person_data"] as const;
export type ProviderGatedFunction = (typeof PROVIDER_GATED_FUNCTIONS)[number];

export function isProviderGatedFunction(value: unknown): value is ProviderGatedFunction {
  return typeof value === "string" && (PROVIDER_GATED_FUNCTIONS as readonly string[]).includes(value);
}

/** Lovlige statusoverganger for en verifisering (tabelltestet uten hull). `waived` er eierens uttrykkelige fritak (D-41: ingen kunstig sperre for en suveren eier). */
export const PROVIDER_VERIFICATION_TRANSITIONS: Readonly<Record<ProviderVerificationStatus, readonly ProviderVerificationStatus[]>> = Object.freeze({
  not_started: ["pending", "waived"],
  pending: ["passed", "failed", "waived"],
  passed: ["pending", "expired", "failed"],
  failed: ["pending", "waived"],
  expired: ["pending", "waived"],
  waived: ["pending", "expired"]
});

export const PROVIDER_VERIFICATION_EVENT_TYPES = ["seeded", "started", "passed", "failed", "expired", "waived", "rerun"] as const;
export type ProviderVerificationEventType = (typeof PROVIDER_VERIFICATION_EVENT_TYPES)[number];

export function isProviderVerificationTransition(from: ProviderVerificationStatus, to: ProviderVerificationStatus): boolean {
  return Object.hasOwn(PROVIDER_VERIFICATION_TRANSITIONS, from) && PROVIDER_VERIFICATION_TRANSITIONS[from].includes(to);
}

/** `null` = ikke en lovlig overgang. Opprettelsen (`from === null`) er alltid `seeded` og alltid til `not_started`. Til `pending`: første gang `started`, ellers `rerun` (re-kjøring ved endring). */
export function providerVerificationEventTypeFor(from: ProviderVerificationStatus | null, to: ProviderVerificationStatus): ProviderVerificationEventType | null {
  if (from === null) return to === "not_started" ? "seeded" : null;
  if (!isProviderVerificationTransition(from, to)) return null;
  if (to === "pending") return from === "not_started" ? "started" : "rerun";
  if (to === "passed") return "passed";
  if (to === "failed") return "failed";
  if (to === "expired") return "expired";
  if (to === "waived") return "waived";
  return null;
}

export const PROVIDER_VERIFICATION_EVENT_TRIPLES: readonly string[] = Object.freeze([
  ">not_started:seeded",
  ...PROVIDER_VERIFICATION_STATUSES.flatMap((from) => PROVIDER_VERIFICATION_TRANSITIONS[from].map((to) => `${from}>${to}:${providerVerificationEventTypeFor(from, to) as string}`))
]);

export const PROVIDER_VERIFICATION_REASON_CODES = [
  "seeded", "started", "evidence_registered", "owner_decision", "provider_changed", "region_changed", "data_class_changed", "terms_changed", "expired", "verification_failed", "waived_by_owner"
] as const;
export type ProviderVerificationReasonCode = (typeof PROVIDER_VERIFICATION_REASON_CODES)[number];

/**
 * Hvilke årsaker hver hendelsestype tillater. Re-kjøring (`passed|failed|expired|waived -> pending`) skjer ved endring av provider, region, datakasse eller vilkår (HF3 §7.4; D-MC-18) eller ved eierens eget valg. Databasen bindes til de samme parene.
 */
export const PROVIDER_VERIFICATION_EVENT_REASONS: Readonly<Record<ProviderVerificationEventType, readonly ProviderVerificationReasonCode[]>> = Object.freeze({
  seeded: ["seeded"],
  started: ["started", "evidence_registered", "owner_decision"],
  passed: ["evidence_registered", "owner_decision"],
  failed: ["verification_failed"],
  expired: ["expired"],
  waived: ["waived_by_owner"],
  rerun: ["provider_changed", "region_changed", "data_class_changed", "terms_changed", "owner_decision"]
});

export const PROVIDER_VERIFICATION_EVENT_REASON_PAIRS: readonly string[] = Object.freeze(
  PROVIDER_VERIFICATION_EVENT_TYPES.flatMap((type) => PROVIDER_VERIFICATION_EVENT_REASONS[type].map((reason) => `${type}:${reason}`))
);

export function providerVerificationReasonAllowed(type: ProviderVerificationEventType, reason: unknown): reason is ProviderVerificationReasonCode {
  return Object.hasOwn(PROVIDER_VERIFICATION_EVENT_REASONS, type) && (PROVIDER_VERIFICATION_EVENT_REASONS[type] as readonly unknown[]).includes(reason);
}

/** Årsakene som utløser re-kjøring (`passed|failed|expired|waived -> pending`). */
export const PROVIDER_VERIFICATION_RERUN_REASONS: readonly ProviderVerificationReasonCode[] = PROVIDER_VERIFICATION_EVENT_REASONS.rerun;

export const PROVIDER_VERIFICATION_ID_RE = /^pver_[a-z2-7]{26}$/;
export const PROVIDER_SLUG_RE = /^[a-z][a-z0-9_]{1,39}$/;
/** Ugjennomsiktig evidensreferanse (id til et dokument/en sak, aldri innholdet). */
export const PROVIDER_EVIDENCE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

export interface ProviderVerificationRow {
  readonly verification_id: string;
  readonly tenant_id: string;
  readonly provider: string;
  readonly kind: ProviderVerificationKind;
  readonly status: ProviderVerificationStatus;
  readonly evidence_ref: string | null;
  readonly blocks: readonly ProviderGatedFunction[];
  readonly verified_at: string | null;
  readonly expires_at: string | null;
  readonly created_by: string;
  readonly created_at: string;
  readonly status_changed_at: string;
}

/** `passed`/`waived` med en utløpt frist teller som `expired` (utløpt = blokkerer igjen). Ugyldig `now` gir `RangeError`; en frist som ikke lar seg tolke er utløpt (fail closed). */
export function effectiveVerificationStatus(row: { readonly status: ProviderVerificationStatus; readonly expires_at: string | null }, now: Date): ProviderVerificationStatus {
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  if (!Number.isFinite(nowMs)) throw new RangeError("verification_now_invalid");
  if ((row.status === "passed" || row.status === "waived") && row.expires_at !== null) {
    const expires = Date.parse(row.expires_at);
    if (!Number.isFinite(expires) || expires <= nowMs) return "expired";
  }
  return row.status;
}

export type ProviderBlockReason = "no_verification" | "not_started" | "pending" | "failed" | "expired";

export type ProviderBlockDecision = { readonly blocked: false } | { readonly blocked: true; readonly reason: ProviderBlockReason };

const BLOCK_ORDER: readonly ProviderBlockReason[] = ["failed", "expired", "pending", "not_started", "no_verification"];

/**
 * Evaluatoren (ren): er funksjonen `fn` sperret for `provider` i tenanten? Kun rader for DENNE provideren teller, og kun de som oppgir `fn` i `blocks` er relevante (en verifisering sperrer bare det den sier). Uten NOEN rad for provideren er svaret
 * `no_verification` (fail closed: ukjent er ikke godkjent). Er det rader for provideren men ingen oppgir `fn`, er `fn` ikke sperret. En relevant rad som ikke er `passed` eller `waived` (etter utløp) sperrer; ALLE relevante rader må være godkjent. Den ENE koden som
 * sperrer er den mest alvorlige (failed > expired > pending > not_started).
 */
export function providerVerificationBlocks(rows: readonly ProviderVerificationRow[], query: { readonly tenant_id: string; readonly provider: string; readonly fn: ProviderGatedFunction; readonly now: Date }): ProviderBlockDecision {
  const forProvider = rows.filter((r) => r.tenant_id === query.tenant_id && r.provider === query.provider);
  if (forProvider.length === 0) return { blocked: true, reason: "no_verification" };
  const gating = forProvider.filter((r) => r.blocks.includes(query.fn));
  const reasons: ProviderBlockReason[] = [];
  for (const row of gating) {
    const status = effectiveVerificationStatus(row, query.now);
    if (status !== "passed" && status !== "waived") reasons.push(status);
  }
  if (reasons.length === 0) return { blocked: false };
  return { blocked: true, reason: BLOCK_ORDER.find((r) => reasons.includes(r)) ?? "failed" };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Beslutningen (K4): treffer kallet en registrert tilkobling, og er den tilgjengelig?
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Faktaene en delegert rad trenger: er personens medlemskap brukbart NÅ, og organisasjonens livssyklus (`null` = tenanten er ikke org-styrt). `member_status` (medlemskapets status; `null` = ukjent) brukes kun av sveipet til å skille en suspendert
 * person (tilkoblingen suspenderes) fra en tilbakekalt (tilkoblingen tilbakekalles); selve tilgangsavgjørelsen bruker kun `member_usable`.
 */
export interface DelegatedFacts {
  readonly member_usable: boolean;
  readonly org_lifecycle_state: string | null;
  readonly member_status?: string | null | undefined;
}

export type ConnectionActionClass = "A" | "B" | "C" | "D";

/** Interne avslagskoder (lukket; kun i revisjon og signaler, aldri mot klienten). */
export const CONNECTION_DENIAL_CODES = [
  "connection_revoked", "connection_retired", "connection_suspended", "member_unusable", "org_not_active", "provider_verification_blocked", "connection_pending_write", "row_invalid", "gate_unavailable"
] as const;
export type ConnectionDenialCode = (typeof CONNECTION_DENIAL_CODES)[number];

export function isConnectionDenialCode(value: unknown): value is ConnectionDenialCode {
  return typeof value === "string" && (CONNECTION_DENIAL_CODES as readonly string[]).includes(value);
}

/** Den ENE koden klienten og modellen får (ingen orakel for HVORFOR: status, delegasjon og verifisering ser like ut). Ukjent kode = samme kode (fail closed). */
export const CONNECTION_CLIENT_DENIAL_REASON = "connection_unavailable";
export function clientSafeConnectionReason(_code?: unknown): typeof CONNECTION_CLIENT_DENIAL_REASON {
  return CONNECTION_CLIENT_DENIAL_REASON;
}

export type ConnectionAccessDecision =
  | { readonly kind: "legacy" }
  | { readonly kind: "allow"; readonly connection_ids: readonly string[] }
  | { readonly kind: "deny"; readonly code: ConnectionDenialCode; readonly connection_id: string | null };

export interface ConnectionCandidate {
  readonly row: ConnectionRow;
  /** Kun for `delegated_user`; mangler den, er raden ikke vurdert og regnes som utilgjengelig (fail closed). */
  readonly facts?: DelegatedFacts | null | undefined;
}

export interface ConnectionAccessInput {
  /** Radene som matcher (tenant, miljø, connector) FRA databasen for kallets connector(e). Rader for et annet miljø eller en annen tenant er aldri med. */
  readonly candidates: readonly ConnectionCandidate[];
  /** Antall kandidatrader som IKKE lot seg tolke (en rad rørt utenom tjenesten). Hver er utilgjengelig (`row_invalid`): ukjent er aldri «legacy». */
  readonly invalid_rows?: number;
  readonly action_class: ConnectionActionClass;
  /** Den AUTENTISERTE personen (aldri fra en parameter): en delegert rad styrer kun kallene til sin egen person. */
  readonly person_id: string;
  readonly provider_rows: readonly ProviderVerificationRow[];
  readonly now: Date;
}

const DENIAL_SEVERITY: readonly ConnectionDenialCode[] = [
  "connection_revoked", "connection_retired", "connection_suspended", "org_not_active", "member_unusable", "provider_verification_blocked", "connection_pending_write", "row_invalid", "gate_unavailable"
];

/** Kodene for en rad som STOPPER connectoren så lenge den finnes (deny-wins, F1): tilbakekalt eller suspendert. Alle andre koder (avviklet, ventende, medlem/organisasjon, provider, ugyldig) nekter kun når INGEN rad er tilgjengelig. */
export const CONNECTION_STOPPING_DENIAL_CODES: readonly ConnectionDenialCode[] = Object.freeze(["connection_revoked", "connection_suspended"] as const);

/**
 * Avgjør et kall mot de registrerte tilkoblingene for dets connector(e). Reglene (A2-A4, fiks-runde 1 F1/F2):
 *  - ingen anvendbar rad (og ingen rad som ikke lot seg tolke): `legacy` (uregistrert = den eldre stien UENDRET for alltid; en delegert rad er kun anvendbar for sin egen person);
 *  - en anvendbar rad er TILGJENGELIG når: status `active`/`degraded` (eller `pending` kun for ren lesing, klasse A: proben som verifiserer den), og - for `delegated_user` - personens medlemskap er brukbart og organisasjonen `active` (eller ikke org-styrt),
 *    og - for `ai_provider` og `delegated_user` med persondata - provider-verifiseringen ikke sperrer funksjonen (§13.3);
 *  - DENY-WINS per connector (F1): er NOEN anvendbar rad for connectoren `revoked` eller `suspended`, er connectoren STOPPET i dette omfanget (tenant, miljø, personens egne rader) og kallet nektes, også når en annen rad er tilgjengelig.
 *    Å reaktivere (`resume`) eller avvikle (`retire`) den stoppede raden er det som åpner connectoren igjen. `retired`/ventende/ikke-brukbart medlem/provider nekter alene IKKE når en annen rad er tilgjengelig (A10: en ny rad slår en avviklet);
 *  - er INGEN rad stoppet og NOEN tilgjengelig: `allow`. Ellers `deny` med den mest alvorlige koden (revoked > retired > suspended > org/medlem > provider > pending > ugyldig rad), og ved likhet den laveste connection_id;
 *  - et kall som treffer FLERE connectorer (delt ref + ukjent verktøy, D2) vurderes per connector og nektes når NOEN av dem nektes (fail closed); en connector uten registrerte rader er legacy og nekter aldri. En rad som ikke lot seg tolke (`invalid_rows`) er utilgjengelig
 *    men stopper ikke alene når en lesbar rad er tilgjengelig (PARTIAL, runbook §15: en ulesbar rad kan ikke kjennes som tilbakekalt).
 * `restricted_finance` svekkes aldri: dette er KUN en ekstra sperre; Finance Gateway og klasse D kjører uendret rundt den.
 */
export function decideConnectionAccess(input: ConnectionAccessInput): ConnectionAccessDecision {
  const invalid = input.invalid_rows ?? 0;
  const applicable = input.candidates.filter((c) => c.row.mode !== "delegated_user" || c.row.delegated_person_id === input.person_id);
  if (applicable.length === 0 && invalid === 0) return { kind: "legacy" };
  const byConnector = new Map<string, ConnectionCandidate[]>();
  for (const candidate of applicable) byConnector.set(candidate.row.connector_id, [...(byConnector.get(candidate.row.connector_id) ?? []), candidate]);
  const allowed: string[] = [];
  const denials: Array<{ code: ConnectionDenialCode; connection_id: string | null }> = [];
  for (const group of byConnector.values()) {
    const available: string[] = [];
    const own: Array<{ code: ConnectionDenialCode; connection_id: string | null }> = [];
    for (const candidate of group) {
      const code = unavailableCode(candidate, input);
      if (code === null) available.push(candidate.row.connection_id);
      else own.push({ code, connection_id: candidate.row.connection_id });
    }
    if (available.length === 0) {
      denials.push(...own);
      continue;
    }
    const stopped = own.filter((d) => CONNECTION_STOPPING_DENIAL_CODES.includes(d.code));
    if (stopped.length > 0) denials.push(...stopped);
    else allowed.push(...available);
  }
  if (denials.length === 0 && allowed.length > 0) return { kind: "allow", connection_ids: allowed.sort() };
  for (let i = 0; i < invalid; i += 1) denials.push({ code: "row_invalid", connection_id: null });
  denials.sort((a, b) => DENIAL_SEVERITY.indexOf(a.code) - DENIAL_SEVERITY.indexOf(b.code) || (a.connection_id ?? "").localeCompare(b.connection_id ?? ""));
  const first = denials[0] as { code: ConnectionDenialCode; connection_id: string | null };
  return { kind: "deny", code: first.code, connection_id: first.connection_id };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Advarsler ved overlapp (F1 deny-wins): register/link av en rad ved siden av en annen for samme connector
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Faste advarselskoder (aldri en sperre, kun synlighet; CLI-utskrift og `warnings` i tjenestens resultat):
 *  - `second_live_connection`: en ANNEN levende rad (ventende/aktiv/degradert/suspendert) finnes for samme tenant, miljø, connector og modus (og samme person for en delegert rad): to rader for samme sak;
 *  - `connector_stopped_by_other_row`: en annen rad for samme connector er `revoked`/`suspended`: deny-wins gjør at connectoren er stoppet i dette omfanget til den raden er avviklet (`retire`) eller gjenopptatt (`resume`), uansett denne raden.
 */
export const CONNECTION_WARNING_CODES = ["second_live_connection", "connector_stopped_by_other_row"] as const;
export type ConnectionWarningCode = (typeof CONNECTION_WARNING_CODES)[number];

export interface ConnectionWarning {
  readonly code: ConnectionWarningCode;
  /** De ANDRE radenes id-er (sortert, aldri verdier). */
  readonly connection_ids: readonly string[];
}

/**
 * Ren: advarslene for `subject` gitt radene i samme tenant/miljø/connector (`others` kan inneholde subject selv og avviklede rader; begge ignoreres). En annen persons delegerte rad er ikke anvendbar for subject (og omvendt) og teller ikke.
 */
export function connectionOverlapWarnings(subject: ConnectionRow, others: readonly ConnectionRow[]): readonly ConnectionWarning[] {
  const relevant = others.filter(
    (o) => o.connection_id !== subject.connection_id && o.tenant_id === subject.tenant_id && o.environment === subject.environment && o.connector_id === subject.connector_id && o.status !== "retired" &&
      (subject.mode === "delegated_user" ? o.mode !== "delegated_user" || o.delegated_person_id === subject.delegated_person_id : o.mode !== "delegated_user")
  );
  const idsOf = (rows: readonly ConnectionRow[]): string[] => rows.map((o) => o.connection_id).sort();
  const second = idsOf(relevant.filter((o) => o.mode === subject.mode && CONNECTION_LIVE_STATUSES.includes(o.status)));
  const stopping = idsOf(relevant.filter((o) => o.status === "revoked" || o.status === "suspended"));
  return [
    ...(second.length > 0 ? [{ code: "second_live_connection" as const, connection_ids: second }] : []),
    ...(stopping.length > 0 ? [{ code: "connector_stopped_by_other_row" as const, connection_ids: stopping }] : [])
  ];
}

function unavailableCode(candidate: ConnectionCandidate, input: ConnectionAccessInput): ConnectionDenialCode | null {
  const { row } = candidate;
  if (row.status === "revoked") return "connection_revoked";
  if (row.status === "retired") return "connection_retired";
  if (row.status === "suspended") return "connection_suspended";
  if (row.status === "pending" && input.action_class !== "A") return "connection_pending_write";
  if (row.status !== "pending" && row.status !== "active" && row.status !== "degraded") return "row_invalid";
  if (row.mode === "delegated_user") {
    const facts = candidate.facts;
    if (facts === undefined || facts === null) return "member_unusable";
    if (!facts.member_usable) return "member_unusable";
    if (facts.org_lifecycle_state !== null && facts.org_lifecycle_state !== "active") return "org_not_active";
  }
  if ((row.mode === "ai_provider" || row.mode === "delegated_user") && isPersonDataClass(row.data_class)) {
    const fn: ProviderGatedFunction = row.mode === "ai_provider" ? "ai_data_egress" : "delegated_person_data";
    if (providerVerificationBlocks(input.provider_rows, { tenant_id: row.tenant_id, provider: row.connector_id, fn, now: input.now }).blocked) return "provider_verification_blocked";
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Måling mot secret_ref (K3, A5): rotasjon speiles som `degraded` KUN som måling
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type ConnectionDegradeReason = Extract<ConnectionReasonCode, "rotation_required" | "rotation_overdue" | "secret_ref_revoked">;

/**
 * Hva det lenkede secret_ref-et (MC5b) sier om tilkoblingen: et tilbakekalt/avviklet ref = `secret_ref_revoked`; et ref som krever eller er under rotasjon = `rotation_required`; kalenderforfall (overdue/stale) = `rotation_overdue`; ellers `null` (ingen måling å melde).
 * Resultatet er en MÅLING (`degraded`), aldri en sperre: kalenderforfall nekter aldri (D-41), og eieren er suveren.
 */
export function connectionDegradeReasonFromSecretRef(input: { readonly secret_ref_status: string | null; readonly rotation_status: string | null }): ConnectionDegradeReason | null {
  const { secret_ref_status: status, rotation_status: rotation } = input;
  if (status === "revoked" || status === "retired") return "secret_ref_revoked";
  if (status === "rotation_required" || status === "rotating") return "rotation_required";
  if (rotation === "overdue" || rotation === "stale") return "rotation_overdue";
  return null;
}

/** Er tilkoblingens verifisering utløpt NÅ? (`verified` med en frist som er passert; en frist som ikke lar seg tolke er utløpt.) Ugyldig `now` gir `RangeError`. */
export function connectionVerificationExpired(row: { readonly verification_status: ConnectionVerificationStatus; readonly verification_expires_at: string | null }, now: Date): boolean {
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  if (!Number.isFinite(nowMs)) throw new RangeError("verification_now_invalid");
  if (row.verification_status !== "verified" || row.verification_expires_at === null) return false;
  const expires = Date.parse(row.verification_expires_at);
  return !Number.isFinite(expires) || expires <= nowMs;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Sveipet (K3 `tick`): hva en periodisk gjennomgang gjør med en rad (ren plan; tjenesten utfører)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type ConnectionSweepAction =
  | { readonly op: "suspend"; readonly reason: "member_unusable" | "org_suspended" }
  | { readonly op: "revoke"; readonly reason: "member_unusable" | "org_offboarding" | "org_not_active" }
  | { readonly op: "expire_verification" }
  | { readonly op: "degrade"; readonly reason: ConnectionDegradeReason | "verification_failed" | "verification_expired" }
  | { readonly op: "recover" };

export interface ConnectionSweepFacts {
  readonly row: ConnectionRow;
  /** Kun for `delegated_user`; mangler den for en delegert rad, regnes medlemmet som ubrukelig (fail closed). */
  readonly delegated?: DelegatedFacts | null | undefined;
  /** Status på det lenkede secret_ref-et (MC5b) og dets rotasjonsmåling; `null` = ikke lenket/ukjent. */
  readonly secret_ref_status: string | null;
  readonly rotation_status: string | null;
  readonly now: Date;
}

/**
 * Planen for ÉN rad (A5): sveipet strammer kun inn, aldri løsner (en gjenopptakelse er alltid en eier-handling). Rekkefølgen er fast:
 *  1. `revoked`/`retired`: ingenting.
 *  2. delegert: organisasjonens livssyklus (suspended -> suspender; offboarding -> tilbakekall `org_offboarding`; alt annet enn active -> tilbakekall `org_not_active`), deretter medlemmet (tilbakekalt medlemskap -> tilbakekall; ellers ikke brukbart -> suspender).
 *     En slik begrensende handling er ALENE (ingen måling oppå). Er raden allerede `suspended` og den ville blitt suspendert, gjøres ingenting.
 *  3. `suspended`: ikke målt (gjenopptakelse er manuell).
 *  4. verifiseringen utløpt (`verified` med passert frist) -> `expire_verification`.
 *  5. måling (kun active/degraded): lenket secret_ref (rotasjon, tilbakekalt) eller verifisering som har feilet/utløpt -> `degrade` (fra active); ingen slik grunn lenger -> `recover` (fra degraded). Måling er aldri en sperre.
 */
export function planConnectionSweep(facts: ConnectionSweepFacts): readonly ConnectionSweepAction[] {
  const { row, now } = facts;
  if (row.status === "revoked" || row.status === "retired") return [];
  if (row.mode === "delegated_user") {
    const d = facts.delegated;
    const org = d?.org_lifecycle_state ?? null;
    if (org !== null && org !== "active") {
      if (org === "suspended") return row.status === "suspended" ? [] : [{ op: "suspend", reason: "org_suspended" }];
      return [{ op: "revoke", reason: org === "offboarding" ? "org_offboarding" : "org_not_active" }];
    }
    if (d === undefined || d === null || !d.member_usable) {
      if ((d?.member_status ?? null) === "revoked") return [{ op: "revoke", reason: "member_unusable" }];
      return row.status === "suspended" ? [] : [{ op: "suspend", reason: "member_unusable" }];
    }
  }
  if (row.status === "suspended") return [];
  const actions: ConnectionSweepAction[] = [];
  const expiredNow = connectionVerificationExpired(row, now);
  if (expiredNow) actions.push({ op: "expire_verification" });
  if (row.status === "active" || row.status === "degraded") {
    const verificationProblem = row.verification_status === "failed" ? "verification_failed" : row.verification_status === "expired" || expiredNow ? "verification_expired" : null;
    const reason = connectionDegradeReasonFromSecretRef({ secret_ref_status: facts.secret_ref_status, rotation_status: facts.rotation_status }) ?? verificationProblem;
    if (row.status === "active" && reason !== null) actions.push({ op: "degrade", reason });
    if (row.status === "degraded" && reason === null) actions.push({ op: "recover" });
  }
  return actions;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Revisjon og signaler (K5/K8)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Faste revisjonskoder (`audit_events.type`): ingen verdi, ingen leverandørtekst, ingen PII. */
export const CONNECTION_AUDIT_TYPES = [
  "connection.registered", "connection.linked", "connection.verified", "connection.activated", "connection.degraded", "connection.recovered", "connection.suspended", "connection.resumed", "connection.revoked", "connection.retired",
  "connection.denied", "connection.would_deny", "connection.invalidation_done", "connection.invalidation_partial", "connection.swept", "provider_verification.seeded", "provider_verification.changed"
] as const;
export type ConnectionAuditType = (typeof CONNECTION_AUDIT_TYPES)[number];

export const CONNECTION_SIGNAL_KINDS = ["would_deny", "denied", "suspended", "revoked", "retired", "degraded", "verification_expired", "invalidation_partial", "swept"] as const;
export type ConnectionSignalKind = (typeof CONNECTION_SIGNAL_KINDS)[number];

const SIGNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export const ConnectionSignalSchema = z
  .object({
    kind: z.enum(CONNECTION_SIGNAL_KINDS),
    tenant_id: z.string().regex(SIGNAL_ID_RE),
    at_ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    /** Den lukkede årsaks-/avslagskoden (aldri fritekst). */
    code: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(),
    connection_id: z.string().regex(CONNECTION_ID_RE).optional(),
    connector_id: z.string().regex(CONNECTION_CONNECTOR_ID_RE).optional(),
    environment: VaultEnvironmentSchema.optional(),
    mode: ConnectionModeSchema.optional(),
    correlation: z.string().regex(CONNECTION_CORRELATION_RE).optional(),
    /** Fiks-runde 1 (F4): antall nektelser porten talte men ikke lagret siden forrige lagrede hendelse for samme nøkkel (kun `would_deny`/`denied`; aldri 0). */
    suppressed_count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional()
  })
  .strict();
export type ConnectionSignal = z.infer<typeof ConnectionSignalSchema>;

/**
 * Porten sikkerhetshendelser leveres til (K5 pkt. 4). INGEN avhengighet til MC-13a (Security Event Plane kobles av hook-pakken senere; anbefalte kroker står i runbooken): mottakeren i produksjon er loggen, og testimplementasjonen
 * (`RecordingConnectionSignalSink`) husker signalene. En sink kan aldri endre en avgjørelse: en feil den kaster telles og ignoreres.
 */
export interface ConnectionSignalSink {
  emit(signal: ConnectionSignal): void | Promise<void>;
}
