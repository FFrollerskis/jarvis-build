import type pg from "pg";
import {
  MINIMUM_RESPONSE_INTENTS, SecurityActorSchema, SecurityAlertReasonCodeSchema, SecurityAlertSchema, maxSecurityRisk,
  type MinimumResponseIntent, type SecurityActor, type SecurityAlert, type SecurityAlertReasonCode, type SecurityAlertState, type SecurityEventScope, type SecurityRisk, type SecurityRuleId
} from "@jarvis/contracts";
import type { SecurityAlertCandidate } from "./rules.ts";
import { SecurityEventRejectedError, SecurityEventStoreError, assertNoSecrets, assertNoSecretsInComposedKey } from "./store.ts";

/**
 * WP-MC13a K4/K5: LAGERET for varsler (`security_alerts`, migrasjon 164) og den VAKTEDE livssyklusen. Hver skriving til tabellen står i denne filen og er en av disse (testet av strukturvakten `wpmc13a-structure-guard`):
 *  1. `upsertSecurityAlert`: oppretter et varsel, eller UTVIDER et ikke-løst varsel med samme nøkkel (alvor, antall, vindusslutt og intensjoner kan bare gå OPP; databasetriggeren avviser alt annet);
 *  2. `acknowledgeSecurityAlert` / `resolveSecurityAlert`: den ENESTE veien en tilstand endres, med en PERSON som aktør og årsakskode (lineær maskin open -> acknowledged -> resolved; tilbake finnes ikke);
 *  3. leveringsbokholdet (utboks-spor, leveringsmodellen): `claimSecurityAlertDelivery` (lease), `markSecurityAlertNotified`, `markSecurityAlertNotifyFailed`, `deferSecurityAlertDelivery` (timebudsjett: IKKE et forsøk) og
 *     `abandonStaleSecurityAlerts` (kun lavalvor, synlig): kode, tall og tidspunkt, aldri innhold eller mottaker.
 * Det finnes ingen DELETE, ingen TRUNCATE og ingen vei til å senke et varsel eller fjerne en intensjon, verken her eller (for runtime-rollen) i databasen.
 * Skrivefunksjonene (`upsert...`, `acknowledge...`, `resolve...`, `claim...`, `mark...`, `defer...`, `abandon...`) eksporteres IKKE fra pakkens barrel: kun `recorder.ts` kaller dem (kallsted-vakten i `wpmc13a-structure-guard`).
 */

export interface StoredSecurityAlert {
  tenant_id: string;
  alert_id: string;
  scope: "org" | "platform";
  rule_id: SecurityRuleId;
  dedupe_key: string;
  severity: SecurityRisk;
  state: SecurityAlertState;
  first_event_id: string;
  event_count: number;
  window_start: string;
  window_end: string;
  minimum_response: MinimumResponseIntent[];
  notify_required: boolean;
  created_at: string;
  updated_at: string;
  acknowledged: { at: string; by: SecurityActor; reason_code: SecurityAlertReasonCode } | null;
  resolved: { at: string; by: SecurityActor; reason_code: SecurityAlertReasonCode } | null;
  notified_at: string | null;
  /** Fullførte leveringsforsøk (levert eller mislykket). En utsettelse (timebudsjettet) og en krasj før svar er IKKE et forsøk. */
  notify_attempts: number;
  notify_last_attempt_at: string | null;
  notify_last_error: string | null;
  notify_lease_until: string | null;
  notify_next_attempt_at: string | null;
  notify_deferred_count: number;
  notify_abandoned_at: string | null;
}

interface AlertRow {
  tenant_id: string;
  alert_id: string;
  scope: "org" | "platform";
  rule_id: SecurityRuleId;
  dedupe_key: string;
  severity: SecurityRisk;
  state: SecurityAlertState;
  first_event_id: string;
  event_count: number;
  window_start: Date;
  window_end: Date;
  minimum_response: MinimumResponseIntent[];
  notify_required: boolean;
  created_at: Date;
  updated_at: Date;
  acknowledged_at: Date | null;
  acknowledged_by_kind: SecurityActor["kind"] | null;
  acknowledged_by_ref: string | null;
  acknowledged_reason: SecurityAlertReasonCode | null;
  resolved_at: Date | null;
  resolved_by_kind: SecurityActor["kind"] | null;
  resolved_by_ref: string | null;
  resolved_reason: SecurityAlertReasonCode | null;
  notified_at: Date | null;
  notify_attempts: number;
  notify_last_attempt_at: Date | null;
  notify_last_error: string | null;
  notify_lease_until: Date | null;
  notify_next_attempt_at: Date | null;
  notify_deferred_count: number;
  notify_abandoned_at: Date | null;
}

const ALERT_COLUMNS = `tenant_id, alert_id, scope, rule_id, dedupe_key, severity, state, first_event_id, event_count, window_start, window_end, minimum_response, notify_required, created_at, updated_at,
  acknowledged_at, acknowledged_by_kind, acknowledged_by_ref, acknowledged_reason, resolved_at, resolved_by_kind, resolved_by_ref, resolved_reason, notified_at, notify_attempts, notify_last_attempt_at, notify_last_error,
  notify_lease_until, notify_next_attempt_at, notify_deferred_count, notify_abandoned_at`;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

function toStored(row: AlertRow): StoredSecurityAlert {
  const stamp = (at: Date | null, kind: SecurityActor["kind"] | null, ref: string | null, reason: SecurityAlertReasonCode | null): StoredSecurityAlert["acknowledged"] =>
    at === null || kind === null || ref === null || reason === null ? null : { at: at.toISOString(), by: { kind, ref }, reason_code: reason };
  return {
    tenant_id: row.tenant_id,
    alert_id: row.alert_id,
    scope: row.scope,
    rule_id: row.rule_id,
    dedupe_key: row.dedupe_key,
    severity: row.severity,
    state: row.state,
    first_event_id: row.first_event_id,
    event_count: row.event_count,
    window_start: row.window_start.toISOString(),
    window_end: row.window_end.toISOString(),
    minimum_response: [...row.minimum_response],
    notify_required: row.notify_required,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    acknowledged: stamp(row.acknowledged_at, row.acknowledged_by_kind, row.acknowledged_by_ref, row.acknowledged_reason),
    resolved: stamp(row.resolved_at, row.resolved_by_kind, row.resolved_by_ref, row.resolved_reason),
    notified_at: iso(row.notified_at),
    notify_attempts: row.notify_attempts,
    notify_last_attempt_at: iso(row.notify_last_attempt_at),
    notify_last_error: row.notify_last_error,
    notify_lease_until: iso(row.notify_lease_until),
    notify_next_attempt_at: iso(row.notify_next_attempt_at),
    notify_deferred_count: row.notify_deferred_count,
    notify_abandoned_at: iso(row.notify_abandoned_at)
  };
}

export function storedAlertScope(alert: Pick<StoredSecurityAlert, "scope" | "tenant_id">): SecurityEventScope {
  return alert.scope === "org" ? { kind: "org", tenant_id: alert.tenant_id } : { kind: "platform" };
}

/** Kontraktformen (validert mot `SecurityAlertSchema`: en rad som ikke stemmer med kontrakten kaster heller enn å lekke videre). */
export function toSecurityAlert(alert: StoredSecurityAlert): SecurityAlert {
  return SecurityAlertSchema.parse({
    schema_version: 1,
    alert_id: alert.alert_id,
    scope: storedAlertScope(alert),
    rule_id: alert.rule_id,
    severity: alert.severity,
    state: alert.state,
    first_event_id: alert.first_event_id,
    count: alert.event_count,
    window: { start: alert.window_start, end: alert.window_end },
    minimum_response: alert.minimum_response,
    created_at: alert.created_at,
    updated_at: alert.updated_at,
    ...(alert.acknowledged === null ? {} : { acknowledged: alert.acknowledged }),
    ...(alert.resolved === null ? {} : { resolved: alert.resolved })
  });
}

const canonicalIntents = (intents: Iterable<MinimumResponseIntent>): MinimumResponseIntent[] => {
  const set = new Set(intents);
  return MINIMUM_RESPONSE_INTENTS.filter((i) => set.has(i));
};

export interface AlertUpsertOptions {
  /** Legg `candidate.count` TIL det eksisterende antallet i stedet for å ta maksimum (flom- og kanalsvikt-varslene teller hver forekomst). */
  increment?: boolean;
}

export interface AlertUpsertOutcome {
  alert: StoredSecurityAlert;
  created: boolean;
  severity_raised: boolean;
  intents_added: boolean;
}

/**
 * Oppretter varselet, eller utvider det ikke-løste varselet med samme (tenant, nøkkel). Kalles under recorderens per-tenant-lås; den delvise unike indeksen er ekstra forsvar (to prosesser, en rå skriver). Antall, alvor, vindusslutt og
 * intensjoner flettes MONOTONT (maks/union) - aldri ned. Et løst varsel hindrer ikke et nytt (ny hendelse etter løsning er nytt bevis).
 */
export async function upsertSecurityAlert(client: pg.PoolClient, tenantId: string, candidate: SecurityAlertCandidate, newAlertId: () => string, options: AlertUpsertOptions = {}): Promise<AlertUpsertOutcome> {
  assertNoSecretsInComposedKey(candidate.dedupe_key);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const found = await client.query<AlertRow>(`SELECT ${ALERT_COLUMNS} FROM security_alerts WHERE tenant_id = $1 AND dedupe_key = $2 AND state <> 'resolved' FOR UPDATE`, [tenantId, candidate.dedupe_key]);
    const existing = found.rows[0];
    if (existing !== undefined) {
      const row = toStored(existing);
      const severity = maxSecurityRisk(row.severity, candidate.severity);
      const count = options.increment === true ? row.event_count + candidate.count : Math.max(row.event_count, candidate.count);
      const windowEnd = row.window_end >= candidate.window.end ? row.window_end : candidate.window.end;
      const intents = canonicalIntents([...row.minimum_response, ...candidate.minimum_response]);
      const severityRaised = severity !== row.severity;
      const intentsAdded = intents.length !== row.minimum_response.length;
      if (!severityRaised && !intentsAdded && count === row.event_count && windowEnd === row.window_end) return { alert: row, created: false, severity_raised: false, intents_added: false };
      const updated = await client.query<AlertRow>(
        `UPDATE security_alerts SET severity = $3, event_count = $4, window_end = $5::timestamptz, minimum_response = $6::text[] WHERE tenant_id = $1 AND alert_id = $2 RETURNING ${ALERT_COLUMNS}`,
        [tenantId, row.alert_id, severity, count, windowEnd, intents]
      );
      return { alert: toStored(updated.rows[0] as AlertRow), created: false, severity_raised: severityRaised, intents_added: intentsAdded };
    }
    const inserted = await client.query<AlertRow>(
      `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz, $11::text[])
       ON CONFLICT (tenant_id, dedupe_key) WHERE state <> 'resolved' DO NOTHING
       RETURNING ${ALERT_COLUMNS}`,
      [tenantId, newAlertId(), candidate.scope.kind, candidate.rule_id, candidate.dedupe_key, candidate.severity, candidate.first_event_id, candidate.count, candidate.window.start, candidate.window.end, canonicalIntents(candidate.minimum_response)]
    );
    if (inserted.rows[0] !== undefined) return { alert: toStored(inserted.rows[0]), created: true, severity_raised: false, intents_added: false };
  }
  throw new SecurityEventStoreError("23505", "security_alerts_dedupe_uq");
}

export type SecurityAlertTransitionCode = "not_found" | "invalid_state" | "invalid_actor" | "invalid_reason" | "actor_not_person" | "not_authorized" | "secret_detected";
export class SecurityAlertTransitionError extends Error {
  constructor(readonly code: SecurityAlertTransitionCode) {
    super(`security_alert_transition_rejected:${code}`);
    this.name = "SecurityAlertTransitionError";
  }
}

async function failedTransition(client: pg.PoolClient, tenantId: string, alertId: string): Promise<never> {
  const state = await client.query("SELECT 1 FROM security_alerts WHERE tenant_id = $1 AND alert_id = $2", [tenantId, alertId]);
  throw new SecurityAlertTransitionError((state.rowCount ?? 0) > 0 ? "invalid_state" : "not_found");
}

/**
 * Aktør og årsakskode for en overgang: aktøren er en lukket referanse og ALLTID en PERSON (en tjeneste eller et system kan aldri anerkjenne eller løse; databasen har samme regel som CHECK), og referansen skannes for hemmeligheter
 * (B LOW 5: en token-lignende referanse lagres aldri i et append-only stempel).
 */
function checkStamp(actor: unknown, reason: unknown): { actor: SecurityActor; reason: SecurityAlertReasonCode } {
  const a = SecurityActorSchema.safeParse(actor);
  if (!a.success) throw new SecurityAlertTransitionError("invalid_actor");
  if (a.data.kind !== "person") throw new SecurityAlertTransitionError("actor_not_person");
  try {
    assertNoSecrets({ actor: a.data });
  } catch (err) {
    if (err instanceof SecurityEventRejectedError) throw new SecurityAlertTransitionError("secret_detected");
    throw err;
  }
  const r = SecurityAlertReasonCodeSchema.safeParse(reason);
  if (!r.success) throw new SecurityAlertTransitionError("invalid_reason");
  return { actor: a.data, reason: r.data };
}

/** open -> acknowledged. Aktør (person) og årsakskode er påkrevd (lukket liste); et varsel i en annen tilstand avvises (`invalid_state`). Autoriteten (eierbevis) er recorderens ansvar FØR dette kalles. */
export async function acknowledgeSecurityAlert(client: pg.PoolClient, tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode): Promise<StoredSecurityAlert> {
  const stamp = checkStamp(actor, reason);
  const updated = await client.query<AlertRow>(
    `UPDATE security_alerts SET state = 'acknowledged', acknowledged_at = now(), acknowledged_by_kind = $3, acknowledged_by_ref = $4, acknowledged_reason = $5
      WHERE tenant_id = $1 AND alert_id = $2 AND state = 'open' RETURNING ${ALERT_COLUMNS}`,
    [tenantId, alertId, stamp.actor.kind, stamp.actor.ref, stamp.reason]
  );
  if (updated.rows[0] === undefined) return failedTransition(client, tenantId, alertId);
  return toStored(updated.rows[0]);
}

/** acknowledged -> resolved. Samme krav som over. Et åpent varsel kan ikke løses uten først å være anerkjent. */
export async function resolveSecurityAlert(client: pg.PoolClient, tenantId: string, alertId: string, actor: SecurityActor, reason: SecurityAlertReasonCode): Promise<StoredSecurityAlert> {
  const stamp = checkStamp(actor, reason);
  const updated = await client.query<AlertRow>(
    `UPDATE security_alerts SET state = 'resolved', resolved_at = now(), resolved_by_kind = $3, resolved_by_ref = $4, resolved_reason = $5
      WHERE tenant_id = $1 AND alert_id = $2 AND state = 'acknowledged' RETURNING ${ALERT_COLUMNS}`,
    [tenantId, alertId, stamp.actor.kind, stamp.actor.ref, stamp.reason]
  );
  if (updated.rows[0] === undefined) return failedTransition(client, tenantId, alertId);
  return toStored(updated.rows[0]);
}

const SAFE_CODE = /^[a-z][a-z0-9_]{1,60}$/;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// LEVERINGSMODELLEN (utboks-spor): lease, fullførte forsøk, utsettelser og synlig oppgivelse av lavalvor
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * «Kan sendes nå»: varselet krever en melding, er ikke levert, er ikke løst, er åpent (et anerkjent varsel sendes kun når det er høyt/kritisk: «sett» er ikke «unødvendig»), har ikke en gyldig lease, er ikke i pause etter et mislykket forsøk, og er
 * enten høyt/kritisk (gis ALDRI opp) eller et lavalvor-varsel som ikke er oppgitt, ikke har brukt opp forsøkene og ikke er foreldet. Samme predikat for claim og for listing, slik at de aldri kan avvike.
 */
function deliverablePredicate(maxAttemptsParam: number, staleSecondsParam: number): string {
  return `notify_required AND notified_at IS NULL AND state <> 'resolved'
        AND (state = 'open' OR severity IN ('high', 'critical'))
        AND (severity IN ('high', 'critical') OR (notify_abandoned_at IS NULL AND notify_attempts < $${maxAttemptsParam} AND created_at > now() - make_interval(secs => $${staleSecondsParam}::double precision)))
        AND (notify_lease_until IS NULL OR notify_lease_until <= now())
        AND (notify_next_attempt_at IS NULL OR notify_next_attempt_at <= now())`;
}

export interface DeliveryClaimLimits {
  lease_ms: number;
  max_attempts: number;
  stale_after_ms: number;
}

/**
 * LEASE/CLAIM: tar leasen på ETT varsel atomisk. Returnerer varselet (med ferske verdier) KUN for den som fikk leasen; alle andre (samtidige hendelser, et annet sveip, en annen prosess) får `null` og sender ikke. Høyst én sending per varsel per lease
 * uansett samtidighet og latens; en krasj etter claim gir en ny sending når leasen er utløpt (minst én gang). Pausen etter et mislykket forsøk og taket for lavalvor gjelder også her (ALLE forsøk, også de som starter i `record()`).
 */
export async function claimSecurityAlertDelivery(client: pg.PoolClient, tenantId: string, alertId: string, limits: DeliveryClaimLimits): Promise<StoredSecurityAlert | null> {
  const result = await client.query<AlertRow>(
    `UPDATE security_alerts SET notify_lease_until = now() + make_interval(secs => $3::double precision)
      WHERE tenant_id = $1 AND alert_id = $2 AND ${deliverablePredicate(4, 5)}
      RETURNING ${ALERT_COLUMNS}`,
    [tenantId, alertId, limits.lease_ms / 1000, limits.max_attempts, limits.stale_after_ms / 1000]
  );
  return result.rows[0] === undefined ? null : toStored(result.rows[0]);
}

/** Varselet er levert: tidspunktet settes ÉN gang og er deretter uforanderlig (databasen); forsøket telles og leasen og pausen fjernes. `true` når raden ble markert. */
export async function markSecurityAlertNotified(client: pg.PoolClient, tenantId: string, alertId: string): Promise<boolean> {
  const result = await client.query(
    `UPDATE security_alerts SET notified_at = now(), notify_attempts = notify_attempts + 1, notify_last_attempt_at = now(), notify_last_error = NULL, notify_lease_until = NULL, notify_next_attempt_at = NULL
      WHERE tenant_id = $1 AND alert_id = $2 AND notified_at IS NULL AND state <> 'resolved'`,
    [tenantId, alertId]
  );
  return result.rowCount === 1;
}

/**
 * Leveringsforsøket feilet (kanalen svarte nei, kastet eller tok for lang tid): teller opp, husker en kort KODE (aldri leverandørtekst, aldri innhold; en kode som ikke er trygg erstattes av `delivery_failed`), fjerner leasen og setter pausen
 * til min(`capMinutes`, 2^n) minutter etter det n-te mislykkede forsøket (2, 4, 8, 16, 32, 60, 60 ... aldri over taket).
 */
export async function markSecurityAlertNotifyFailed(client: pg.PoolClient, tenantId: string, alertId: string, code: string, capMinutes: number): Promise<boolean> {
  const safe = SAFE_CODE.test(code) ? code : "delivery_failed";
  const result = await client.query(
    `UPDATE security_alerts SET notify_attempts = notify_attempts + 1, notify_last_attempt_at = now(), notify_last_error = $3, notify_lease_until = NULL,
        notify_next_attempt_at = now() + make_interval(mins => LEAST($4::int, (2 ^ LEAST(notify_attempts + 1, 12))::int))
      WHERE tenant_id = $1 AND alert_id = $2 AND notified_at IS NULL AND state <> 'resolved'`,
    [tenantId, alertId, safe, capMinutes]
  );
  return result.rowCount === 1;
}

/** Timebudsjettet avviste sendingen: en UTSETTELSE, ikke et forsøk. Teller opp utsettelsene, fjerner leasen, rører verken forsøksteller, pause eller tak: neste sveip prøver igjen. */
export async function deferSecurityAlertDelivery(client: pg.PoolClient, tenantId: string, alertId: string, code: string): Promise<boolean> {
  const safe = SAFE_CODE.test(code) ? code : "delivery_rate_limited";
  const result = await client.query(
    `UPDATE security_alerts SET notify_deferred_count = notify_deferred_count + 1, notify_lease_until = NULL, notify_last_error = $3
      WHERE tenant_id = $1 AND alert_id = $2 AND notified_at IS NULL AND state <> 'resolved'`,
    [tenantId, alertId, safe]
  );
  return result.rowCount === 1;
}

/**
 * Lavalvor (`low`, `medium`) oppgis SYNLIG: åpne, ikke-leverte varsler som har brukt opp forsøkene eller er foreldet får `notify_abandoned_at` (settes én gang; databasen avviser det på et høyt/kritisk varsel). Returnerer id-ene (telles av
 * kalleren som `abandoned`). Aldri høy alvor: den gis ikke opp.
 */
export async function abandonStaleSecurityAlerts(client: pg.PoolClient, tenantId: string, limits: { max_attempts: number; stale_after_ms: number }, limit: number): Promise<string[]> {
  const result = await client.query<{ alert_id: string }>(
    `WITH due AS (
       SELECT alert_id FROM security_alerts
        WHERE tenant_id = $1 AND notify_required AND notified_at IS NULL AND notify_abandoned_at IS NULL AND state = 'open' AND severity IN ('low', 'medium')
          AND (notify_attempts >= $2 OR created_at <= now() - make_interval(secs => $3::double precision))
          AND (notify_lease_until IS NULL OR notify_lease_until <= now())
        ORDER BY created_at, alert_id LIMIT $4 FOR UPDATE SKIP LOCKED)
     UPDATE security_alerts a SET notify_abandoned_at = now(), notify_lease_until = NULL
       FROM due WHERE a.tenant_id = $1 AND a.alert_id = due.alert_id
     RETURNING a.alert_id`,
    [tenantId, limits.max_attempts, limits.stale_after_ms / 1000, limit]
  );
  return result.rows.map((r) => r.alert_id);
}

/**
 * Varsler som kan sendes nå (se `deliverablePredicate`), i ALVORSRANG (kritisk, høy, så resten) og så eldste først, med et hardt tak. Sveipet samler dem fra alle tenants og sorterer på nytt globalt.
 */
export async function listDeliverableSecurityAlerts(client: pg.PoolClient, tenantId: string, limits: { max_attempts: number; stale_after_ms: number }, limit: number): Promise<StoredSecurityAlert[]> {
  const result = await client.query<AlertRow>(
    `SELECT ${ALERT_COLUMNS} FROM security_alerts
      WHERE tenant_id = $1 AND ${deliverablePredicate(2, 3)}
      ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, created_at, alert_id LIMIT $4`,
    [tenantId, limits.max_attempts, limits.stale_after_ms / 1000, limit]
  );
  return result.rows.map(toStored);
}

/**
 * Hvor mange varsler tenanten har fått LEVERT siste `windowMs`, per leveringsrang (kritisk 0, høy 1, resten 2): rettferdighetsgrunnlaget for sveipets rekkefølge (NF-2): innen samme alvorsrang går tenanten som har fått minst levert først, så
 * en tenant med et langt backlog ikke får hver frigjorte plass. Kun lesing (RLS gjelder). Tidsvinduet er databasens `now()`, som `notified_at`.
 */
export async function countRecentlyNotifiedSecurityAlerts(client: pg.PoolClient, tenantId: string, windowMs: number): Promise<readonly [number, number, number]> {
  const result = await client.query<{ rank: number; n: number }>(
    `SELECT CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END AS rank, count(*)::int AS n FROM security_alerts
      WHERE tenant_id = $1 AND notified_at IS NOT NULL AND notified_at > now() - make_interval(secs => $2::double precision)
      GROUP BY 1`,
    [tenantId, windowMs / 1000]
  );
  const counts: [number, number, number] = [0, 0, 0];
  for (const row of result.rows) if (row.rank >= 0 && row.rank <= 2) counts[row.rank] = row.n;
  return counts;
}

export interface StalledAlertGroup {
  scope: "org" | "platform";
  count: number;
  /** Minst ett av de fastlåste varslene er kritisk. */
  critical: boolean;
}

/**
 * Høye/kritiske varsler som står FAST: ikke levert etter `stall_attempts` fullførte forsøk eller etter `stall_after_ms`. De gis aldri opp, men er aldri stille: sveipet melder dem som `health_alert` (og lager et `channel_failure`-varsel for den
 * stalled-situasjonen). Grupperes per scope (organisasjonens egne og plattformvarsler i systemtenanten holdes fra hverandre).
 */
export async function listStalledSecurityAlerts(client: pg.PoolClient, tenantId: string, limits: { stall_attempts: number; stall_after_ms: number }): Promise<StalledAlertGroup[]> {
  const result = await client.query<{ scope: "org" | "platform"; n: number; critical: boolean }>(
    `SELECT scope, count(*)::int AS n, bool_or(severity = 'critical') AS critical FROM security_alerts
      WHERE tenant_id = $1 AND notify_required AND notified_at IS NULL AND state <> 'resolved' AND severity IN ('high', 'critical')
        AND (notify_attempts >= $2 OR created_at <= now() - make_interval(secs => $3::double precision))
      GROUP BY scope ORDER BY scope`,
    [tenantId, limits.stall_attempts, limits.stall_after_ms / 1000]
  );
  return result.rows.map((r) => ({ scope: r.scope, count: r.n, critical: r.critical }));
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lesing
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Ett varsel, eller null (RLS skjuler andre tenants' varsler: de finnes ikke herfra). */
export async function getSecurityAlert(client: pg.PoolClient, tenantId: string, alertId: string): Promise<StoredSecurityAlert | null> {
  const result = await client.query<AlertRow>(`SELECT ${ALERT_COLUMNS} FROM security_alerts WHERE tenant_id = $1 AND alert_id = $2`, [tenantId, alertId]);
  return result.rows[0] === undefined ? null : toStored(result.rows[0]);
}

/**
 * De EKSISTERENDE varslene for en liste dedupe-nøkler (duplikatstien: en gjentatt hendelse leser, den lager aldri): per nøkkel det levende varselet, ellers det nyeste løste. Ingen skriving.
 */
export async function findSecurityAlertsByDedupeKeys(client: pg.PoolClient, tenantId: string, keys: readonly string[]): Promise<StoredSecurityAlert[]> {
  if (keys.length === 0) return [];
  const result = await client.query<AlertRow>(
    `SELECT DISTINCT ON (dedupe_key) ${ALERT_COLUMNS} FROM security_alerts WHERE tenant_id = $1 AND dedupe_key = ANY($2::text[]) ORDER BY dedupe_key, (state <> 'resolved') DESC, created_at DESC`,
    [tenantId, [...keys]]
  );
  return result.rows.map(toStored);
}

/** Varslene til en tenant (nyeste først), valgfritt filtrert på tilstand, med et hardt tak. Lesing for en senere visning og for tester. */
export async function listSecurityAlerts(client: pg.PoolClient, tenantId: string, options: { states?: readonly SecurityAlertState[]; limit?: number } = {}): Promise<StoredSecurityAlert[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const result = await client.query<AlertRow>(
    `SELECT ${ALERT_COLUMNS} FROM security_alerts WHERE tenant_id = $1 AND ($2::text[] IS NULL OR state = ANY($2::text[])) ORDER BY created_at DESC, alert_id LIMIT $3`,
    [tenantId, options.states === undefined ? null : [...options.states], limit]
  );
  return result.rows.map(toStored);
}
