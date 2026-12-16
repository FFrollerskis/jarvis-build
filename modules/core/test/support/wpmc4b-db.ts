import { randomUUID } from "node:crypto";
import type pg from "pg";
import { DEFAULT_ORG_LOCK_POLICY, orgLockPolicyDigest, recoveryContactSecretKey, type OrgLockPolicy, type SecurityTier, type TierThresholds } from "@jarvis/contracts";
import type { Mc3Db } from "./wpmc3-fix1-db.ts";

/**
 * WP-MC4b: felles testhjelpere (Company Lock, prompt-ledger, recovery). Kun testhjelper; alt er sammensatt ved kjøring, ingen faste verdier som ligner hemmeligheter.
 */

/** En pool som husker hver setning (tekst) som kjøres på en forbindelse tatt fra den (`connect()`), i rekkefølge. Brukes til å låse SQL-formen (flagg AV = main) og kostnaden (antall ekstra setninger). */
export function spyPool(inner: pg.Pool, log: string[]): pg.Pool {
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProp) {
              if (clientProp === "query") {
                return (...args: unknown[]) => {
                  log.push(typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string } | undefined)?.text));
                  return (clientTarget as unknown as { query: (...a: unknown[]) => unknown }).query(...args);
                };
              }
              const value = (clientTarget as unknown as Record<string | symbol, unknown>)[clientProp];
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(clientTarget) : value;
            }
          });
        };
      }
      if (prop === "query") {
        return (...args: unknown[]) => {
          log.push(typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string } | undefined)?.text));
          return (target as unknown as { query: (...a: unknown[]) => unknown }).query(...args);
        };
      }
      const value = (target as unknown as Record<string | symbol, unknown>)[prop];
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  }) as pg.Pool;
}

/** Whitespace-normalisert setningstekst (formatering endrer aldri hva en setning gjør). */
export const normalizeSql = (sql: string): string => sql.replace(/\s+/g, " ").trim();

/** Enhetene i en tenant «eldes» (som admin): `risk_new_device` (< 24 timer) skal ikke utløses av fixturene med mindre testen vil det. */
export async function ageDevices(db: Mc3Db, tenant: string, seconds = 172_800): Promise<void> {
  await db.admin.query("UPDATE devices SET created_at = now() - make_interval(secs => $2::int) WHERE tenant_id = $1", [tenant, seconds]);
}

/** Setter «sist brukt» på et grant (som admin) til en injisert tid, så en test slipper en lang rekke forespørsler. */
export async function setLastSeen(db: Mc3Db, grantTenant: string, deviceId: string, ms: number | null): Promise<void> {
  await db.admin.query("UPDATE session_grants SET last_seen_at = CASE WHEN $3::double precision IS NULL THEN NULL ELSE to_timestamp($3::double precision / 1000.0) END WHERE tenant_id = $1 AND device_id = $2", [grantTenant, deviceId, ms]);
}

export async function lastSeenMs(db: Mc3Db, tenant: string, deviceId: string): Promise<number | null> {
  const row = (await db.admin.query("SELECT (EXTRACT(EPOCH FROM last_seen_at) * 1000)::bigint::float8 AS ms FROM session_grants WHERE tenant_id = $1 AND device_id = $2 ORDER BY issued_at DESC LIMIT 1", [tenant, deviceId])).rows[0] as { ms: number | null } | undefined;
  return row?.ms ?? null;
}

/** En policy der KUN én tier får endrede terskler (resten er kode-standarden). */
export function policyWith(tier: SecurityTier, patch: Partial<TierThresholds>): OrgLockPolicy {
  return { ...DEFAULT_ORG_LOCK_POLICY, tiers: { ...DEFAULT_ORG_LOCK_POLICY.tiers, [tier]: { ...DEFAULT_ORG_LOCK_POLICY.tiers[tier], ...patch } } } as OrgLockPolicy;
}

/** Publiserer en policy som admin (runtime har kun SELECT). `digest` kan overstyres for å lage en rad som er tuklet med; `raw` skriver en rå JSON-verdi. Returnerer versjonen. */
export async function publishLockPolicy(db: Mc3Db, tenant: string, policy: OrgLockPolicy | Record<string, unknown>, opts: { digest?: string; by?: string } = {}): Promise<number> {
  const prev = (await db.admin.query("SELECT COALESCE(max(version), 0)::int AS v FROM org_lock_policies WHERE tenant_id = $1", [tenant])).rows[0].v as number;
  const version = prev + 1;
  const digest = opts.digest ?? orgLockPolicyDigest(policy as OrgLockPolicy);
  await db.admin.query(
    "INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, $5, 'test', $6)",
    [tenant, version, JSON.stringify(policy), digest, opts.by ?? "person:owner-test", prev === 0 ? null : prev]
  );
  return version;
}

/** Revisjonsrader (type, årsak, beslutning, nyttelast) for en tenant og type, eldste først. */
export async function auditOf(db: Mc3Db, tenant: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; device_id: string | null; session_id: string | null }>> {
  return (await db.admin.query("SELECT decision, reason, payload, person_id, device_id, session_id FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows as Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; device_id: string | null; session_id: string | null }>;
}

/** Legger inn `n` klasse D-avslag (authority v2-form) for personen i tenanten, `agoSeconds` sekunder før databasens nå. `contract` styrer `payload.contract` (`none` = «godkjenning kreves», teller ikke). */
export async function addClassDDenials(db: Mc3Db, tenant: string, person: string, n: number, opts: { agoSeconds?: number; contract?: string; type?: string } = {}): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    await db.admin.query(
      "INSERT INTO audit_events (at, tenant_id, person_id, type, decision, reason, capability_class, payload) VALUES (now() - make_interval(secs => $4::int), $1, $2, $5, 'DENY', 'approval_invalid', 'D', jsonb_build_object('contract', $3::text))",
      [tenant, person, opts.contract ?? "v2", opts.agoSeconds ?? 5, opts.type ?? "authority.denied"]
    );
  }
}

/** En åpen recovery (`requested`) for personen i tenanten, innsatt som admin (kun for tester av risikosignalet `recovery_open`; selve tjenesten kommer i en egen milepæl). */
export async function openRecovery(db: Mc3Db, tenant: string, person: string, kind = "lost_device"): Promise<string> {
  const id = `rec-${randomUUID()}`;
  await db.admin.query(
    "INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, $2, $3, $4, 'authenticated_session', 86400, now() + interval '7 days', $5)",
    [tenant, id, person, kind, `corr-${id.slice(4, 24)}`]
  );
  return id;
}

/**
 * Flytter en recoverys tidslinje `seconds` BAKOVER (som admin, med databasevakten midlertidig av): `requested_at`, `expires_at`, `cooling_off_until` og `updated_at` forskyves like mye, så alle CHECK-ene fortsatt holder. Brukes til å teste tidsstyrte
 * overganger (nedkjøling utløpt, levetid utløpt, gammel `notifying`) uten å vente. Kun test: vakten settes alltid på igjen.
 */
export async function shiftRecovery(db: Mc3Db, tenant: string, recoveryId: string, seconds: number): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE recovery_requests DISABLE TRIGGER recovery_requests_guard");
    await client.query(
      `UPDATE recovery_requests SET requested_at = requested_at - make_interval(secs => $3::int), expires_at = expires_at - make_interval(secs => $3::int),
         cooling_off_until = cooling_off_until - make_interval(secs => $3::int), updated_at = updated_at - make_interval(secs => $3::int),
         confirm_deadline = confirm_deadline - make_interval(secs => $3::int), contact_confirmed_at = contact_confirmed_at - make_interval(secs => $3::int) WHERE tenant_id = $1 AND recovery_id = $2`,
      [tenant, recoveryId, seconds]
    );
    await client.query("ALTER TABLE recovery_requests ENABLE TRIGGER recovery_requests_guard");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Setter en recoverys `requested_at` til et NØYAKTIG tidspunkt (epoch-millisekunder; bruk hele sekunder så ingen avrunding er med) og flytter `expires_at`, `cooling_off_until` og `updated_at` like mye, så alle CHECK-ene holder. Brukes til å teste vindusgrensene ved LIKHET (`>` mot `>=`),
 * som ikke kan treffes med databasens egen mikrosekund-klokke. Som admin med vakten midlertidig av; kun test: vakten settes alltid på igjen.
 */
export async function pinRequestedAt(db: Mc3Db, tenant: string, recoveryId: string, atMs: number): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE recovery_requests DISABLE TRIGGER recovery_requests_guard");
    await client.query(
      `UPDATE recovery_requests SET
         expires_at = expires_at + (to_timestamp($3::double precision / 1000.0) - requested_at),
         cooling_off_until = cooling_off_until + (to_timestamp($3::double precision / 1000.0) - requested_at),
         updated_at = updated_at + (to_timestamp($3::double precision / 1000.0) - requested_at),
         confirm_deadline = confirm_deadline + (to_timestamp($3::double precision / 1000.0) - requested_at),
         requested_at = to_timestamp($3::double precision / 1000.0)
       WHERE tenant_id = $1 AND recovery_id = $2`,
      [tenant, recoveryId, atMs]
    );
    await client.query("ALTER TABLE recovery_requests ENABLE TRIGGER recovery_requests_guard");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Flytter ALLE teller-tikk (`recovery_attempts`) for en tenant `seconds` bakover i tid (som admin; tabellen har ingen vakt). Brukes til å teste vinduene og ryddingen uten å vente. */
export async function shiftAttempts(db: Mc3Db, tenant: string, seconds: number): Promise<void> {
  await db.admin.query("UPDATE recovery_attempts SET at = at - make_interval(secs => $2::int) WHERE tenant_id = $1", [tenant, seconds]);
}

/** Setter tidspunktet for tenantens teller-tikk (eldste først) til NØYAKTIGE epoch-millisekunder (hele sekunder: ingen avrunding), slik at vindusgrensene kan treffes ved LIKHET. Som admin; tabellen har ingen vakt. */
export async function pinAttempts(db: Mc3Db, tenant: string, atMs: readonly number[]): Promise<void> {
  const rows = (await db.admin.query("SELECT attempt_id FROM recovery_attempts WHERE tenant_id = $1 ORDER BY at, attempt_id", [tenant])).rows as Array<{ attempt_id: string }>;
  if (rows.length !== atMs.length) throw new Error(`pinAttempts: ${rows.length} tikk, ${atMs.length} tidspunkter`);
  for (let i = 0; i < rows.length; i += 1) {
    await db.admin.query("UPDATE recovery_attempts SET at = to_timestamp($3::double precision / 1000.0) WHERE tenant_id = $1 AND attempt_id = $2", [tenant, (rows[i] as { attempt_id: string }).attempt_id, atMs[i]]);
  }
}

/** Antall teller-tikk for en tenant (valgfritt for en kanal og et utfall). */
export async function attemptCount(db: Mc3Db, tenant: string, filter: { via?: string; outcome?: string } = {}): Promise<number> {
  return (await db.admin.query("SELECT count(*)::int AS n FROM recovery_attempts WHERE tenant_id = $1 AND ($2::text IS NULL OR via = $2) AND ($3::text IS NULL OR outcome = $3)", [tenant, filter.via ?? null, filter.outcome ?? null])).rows[0].n as number;
}

/** Flytter bytte-nedkjølingen til en kontakt bakover (som admin, med kontaktvakten midlertidig av): `activate_after` settes `seconds` frem/tilbake i tid. Kun test; vakten settes alltid på igjen. */
export async function shiftContactActivation(db: Mc3Db, tenant: string, contactId: string, secondsFromNow: number): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE recovery_contacts DISABLE TRIGGER recovery_contacts_guard");
    await client.query("UPDATE recovery_contacts SET activate_after = clock_timestamp() + make_interval(secs => $3::int) WHERE tenant_id = $1 AND contact_id = $2", [tenant, contactId, secondsFromNow]);
    await client.query("ALTER TABLE recovery_contacts ENABLE TRIGGER recovery_contacts_guard");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Flytter tidsstemplene til en kontakt tilbake i tid (som admin, med kontaktvakten midlertidig av): `created_at` («opprettet for N sekunder siden»), `removed_at` («fjernet for N sekunder siden»), `test_sent_at` («testkoden sendt for N sekunder siden») og starten på vinduene for utsendelser
 * (`test_send_window_start`) og gale koder (`test_bad_window_start`; kun hvis vinduet er satt). Brukes til å teste tidsstyrte regler (24 timer etter fjerning, ny time i et vindu, 2 minutter før en ny utsendelse) uten å vente. Kun test; vakten settes alltid på igjen.
 */
export async function shiftContactTimes(
  db: Mc3Db, tenant: string, contactId: string,
  opts: { createdSecondsAgo?: number; removedSecondsAgo?: number; sendWindowSecondsAgo?: number; badWindowSecondsAgo?: number; sentSecondsAgo?: number }
): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE recovery_contacts DISABLE TRIGGER recovery_contacts_guard");
    await client.query(
      `UPDATE recovery_contacts SET
         created_at = CASE WHEN $3::int IS NULL THEN created_at ELSE clock_timestamp() - make_interval(secs => $3::int) END,
         removed_at = CASE WHEN $4::int IS NULL OR removed_at IS NULL THEN removed_at ELSE clock_timestamp() - make_interval(secs => $4::int) END,
         test_send_window_start = CASE WHEN $5::int IS NULL OR test_send_window_start IS NULL THEN test_send_window_start ELSE clock_timestamp() - make_interval(secs => $5::int) END,
         test_bad_window_start = CASE WHEN $6::int IS NULL OR test_bad_window_start IS NULL THEN test_bad_window_start ELSE clock_timestamp() - make_interval(secs => $6::int) END,
         test_sent_at = CASE WHEN $7::int IS NULL OR test_sent_at IS NULL THEN test_sent_at ELSE clock_timestamp() - make_interval(secs => $7::int) END
       WHERE tenant_id = $1 AND contact_id = $2`,
      [tenant, contactId, opts.createdSecondsAgo ?? null, opts.removedSecondsAgo ?? null, opts.sendWindowSecondsAgo ?? null, opts.badWindowSecondsAgo ?? null, opts.sentSecondsAgo ?? null]
    );
    await client.query("ALTER TABLE recovery_contacts ENABLE TRIGGER recovery_contacts_guard");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * En AKTIV, testet gjenopprettingskontakt (kun pekeren; verdien ligger i hemmelighetsleseren). Innsatt som admin: INSERT som `pending_test`, deretter `active` med bekreftet test. Nøkkelnavnet MÅ være avledet av (tenant, person, plass) (databasens CHECK); standard er plass 0:
 * `recoveryContactSecretKey(tenant, person)`. Testen legger verdien i hemmelighetsleseren under SAMME navn.
 */
export async function addActiveContact(db: Mc3Db, tenant: string, person: string, kind: "sms" | "telegram", path: string, key: string = recoveryContactSecretKey(tenant, person), createdBy = "system:test"): Promise<string> {
  const id = `rcn-${randomUUID()}`;
  await db.admin.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)", [tenant, id, person, kind, path, key, createdBy]);
  await db.admin.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [tenant, id]);
  return id;
}

/**
 * Flytter organisasjonens livssyklus (admin): tilstanden og hendelsesraden skrives i SAMME transaksjon (databasen krever begge; overgangen må være lovlig, f.eks. `active` -> `suspended` -> `offboarding`). Returnerer ingenting; kaster om overgangen er ulovlig.
 * Brukes til å vise at en tjeneste leser organisasjonens livssyklus (suspendert/arkivert gir ingen økter, ingen recovery) uten å gjenskape verdenen.
 */
export async function setOrgLifecycle(db: Mc3Db, tenant: string, from: string, to: string): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1 AND lifecycle_state = $3", [tenant, to, from]);
    await client.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, $3, $4, 'system', 'test')", [`ev-mc4b-${randomUUID()}`, tenant, from, to]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Legger inn `n` «device.trust_would_deny»-rader for enheten, `agoSeconds` sekunder før databasens nå. */
export async function addTrustWouldDeny(db: Mc3Db, tenant: string, person: string, deviceId: string, n: number, agoSeconds = 5): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    await db.admin.query("INSERT INTO audit_events (at, tenant_id, person_id, device_id, type, decision, reason, payload) VALUES (now() - make_interval(secs => $4::int), $1, $2, $3, 'device.trust_would_deny', 'ALLOW', 'device_trust_limited', '{}'::jsonb)", [tenant, person, deviceId, agoSeconds]);
  }
}
