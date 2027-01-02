import type pg from "pg";
import {
  CORRELATION_ID_FORMAT,
  EVENT_TYPE_REGISTRY,
  EventEnvelopeV2Schema,
  eventContentDigest,
  parseEventEnvelopeV2,
  upgradeEventEnvelope,
  type EnvelopeIssue,
  type ErrorCode,
  type EventEnvelopeV2,
  type EventTypeRegistry
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { scanForSecrets } from "./secret-scan.ts";
import { scanStructuredForSecrets } from "./secret-scan-structured.ts";

/**
 * WP-DX1a (HF6 §15, D-CI-02, H6-CI27): POSTGRES-UTBOKS for EventEnvelope v2 på den EKSISTERENDE `events`-tabellen (migrasjon 250): én lagring, ingen kopi, ingen ny meldingsmotor, ingen LISTEN/NOTIFY (CANONICAL §1.2).
 * DORMANT/BUILT_UNWIRED: ingen kjøretid (`apps/*`) importerer dette ennå, og `EventWriter`/`audit-writer.ts` er uendret (v1-skriving gir nøyaktig samme rad som før).
 *
 * SKRIVING (`appendEventV2`):
 *  - gis en POOL, skrives raden i en egen tenant-transaksjon; gis en KLIENT, skrives den i KALLERENS transaksjon (transaksjonell utboks: hendelsen committer eller ruller tilbake sammen med forretningsskrivingen).
 *    Klienten MÅ allerede ha tenant-kontekst: uten den feiler skrivingen LUKKET (`DB_DATA.RLS_DENY`), og en kontekst for en annen tenant er `SECURITY.CROSS_TENANT_ESCAPE`. Forhåndssjekken er hjelp og diagnose; RLS (WITH CHECK) er bakstopperen.
 *  - validering FØR databasen (`parseEventEnvelopeV2`: strukturen, registrert type, skjemaversjon, tidsstempler fra 0001-01-01 (Postgres kjenner ikke år 0000), 8 KB-tak, typet nyttelast): en forventet feil når aldri databasen og forgifter ikke kallerens
 *    transaksjon. Den validerte konvolutten KOPIERES (`structuredClone`) rett etter valideringen, så vakt, digest og INSERT ser samme innhold selv om kalleren endrer sitt objekt etterpå.
 *  - UVENTEDE DATABASEFEIL: hele INSERT-en går under et savepoint (klient-modus: i kallerens transaksjon; uten åpen transaksjon, 25P01, går den uten), så en databasefeil ruller tilbake til savepointet og kallerens transaksjon er brukbar etterpå.
 *    SQLSTATE-klasse 22 (data exception) og andre unikhetsbrudd enn `events_pkey` kastes som `db_constraint_violation` (token `pg_<SQLSTATE>` / `unique:<navn>`), `events_pkey` er konflikten `event_id_taken` (et resultat), og alt annet (tilkobling,
 *    serialisering ...) kastes uendret så kalleren kan prøve på nytt. Kostnad: én subtransaksjons-xid pr skriving (mer enn 64 skrivinger i én transaksjon flyter over subxid-bufferen i andres øyeblikksbilder: tregere, aldri feil).
 *  - NYTTELASTVAKT (port `PayloadGuard`; standard = SEC2s strukturerte skanner `scanStructuredForSecrets` over nyttelasten (nøkler og verdier) og ID-lignende felt: dedupe_key, aktør, oppgave, økt, ref-ID): et funn AVVISER hendelsen (aldri redigering) med
 *    `SECURITY.EXFILTRATION_ATTEMPT`; en vakt som kaster avviser også (lukket, `WORKER_INFRA.STATE_UNKNOWN`). Feil og revisjon bærer kun funntyper, aldri verdier: revisjonen av en avvisning kopierer kun ID-er som hver for seg består vakten.
 *    `options.guard` ERSTATTER standardskanneren (legger ikke til): en injisert vakt må selv dekke det skanneren dekker.
 *  - IDEMPOTENT på (tenant, `dedupe_key` -> `idempotency_key`): samme nøkkel og samme innholds-digest = `duplicate` (den eksisterende radens id), ANNET innhold = eksplisitt `conflict` (`DB_DATA.DUPLICATE_DATA`), aldri et stille duplikat.
 *    En eksisterende v1-rad med samme nøkkel kan ikke sammenlignes på innhold og er også en konflikt. `event_id` er globalt primærnøkkel: en opptatt `event_id` er konflikten `event_id_taken` (også når raden tilhører en annen tenant, som RLS
 *    skjuler: et kjent, dokumentert eksistensorakel). Konflikter og avvisninger revideres (`audit_events`), uten nyttelast.
 *
 * LEVERING (`consumeEvents`, `skipBlockedEvent`, `readConsumerCursor`): PULL med en markør per (tenant, konsument) i `event_consumer_cursors`; ingen LISTEN/NOTIFY.
 *  - HORISONT: kun rader med `tx_id < pg_snapshot_xmin(pg_current_snapshot())` leses, i (tx_id, seq)-rekkefølge. Alle transaksjoner under horisonten er ferdige (committet eller avbrutt), så ingen ny rad kan dukke opp bak en markør som er
 *    flyttet forbi dem. En ren seq-markør ville tapt rader (en transaksjon som tok et lavt seq-nummer kan committe sist); en langvarig åpen transaksjon forsinker derimot levering, aldri taper den noe. Horisonten og radene leses i ÉN setning (samme snapshot).
 *  - ATOMISK: handleren kjøres og markøren flyttes i SAMME transaksjon (én transaksjon per levert hendelse): en krasj midt i handleren gir ingen markørflytt og ingen delvis virkning, og hendelsen leveres på nytt (handlere er idempotente på `event_id`).
 *  - EKSKLUSIV: raden i `event_consumer_cursors` låses `FOR UPDATE SKIP LOCKED`; en samtidig konsument med samme id får `busy` umiddelbart og kjører aldri parallelt.
 *  - GIFT: feiler handleren, ruller den hendelsens virkning tilbake (savepoint), markøren STÅR og `blocked_event_id`/`attempts` settes (feilklassen er et begrenset token, aldri feilmeldingen). Ingen auto-hopp: neste kall prøver samme hendelse på nytt,
 *    og eneste vei FORBI en hendelse som ikke lar seg behandle er en eksplisitt, auditert `skipBlockedEvent`. Rader som ikke kan leses (uregistrert v1-type, digest som ikke stemmer) blokkerer likt.
 *  - v1-rader (envelope_version NULL) leveres også, i v2-visning via `upgradeEventEnvelope` (syntetisk sporing; `stored_envelope_version` 1).
 *  - RESTORE-FARE: xid-telleren hører til KLYNGEN. En full restore (`pg_dump -Fc` -> `pg_restore` inn i en tom database i en ny klynge) BEVARER `tx_id` og markørenes `last_tx` ordrett (utløseren opprettes etter dataene), og er kildens xid høyere
 *    enn den nye klyngens teller, ligger radene og markørene «i fremtiden» (tx_id/last_tx >= xmax). Levering feiler da LUKKET (`xid_horizon_regression`) i stedet for å stå stille eller tape rader. Operatøren må normalisere RADENE (obligatorisk, før
 *    produsentene startes) og sette om MARKØRENE (oppskriftene i runbooken §6; oppskrift 2 «rebase» mister hendelser hvis en produsent skriver mellom restore og normalisering).
 *
 * Feil bærer STABILE DX0-koder fra feilkode-registeret (ingen nye koder).
 */

export type EventOutboxReason =
  | "envelope_invalid"
  | "payload_secret_detected"
  | "payload_guard_failed"
  | "tenant_context_missing"
  | "tenant_context_mismatch"
  | "rls_denied"
  | "db_constraint_violation"
  | "invalid_argument"
  | "xid_horizon_regression"
  | "cursor_missing"
  | "no_blocked_event"
  | "blocked_event_not_next"
  | "actor_tenant_mismatch";

/** Hver årsak har nøyaktig én registrert DX0-kode (`packages/contracts/src/error-codes.ts`); testen sjekker at alle finnes. */
export const EVENT_OUTBOX_ERROR_CODES: Readonly<Record<EventOutboxReason, ErrorCode>> = Object.freeze({
  envelope_invalid: "DB_DATA.CONSTRAINT_VIOLATION",
  payload_secret_detected: "SECURITY.EXFILTRATION_ATTEMPT",
  payload_guard_failed: "WORKER_INFRA.STATE_UNKNOWN",
  tenant_context_missing: "DB_DATA.RLS_DENY",
  tenant_context_mismatch: "SECURITY.CROSS_TENANT_ESCAPE",
  rls_denied: "DB_DATA.RLS_DENY",
  db_constraint_violation: "DB_DATA.CONSTRAINT_VIOLATION",
  invalid_argument: "DB_DATA.CONSTRAINT_VIOLATION",
  xid_horizon_regression: "DB_DATA.CORRUPT_DATA",
  cursor_missing: "DB_DATA.STALE_DATA",
  no_blocked_event: "DB_DATA.STALE_DATA",
  blocked_event_not_next: "DB_DATA.STALE_DATA",
  actor_tenant_mismatch: "SECURITY.CROSS_TENANT_ESCAPE"
});

/** Feil fra utboksen. `issues` har kun stier og koder (aldri verdier). */
export class EventOutboxError extends Error {
  readonly code: ErrorCode;
  constructor(
    readonly reason: EventOutboxReason,
    readonly issues: readonly EnvelopeIssue[] = []
  ) {
    const code = EVENT_OUTBOX_ERROR_CODES[reason];
    super(`event_outbox_${reason} (${code})${issues.length > 0 ? `: ${issues.map((i) => `${i.path === "" ? "(objekt)" : i.path}:${i.code}`).join(",")}` : ""}`.slice(0, 500));
    this.name = "EventOutboxError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Nyttelastvakten (port)
// ---------------------------------------------------------------------------------------------------------------------

export interface PayloadGuardVerdict {
  readonly ok: boolean;
  /** Funntyper (aldri verdier). */
  readonly kinds: readonly string[];
}

/**
 * Porten: avgjør om det som skal lagres (en struktur: ID-lignende felt og hele nyttelasten, se `guardSubject`) er fritt for hemmeligheter. En implementasjon som kaster behandles som en avvisning (lukket). Inndata er `unknown` så
 * en streng også kan sjekkes direkte.
 */
export interface PayloadGuard {
  check(subject: unknown): PayloadGuardVerdict;
}

/**
 * Standardvakten: SEC2s STRUKTURERTE skanner (`scanStructuredForSecrets`): hver streng skannes, søsken-strenger skannes sammen (et token delt over to felt fanges), verdier under hemmelige NØKKELNAVN (`password`, `api_key`, ...) er
 * hemmeligheter uansett format, og dybde/størrelse/sykluser er begrenset fail-closed. Skanneren REDIGERER; her er et funn en AVVISNING: hendelsen skrives ikke (en redigert nyttelast ville vært en annen hendelse enn produsenten sendte).
 * Kjente grenser arves fra skanneren (se `docs/runbooks/WPSEC2_SECRET_SCAN.md` §5: en frittstående hex/base64 uten nøkkelord flagges aldri; Luhn-regelen kan treffe en 13-sifret tekst som er et epoch-ms-tidsstempel).
 */
export const secretScanPayloadGuard: PayloadGuard = {
  check(subject) {
    const kinds = [...new Set(scanStructuredForSecrets(subject).findings.map((f) => f.kind))];
    return kinds.length === 0 ? { ok: true, kinds: [] } : { ok: false, kinds };
  }
};

/**
 * Alt vakten skal se: ALLE ID-lignende felt som kan bære fritekst (dedupe_key, aktør, oppgave, økt, ref-ID) og hele nyttelasten (nøkler og verdier). Sporings-ID-ene (heksadesimale), tidsstemplene og de formbundne feltene (type, versjon,
 * kilde, tenant, rom, tillit) er bevisst IKKE med: tilfeldige heksadesimale tegn gir falske kortnummer-treff, og de andre kan ikke bære et token (regulært uttrykk/enum/registrert). `task_id` og `session_id` HAR alfabetet `[A-Za-z0-9._:-]` og kan
 * dermed bære et token som ellers ville blitt lagret i den append-only tabellen (fiks-runde 1, L1). Nøkkelnavnene her (`ids`, `payload`) er ikke hemmelighetsord, så de utløser ikke nøkkelnavn-regelen selv.
 */
function guardSubject(e: EventEnvelopeV2): Record<string, unknown> {
  const ids = [e.dedupe_key, e.actor_ref, ...(e.task_id !== undefined ? [e.task_id] : []), ...(e.session_id !== undefined ? [e.session_id] : []), ...(e.payload_ref !== undefined ? [e.payload_ref.id] : [])];
  return { ids, ...(e.payload !== undefined ? { payload: e.payload } : {}) };
}

const SAFE_KIND = /^[a-z][a-z0-9_]{0,39}$/;
const kindIssues = (kinds: readonly string[]): EnvelopeIssue[] => [...new Set(kinds)].slice(0, 12).map((k) => ({ path: "payload", code: `secret:${SAFE_KIND.test(k) ? k : "unknown"}` }));

// ---------------------------------------------------------------------------------------------------------------------
// Skriving
// ---------------------------------------------------------------------------------------------------------------------

/** En pool (egen transaksjon) eller en klient (kallerens transaksjon). */
export type OutboxTarget = pg.Pool | pg.ClientBase;

const isPool = (target: OutboxTarget): target is pg.Pool => typeof (target as pg.Pool).totalCount === "number" && typeof (target as pg.Pool).connect === "function";

export interface AppendEventOptions {
  /** Nyttelastvakten (standard: `secretScanPayloadGuard`). */
  guard?: PayloadGuard;
  /** Hendelsestype-registeret (standard: `EVENT_TYPE_REGISTRY`). */
  registry?: EventTypeRegistry;
  /** Transportens klokke: stempler `observed_at` når den mangler. */
  now?: () => Date;
}

export type AppendConflictReason = "content_differs" | "existing_row_is_v1" | "event_id_taken";

export type AppendEventResult =
  | { status: "inserted"; event_id: string; seq: string; tx_id: string; content_digest: string }
  | { status: "duplicate"; event_id: string; content_digest: string }
  | { status: "conflict"; event_id: string; reason: AppendConflictReason; error_code: "DB_DATA.DUPLICATE_DATA" };

/** `writeAudit` bruker kun `.query`; en pool-klient og en vanlig klient er likeverdige for den. */
const auditClient = (client: pg.ClientBase): pg.PoolClient => client as pg.PoolClient;

const personOf = (actorRef: string): string => (actorRef.startsWith("user:") ? actorRef.slice("user:".length) : "system");

async function currentTenant(client: pg.ClientBase): Promise<string | null> {
  const r = await client.query("SELECT current_setting('jarvis.tenant_id', true) AS tenant");
  const tenant = (r.rows[0] as { tenant: string | null } | undefined)?.tenant ?? null;
  return tenant === "" ? null : tenant;
}

async function assertTenantContext(client: pg.ClientBase, tenantId: string): Promise<void> {
  const current = await currentTenant(client);
  if (current === null) throw new EventOutboxError("tenant_context_missing");
  if (current !== tenantId) throw new EventOutboxError("tenant_context_mismatch");
}

interface AuditNote {
  type: string;
  reason: string;
  payload: Record<string, unknown>;
}

/** ID-ene som kopieres inn i audit-kolonnene `person_id`, `session_id` og `task_id` (`writeAudit` skanner kun `reason` og nyttelasten, ikke disse kolonnene). */
interface AuditIds {
  person_id: string;
  session_id?: string;
  task_id?: string;
}

/** Hendelsens egne ID-er, for revisjon av en hendelse vakten HAR godkjent (konflikter). */
const trustedAuditIds = (e: EventEnvelopeV2): AuditIds => ({
  person_id: personOf(e.actor_ref),
  ...(e.session_id !== undefined ? { session_id: e.session_id } : {}),
  ...(e.task_id !== undefined ? { task_id: e.task_id } : {})
});

/**
 * En AVVIST hendelse er mistenkt: ID-ene i den kopieres kun til audit-kolonnene når hver av dem for seg består vakten (den som ble brukt i kallet OG standardskanneren). Ellers ville revisjonen av en avvisning selv lagre det som ble avvist
 * (fiks-runde 1, L1: et token i `task_id`/`session_id`/aktør-ID ble ekkoet til `audit_events`). En ID som ikke består (eller en vakt som kaster) utelates; personen faller da tilbake til `system`. Beregnes synkront, FØR første await.
 */
function rejectionAuditIds(e: EventEnvelopeV2, guard: PayloadGuard): AuditIds {
  const cleanAll = (values: string[]): boolean => {
    try {
      return guard.check({ ids: values }).ok && secretScanPayloadGuard.check({ ids: values }).ok;
    } catch {
      return false;
    }
  };
  const clean = (value: string): boolean => cleanAll([value]);
  const ids = trustedAuditIds(e);
  const person = ids.person_id === "system" || clean(ids.person_id) ? ids.person_id : "system";
  const session = ids.session_id !== undefined && clean(ids.session_id) ? ids.session_id : undefined;
  const task = ids.task_id !== undefined && clean(ids.task_id) ? ids.task_id : undefined;
  // Delta-review NF-1: et token delt over flere ID-er (task_id = første halvdel, session_id = resten) består hver for seg, men vakten skanner søsken SAMMEN (i rekkefølgen aktør, oppgave, økt, som `guardSubject`) og avviste hendelsen: revisjonen
  // skal ikke lagre begge halvdelene. Består de gjenværende ID-ene ikke SAMMEN, utelates alle.
  const together = [...(person !== "system" ? [e.actor_ref] : []), ...(task !== undefined ? [task] : []), ...(session !== undefined ? [session] : [])];
  if (together.length > 1 && !cleanAll(together)) return { person_id: "system" };
  return { person_id: person, ...(session !== undefined ? { session_id: session } : {}), ...(task !== undefined ? { task_id: task } : {}) };
}

function auditParts(envelope: EventEnvelopeV2, note: AuditNote, ids: AuditIds): { subject: { tenant_id: string; person_id: string; session_id?: string }; entry: Parameters<typeof writeAudit>[2] } {
  return {
    subject: { tenant_id: envelope.tenant_id, person_id: ids.person_id, ...(ids.session_id !== undefined ? { session_id: ids.session_id } : {}) },
    entry: { type: note.type, decision: "DENY", reason: note.reason, payload: note.payload, ...(ids.task_id !== undefined ? { task_id: ids.task_id } : {}), trace_id: envelope.trace_id }
  };
}

/**
 * Revisjon på en KLIENT som aldri kan velte eller forgifte kallerens transaksjon: bak et savepoint, og kun når tenant-konteksten faktisk er den hendelsen gjelder (ellers ville RLS avvist raden). Feil svelges: hendelsen er allerede
 * avvist/konfliktmerket, og den virkelige feilen skal ikke maskeres. Brukes kun på de sjeldne avvisnings- og konfliktbanene (et savepoint som skriver er en subtransaksjon).
 */
async function auditOnClient(client: pg.ClientBase, envelope: EventEnvelopeV2, note: AuditNote, ids: AuditIds): Promise<void> {
  try {
    if ((await currentTenant(client)) !== envelope.tenant_id) return;
    const { subject, entry } = auditParts(envelope, note, ids);
    await client.query("SAVEPOINT dx1_outbox_audit");
    try {
      await writeAudit(auditClient(client), subject, entry);
      await client.query("RELEASE SAVEPOINT dx1_outbox_audit");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT dx1_outbox_audit").catch(() => undefined);
    }
  } catch {
    // beste innsats (se over)
  }
}

/** Revisjon av en avvisning FØR noen transaksjon er åpnet: pool = egen, kort tenant-transaksjon (committer selv om kalleren aldri skriver); klient = kallerens transaksjon (savepoint). */
async function auditRejected(target: OutboxTarget, envelope: EventEnvelopeV2, note: AuditNote, ids: AuditIds): Promise<void> {
  if (!isPool(target)) return auditOnClient(target, envelope, note, ids);
  try {
    const { subject, entry } = auditParts(envelope, note, ids);
    await withTenantTransaction(target, envelope.tenant_id, (client) => writeAudit(client, subject, entry));
  } catch {
    // beste innsats (se over)
  }
}

/** En uavhengig kopi av den validerte konvolutten (`structuredClone`). Det som ikke lar seg klone (en Proxy, en funksjon som har sluppet forbi) er ingen gyldig nyttelast: `envelope_invalid`, aldri et rått `DataCloneError`. */
function detach(envelope: EventEnvelopeV2): EventEnvelopeV2 {
  try {
    return structuredClone(envelope);
  } catch {
    throw new EventOutboxError("envelope_invalid", [{ path: "payload", code: "payload_not_cloneable" }]);
  }
}

function completeDraft(input: unknown, now: () => Date): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const o = input as Record<string, unknown>;
  return { ...o, envelope_version: o["envelope_version"] ?? 2, observed_at: o["observed_at"] ?? now().toISOString() };
}

/** SQLSTATE har fem tegn (store bokstaver og tall): en feilkode bærer aldri annen tekst inn i en melding. */
const SQLSTATE_FORMAT = /^[0-9A-Z]{5}$/;
/** Navn på en indeks/begrensning (identifikatorer, ikke data): gjengis i en feil kun hvis de har dette strenge formatet. */
const SAFE_DB_NAME = /^[a-z][a-z0-9_]{0,62}$/;
/** Primærnøkkelen på `events` (event_id): et brudd her betyr at event_id er opptatt. */
const EVENTS_PKEY = "events_pkey";
const INSERT_SAVEPOINT = "dx1_outbox_insert";

type InsertFailure = { kind: "event_id_taken" } | { kind: "throw"; error: unknown };

/**
 * Hva en databasefeil på INSERT betyr (fiks-runde 1: MEDIUM-2 og L3). `events_pkey` = event_id er opptatt: en forventet konflikt, et RESULTAT. Alle andre unikhetsbrudd (`events_seq_key`: identitetssekvensen ligger bak dataene, f.eks. etter en
 * restore uten setval) og SQLSTATE-klasse 22 (data exception: 22008 dato utenfor området, 22P05 uoversettelig tegn, 22P02 ugyldig tekstform ...: en VERDI kontrakten burde avvist) KASTES som den stabile DX0-koden `db_constraint_violation`, med
 * SQLSTATE eller begrensningsnavn som token, aldri som en rå databasefeil og aldri som en konflikt. Alt annet (tilkobling, serialisering, tidsavbrudd ...) kastes URØRT: kalleren trenger den opprinnelige feilen for å prøve på nytt.
 */
function classifyInsertFailure(err: unknown): InsertFailure {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  const constraint = (err as { constraint?: unknown } | null | undefined)?.constraint;
  if (code === "42501") return { kind: "throw", error: new EventOutboxError("rls_denied") };
  if (code === "23514") return { kind: "throw", error: new EventOutboxError("db_constraint_violation") };
  if (code === "23505") {
    if (constraint === EVENTS_PKEY) return { kind: "event_id_taken" };
    const name = typeof constraint === "string" && SAFE_DB_NAME.test(constraint) ? constraint : "unknown";
    return { kind: "throw", error: new EventOutboxError("db_constraint_violation", [{ path: "db", code: `unique:${name}` }]) };
  }
  if (typeof code === "string" && SQLSTATE_FORMAT.test(code) && code.startsWith("22")) return { kind: "throw", error: new EventOutboxError("db_constraint_violation", [{ path: "db", code: `pg_${code}` }]) };
  return { kind: "throw", error: err };
}

/**
 * Åpner et savepoint rundt INSERT-en, så en databasefeil aldri avbryter KALLERENS transaksjon: feilen rulles tilbake til savepointet FØR den tolkes (se `classifyInsertFailure`), og kalleren kan fortsette i samme transaksjon. En klient UTEN åpen
 * transaksjon (autocommit) kan ikke ha savepoint (25P01) og trenger det ikke: hver setning er sin egen transaksjon. Kostnad: én subtransaksjons-xid pr skriving; en transaksjon med mer enn 64 skrivinger flyter over subxid-bufferen i andres
 * øyeblikksbilder (tregere oppslag så lenge den er åpen, aldri feil resultat).
 */
async function openInsertSavepoint(client: pg.ClientBase): Promise<boolean> {
  try {
    await client.query(`SAVEPOINT ${INSERT_SAVEPOINT}`);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === "25P01") return false;
    throw err;
  }
}

/** `event_id` er opptatt (egen tenant, eller en annen tenants rad som RLS skjuler: et kjent eksistensorakel, I5): et RESULTAT, revidert i den skrivende tenanten. */
async function resolveEventIdTaken(client: pg.ClientBase, envelope: EventEnvelopeV2): Promise<AppendEventResult> {
  const holder = (await client.query("SELECT event_id::text AS event_id FROM events WHERE event_id = $1", [envelope.event_id])).rows[0] as { event_id: string } | undefined;
  const result: AppendEventResult = { status: "conflict", event_id: holder?.event_id ?? envelope.event_id, reason: "event_id_taken", error_code: "DB_DATA.DUPLICATE_DATA" };
  await auditOnClient(client, envelope, { type: "event.dedupe_conflict", reason: "event_id_taken", payload: { event_type: envelope.event_type, dedupe_key: envelope.dedupe_key, existing_event_id: result.event_id } }, trustedAuditIds(envelope));
  return result;
}

async function insertAndResolve(client: pg.ClientBase, envelope: EventEnvelopeV2, digest: string): Promise<AppendEventResult> {
  const personId = envelope.actor_ref.startsWith("user:") ? envelope.actor_ref.slice("user:".length) : null;
  const guarded = await openInsertSavepoint(client);
  let inserted: pg.QueryResult;
  try {
    // `ON CONFLICT` har KUN den naturlige nøkkelen (tenant, idempotency_key) som mål: et DO NOTHING uten mål sluker også `events_seq_key`/`events_pkey`-brudd og ga en falsk `event_id_taken` uten at noe ble lagret (L3).
    inserted = await client.query(
      `INSERT INTO events
         (event_id, idempotency_key, tenant_id, person_id, session_id, task_id, source, type, trust_level, payload, occurred_at,
          envelope_version, trace_id, span_id, parent_span_id, observed_at, payload_schema_version, actor_ref, payload_ref, causal_parent_event_id, memory_space_id, component_id, content_digest)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 2, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20, $21, $22)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING event_id::text AS event_id, seq::text AS seq, tx_id::text AS tx_id`,
      [
        envelope.event_id,
        envelope.dedupe_key,
        envelope.tenant_id,
        personId,
        envelope.session_id ?? null,
        envelope.task_id ?? null,
        envelope.source_system,
        envelope.event_type,
        envelope.trust_level,
        JSON.stringify(envelope.payload ?? {}),
        envelope.occurred_at,
        envelope.trace_id,
        envelope.span_id,
        envelope.parent_span_id ?? null,
        envelope.observed_at,
        envelope.payload_schema_version,
        envelope.actor_ref,
        envelope.payload_ref === undefined ? null : JSON.stringify(envelope.payload_ref),
        envelope.causal_parent_event_id ?? null,
        envelope.memory_space_id ?? null,
        envelope.source_system,
        digest
      ]
    );
  } catch (err) {
    // Tilbake til savepointet FØR feilen tolkes. Kan det ikke rulles tilbake (tilkoblingen er død), er den opprinnelige feilen det som teller.
    if (guarded) {
      if (!(await client.query(`ROLLBACK TO SAVEPOINT ${INSERT_SAVEPOINT}`).then(() => true, () => false))) throw err;
      // `ROLLBACK TO` beholder savepointet: frigi det også her, så ingen henlagt `dx1_outbox_insert` blir stående i kallerens transaksjon (delta-review NF-2).
      await client.query(`RELEASE SAVEPOINT ${INSERT_SAVEPOINT}`).catch(() => undefined);
    }
    const failure = classifyInsertFailure(err);
    if (failure.kind === "throw") throw failure.error;
    return resolveEventIdTaken(client, envelope);
  }
  if (guarded) await client.query(`RELEASE SAVEPOINT ${INSERT_SAVEPOINT}`);
  const fresh = inserted.rows[0] as { event_id: string; seq: string; tx_id: string } | undefined;
  if (fresh !== undefined) return { status: "inserted", event_id: fresh.event_id, seq: fresh.seq, tx_id: fresh.tx_id, content_digest: digest };

  // Ingen rad satt inn: ON CONFLICT har kun (tenant, nøkkel) som mål, så den finnes fra før. Et forventet utfall, ikke en feil: avgjør uten å avbryte kallerens transaksjon.
  const existing = (
    await client.query("SELECT event_id::text AS event_id, envelope_version, content_digest FROM events WHERE tenant_id = $1 AND idempotency_key = $2", [envelope.tenant_id, envelope.dedupe_key])
  ).rows[0] as { event_id: string; envelope_version: number | null; content_digest: string | null } | undefined;
  // Uforklart: ingen rad satt inn og ingen rad å peke på. Aldri gjett (en falsk `conflict` var feilen i L3).
  if (existing === undefined) throw new EventOutboxError("db_constraint_violation", [{ path: "db", code: "insert_not_applied" }]);
  if (existing.envelope_version === 2 && existing.content_digest === digest) return { status: "duplicate", event_id: existing.event_id, content_digest: digest };
  const reason: AppendConflictReason = existing.envelope_version === 2 ? "content_differs" : "existing_row_is_v1";
  await auditOnClient(client, envelope, { type: "event.dedupe_conflict", reason, payload: { event_type: envelope.event_type, dedupe_key: envelope.dedupe_key, existing_event_id: existing.event_id } }, trustedAuditIds(envelope));
  return { status: "conflict", event_id: existing.event_id, reason, error_code: "DB_DATA.DUPLICATE_DATA" };
}

/**
 * Skriver en v2-hendelse. Se filhodet for semantikken (pool = egen transaksjon, klient = kallerens; idempotens; konflikt; nyttelastvakt). `input` kan mangle `envelope_version` (settes til 2) og `observed_at` (stemples av `options.now`).
 * Kaster `EventOutboxError` (stabil DX0-kode) for en ugyldig hendelse, en hemmelighet i nyttelasten eller manglende/feil tenant-kontekst; konflikter og duplikater er RESULTATER, ikke unntak.
 */
export async function appendEventV2(target: OutboxTarget, input: unknown, options: AppendEventOptions = {}): Promise<AppendEventResult> {
  const registry = options.registry ?? EVENT_TYPE_REGISTRY;
  const guard = options.guard ?? secretScanPayloadGuard;
  const now = options.now ?? ((): Date => new Date());
  const parsed = parseEventEnvelopeV2(completeDraft(input, now), registry);
  if (!parsed.ok) throw new EventOutboxError("envelope_invalid", parsed.issues);
  // Fra nå av leser vakt, digest og INSERT KOPIEN: legacy-/external-nyttelasten er validert, men ikke kopiert av skjemaet, så kallerens egen referanse kunne endres mellom vakt/digest (før første await) og INSERT (etter) (L2).
  const envelope = detach(parsed.envelope);

  let verdict: PayloadGuardVerdict | null = null;
  try {
    verdict = guard.check(guardSubject(envelope));
  } catch {
    verdict = null;
  }
  if (verdict === null) {
    await auditRejected(target, envelope, { type: "event.append_rejected", reason: "payload_guard_failed", payload: { event_type: envelope.event_type } }, rejectionAuditIds(envelope, guard));
    throw new EventOutboxError("payload_guard_failed");
  }
  if (!verdict.ok) {
    const issues = kindIssues(verdict.kinds);
    await auditRejected(
      target,
      envelope,
      { type: "event.append_rejected", reason: "payload_secret_detected", payload: { event_type: envelope.event_type, kinds: issues.map((i) => i.code.slice("secret:".length)) } },
      rejectionAuditIds(envelope, guard)
    );
    throw new EventOutboxError("payload_secret_detected", issues);
  }

  const digest = eventContentDigest(envelope);
  if (isPool(target)) return withTenantTransaction(target, envelope.tenant_id, (client) => insertAndResolve(client, envelope, digest));
  await assertTenantContext(target, envelope.tenant_id);
  return insertAndResolve(target, envelope, digest);
}

// ---------------------------------------------------------------------------------------------------------------------
// Levering
// ---------------------------------------------------------------------------------------------------------------------

/** Standard og tak for antall hendelser ett `consumeEvents`-kall leverer (hver levering er sin egen transaksjon). */
export const OUTBOX_DEFAULT_LIMIT = 100;
export const OUTBOX_MAX_LIMIT = 1000;
/** Samme mønster som CHECK-en på `event_consumer_cursors.consumer_id` (maks 64 tegn). */
export const OUTBOX_CONSUMER_ID_FORMAT = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const CONSUMER_ID_MAX_LENGTH = 64;
const SKIP_REASON_MAX_LENGTH = 500;
const HANDLER_SAVEPOINT = "dx1_consume_handler";

/** Posisjon i leveringsrekkefølgen. `tx_id` (xid8) og `seq` (bigint) overstiger 2^53 og gis derfor som DESIMALTEKST: sammenlign aldri som tall i JavaScript. */
export interface OutboxPosition {
  readonly tx_id: string;
  readonly seq: string;
}

export interface DeliveredEvent {
  /** v2-konvolutten. For en v1-rad er den en VISNING via `upgradeEventEnvelope` (syntetisk sporing). */
  readonly envelope: EventEnvelopeV2;
  /** Hva som faktisk er lagret: 1 = v1-rad (sporingen er syntetisk), 2 = v2-rad. */
  readonly stored_envelope_version: 1 | 2;
  readonly position: OutboxPosition;
}

export interface ConsumeContext {
  /**
   * Klienten i den SAMME transaksjonen som markørflyttingen (tenant-konteksten er satt, RLS gjelder): handlerens skriving committer sammen med markøren, eller rulles tilbake sammen med den. Handleren skal IKKE kalle
   * `BEGIN`/`COMMIT`/`ROLLBACK` eller frigi klienten (transaksjonen tilhører `consumeEvents`); gjør den det, feiler kallet i stedet for å flytte markøren utenfor transaksjonen.
   */
  readonly client: pg.ClientBase;
}

/** Handleren MÅ være idempotent på `event.envelope.event_id` (en krasj gir levering på nytt). Kaster den, blokkeres konsumenten på hendelsen. */
export type OutboxHandler = (event: DeliveredEvent, context: ConsumeContext) => Promise<void> | void;

export interface ConsumeOptions {
  /** Høyst så mange hendelser i dette kallet (heltall 1..`OUTBOX_MAX_LIMIT`; standard `OUTBOX_DEFAULT_LIMIT`). */
  limit?: number;
  /** Prøv en blokkert hendelse på nytt (standard `true`). Med `false` rapporterer kallet blokkeringen uten å kalle handleren (planleggeren styrer selv nedtrappingen). */
  retryBlocked?: boolean;
  /** Registeret for v1-visningen (standard `EVENT_TYPE_REGISTRY`). */
  registry?: EventTypeRegistry;
}

export interface BlockedEvent {
  readonly event_id: string;
  /** Antall forsøk (≥ 1) på denne hendelsen. */
  readonly attempts: number;
  /** Begrenset feilklasse-token (aldri feilmeldingen). */
  readonly error_class: string;
  /** Når konsumenten første gang ble blokkert på hendelsen (ISO-8601 UTC). */
  readonly blocked_at: string;
}

/** `drained` = køen er tom; `limit` = grensen nådd (det kan være mer); `blocked` = en hendelse lot seg ikke behandle; `busy` = en annen konsument med samme id kjører. */
export type ConsumeOutcome = "drained" | "limit" | "blocked" | "busy";

export interface ConsumeResult {
  readonly outcome: ConsumeOutcome;
  /** Antall hendelser levert OG committet i dette kallet. */
  readonly delivered: number;
  /** Markørens posisjon etter kallet; `null` kun når en annen konsument holdt låsen før noe ble lest. */
  readonly position: OutboxPosition | null;
  readonly blocked: BlockedEvent | null;
}

export interface ConsumerCursor {
  readonly tenant_id: string;
  readonly consumer_id: string;
  readonly position: OutboxPosition;
  readonly blocked: BlockedEvent | null;
  readonly updated_at: string;
}

export interface SkipBlockedInput {
  /** Hendelsen operatøren har bestemt seg for å hoppe over; MÅ være den blokkerte (og neste) hendelsen. */
  event_id: string;
  /** Begrunnelse (1..500 tegn, én linje, uten hemmeligheter). Lagres i revisjonen. */
  reason: string;
  /** Hvem som tok beslutningen (aldri `system`: et skip skal ha en ansvarlig). Tenanten MÅ være konsumentens. Autorisasjon er kallerens (policy-laget): funksjonen sjekker kun tenant og sporbarhet. */
  actor: { tenant_id: string; person_id: string; session_id?: string };
}

export type SkipBlockedResult =
  | { status: "skipped"; event_id: string; position: OutboxPosition; attempts: number; error_class: string }
  | { status: "busy" };

const TS_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

/** Markørraden låses uten å vente: en annen konsument med samme id som holder låsen gir ingen rad (`busy`). */
const LOCK_CURSOR_SQL = `
  SELECT last_tx::text AS last_tx, last_seq::text AS last_seq, blocked_event_id::text AS blocked_event_id, attempts, last_error_class,
         to_char(blocked_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS blocked_at
    FROM event_consumer_cursors
   WHERE tenant_id = $1 AND consumer_id = $2
     FOR UPDATE SKIP LOCKED`;

/**
 * Neste hendelse etter markøren, UNDER horisonten, i (tx_id, seq)-rekkefølge, i ÉN setning (samme snapshot for horisonten og radene). Gir alltid nøyaktig én rad: `event_id` er NULL når køen er tom.
 * `guard` er restore-vakten: i en frisk klynge er alle synlige rader og alle leverte markører fra FERDIGE transaksjoner, så `tx_id`/`last_tx` er alltid < `pg_snapshot_xmax`. En verdi >= xmax kommer fra en annen klynge (logisk restore).
 * Raden med HØYEST tx_id hentes med en bakoverlesing av leveringsindeksen (O(log n)); en `EXISTS (... tx_id >= xmax)` ga en sekvensiell skanning av hele tabellen for hver levering (planleggeren kjenner ikke xmax) og O(n²) totalt: målt og rettet.
 */
const NEXT_EVENT_SQL = `
  WITH snap AS (
    SELECT pg_snapshot_xmin(pg_current_snapshot()) AS h_min, pg_snapshot_xmax(pg_current_snapshot()) AS h_max
  ),
  guard AS (
    SELECT ($2::xid8 >= snap.h_max) AS cursor_in_future,
           COALESCE((SELECT f.tx_id >= snap.h_max FROM events f WHERE f.tenant_id = $1 ORDER BY f.tx_id DESC, f.seq DESC LIMIT 1), false) AS rows_in_future
      FROM snap
  ),
  nxt AS (
    SELECT e.event_id::text AS event_id, e.idempotency_key, e.tenant_id, e.person_id, e.session_id, e.task_id, e.source, e.type, e.trust_level, e.payload,
           to_char(e.occurred_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS occurred_at, to_char(e.recorded_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS recorded_at,
           e.envelope_version, e.trace_id, e.span_id, e.parent_span_id, to_char(e.observed_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS observed_at,
           e.payload_schema_version, e.actor_ref, e.payload_ref, e.causal_parent_event_id::text AS causal_parent_event_id, e.memory_space_id, e.component_id, e.content_digest,
           e.seq::text AS seq, e.tx_id::text AS tx_id
      FROM events e, snap
     WHERE e.tenant_id = $1 AND (e.tx_id, e.seq) > ($2::xid8, $3::bigint) AND e.tx_id < snap.h_min
     ORDER BY e.tx_id, e.seq
     LIMIT 1
  )
  SELECT guard.cursor_in_future, guard.rows_in_future, nxt.* FROM guard LEFT JOIN nxt ON true`;

/** Leveringsspørringen, eksportert KUN så en test kan sjekke at den bruker leveringsindeksen (`events_delivery_idx`); ikke et API. */
export const OUTBOX_NEXT_EVENT_SQL = NEXT_EVENT_SQL;

/** Flytter markøren framover og rydder blokkeringen. `(last_tx, last_seq) < ny posisjon` gjør markøren monoton i selve setningen. */
const ADVANCE_CURSOR_SQL = `
  UPDATE event_consumer_cursors
     SET last_tx = $3::xid8, last_seq = $4::bigint, blocked_event_id = NULL, attempts = 0, blocked_at = NULL, last_error_class = NULL, updated_at = now()
   WHERE tenant_id = $1 AND consumer_id = $2 AND (last_tx, last_seq) < ($3::xid8, $4::bigint)`;

/** Markøren står; hendelsen blokkeres (forsøk økes for samme hendelse, ellers 1). Referanser til kolonner i SET ser RADENS GAMLE verdier. */
const BLOCK_CURSOR_SQL = `
  UPDATE event_consumer_cursors
     SET attempts = CASE WHEN blocked_event_id = $3::uuid THEN attempts + 1 ELSE 1 END,
         blocked_at = CASE WHEN blocked_event_id = $3::uuid THEN blocked_at ELSE now() END,
         blocked_event_id = $3::uuid,
         last_error_class = $4,
         updated_at = now()
   WHERE tenant_id = $1 AND consumer_id = $2
  RETURNING attempts, to_char(blocked_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS blocked_at`;

const SKIP_CURSOR_SQL = `
  UPDATE event_consumer_cursors
     SET last_tx = $3::xid8, last_seq = $4::bigint, blocked_event_id = NULL, attempts = 0, blocked_at = NULL, last_error_class = NULL, updated_at = now()
   WHERE tenant_id = $1 AND consumer_id = $2 AND blocked_event_id = $5::uuid`;

interface LockedCursor {
  last_tx: string;
  last_seq: string;
  blocked_event_id: string | null;
  attempts: number;
  last_error_class: string | null;
  blocked_at: string | null;
}

interface NextEventRow {
  cursor_in_future: boolean;
  rows_in_future: boolean;
  event_id: string | null;
  idempotency_key: string;
  tenant_id: string;
  person_id: string | null;
  session_id: string | null;
  task_id: string | null;
  source: string;
  type: string;
  trust_level: string;
  payload: Record<string, unknown>;
  occurred_at: string;
  recorded_at: string;
  envelope_version: number | null;
  trace_id: string | null;
  span_id: string | null;
  parent_span_id: string | null;
  observed_at: string | null;
  payload_schema_version: string | null;
  actor_ref: string | null;
  payload_ref: Record<string, unknown> | null;
  causal_parent_event_id: string | null;
  memory_space_id: string | null;
  component_id: string | null;
  content_digest: string | null;
  seq: string;
  tx_id: string;
}

const invalidArgument = (): EventOutboxError => new EventOutboxError("invalid_argument");

function assertTenantArgument(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== "string" || !CORRELATION_ID_FORMAT.test(tenantId)) throw invalidArgument();
}

function assertConsumerArgument(consumerId: unknown): asserts consumerId is string {
  if (typeof consumerId !== "string" || consumerId.length > CONSUMER_ID_MAX_LENGTH || !OUTBOX_CONSUMER_ID_FORMAT.test(consumerId)) throw invalidArgument();
}

/**
 * Kjører `fn` i en tenant-transaksjon på en egen tilkobling. Som `withTenantTransaction`, men tilkoblingen får en feillytter mens den er utlånt (en drept backend skal gi en avvist løfte, ikke et uhåndtert 'error'-signal som
 * krasjer prosessen) og kastes (ikke returneres til poolen) hvis den ikke lar seg rulle tilbake rent.
 */
async function inOutboxTransaction<V>(pool: pg.Pool, tenantId: string, fn: (client: pg.PoolClient) => Promise<V>): Promise<V> {
  const client = await pool.connect();
  const swallow = (): void => undefined;
  client.on("error", swallow);
  let destroy = false;
  try {
    try {
      await client.query("BEGIN");
    } catch (err) {
      destroy = true;
      throw err;
    }
    try {
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {
        destroy = true;
      });
      throw err;
    }
  } finally {
    client.removeListener("error", swallow);
    client.release(destroy ? true : undefined);
  }
}

const ERROR_CLASS_FORMAT = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;

function usableClassToken(token: unknown): string | null {
  if (typeof token !== "string" || !ERROR_CLASS_FORMAT.test(token)) return null;
  return scanForSecrets(token).findings.length === 0 ? token : null;
}

/**
 * Feilklassen som lagres når en handler feiler: et BEGRENSET token (`^[A-Za-z][A-Za-z0-9_.:-]{0,79}$`), aldri feilmeldingen (den kan bære hemmeligheter eller innhold). Rekkefølge: en `code` med riktig form (DX0-kode, `ECONNRESET`),
 * en SQLSTATE som `pg_23505`, feilens `name` (`TypeError`), ellers `unknown_error`. Et token som ser ut som en hemmelighet erstattes. Kaster aldri (en getter som kaster gir `unknown_error`).
 */
function errorClassOf(err: unknown): string {
  try {
    if (typeof err === "object" && err !== null) {
      const code = (err as { code?: unknown }).code;
      const byCode = usableClassToken(code);
      if (byCode !== null) return byCode;
      if (typeof code === "string" && SQLSTATE_FORMAT.test(code)) return `pg_${code}`;
      const byName = usableClassToken((err as { name?: unknown }).name);
      if (byName !== null) return byName;
    }
  } catch {
    // en fiendtlig feilverdi: faller til unknown_error
  }
  return "unknown_error";
}

function blockedOf(row: LockedCursor): BlockedEvent | null {
  if (row.blocked_event_id === null) return null;
  return { event_id: row.blocked_event_id, attempts: Number(row.attempts), error_class: row.last_error_class ?? "unknown_error", blocked_at: row.blocked_at ?? "" };
}

type ConvertResult = { ok: true; event: DeliveredEvent } | { ok: false; reason: string };

/**
 * Lagret rad -> levert hendelse. v1: v2-visning via `upgradeEventEnvelope`. v2: konvolutten gjenskapes fra kolonnene og valideres strengt, `source` MÅ være lik `component_id`, og digesten MÅ stemme med innholdet (en rad som ikke
 * stemmer med sin egen digest er endret eller ødelagt). En rad som ikke lar seg gjøre om blokkerer konsumenten (aldri stille hopp).
 */
function toDelivered(row: NextEventRow, registry: EventTypeRegistry): ConvertResult {
  const position: OutboxPosition = { tx_id: row.tx_id, seq: row.seq };
  if (row.envelope_version === null) {
    const v1 = {
      event_id: row.event_id,
      idempotency_key: row.idempotency_key,
      occurred_at: row.occurred_at,
      source: row.source,
      type: row.type,
      tenant_id: row.tenant_id,
      ...(row.person_id !== null ? { person_id: row.person_id } : {}),
      ...(row.session_id !== null ? { session_id: row.session_id } : {}),
      ...(row.task_id !== null ? { task_id: row.task_id } : {}),
      trust_level: row.trust_level,
      payload: row.payload
    };
    const upgraded = upgradeEventEnvelope(v1, { recorded_at: row.recorded_at, registry });
    return upgraded.ok ? { ok: true, event: { envelope: upgraded.envelope, stored_envelope_version: 1, position } } : { ok: false, reason: upgraded.reason };
  }
  const candidate = {
    envelope_version: row.envelope_version,
    event_id: row.event_id,
    event_type: row.type,
    payload_schema_version: row.payload_schema_version,
    trace_id: row.trace_id,
    span_id: row.span_id,
    ...(row.parent_span_id !== null ? { parent_span_id: row.parent_span_id } : {}),
    tenant_id: row.tenant_id,
    ...(row.memory_space_id !== null ? { memory_space_id: row.memory_space_id } : {}),
    actor_ref: row.actor_ref,
    source_system: row.component_id,
    ...(row.task_id !== null ? { task_id: row.task_id } : {}),
    ...(row.session_id !== null ? { session_id: row.session_id } : {}),
    occurred_at: row.occurred_at,
    observed_at: row.observed_at,
    ...(row.payload_ref !== null ? { payload_ref: row.payload_ref } : { payload: row.payload }),
    ...(row.causal_parent_event_id !== null ? { causal_parent_event_id: row.causal_parent_event_id } : {}),
    dedupe_key: row.idempotency_key,
    trust_level: row.trust_level
  };
  const parsed = EventEnvelopeV2Schema.safeParse(candidate);
  if (!parsed.success) return { ok: false, reason: "envelope_invalid" };
  if (row.source !== row.component_id) return { ok: false, reason: "component_mismatch" };
  if (eventContentDigest(parsed.data) !== row.content_digest) return { ok: false, reason: "digest_mismatch" };
  return { ok: true, event: { envelope: parsed.data, stored_envelope_version: 2, position } };
}

type StepResult =
  | { kind: "busy" }
  | { kind: "drained"; position: OutboxPosition }
  | { kind: "delivered"; position: OutboxPosition }
  | { kind: "blocked"; position: OutboxPosition; blocked: BlockedEvent };

/** Markør-raden finnes før første levering (egen, kort transaksjon: en konkurrent skal ikke vente på en transaksjon som kjører en handler). */
async function ensureCursor(pool: pg.Pool, tenantId: string, consumerId: string): Promise<void> {
  try {
    await inOutboxTransaction(pool, tenantId, (client) => client.query("INSERT INTO event_consumer_cursors (tenant_id, consumer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [tenantId, consumerId]));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "23503") throw invalidArgument(); // ukjent tenant (fremmednøkkel)
    if (code === "42501") throw new EventOutboxError("rls_denied");
    throw err;
  }
}

/** En lukket markør finnes, men er låst av en annen transaksjon (konsument som kjører) eller finnes ikke. */
async function cursorExists(client: pg.PoolClient, tenantId: string, consumerId: string): Promise<boolean> {
  const r = await client.query("SELECT 1 FROM event_consumer_cursors WHERE tenant_id = $1 AND consumer_id = $2", [tenantId, consumerId]);
  return (r.rowCount ?? 0) > 0;
}

/** Hendelsen er markert blokkert, savepointet rullet tilbake (handlerens virkning er borte), og blokkeringen auditert første gang. Alt i transaksjonen som committes. */
async function blockOnEvent(
  client: pg.PoolClient,
  tenantId: string,
  consumerId: string,
  locked: LockedCursor,
  row: NextEventRow,
  errorClass: string,
  storedVersion: 1 | 2
): Promise<StepResult> {
  await client.query(`ROLLBACK TO SAVEPOINT ${HANDLER_SAVEPOINT}`);
  const updated = await client.query(BLOCK_CURSOR_SQL, [tenantId, consumerId, row.event_id, errorClass]);
  const changed = updated.rows[0] as { attempts: number; blocked_at: string } | undefined;
  if (updated.rowCount !== 1 || changed === undefined) throw new EventOutboxError("rls_denied");
  if (locked.blocked_event_id !== row.event_id) {
    await writeAudit(
      client,
      { tenant_id: tenantId, person_id: "system" },
      {
        type: "event.consumer_blocked",
        reason: errorClass,
        payload: { consumer_id: consumerId, event_id: row.event_id, event_type: row.type, position: { tx_id: row.tx_id, seq: row.seq }, attempts: Number(changed.attempts), error_class: errorClass, stored_envelope_version: storedVersion },
        ...(row.task_id !== null ? { task_id: row.task_id } : {}),
        ...(storedVersion === 2 && row.trace_id !== null ? { trace_id: row.trace_id } : {})
      }
    );
  }
  return {
    kind: "blocked",
    position: { tx_id: locked.last_tx, seq: locked.last_seq },
    blocked: { event_id: row.event_id as string, attempts: Number(changed.attempts), error_class: errorClass, blocked_at: changed.blocked_at }
  };
}

async function consumeStep(client: pg.PoolClient, tenantId: string, consumerId: string, handler: OutboxHandler, registry: EventTypeRegistry, retryBlocked: boolean): Promise<StepResult> {
  const locked = (await client.query(LOCK_CURSOR_SQL, [tenantId, consumerId])).rows[0] as LockedCursor | undefined;
  if (locked === undefined) {
    if (await cursorExists(client, tenantId, consumerId)) return { kind: "busy" };
    throw new EventOutboxError("cursor_missing");
  }
  const position: OutboxPosition = { tx_id: locked.last_tx, seq: locked.last_seq };
  const alreadyBlocked = blockedOf(locked);
  if (alreadyBlocked !== null && !retryBlocked) return { kind: "blocked", position, blocked: alreadyBlocked };

  const row = (await client.query(NEXT_EVENT_SQL, [tenantId, locked.last_tx, locked.last_seq])).rows[0] as NextEventRow;
  if (row.cursor_in_future || row.rows_in_future) throw new EventOutboxError("xid_horizon_regression");
  if (row.event_id === null) return { kind: "drained", position };

  await client.query(`SAVEPOINT ${HANDLER_SAVEPOINT}`);
  const converted = toDelivered(row, registry);
  if (!converted.ok) return blockOnEvent(client, tenantId, consumerId, locked, row, `stored_row_invalid:${converted.reason}`, row.envelope_version === null ? 1 : 2);
  try {
    await handler(converted.event, { client });
    // I try-blokken med vilje: en handler som har svelget en SQL-feil (transaksjonen er avbrutt) eller avsluttet transaksjonen gir en feil her, og behandles som en feilet handler.
    const advanced = await client.query(ADVANCE_CURSOR_SQL, [tenantId, consumerId, row.tx_id, row.seq]);
    if (advanced.rowCount !== 1) throw new EventOutboxError("rls_denied");
  } catch (err) {
    return blockOnEvent(client, tenantId, consumerId, locked, row, errorClassOf(err), converted.event.stored_envelope_version);
  }
  if (alreadyBlocked !== null && alreadyBlocked.event_id === row.event_id) {
    await writeAudit(
      client,
      { tenant_id: tenantId, person_id: "system" },
      { type: "event.consumer_recovered", payload: { consumer_id: consumerId, event_id: row.event_id, event_type: row.type, position: { tx_id: row.tx_id, seq: row.seq }, attempts: alreadyBlocked.attempts } }
    );
  }
  return { kind: "delivered", position: { tx_id: row.tx_id, seq: row.seq } };
}

/**
 * Leverer neste hendelser til `handler` i (tx_id, seq)-rekkefølge, høyst `limit` stykker; handleren og markørflyttingen er ÉN transaksjon pr hendelse (se filhodet). Gir `drained` (køen tom), `limit`, `blocked` (en hendelse lot seg ikke
 * behandle; markøren står) eller `busy` (en annen konsument med samme id kjører). Kaster `EventOutboxError` for ugyldige argumenter og for `xid_horizon_regression`; en krasj (tilkoblingen dør) gir avvist løfte og ingen markørflytt.
 */
export async function consumeEvents(pool: pg.Pool, tenantId: string, consumerId: string, handler: OutboxHandler, options: ConsumeOptions = {}): Promise<ConsumeResult> {
  assertTenantArgument(tenantId);
  assertConsumerArgument(consumerId);
  if (typeof handler !== "function") throw invalidArgument();
  const limit = options.limit === undefined ? OUTBOX_DEFAULT_LIMIT : options.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > OUTBOX_MAX_LIMIT) throw invalidArgument();
  const retryBlocked = options.retryBlocked === undefined ? true : options.retryBlocked;
  if (typeof retryBlocked !== "boolean") throw invalidArgument();
  const registry = options.registry ?? EVENT_TYPE_REGISTRY;

  await ensureCursor(pool, tenantId, consumerId);
  let delivered = 0;
  let position: OutboxPosition | null = null;
  while (delivered < limit) {
    const step = await inOutboxTransaction(pool, tenantId, (client) => consumeStep(client, tenantId, consumerId, handler, registry, retryBlocked));
    if (step.kind === "busy") return { outcome: "busy", delivered, position, blocked: null };
    position = step.position;
    if (step.kind === "drained") return { outcome: "drained", delivered, position, blocked: null };
    if (step.kind === "blocked") return { outcome: "blocked", delivered, position, blocked: step.blocked };
    delivered += 1;
  }
  return { outcome: "limit", delivered, position, blocked: null };
}

const UUID_FORMAT = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const hasControlCharacter = (text: string): boolean => {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

function validateSkipInput(tenantId: string, input: unknown): SkipBlockedInput {
  if (typeof input !== "object" || input === null) throw invalidArgument();
  const { event_id: eventId, reason, actor } = input as Partial<SkipBlockedInput>;
  if (typeof eventId !== "string" || !UUID_FORMAT.test(eventId)) throw invalidArgument();
  if (typeof reason !== "string") throw invalidArgument();
  const trimmed = reason.trim();
  if (trimmed.length === 0 || trimmed.length > SKIP_REASON_MAX_LENGTH || hasControlCharacter(trimmed)) throw invalidArgument();
  if (typeof actor !== "object" || actor === null) throw invalidArgument();
  const { tenant_id: actorTenant, person_id: personId, session_id: sessionId } = actor;
  if (typeof actorTenant !== "string" || !CORRELATION_ID_FORMAT.test(actorTenant)) throw invalidArgument();
  if (typeof personId !== "string" || !CORRELATION_ID_FORMAT.test(personId) || personId === "system") throw invalidArgument();
  if (sessionId !== undefined && (typeof sessionId !== "string" || !CORRELATION_ID_FORMAT.test(sessionId))) throw invalidArgument();
  if (actorTenant !== tenantId) throw new EventOutboxError("actor_tenant_mismatch");
  const findings = scanForSecrets(trimmed).findings.map((f) => f.kind);
  if (findings.length > 0) throw new EventOutboxError("payload_secret_detected", kindIssues(findings).map((i) => ({ ...i, path: "reason" })));
  return { event_id: eventId.toLowerCase(), reason: trimmed, actor: { tenant_id: actorTenant, person_id: personId, ...(sessionId !== undefined ? { session_id: sessionId } : {}) } };
}

/**
 * EKSPLISITT, AUDITERT skip: eneste vei forbi en hendelse en konsument ikke kan behandle (ingen auto-hopp). Skippen er bundet til nøyaktig den blokkerte hendelsen (`event_id`), som MÅ være markørens neste hendelse; er markøren ikke blokkert eller
 * er det en annen hendelse, feiler kallet (`STALE_DATA`: operatørens bilde er utdatert). En konsument som kjører gir `busy` uten å vente. Markøren flyttes til hendelsens posisjon og `event.consumer_skipped` skrives i SAMME transaksjon (aktør, begrunnelse,
 * hendelse, forsøk og feilklasse, aldri innhold). Skippen gjelder KUN denne konsumenten. Hvem som FÅR skippe er policy-lagets avgjørelse; her kreves en navngitt aktør i riktig tenant og en begrunnelse uten hemmeligheter.
 */
export async function skipBlockedEvent(pool: pg.Pool, tenantId: string, consumerId: string, input: SkipBlockedInput): Promise<SkipBlockedResult> {
  assertTenantArgument(tenantId);
  assertConsumerArgument(consumerId);
  const skip = validateSkipInput(tenantId, input);
  return inOutboxTransaction(pool, tenantId, async (client): Promise<SkipBlockedResult> => {
    const locked = (await client.query(LOCK_CURSOR_SQL, [tenantId, consumerId])).rows[0] as LockedCursor | undefined;
    if (locked === undefined) {
      if (await cursorExists(client, tenantId, consumerId)) return { status: "busy" };
      throw new EventOutboxError("no_blocked_event");
    }
    if (locked.blocked_event_id === null) throw new EventOutboxError("no_blocked_event");
    if (locked.blocked_event_id !== skip.event_id) throw new EventOutboxError("blocked_event_not_next");
    const row = (await client.query(NEXT_EVENT_SQL, [tenantId, locked.last_tx, locked.last_seq])).rows[0] as NextEventRow;
    if (row.cursor_in_future || row.rows_in_future) throw new EventOutboxError("xid_horizon_regression");
    if (row.event_id !== skip.event_id) throw new EventOutboxError("blocked_event_not_next");
    const updated = await client.query(SKIP_CURSOR_SQL, [tenantId, consumerId, row.tx_id, row.seq, skip.event_id]);
    if (updated.rowCount !== 1) throw new EventOutboxError("rls_denied");
    const errorClass = locked.last_error_class ?? "unknown_error";
    const attempts = Number(locked.attempts);
    await writeAudit(
      client,
      { tenant_id: skip.actor.tenant_id, person_id: skip.actor.person_id, ...(skip.actor.session_id !== undefined ? { session_id: skip.actor.session_id } : {}) },
      {
        type: "event.consumer_skipped",
        reason: skip.reason,
        payload: {
          consumer_id: consumerId,
          event_id: skip.event_id,
          event_type: row.type,
          position: { tx_id: row.tx_id, seq: row.seq },
          attempts,
          error_class: errorClass,
          stored_envelope_version: row.envelope_version === null ? 1 : 2
        },
        ...(row.task_id !== null ? { task_id: row.task_id } : {}),
        ...(row.envelope_version !== null && row.trace_id !== null ? { trace_id: row.trace_id } : {})
      }
    );
    return { status: "skipped", event_id: skip.event_id, position: { tx_id: row.tx_id, seq: row.seq }, attempts, error_class: errorClass };
  });
}

/** Leser en markør uten lås (en observatør venter aldri på en konsument som kjører): posisjon og blokkering som sist committet. `null` hvis markøren ikke finnes. */
export async function readConsumerCursor(pool: pg.Pool, tenantId: string, consumerId: string): Promise<ConsumerCursor | null> {
  assertTenantArgument(tenantId);
  assertConsumerArgument(consumerId);
  const row = (
    await withTenantTransaction(pool, tenantId, (client) =>
      client.query(
        `SELECT last_tx::text AS last_tx, last_seq::text AS last_seq, blocked_event_id::text AS blocked_event_id, attempts, last_error_class,
                to_char(blocked_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS blocked_at, to_char(updated_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS updated_at
           FROM event_consumer_cursors WHERE tenant_id = $1 AND consumer_id = $2`,
        [tenantId, consumerId]
      )
    )
  ).rows[0] as (LockedCursor & { updated_at: string }) | undefined;
  if (row === undefined) return null;
  return { tenant_id: tenantId, consumer_id: consumerId, position: { tx_id: row.last_tx, seq: row.last_seq }, blocked: blockedOf(row), updated_at: row.updated_at };
}

/** Hvor mange ventende hendelser `readConsumerLag` teller; er det flere, meldes tallet som dette taket. */
export const OUTBOX_LAG_COUNT_CAP = 1000;

export interface ConsumerLag {
  readonly cursor: ConsumerCursor | null;
  /** Ikke-leverte hendelser etter markøren (uten markør: fra begynnelsen), høyst `OUTBOX_LAG_COUNT_CAP`. */
  readonly pending: number;
  /** Alder i ms (databasens klokke) på den eldste ikke-leverte blant disse; `null` uten ventende. */
  readonly oldest_pending_age_ms: number | null;
  /** Markøren eller tabellen har en tx-id fra «fremtiden» (logisk restore til ny klynge): ingenting leveres før gjenopprettingsregimet er kjørt. */
  readonly xid_regression: boolean;
}

const LAG_SQL = `
  WITH snap AS (SELECT pg_snapshot_xmax(pg_current_snapshot()) AS h_max),
  pending AS (
    SELECT e.recorded_at FROM events e
     WHERE e.tenant_id = $1 AND (e.tx_id, e.seq) > ($2::xid8, $3::bigint)
     ORDER BY e.tx_id, e.seq
     LIMIT $4
  )
  SELECT (SELECT count(*)::int FROM pending) AS pending,
         (SELECT (extract(epoch FROM (clock_timestamp() - min(recorded_at))) * 1000)::float8 FROM pending) AS oldest_ms,
         ($2::xid8 >= snap.h_max)
           OR COALESCE((SELECT f.tx_id >= snap.h_max FROM events f WHERE f.tenant_id = $1 ORDER BY f.tx_id DESC, f.seq DESC LIMIT 1), false) AS regression
    FROM snap`;

/**
 * Forsinkelsen for ÉN konsument, uten lås og uten å skrive noe (helsesjekken og eierens `status` venter aldri på en konsument som kjører). Kun tall og tider: aldri innhold fra hendelsene.
 */
export async function readConsumerLag(pool: pg.Pool, tenantId: string, consumerId: string): Promise<ConsumerLag> {
  const cursor = await readConsumerCursor(pool, tenantId, consumerId);
  const position = cursor?.position ?? { tx_id: "0", seq: "0" };
  const row = (
    await withTenantTransaction(pool, tenantId, async (client) => {
      await client.query("SET LOCAL statement_timeout = '10s'");
      return client.query(LAG_SQL, [tenantId, position.tx_id, position.seq, OUTBOX_LAG_COUNT_CAP]);
    })
  ).rows[0] as { pending: number; oldest_ms: number | null; regression: boolean };
  return { cursor, pending: row.pending, oldest_pending_age_ms: row.oldest_ms, xid_regression: row.regression };
}
