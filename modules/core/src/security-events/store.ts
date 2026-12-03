import type pg from "pg";
import { SECURITY_EVENT_ACTIONS, type SecurityEvent, type SecurityEventAction } from "@jarvis/contracts";
import { scanForSecrets } from "../services/secret-scan.ts";
import { scanStructuredForSecrets } from "../services/secret-scan-structured.ts";

/**
 * WP-MC13a K4/K5: LAGERET for sikkerhetshendelser (`security_events`, migrasjon 164). Kun innsetting og begrensede lesinger: det finnes INGEN vei i denne koden (eller i databasen, for runtime-rollen) til å slette eller omskrive en hendelse.
 * Alle funksjoner tar en klient som allerede står i en TENANT-transaksjon (`withTenantTransaction`): RLS avgjør hvilke rader som er synlige, og tenant-id-en i spørringene er bare en ekstra binding.
 *
 * HEMMELIGHETSVERN (K7e): hendelsen kjøres gjennom den ENE strukturerte hemmelighetsskanneren (`scanStructuredForSecrets`) rett før innsetting. Alle felt er lukkede kodelister eller smale referanser, men en referanse kan i teorien være et token
 * i utrygg form: et treff AVVISER hendelsen (`secret_detected`; den lagres aldri, heller ikke redigert, og verdien gjengis aldri i feilen).
 */

export type SecurityEventRejectCode = "invalid_event" | "reserved_action" | "secret_detected" | "occurred_at_out_of_range" | "platform_scope_unavailable";

/** En hendelse recorderen nekter å lagre. Koden er alt: aldri selve verdien, aldri valideringsdetaljer (en zod-melding kan sitere den ugyldige verdien). */
export class SecurityEventRejectedError extends Error {
  constructor(readonly code: SecurityEventRejectCode) {
    super(`security_event_rejected:${code}`);
    this.name = "SecurityEventRejectedError";
  }
}

/** En lagringsfeil (database nede, tidsavbrudd, vakt i databasen). Kun SQLSTATE og navnet på en constraint: aldri Postgres' melding (den kan sitere den avviste raden). */
export class SecurityEventStoreError extends Error {
  readonly code = "store_failed";
  constructor(readonly sqlstate: string | null, readonly constraint: string | null) {
    super(`security_event_store_failed:${sqlstate ?? "unknown"}`);
    this.name = "SecurityEventStoreError";
  }
}

/** Gjør en vilkårlig feil om til en `SecurityEventStoreError` uten å bære over meldingen. En kode/constraint-streng som ikke er trygg erstattes av null. */
export function asSecurityStoreError(err: unknown): SecurityEventStoreError {
  if (err instanceof SecurityEventStoreError) return err;
  const raw = typeof err === "object" && err !== null ? (err as { code?: unknown; constraint?: unknown }) : {};
  const sqlstate = typeof raw.code === "string" && /^[0-9A-Z]{5}$/.test(raw.code) ? raw.code : null;
  const constraint = typeof raw.constraint === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(raw.constraint) ? raw.constraint : null;
  return new SecurityEventStoreError(sqlstate, constraint);
}

/** Avviser en hendelse (eller et annet objekt) hvor skanneren finner en hemmelighet. Skanneren er den eneste kilden: ingen egen regex. */
export function assertNoSecrets(value: unknown): void {
  if (scanStructuredForSecrets(value).findings.length > 0) throw new SecurityEventRejectedError("secret_detected");
}

/**
 * Samme vern for en SAMMENSATT nøkkel (`dedupe_key`: regel, scope, aktør, bucket, skilt med kolon). To skannerformer gir falske treff her og er derfor IKKE brukt på hele strengen: den strukturerte skanneren er nøkkelnavn-bevisst (en verdi under navnet
 * `dedupe_key` redigeres fordi navnet inneholder «key»), og tekstskanneren leser `auth_failures:<id>` som «navn: verdi» (`named_secret`). Hvert KOLON-SEGMENT skannes derfor for seg med den samme sentrale skanneren (`scanForSecrets`): et token i en aktør- eller
 * tenant-referanse er sammenhengende tegn og fanges i sitt eget segment. Segmentene stammer fra hendelser som allerede er skannet ved innsetting; dette er forsvar i dybden, ikke den eneste porten.
 */
export function assertNoSecretsInComposedKey(key: string): void {
  for (const segment of key.split(":")) if (scanForSecrets(segment).findings.length > 0) throw new SecurityEventRejectedError("secret_detected");
}

/** Setter inn en hendelse. Idempotent på (tenant, event_id): `false` når raden allerede fantes (samme hendelse en gang til er ikke en feil og ikke en ny rad). */
export async function insertSecurityEvent(client: pg.PoolClient, tenantId: string, event: SecurityEvent): Promise<boolean> {
  assertNoSecrets(event);
  const result = await client.query(
    `INSERT INTO security_events
       (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, device_ref, correlation_id, occurred_at, detail, schema_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13::jsonb, $14)
     ON CONFLICT (tenant_id, event_id) DO NOTHING`,
    [
      tenantId, event.event_id, event.scope.kind, event.action, event.risk, event.reason, event.source, event.actor.kind, event.actor.ref, event.device_ref ?? null, event.correlation_id, event.occurred_at,
      event.detail === undefined ? null : JSON.stringify(event.detail), event.schema_version
    ]
  );
  return result.rowCount === 1;
}

export async function securityEventExists(client: pg.PoolClient, tenantId: string, eventId: string): Promise<boolean> {
  const result = await client.query("SELECT 1 FROM security_events WHERE tenant_id = $1 AND event_id = $2", [tenantId, eventId]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * De siste lagrede hendelsenes handlinger i flomvinduet (DATABASENS lagringstid), nyeste først, aldri flere enn `limit` (indeksert: `security_events_tenant_recorded_idx`). Brukes av flomvernet; ingen innhold leses.
 * Planets egen flom-hendelse (`plane.flood`, én per tenant og vindu) teller IKKE mot taket: den er markøren for at taket slo inn, ikke last fra en produsent (ellers ville markøren spist en plass i reserven for kritiske hendelser).
 */
export async function loadRecentSecurityEventActions(client: pg.PoolClient, tenantId: string, windowMs: number, limit: number): Promise<string[]> {
  const result = await client.query<{ action: string }>(
    `SELECT action FROM security_events WHERE tenant_id = $1 AND action <> 'plane.flood' AND recorded_at > now() - make_interval(secs => $2::double precision) ORDER BY recorded_at DESC LIMIT $3`,
    [tenantId, windowMs / 1000, limit]
  );
  return result.rows.map((r) => r.action);
}

interface EventRow {
  event_id: string;
  scope: string;
  action: string;
  risk: string;
  reason: string;
  source: string;
  actor_kind: string;
  actor_ref: string;
  device_ref: string | null;
  correlation_id: string;
  occurred_at: Date;
  detail: Record<string, unknown> | null;
  schema_version: number;
}
const EVENT_COLUMNS = "event_id, scope, action, risk, reason, source, actor_kind, actor_ref, device_ref, correlation_id, occurred_at, detail, schema_version";

/** Raden som et objekt i kontraktens form (IKKE validert her: motoren validerer hvert element, og en rad den ikke kjenner blir et fail-closed varsel). */
function rowToRawEvent(tenantId: string, row: EventRow): Record<string, unknown> {
  return {
    schema_version: row.schema_version,
    event_id: row.event_id,
    scope: row.scope === "org" ? { kind: "org", tenant_id: tenantId } : { kind: row.scope },
    actor: { kind: row.actor_kind, ref: row.actor_ref },
    ...(row.device_ref === null ? {} : { device_ref: row.device_ref }),
    action: row.action,
    risk: row.risk,
    reason: row.reason,
    source: row.source,
    occurred_at: row.occurred_at.toISOString(),
    correlation_id: row.correlation_id,
    ...(row.detail === null ? {} : { detail: row.detail })
  };
}

/**
 * Det BEGRENSEDE regelvinduet: hendelser av de oppgitte handlingene i (sinceMs, untilMs], nyeste først, med et hardt tak (`limit`). Indeksert på (tenant, handling, tid). Elementene er rå objekter for motoren.
 */
export async function loadSecurityEventWindow(client: pg.PoolClient, tenantId: string, actions: readonly SecurityEventAction[], sinceMs: number, untilMs: number, limit: number): Promise<Record<string, unknown>[]> {
  const result = await client.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM security_events
      WHERE tenant_id = $1 AND action = ANY($2::text[]) AND occurred_at > $3::timestamptz AND occurred_at <= $4::timestamptz
      ORDER BY occurred_at DESC, event_id LIMIT $5`,
    [tenantId, [...actions], new Date(sinceMs).toISOString(), new Date(untilMs).toISOString(), limit]
  );
  return result.rows.map((row) => rowToRawEvent(tenantId, row));
}

/**
 * FAIL-CLOSED: rader i vinduet med en handling denne koden ikke kjenner (en nyere skriver, eller en lempet CHECK). De leveres til motoren som rå objekter, som gjør dem til et høy-alvor varsel (`unknown_event`); de ignoreres aldri.
 * Høyst `limit` rader (flere av samme slag sier ikke mer).
 */
export async function loadUnknownActionEvents(client: pg.PoolClient, tenantId: string, sinceMs: number, limit: number): Promise<Record<string, unknown>[]> {
  const result = await client.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM security_events WHERE tenant_id = $1 AND NOT (action = ANY($2::text[])) AND occurred_at > $3::timestamptz ORDER BY occurred_at DESC LIMIT $4`,
    [tenantId, [...SECURITY_EVENT_ACTIONS], new Date(sinceMs).toISOString(), limit]
  );
  return result.rows.map((row) => rowToRawEvent(tenantId, row));
}

/** Korrelasjons-id-en til en lagret hendelse (til varselteksten når varselet leveres senere), eller null. */
export async function loadSecurityEventCorrelation(client: pg.PoolClient, tenantId: string, eventId: string): Promise<string | null> {
  const result = await client.query<{ correlation_id: string }>("SELECT correlation_id FROM security_events WHERE tenant_id = $1 AND event_id = $2", [tenantId, eventId]);
  return result.rows[0]?.correlation_id ?? null;
}
