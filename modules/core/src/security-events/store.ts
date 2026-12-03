import type pg from "pg";
import { SECURITY_EVENT_ACTIONS, SECURITY_EVENT_RESERVED_ACTIONS, type SecurityEvent, type SecurityEventAction } from "@jarvis/contracts";
import { scanForSecrets } from "../services/secret-scan.ts";
import { scanStructuredForSecrets } from "../services/secret-scan-structured.ts";

/**
 * WP-MC13a K4/K5: LAGERET for sikkerhetshendelser (`security_events`, migrasjon 164). Kun innsetting og begrensede lesinger: det finnes INGEN vei i denne koden (eller i databasen, for runtime-rollen) til å slette eller omskrive en hendelse.
 * Alle funksjoner tar en klient som allerede står i en TENANT-transaksjon (`withTenantTransaction`): RLS avgjør hvilke rader som er synlige, og tenant-id-en i spørringene er bare en ekstra binding.
 * `insertSecurityEvent` er en RÅ skriving og eksporteres IKKE fra pakkens barrel: kun `recorder.ts` kaller den (kallsted-vakten i `wpmc13a-structure-guard`).
 *
 * HEMMELIGHETSVERN (K7e): hendelsen kjøres gjennom den ENE strukturerte hemmelighetsskanneren (`scanStructuredForSecrets`) rett før innsetting. Alle felt er lukkede kodelister eller smale referanser, men en referanse kan i teorien være et token
 * i utrygg form: et treff AVVISER hendelsen (`secret_detected`; den lagres aldri, heller ikke redigert, og verdien gjengis aldri i feilen). Referansene har i tillegg en kjørelengde-regel i kontrakten og i databasen (A-L4).
 */

export type SecurityEventRejectCode =
  | "invalid_event" | "reserved_action" | "secret_detected" | "occurred_at_out_of_range" | "platform_scope_unavailable" | "tenant_mismatch" | "tenant_binding_missing" | "event_id_conflict" | "delivery_option_invalid";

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

/** Setter inn en hendelse. Idempotent på (tenant, event_id): `false` når raden allerede fantes (samme hendelse en gang til er ikke en feil og ikke en ny rad). RÅ skriving: kun recorderen kaller den. */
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
  recorded_at: Date;
  detail: Record<string, unknown> | null;
  schema_version: number;
}
const EVENT_COLUMNS = "event_id, scope, action, risk, reason, source, actor_kind, actor_ref, device_ref, correlation_id, occurred_at, recorded_at, detail, schema_version";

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

/** En lagret hendelse (rå form) med DATABASENS lagringstidspunkt: regelmotoren regner på effektiv tid (`max(occurred_at, recorded_at - skjevhet)`), ikke bare på produsentens tidsstempel. */
export interface StoredSecurityEvent {
  event: Record<string, unknown>;
  recorded_ms: number;
}
const toStoredEvent = (tenantId: string, row: EventRow): StoredSecurityEvent => ({ event: rowToRawEvent(tenantId, row), recorded_ms: row.recorded_at.getTime() });

/** Den LAGREDE raden for en hendelses-id (duplikatstien sammenligner innholdet mot den, ikke mot nyttelasten), eller null. */
export async function loadSecurityEventById(client: pg.PoolClient, tenantId: string, eventId: string): Promise<StoredSecurityEvent | null> {
  const result = await client.query<EventRow>(`SELECT ${EVENT_COLUMNS} FROM security_events WHERE tenant_id = $1 AND event_id = $2`, [tenantId, eventId]);
  const row = result.rows[0];
  return row === undefined ? null : toStoredEvent(tenantId, row);
}

const canonicalDetail = (detail: unknown): string => {
  if (detail === undefined || detail === null || typeof detail !== "object") return "null";
  return JSON.stringify(Object.entries(detail as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
};
function canonicalEventContent(e: Record<string, unknown>): string {
  const scope = (e["scope"] ?? {}) as { kind?: unknown; tenant_id?: unknown };
  const actor = (e["actor"] ?? {}) as { kind?: unknown; ref?: unknown };
  return JSON.stringify([
    e["schema_version"], e["event_id"], scope.kind, scope.kind === "org" ? scope.tenant_id : null, actor.kind, actor.ref, e["device_ref"] ?? null, e["action"], e["risk"], e["reason"], e["source"],
    typeof e["occurred_at"] === "string" ? Date.parse(e["occurred_at"]) : null, e["correlation_id"], canonicalDetail(e["detail"])
  ]);
}

/** Er den innkommende hendelsen NØYAKTIG den lagrede (alle felt, tidspunkt som øyeblikk, detalj uavhengig av nøkkelrekkefølge)? En gjenbrukt `event_id` med annet innhold er et konflikt, aldri en stille «duplikat». */
export function sameSecurityEventContent(stored: Record<string, unknown>, incoming: SecurityEvent): boolean {
  return canonicalEventContent(stored) === canonicalEventContent(incoming as unknown as Record<string, unknown>);
}

/**
 * Handlingene i flomvinduet (DATABASENS lagringstid) for ÉN scope (organisasjonens egne hendelser og plattformhendelser i systemtenanten har hvert sitt tak), nyeste først, aldri flere enn `limit` (indeksert: `security_events_tenant_recorded_idx`).
 * Planets egne hendelser (`plane.flood`, `plane.ack_undelivered`) teller IKKE mot taket: de er markører, ikke last fra en produsent (ellers ville en markør spist en plass i reserven for kritiske hendelser).
 */
export async function loadRecentSecurityEventActions(client: pg.PoolClient, tenantId: string, scope: "org" | "platform", windowMs: number, limit: number): Promise<string[]> {
  const result = await client.query<{ action: string }>(
    `SELECT action FROM security_events WHERE tenant_id = $1 AND scope = $2 AND action <> ALL($3::text[]) AND recorded_at > now() - make_interval(secs => $4::double precision) ORDER BY recorded_at DESC LIMIT $5`,
    [tenantId, scope, [...SECURITY_EVENT_RESERVED_ACTIONS], windowMs / 1000, limit]
  );
  return result.rows.map((r) => r.action);
}

/**
 * Det BEGRENSEDE regelvinduet: hendelser av de oppgitte handlingene med EFFEKTIV tid i (sinceMs, untilMs], nyeste først, med et hardt tak (`limit`). Effektiv tid er `max(occurred_at, recorded_at - skewMs)`: en produsent som daterer en hendelse
 * bakover forbi vinduet unngår ikke terskelregelen (A-L5, B LOW 4); `occurred_at` er likevel det som lagres og vises. Indeksert på (tenant, handling, tid) og (tenant, handling, lagringstid) (en bitmap-OR).
 */
export async function loadSecurityEventWindow(client: pg.PoolClient, tenantId: string, actions: readonly SecurityEventAction[], sinceMs: number, untilMs: number, limit: number, skewMs: number): Promise<StoredSecurityEvent[]> {
  const result = await client.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM security_events
      WHERE tenant_id = $1 AND action = ANY($2::text[]) AND occurred_at <= $4::timestamptz
        AND (occurred_at > $3::timestamptz OR recorded_at > $3::timestamptz + make_interval(secs => $6::double precision))
      ORDER BY GREATEST(occurred_at, recorded_at - make_interval(secs => $6::double precision)) DESC, event_id LIMIT $5`,
    [tenantId, [...actions], new Date(sinceMs).toISOString(), new Date(untilMs).toISOString(), limit, skewMs / 1000]
  );
  return result.rows.map((row) => toStoredEvent(tenantId, row));
}

/**
 * FAIL-CLOSED: rader lagret den siste timen (lagringstid) med en handling denne koden ikke kjenner (en nyere skriver, eller en lempet CHECK). De leveres til motoren som rå objekter, som gjør dem til et høy-alvor varsel (`unknown_event`); de ignoreres aldri.
 * Høyst `limit` rader (flere av samme slag sier ikke mer).
 */
export async function loadUnknownActionEvents(client: pg.PoolClient, tenantId: string, sinceMs: number, limit: number): Promise<Record<string, unknown>[]> {
  const result = await client.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM security_events WHERE tenant_id = $1 AND NOT (action = ANY($2::text[])) AND recorded_at > $3::timestamptz ORDER BY recorded_at DESC LIMIT $4`,
    [tenantId, [...SECURITY_EVENT_ACTIONS], new Date(sinceMs).toISOString(), limit]
  );
  return result.rows.map((row) => rowToRawEvent(tenantId, row));
}

/** Korrelasjons-id-en til en lagret hendelse (til varselteksten når varselet leveres senere), eller null. */
export async function loadSecurityEventCorrelation(client: pg.PoolClient, tenantId: string, eventId: string): Promise<string | null> {
  const result = await client.query<{ correlation_id: string }>("SELECT correlation_id FROM security_events WHERE tenant_id = $1 AND event_id = $2", [tenantId, eventId]);
  return result.rows[0]?.correlation_id ?? null;
}
