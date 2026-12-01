import type pg from "pg";
import { EVENT_TYPE_REGISTRY, eventContentDigest, parseEventEnvelopeV2, type EnvelopeIssue, type ErrorCode, type EventEnvelopeV2, type EventTypeRegistry } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { scanForSecrets } from "./secret-scan.ts";

/**
 * WP-DX1a (HF6 §15, D-CI-02, H6-CI27): POSTGRES-UTBOKS for EventEnvelope v2 på den EKSISTERENDE `events`-tabellen (migrasjon 250): én lagring, ingen kopi, ingen ny meldingsmotor, ingen LISTEN/NOTIFY (CANONICAL §1.2).
 * DORMANT/BUILT_UNWIRED: ingen kjøretid (`apps/*`) importerer dette ennå, og `EventWriter`/`audit-writer.ts` er uendret (v1-skriving gir nøyaktig samme rad som før).
 *
 * SKRIVING (`appendEventV2`):
 *  - gis en POOL, skrives raden i en egen tenant-transaksjon; gis en KLIENT, skrives den i KALLERENS transaksjon (transaksjonell utboks: hendelsen committer eller ruller tilbake sammen med forretningsskrivingen).
 *    Klienten MÅ allerede ha tenant-kontekst: uten den feiler skrivingen LUKKET (`DB_DATA.RLS_DENY`), og en kontekst for en annen tenant er `SECURITY.CROSS_TENANT_ESCAPE`. Forhåndssjekken er hjelp og diagnose; RLS (WITH CHECK) er bakstopperen.
 *  - validering FØR databasen (`parseEventEnvelopeV2`: strukturen, registrert type, skjemaversjon, 8 KB-tak, typet nyttelast): en forventet feil når aldri databasen og forgifter ikke kallerens transaksjon.
 *  - NYTTELASTVAKT (port `PayloadGuard`; standard = hemmelighetsskanneren `scanForSecrets` over HVER streng i nyttelasten, også nøkler og «nøkkel: verdi»-par, pluss ID-lignende felt): et funn AVVISER hendelsen (aldri redigering) med
 *    `SECURITY.EXFILTRATION_ATTEMPT`; en vakt som kaster avviser også (lukket, `WORKER_INFRA.STATE_UNKNOWN`). Feil og revisjon bærer kun funntyper, aldri verdier.
 *  - IDEMPOTENT på (tenant, `dedupe_key` -> `idempotency_key`): samme nøkkel og samme innholds-digest = `duplicate` (den eksisterende radens id), ANNET innhold = eksplisitt `conflict` (`DB_DATA.DUPLICATE_DATA`), aldri et stille duplikat.
 *    En eksisterende v1-rad med samme nøkkel kan ikke sammenlignes på innhold og er også en konflikt. Konflikter og avvisninger revideres (`audit_events`), uten nyttelast.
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

/** Porten: avgjør om en tekst (alle strengene i nyttelasten) er fri for hemmeligheter. En implementasjon som kaster behandles som en avvisning (lukket). */
export interface PayloadGuard {
  check(text: string): PayloadGuardVerdict;
}

/** Standardvakten: den deterministiske hemmelighetsskanneren (`secret-scan.ts`). Et funn er en AVVISNING, ikke en redigering. (SEC2s strukturerte skanner kan settes inn bak samme port.) */
export const secretScanPayloadGuard: PayloadGuard = {
  check(text) {
    const kinds = scanForSecrets(text).findings.map((f) => f.kind);
    return kinds.length === 0 ? { ok: true, kinds: [] } : { ok: false, kinds };
  }
};

const MAX_SCAN_LINES = 20_000;

/**
 * Alt vakten skal se: ID-lignende felt (dedupe_key, aktør, ref-ID) og HVER streng/tall i nyttelasten, også NØKLER og «nøkkel: verdi»-par (en skanning av JSON-teksten ville gått glipp av `"api_key":"…"`, siden anførselstegn
 * står mellom navnet og kolonet). Iterativ (ingen rekursjon). Sporings-ID-ene (heksadesimale) og tidsstemplene er bevisst IKKE med: tilfeldige heksadesimale tegn gir falske kortnummer-treff.
 */
function scannableText(e: EventEnvelopeV2): string {
  const lines: string[] = [e.dedupe_key, e.actor_ref];
  if (e.payload_ref !== undefined) lines.push(e.payload_ref.id);
  const stack: unknown[] = e.payload !== undefined ? [e.payload] : [];
  while (stack.length > 0 && lines.length < MAX_SCAN_LINES) {
    const node = stack.pop();
    if (typeof node === "string") lines.push(node);
    else if (typeof node === "number") lines.push(String(node));
    else if (Array.isArray(node)) for (const child of node as unknown[]) stack.push(child);
    else if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        lines.push(key);
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") lines.push(`${key}: ${String(value)}`);
        stack.push(value);
      }
    }
  }
  return lines.join("\n");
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

function auditParts(envelope: EventEnvelopeV2, note: AuditNote): { subject: { tenant_id: string; person_id: string; session_id?: string }; entry: Parameters<typeof writeAudit>[2] } {
  return {
    subject: { tenant_id: envelope.tenant_id, person_id: personOf(envelope.actor_ref), ...(envelope.session_id !== undefined ? { session_id: envelope.session_id } : {}) },
    entry: { type: note.type, decision: "DENY", reason: note.reason, payload: note.payload, ...(envelope.task_id !== undefined ? { task_id: envelope.task_id } : {}), trace_id: envelope.trace_id }
  };
}

/**
 * Revisjon på en KLIENT som aldri kan velte eller forgifte kallerens transaksjon: bak et savepoint, og kun når tenant-konteksten faktisk er den hendelsen gjelder (ellers ville RLS avvist raden). Feil svelges: hendelsen er allerede
 * avvist/konfliktmerket, og den virkelige feilen skal ikke maskeres. Brukes kun på de sjeldne avvisnings- og konfliktbanene (et savepoint som skriver er en subtransaksjon).
 */
async function auditOnClient(client: pg.ClientBase, envelope: EventEnvelopeV2, note: AuditNote): Promise<void> {
  try {
    if ((await currentTenant(client)) !== envelope.tenant_id) return;
    const { subject, entry } = auditParts(envelope, note);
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
async function auditRejected(target: OutboxTarget, envelope: EventEnvelopeV2, note: AuditNote): Promise<void> {
  if (!isPool(target)) return auditOnClient(target, envelope, note);
  try {
    const { subject, entry } = auditParts(envelope, note);
    await withTenantTransaction(target, envelope.tenant_id, (client) => writeAudit(client, subject, entry));
  } catch {
    // beste innsats (se over)
  }
}

function completeDraft(input: unknown, now: () => Date): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const o = input as Record<string, unknown>;
  return { ...o, envelope_version: o["envelope_version"] ?? 2, observed_at: o["observed_at"] ?? now().toISOString() };
}

async function insertAndResolve(client: pg.ClientBase, envelope: EventEnvelopeV2, digest: string): Promise<AppendEventResult> {
  const personId = envelope.actor_ref.startsWith("user:") ? envelope.actor_ref.slice("user:".length) : null;
  let inserted: pg.QueryResult;
  try {
    inserted = await client.query(
      `INSERT INTO events
         (event_id, idempotency_key, tenant_id, person_id, session_id, task_id, source, type, trust_level, payload, occurred_at,
          envelope_version, trace_id, span_id, parent_span_id, observed_at, payload_schema_version, actor_ref, payload_ref, causal_parent_event_id, memory_space_id, component_id, content_digest)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 2, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20, $21, $22)
       ON CONFLICT DO NOTHING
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
    const code = (err as { code?: string }).code;
    if (code === "42501") throw new EventOutboxError("rls_denied");
    if (code === "23514") throw new EventOutboxError("db_constraint_violation");
    throw err;
  }
  const fresh = inserted.rows[0] as { event_id: string; seq: string; tx_id: string } | undefined;
  if (fresh !== undefined) return { status: "inserted", event_id: fresh.event_id, seq: fresh.seq, tx_id: fresh.tx_id, content_digest: digest };

  // Ingen rad satt inn: enten finnes (tenant, nøkkel) fra før, eller event_id er opptatt. Begge er forventede utfall, ikke feil: avgjør uten å avbryte kallerens transaksjon.
  const existing = (
    await client.query("SELECT event_id::text AS event_id, envelope_version, content_digest FROM events WHERE tenant_id = $1 AND idempotency_key = $2", [envelope.tenant_id, envelope.dedupe_key])
  ).rows[0] as { event_id: string; envelope_version: number | null; content_digest: string | null } | undefined;
  if (existing === undefined) {
    const holder = (await client.query("SELECT event_id::text AS event_id FROM events WHERE event_id = $1", [envelope.event_id])).rows[0] as { event_id: string } | undefined;
    const result: AppendEventResult = { status: "conflict", event_id: holder?.event_id ?? envelope.event_id, reason: "event_id_taken", error_code: "DB_DATA.DUPLICATE_DATA" };
    await auditOnClient(client, envelope, { type: "event.dedupe_conflict", reason: "event_id_taken", payload: { event_type: envelope.event_type, dedupe_key: envelope.dedupe_key, existing_event_id: result.event_id } });
    return result;
  }
  if (existing.envelope_version === 2 && existing.content_digest === digest) return { status: "duplicate", event_id: existing.event_id, content_digest: digest };
  const reason: AppendConflictReason = existing.envelope_version === 2 ? "content_differs" : "existing_row_is_v1";
  await auditOnClient(client, envelope, { type: "event.dedupe_conflict", reason, payload: { event_type: envelope.event_type, dedupe_key: envelope.dedupe_key, existing_event_id: existing.event_id } });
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
  const envelope = parsed.envelope;

  let verdict: PayloadGuardVerdict | null = null;
  try {
    verdict = guard.check(scannableText(envelope));
  } catch {
    verdict = null;
  }
  if (verdict === null) {
    await auditRejected(target, envelope, { type: "event.append_rejected", reason: "payload_guard_failed", payload: { event_type: envelope.event_type } });
    throw new EventOutboxError("payload_guard_failed");
  }
  if (!verdict.ok) {
    const issues = kindIssues(verdict.kinds);
    await auditRejected(target, envelope, { type: "event.append_rejected", reason: "payload_secret_detected", payload: { event_type: envelope.event_type, kinds: issues.map((i) => i.code.slice("secret:".length)) } });
    throw new EventOutboxError("payload_secret_detected", issues);
  }

  const digest = eventContentDigest(envelope);
  if (isPool(target)) return withTenantTransaction(target, envelope.tenant_id, (client) => insertAndResolve(client, envelope, digest));
  await assertTenantContext(target, envelope.tenant_id);
  return insertAndResolve(target, envelope, digest);
}
