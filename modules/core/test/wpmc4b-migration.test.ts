import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_STATES, recoveryContactTransition, recoveryTransition, RECOVERY_CONTACT_KEY_SLOTS, RECOVERY_CONTACT_STATES, SECURITY_TIERS, recoveryContactSecretKey, type RecoveryState } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC4b K10: migrasjon 167 (recovery/succession) og 168 (company lock, prompt-ledger) mot EKTE Postgres, uavhengig av tjenestene. Slås opp på NAVN (aldri nummer): (A) oppover fra skjemaet FØR 167 med eksisterende rader som må være uberørt (inkl. tier-vokabularet som kun valideres når ingen rad bryter det),
 * (B) katalogen (RLS FORCE + policy med WITH CHECK, rettigheter per tabell, låst search_path og ingen SECURITY DEFINER i HVER funksjon, kjente triggere), (C) tilstandsmaskinen UTTØMMENDE (10x10 par mot `recoveryTransition`, 5x5 mot `recoveryContactTransition`) og forutsetningene for hver kant,
 * (D) godkjenninger, varsler, kontakter, capabilities, (E) lock-policyer og prompt-ledger og (F) tenant-isolasjon som runtime-rolle.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const T_A = "t-mc4b-mig-a";
const T_B = "t-mc4b-mig-b";
const NEW_TABLES = [
  "recovery_requests", "recovery_notifications", "recovery_attempts", "recovery_approvals", "recovery_contacts", "succession_tenants", "succession_custodians", "succession_capabilities", "org_lock_policies", "approval_prompt_events"
] as const;
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"] as const;
/** Runtime-rollens (jarvis_app) rettigheter per tabell: minste privilegium; godkjenninger, succession-oppsett og lock-policyer kan KUN leses; teller-lageret for forsøk kan telle (INSERT) og ryddes (DELETE), aldri endres. */
const RUNTIME_GRANTS: Readonly<Record<(typeof NEW_TABLES)[number], readonly string[]>> = {
  recovery_requests: ["SELECT", "INSERT", "UPDATE"], recovery_notifications: ["SELECT", "INSERT", "UPDATE"], recovery_attempts: ["SELECT", "INSERT", "DELETE"], recovery_approvals: ["SELECT"], recovery_contacts: ["SELECT", "INSERT", "UPDATE"],
  succession_tenants: ["SELECT"], succession_custodians: ["SELECT"], succession_capabilities: ["SELECT"], org_lock_policies: ["SELECT"], approval_prompt_events: ["SELECT", "INSERT"]
};

let stop: (() => Promise<void>) | undefined;
let epg: InstanceType<typeof EmbeddedPostgres>;
let port = 0;
let admin: pg.Pool;
let app: pg.Pool;
let nv: pg.Pool;
let files: string[] = [];
let recoveryFile = "";
let lockFile = "";
let recoverySql = "";
let lockSql = "";
let applied: string[] = [];
let legacyOrgs: Array<Record<string, unknown>> = [];
let legacyGrants: Array<Record<string, unknown>> = [];
const legacyCounts: Record<string, number> = {};

async function expectFail(promise: Promise<unknown>, pattern: RegExp, code?: string, label = ""): Promise<void> {
  let thrown: unknown;
  try {
    await promise;
  } catch (err) {
    thrown = err;
  }
  expect(thrown, `${label} forventet feil ${String(pattern)}`).toBeDefined();
  expect(String((thrown as Error).message), label).toMatch(pattern);
  if (code !== undefined) expect((thrown as { code?: string }).code, label).toBe(code);
}
async function asApp<T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>, commit = false): Promise<T> {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    const out = await fn(client);
    await client.query(commit ? "COMMIT" : "ROLLBACK");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
/** Kjører `fn` som admin med en vakt (trigger) midlertidig AV; settes alltid på igjen. */
async function withTriggerOff<T>(table: string, trigger: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    const out = await fn(client);
    await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** En prompt-ledger-rad med gyldige verdier (verktøy med bindestrek og handling med punktum er lov); `over` overstyrer enkeltfelt. */
const promptRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  tenant_id: T_A, event_id: `ape-${randomUUID()}`, prompt_id: `prm-${randomUUID()}`, kind: "issued", path: "agent", approver_person_id: "p-godkjenner-1", requester_person_id: "p-forespørrer-1", tool_id: "data-erasure", action: "grant.read",
  parameters_hash: "a".repeat(64), confirmation_id: `conf-${randomUUID()}`, expires_at: "2099-01-01T00:00:00Z", reason_code: null, ...over
});
const insertPrompt = (row: Record<string, unknown>, pool: pg.Pool | pg.PoolClient = admin): Promise<pg.QueryResult> => {
  const keys = Object.keys(row);
  return pool.query(`INSERT INTO approval_prompt_events (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => row[k]));
};

let counter = 0;
const nextPerson = (): string => `p-mc4b-mig-${(counter += 1)}`;
const newRecoveryId = (): string => `rec-${randomUUID()}`;

interface RawRow {
  kind?: "lost_device" | "new_passkey" | "account_recovery" | "succession";
  lapsed?: boolean;
  tenant?: string;
  person?: string;
  /** Kanalen raden er startet fra (standard `operator_cli`). En `unauthenticated_web`-rad har alltid en bekreftelseskode (hash) og en bekreftelsesfrist. */
  via?: "operator_cli" | "authenticated_session" | "unauthenticated_web";
  /** Bekreftelsesfristen for en uautentisert rad: `past` (standard; et døgn siden) eller `future` (om et døgn). */
  deadline?: "past" | "future";
  /** En uautentisert rad der kontaktinnehaveren allerede har bekreftet. */
  confirmed?: boolean;
}

/** En rad direkte i en gitt tilstand (admin med vakten AV): gammel `requested_at`, nedkjølingen utløpt for tilstandene som har startet den, og et levetidsvindu som enten er åpent eller utløpt. */
async function rawRow(state: RecoveryState, opts: RawRow = {}): Promise<{ tenant: string; id: string; person: string }> {
  const tenant = opts.tenant ?? T_A;
  const person = opts.person ?? nextPerson();
  const id = newRecoveryId();
  const kind = opts.kind ?? "lost_device";
  const via = opts.via ?? "operator_cli";
  const unauthenticated = via === "unauthenticated_web";
  const cooled = state === "cooling_off" || state === "awaiting_approval" || state === "approved" || state === "completed";
  await withTriggerOff("recovery_requests", "recovery_requests_guard", (c) =>
    c.query(
      `INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, state, initiated_via, requested_at, updated_at, cooling_off_s, cooling_off_until, expires_at, correlation, completion_action, completion_result, succession_trigger, proof_kind, proof_ref,
                                      confirm_token_hash, contact_confirmed_at, confirm_deadline)
       VALUES ($1, $2, $3, $4, $5, $13, now() - interval '2 days', now() - interval '2 days', $6::integer, ${cooled ? "now() - interval '2 days' + make_interval(secs => $6::integer)" : "NULL"},
               ${opts.lapsed === true ? "now() - interval '1 day'" : "now() + interval '7 days'"}, $7, $8, $9, $10, $11, $12,
               ${unauthenticated ? "$14" : "NULL"}, ${unauthenticated && opts.confirmed === true ? "now() - interval '36 hours'" : "NULL"}, ${unauthenticated ? (opts.deadline === "future" ? "now() + interval '1 day'" : "now() - interval '1 day'") : "NULL"})`,
      [
        tenant, id, person, kind, state, kind === "succession" ? 86_400 : 3_600, `corr-${id.slice(4, 20)}`, state === "completed" ? COMPLETION_ACTION[kind] : null, state === "completed" ? "ok" : null,
        kind === "succession" ? "owner_unreachable" : null, kind === "succession" ? "custodian_attestation" : null, kind === "succession" ? "attest-2026-001" : null, via, ...(unauthenticated ? ["b".repeat(64)] : [])
      ]
    )
  );
  return { tenant, id, person };
}
/** Fullføringshandlingen per kind (databasen binder handlingen til kind NØYAKTIG). */
const COMPLETION_ACTION = { lost_device: "issue_enrollment_ticket", new_passkey: "reset_passkey", account_recovery: "issue_ticket_and_reset_passkey", succession: "grant_succession_capabilities" } as const;
const stateOf = async (tenant: string, id: string): Promise<string> => (await admin.query("SELECT state FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0].state as string;
const rowOf = async (tenant: string, id: string): Promise<Record<string, unknown>> => (await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0] as Record<string, unknown>;
const update = (tenant: string, id: string, set: string, params: unknown[] = []): Promise<pg.QueryResult> =>
  admin.query(`UPDATE recovery_requests SET ${set} WHERE tenant_id = $1 AND recovery_id = $2`, [tenant, id, ...params]);

/** En levert (sendt) varselsrad for en recovery (standard: plattformens; `role` velger en annen mottaker). */
async function sentNotification(tenant: string, id: string, seq = 1, purpose = "requested", role: "platform" | "subject" | "org_owner" = "platform"): Promise<void> {
  await admin.query("INSERT INTO recovery_notifications (tenant_id, recovery_id, seq, target_role, channel_kind, purpose) VALUES ($1, $2, $3, $4, 'telegram', $5)", [tenant, id, seq, role, purpose]);
  await admin.query("UPDATE recovery_notifications SET state = 'sent' WHERE tenant_id = $1 AND recovery_id = $2 AND seq = $3", [tenant, id, seq]);
}

/** En godkjenning direkte (admin, innsettingsvakten midlertidig AV): også en godkjennertype som vakten ellers nekter (operatør eller eier mot en succession) kan settes inn, så kvorumsregelen i tilstandsvakten testes ALENE. */
async function rawApproval(target: { tenant: string; id: string }, over: { kind: "operator" | "org_owner" | "custodian"; decision?: "approve" | "deny" }): Promise<void> {
  const operator = over.kind === "operator";
  await withTriggerOff("recovery_approvals", "recovery_approvals_insert_guard", (c) =>
    c.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, decision) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
      target.tenant, target.id, `apr-${randomUUID()}`, over.kind, operator ? "system:operator_cli" : `person:${nextPerson()}`, operator ? null : randomUUID().replace(/-/g, "").repeat(2), over.decision ?? "approve"
    ])
  );
}

beforeAll(async () => {
  files = (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
  recoveryFile = files.find((f) => /^\d{3}_recovery_succession\.sql$/.test(f)) ?? "";
  lockFile = files.find((f) => /^\d{3}_company_lock_prompt_ledger\.sql$/.test(f)) ?? "";
  expect(recoveryFile, "migrasjonen for recovery/succession finnes (slått opp på navn)").not.toBe("");
  expect(lockFile, "migrasjonen for company lock/prompt-ledger finnes (slått opp på navn)").not.toBe("");
  recoverySql = await readFile(join(MIGRATIONS, recoveryFile), "utf8");
  lockSql = await readFile(join(MIGRATIONS, lockFile), "utf8");

  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4b-mig-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  epg = leased.postgres;
  port = leased.port;
  await epg.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);

  // 1) skjemaet FØR de to migrasjonene (kopier i en midlertidig katalog; ingenting slettes)
  const earlier = await mkdtemp(join(tmpdir(), "jarvis-mig-before-mc4b-"));
  for (const file of files.filter((f) => f < recoveryFile)) await copyFile(join(MIGRATIONS, file), join(earlier, file));
  const first = await runMigrations(admin, earlier);
  expect(first.includes(recoveryFile) || first.includes(lockFile)).toBe(false);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_A}', 'Mig A', 'business'), ('${T_B}', 'Mig B', 'business'), ('t-mc4b-mig-o3', 'Mig O3', 'business'), ('t-mc4b-mig-o4', 'Mig O4', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('p-mc4b-leg-1', 'En'), ('p-mc4b-leg-2', 'To');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-mc4b-leg-1', '${T_A}'), ('p-mc4b-leg-2', '${T_B}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-mc4b-a', '${T_A}', 'business'), ('ms-mc4b-b', '${T_B}', 'business');
    INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, security_tier, lifecycle_state) VALUES
      ('org-mc4b-a', '${T_A}', 'Org A', 'owner_controlled', NULL, 'active'), ('org-mc4b-b', '${T_B}', 'Org B', 'external', 'standard', 'active'),
      ('org-mc4b-o3', 't-mc4b-mig-o3', 'Org 3', 'owner_controlled', 'elevated', 'active'), ('org-mc4b-o4', 't-mc4b-mig-o4', 'Org 4', 'owner_controlled', 'high', 'active');
    INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ('d-mc4b-leg-1', '${T_A}', 'p-mc4b-leg-1', 'web', 'pem-leg-1'), ('d-mc4b-leg-2', '${T_B}', 'p-mc4b-leg-2', 'web', 'pem-leg-2');
    INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ('s-mc4b-leg-1', '${T_A}', 'p-mc4b-leg-1', 'web', 'd-mc4b-leg-1'), ('s-mc4b-leg-2', '${T_B}', 'p-mc4b-leg-2', 'web', 'd-mc4b-leg-2');
    INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, issued_at, expires_at) VALUES
      ('g-mc4b-leg-1', '${T_A}', 'p-mc4b-leg-1', 'd-mc4b-leg-1', 's-mc4b-leg-1', 'business', 'web', 'signed', '${"a".repeat(64)}', now(), now() + interval '15 minutes'),
      ('g-mc4b-leg-2', '${T_B}', 'p-mc4b-leg-2', 'd-mc4b-leg-2', 's-mc4b-leg-2', 'business', 'web', 'active', '${"b".repeat(64)}', now(), now() + interval '15 minutes');`);
  legacyOrgs = (await admin.query("SELECT * FROM organizations ORDER BY org_id")).rows;
  legacyGrants = (await admin.query("SELECT * FROM session_grants ORDER BY grant_id")).rows;
  for (const table of ["tenants", "people", "person_tenants", "devices", "sessions", "memory_spaces"]) legacyCounts[table] = (await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

  // 2) oppover: begge migrasjonene (og senere)
  applied = await runMigrations(admin);
  expect(applied).toContain(recoveryFile);
  expect(applied).toContain(lockFile);
  await admin.query("CREATE ROLE jarvis_mc4b_mig_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc4b_mig_rt");
  app = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "jarvis_mc4b_mig_rt", password: "pw2" });
  app.on("error", () => undefined);

  // 3) en ANNEN database der en eksisterende organisasjon har en tier utenfor vokabularet
  await epg.createDatabase("jarvis_nv");
  nv = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_nv", user: "postgres", password: "pw" });
  nv.on("error", () => undefined);
  await runMigrations(nv, earlier);
  await nv.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-nv-1', 'NV 1', 'business'), ('t-nv-2', 'NV 2', 'business');
    INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, security_tier, lifecycle_state) VALUES ('org-nv-1', 't-nv-1', 'Legacy', 'owner_controlled', 'tier_1', 'active'), ('org-nv-2', 't-nv-2', 'Ok', 'owner_controlled', 'high', 'active');`);
  await runMigrations(nv);
}, 600_000);

afterAll(async () => {
  await app?.end();
  await nv?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("A: oppover fra skjemaet FØR 167/168 (eksisterende rader er uberørt)", () => {
  it("begge migrasjonene er anvendt i rekkefølge (kun én gang), og en ny kjøring gjør ingenting", async () => {
    expect(applied.indexOf(recoveryFile)).toBeLessThan(applied.indexOf(lockFile));
    expect(await runMigrations(admin)).toEqual([]);
    expect(files.filter((f) => f.slice(0, 3) === recoveryFile.slice(0, 3))).toEqual([recoveryFile]);
    expect(files.filter((f) => f.slice(0, 3) === lockFile.slice(0, 3))).toEqual([lockFile]);
  });

  it("organisasjoner og session_grants er BYTE-IDENTISKE med før (kun den nye kolonnen finnes), og ingen annen eksisterende tabell har mistet eller fått rader", async () => {
    const orgs = (await admin.query("SELECT * FROM organizations ORDER BY org_id")).rows as Array<Record<string, unknown>>;
    // Migrasjon 192 (senere) legger til Company Lock-nivåets revisjonsteller: eksisterende rader får 0, og ingen annen kolonne er rørt.
    expect(orgs.map((row) => row["security_tier_revision"])).toEqual(orgs.map(() => "0"));
    expect(orgs.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => column !== "security_tier_revision")))).toEqual(legacyOrgs);
    const grants = (await admin.query("SELECT * FROM session_grants ORDER BY grant_id")).rows;
    expect(grants.map((g) => ({ ...g, last_seen_at: undefined }))).toEqual(legacyGrants.map((g) => ({ ...g, last_seen_at: undefined })));
    expect(grants.every((g) => g.last_seen_at === null)).toBe(true);
    for (const [table, n] of Object.entries(legacyCounts)) expect((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(n);
    for (const table of NEW_TABLES) expect((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
  });

  it("session_grants.last_seen_at: nullable timestamptz uten standardverdi (dormant: ingen eksisterende rad er endret)", async () => {
    const col = (await admin.query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'session_grants' AND column_name = 'last_seen_at'")).rows[0];
    expect(col).toEqual({ data_type: "timestamp with time zone", is_nullable: "YES", column_default: null });
  });

  it("tier-vokabularet: CHECK-en er validert når ingen eksisterende rad bryter den, og avviser en ukjent tier (NULL, standard, elevated, high er ok)", async () => {
    const constraint = (await admin.query("SELECT convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'organizations_security_tier_vocab_ck'")).rows[0];
    expect(constraint.convalidated).toBe(true);
    expect(String(constraint.def)).toContain("standard");
    // vokabularet i databasen er NØYAKTIG kontraktens lukkede liste (ingen ekstra verdi kan snike seg inn)
    expect([...String(constraint.def).matchAll(/'([^']*)'/g)].map((m) => m[1] as string).sort()).toEqual([...SECURITY_TIERS].sort());
    for (const tier of [null, "standard", "elevated", "high"]) await admin.query("UPDATE organizations SET security_tier = $2 WHERE tenant_id = $1", [T_A, tier]);
    for (const tier of ["tier_1", "critical", "High", ""]) await expectFail(admin.query("UPDATE organizations SET security_tier = $2 WHERE tenant_id = $1", [T_A, tier]), /organizations_security_tier_vocab_ck|organizations_security_tier_ck/, "23514");
    await admin.query("UPDATE organizations SET security_tier = NULL WHERE tenant_id = $1", [T_A]);
  });

  it("en eksisterende organisasjon med en tier utenfor vokabularet gjør at CHECK-en blir stående NOT VALID: nye og endrede rader nektes, den kan rettes, og så valideres den", async () => {
    const before = (await nv.query("SELECT convalidated FROM pg_constraint WHERE conname = 'organizations_security_tier_vocab_ck'")).rows[0];
    expect(before.convalidated).toBe(false);
    // raden ble ikke omskrevet av migrasjonen
    expect((await nv.query("SELECT security_tier FROM organizations WHERE org_id = 'org-nv-1'")).rows[0].security_tier).toBe("tier_1");
    await expectFail(nv.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, security_tier, lifecycle_state) VALUES ('org-nv-3', 't-nv-1', 'Ny', 'owner_controlled', 'tier_9', 'active')"), /organizations_security_tier_vocab_ck/, "23514");
    await expectFail(nv.query("UPDATE organizations SET name = 'Endret' WHERE org_id = 'org-nv-1'"), /organizations_security_tier_vocab_ck/, "23514");
    await nv.query("UPDATE organizations SET security_tier = 'high' WHERE org_id = 'org-nv-1'");
    await nv.query("ALTER TABLE organizations VALIDATE CONSTRAINT organizations_security_tier_vocab_ck");
    expect((await nv.query("SELECT convalidated FROM pg_constraint WHERE conname = 'organizations_security_tier_vocab_ck'")).rows[0].convalidated).toBe(true);
    // de øvrige nye tabellene finnes også her (migrasjonene gikk gjennom)
    for (const table of NEW_TABLES) expect((await nv.query("SELECT to_regclass($1) AS t", [`public.${table}`])).rows[0].t, table).not.toBeNull();
  });

  it("kildevaktene: expand-only (ingen DROP, RENAME, TRUNCATE-setning eller DELETE/UPDATE av eksisterende data), ingen SECURITY DEFINER, og alle nye tabeller er klassifisert", async () => {
    for (const [name, text] of [[recoveryFile, recoverySql], [lockFile, lockSql]] as const) {
      const code = text.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
      expect(code, name).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|CONSTRAINT|TRIGGER|FUNCTION|POLICY)\b/i);
      expect(code, name).not.toMatch(/\bRENAME\b/i);
      expect(code, name).not.toMatch(/^\s*TRUNCATE\b/im);
      expect(code, name).not.toMatch(/^\s*DELETE\s+FROM\b/im);
      expect(code, name).not.toMatch(/^\s*UPDATE\s+(?!.*\bSET\b.*search_path)/im);
      expect(code, name).not.toMatch(/SECURITY\s+DEFINER/i);
      expect(code, name).not.toMatch(/\bCREATE\s+(EXTENSION|ROLE|USER|SCHEMA)\b/i);
    }
    const created = [...(recoverySql + lockSql).matchAll(/^CREATE TABLE (\w+)/gm)].map((m) => m[1] as string).sort();
    expect(created).toEqual([...NEW_TABLES].sort());
    const classified = [...(recoverySql + lockSql).matchAll(/^-- jarvis-class: (\w+) ORG_OWNED$/gm)].map((m) => m[1] as string).sort();
    expect(classified).toEqual([...NEW_TABLES].sort());
  });
});

describe("B: katalogen (RLS, rettigheter, funksjoner, triggere)", () => {
  it("hver ny tabell har RLS aktivert og FORCE, og nøyaktig én policy med tenant-vilkår i både USING og WITH CHECK", async () => {
    for (const table of NEW_TABLES) {
      const rel = (await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = to_regclass($1)", [`public.${table}`])).rows[0];
      expect(rel, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const policies = (await admin.query("SELECT polname, polcmd, pg_get_expr(polqual, polrelid) AS using_expr, pg_get_expr(polwithcheck, polrelid) AS check_expr FROM pg_policy WHERE polrelid = to_regclass($1)", [`public.${table}`])).rows;
      expect(policies, table).toHaveLength(1);
      expect(policies[0], table).toMatchObject({ polname: `${table}_tenant`, polcmd: "*" });
      expect(String(policies[0].using_expr), table).toContain("jarvis.tenant_id");
      expect(String(policies[0].check_expr), table).toContain("jarvis.tenant_id");
    }
  });

  it("runtime-rollen (NOSUPERUSER/NOBYPASSRLS) har NØYAKTIG de rettighetene som er gitt per tabell (minste privilegium) og eier ingen av dem", async () => {
    const role = (await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'jarvis_mc4b_mig_rt'")).rows[0];
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
    for (const table of NEW_TABLES) {
      const granted: string[] = [];
      for (const privilege of PRIVILEGES) if ((await admin.query("SELECT has_table_privilege('jarvis_mc4b_mig_rt', $1, $2) AS ok", [`public.${table}`, privilege])).rows[0].ok === true) granted.push(privilege);
      expect(granted, table).toEqual([...RUNTIME_GRANTS[table]]);
      expect((await admin.query("SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = to_regclass($1)", [`public.${table}`])).rows[0].owner, table).not.toBe("jarvis_mc4b_mig_rt");
    }
  });

  it("HVER funksjon i migrasjonene har låst search_path (pg_catalog, public, pg_temp) i sin egen definisjon og er ikke SECURITY DEFINER", async () => {
    const names = [...(recoverySql + lockSql).matchAll(/^CREATE FUNCTION (\w+)\(/gm)].map((m) => m[1] as string).sort();
    expect(names).toEqual([
      "jarvis_approval_prompt_events_append_only", "jarvis_approval_prompt_events_insert_guard", "jarvis_org_lock_policies_append_only", "jarvis_org_lock_policies_insert_guard", "jarvis_recovery_approvals_insert_guard",
      "jarvis_recovery_contact_key_ok", "jarvis_recovery_contacts_guard", "jarvis_recovery_no_delete", "jarvis_recovery_notifications_guard", "jarvis_recovery_requests_guard", "jarvis_succession_capabilities_guard"
    ]);
    for (const name of names) {
      const fn = (await admin.query("SELECT prosecdef, proconfig FROM pg_proc WHERE proname = $1", [name])).rows;
      expect(fn, name).toHaveLength(1);
      expect(fn[0].prosecdef, name).toBe(false);
      expect(fn[0].proconfig, name).toEqual(["search_path=pg_catalog, public, pg_temp"]);
    }
  });

  it("hver tabell har nøyaktig de vaktene som er forventet (BEFORE, per rad eller per setning)", async () => {
    const triggers = async (table: string): Promise<string[]> => (await admin.query("SELECT tgname FROM pg_trigger WHERE tgrelid = to_regclass($1) AND NOT tgisinternal ORDER BY tgname", [`public.${table}`])).rows.map((r) => r.tgname as string);
    expect(await triggers("recovery_requests")).toEqual(["recovery_requests_guard", "recovery_requests_no_delete", "recovery_requests_no_truncate"]);
    expect(await triggers("recovery_notifications")).toEqual(["recovery_notifications_guard", "recovery_notifications_no_delete", "recovery_notifications_no_truncate"]);
    expect(await triggers("recovery_approvals")).toEqual(["recovery_approvals_insert_guard", "recovery_approvals_no_delete", "recovery_approvals_no_truncate"]);
    expect(await triggers("recovery_contacts")).toEqual(["recovery_contacts_guard", "recovery_contacts_no_delete", "recovery_contacts_no_truncate"]);
    expect(await triggers("succession_capabilities")).toEqual(["succession_capabilities_guard", "succession_capabilities_no_delete", "succession_capabilities_no_truncate"]);
    expect(await triggers("org_lock_policies")).toEqual(["org_lock_policies_append_only", "org_lock_policies_insert_guard", "org_lock_policies_no_truncate"]);
    expect(await triggers("approval_prompt_events")).toEqual(["approval_prompt_events_append_only", "approval_prompt_events_insert_guard", "approval_prompt_events_no_truncate"]);
    expect(await triggers("succession_tenants")).toEqual([]);
    expect(await triggers("succession_custodians")).toEqual([]);
    // teller-lageret for forsøk er et rydbart tikk-lager (ingen bevisrad): ingen vakter; avgrensningen ligger i tjenesten (record_cap) og tick (rydding)
    expect(await triggers("recovery_attempts")).toEqual([]);
    const timing = (await admin.query("SELECT DISTINCT (tgtype & 2) = 2 AS before_row FROM pg_trigger WHERE tgname = ANY($1) AND NOT tgisinternal", [["recovery_requests_guard", "recovery_contacts_guard", "succession_capabilities_guard"]])).rows;
    expect(timing).toEqual([{ before_row: true }]);
  });

  it("alle appen-ens tabeller er med i bevisrekken: ingen sletting og ingen tømming på noen av evidenstabellene (heller ikke som admin)", async () => {
    const person = nextPerson();
    const { tenant, id } = await rawRow("requested", { person });
    await sentNotification(tenant, id);
    await admin.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, 'system:test')", [tenant, `rcn-${randomUUID()}`, person, recoveryContactSecretKey(tenant, person)]);
    for (const table of ["recovery_requests", "recovery_notifications", "recovery_contacts"]) {
      await expectFail(admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenant]), /recovery_evidence_append_only/, "23514");
      await expectFail(admin.query(`TRUNCATE ${table} CASCADE`), /recovery_evidence_append_only/, "23514");
    }
  });
});

describe("C: tilstandsmaskinen for recovery_requests (databasevakten)", () => {
  it("INNSETTING: kun `requested` uten nedkjøling, token, fullføring eller steg; tidspunktet er databasens; alle feil gir recovery_insert_state_invalid", async () => {
    const base = (over: Record<string, string>): Promise<pg.QueryResult> => {
      const cols: Record<string, string> = { tenant_id: "'" + T_A + "'", recovery_id: `'${newRecoveryId()}'`, person_id: `'${nextPerson()}'`, kind: "'lost_device'", initiated_via: "'operator_cli'", cooling_off_s: "3600", expires_at: "now() + interval '7 days'", correlation: "'corr-mc4b-insert-1'", ...over };
      return admin.query(`INSERT INTO recovery_requests (${Object.keys(cols).join(", ")}) VALUES (${Object.values(cols).join(", ")})`);
    };
    await base({ requested_at: "now() - interval '30 days'", expires_at: "now() + interval '1 day'" });
    const fresh = (await admin.query("SELECT requested_at, updated_at FROM recovery_requests WHERE correlation = 'corr-mc4b-insert-1' ORDER BY requested_at DESC LIMIT 1")).rows[0];
    expect(Date.now() - (fresh.requested_at as Date).getTime()).toBeLessThan(60_000);
    expect((fresh.updated_at as Date).getTime()).toBe((fresh.requested_at as Date).getTime());
    const bad: Array<Record<string, string>> = [
      { state: "'notifying'" }, { state: "'completed'" }, { state: "'cancelled'" }, { cooling_off_until: "now() + interval '2 days'" }, { cancel_token_hash: `'${"a".repeat(64)}'` }, { cancel_token_used_at: "now()" },
      { completion_action: "'issue_enrollment_ticket'" }, { completion_result: "'ok'" }, { verification_steps: "ARRAY['platform_notified']::text[]" }
    ];
    for (const over of bad) await expectFail(base(over), /recovery_insert_state_invalid|recovery_requests_cancel_used_ck|recovery_requests_cooling_until_ck/, "23514");
  });

  it("CHECK-ene: nedkjølingsgulv (1 t / 24 t succession), tak (30 døgn), levetid (høyst 60 døgn), kind, tilstand, kilde, steg, årsakskode og bevisformen for succession", async () => {
    const insert = (over: Record<string, unknown>): Promise<pg.QueryResult> => {
      const { _life: life, ...rest } = over;
      const cols: Record<string, unknown> = {
        tenant_id: T_A, recovery_id: newRecoveryId(), person_id: nextPerson(), kind: "lost_device", initiated_via: "operator_cli", cooling_off_s: 3600, correlation: "corr-mc4b-check-1", succession_trigger: null, proof_kind: null, proof_ref: null,
        source_ref: null, last_reason_code: null, ...rest
      };
      const keys = Object.keys(cols);
      return admin.query(`INSERT INTO recovery_requests (${keys.join(", ")}, expires_at) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}, now() + ${life === undefined ? "interval '7 days'" : String(life)})`, keys.map((k) => cols[k]));
    };
    const succession = { kind: "succession", cooling_off_s: 86_400, succession_trigger: "owner_unreachable", proof_kind: "custodian_attestation", proof_ref: "attest-2026-001" };
    await insert({});
    await insert({ cooling_off_s: 2_592_000 });
    await insert({ ...succession });
    for (const over of [{ cooling_off_s: 3_599 }, { cooling_off_s: 2_592_001 }, { ...succession, cooling_off_s: 86_399 }, { ...succession, cooling_off_s: 2_592_001 }]) await expectFail(insert(over), /recovery_requests_cooling_ck/, "23514");
    await expectFail(insert({ _life: "interval '61 days'" }), /recovery_requests_expiry_ck/, "23514");
    await expectFail(insert({ _life: "interval '-1 hour'" }), /recovery_requests_expiry_ck/, "23514");
    await expectFail(insert({ kind: "other" }), /recovery_requests_kind_ck/, "23514");
    await expectFail(insert({ initiated_via: "email" }), /recovery_requests_via_ck/, "23514");
    await expectFail(insert({ source_ref: "10.0.0.1" }), /recovery_requests_source_ck/, "23514");
    await expectFail(insert({ correlation: "kort" }), /recovery_requests_correlation_ck/, "23514");
    await expectFail(insert({ last_reason_code: "fri tekst" }), /recovery_requests_reason_ck/, "23514");
    await expectFail(insert({ person_id: "" }), /recovery_requests_person_ck/, "23514");
    await expectFail(insert({ recovery_id: "rec-ugyldig" }), /recovery_requests_id_ck/, "23514");
    // en succession MÅ ha trigger, beviskind og referanse fra de lukkede listene; en vanlig recovery har ingen av dem
    for (const over of [
      { ...succession, succession_trigger: null }, { ...succession, proof_kind: null }, { ...succession, proof_ref: null }, { ...succession, succession_trigger: "on_vacation" }, { ...succession, proof_kind: "vibes" },
      { ...succession, proof_ref: "x".repeat(30) }, { ...succession, proof_ref: "med mellomrom" }, { succession_trigger: "owner_unreachable" }, { proof_kind: "custodian_attestation" }, { proof_ref: "attest-1" }
    ]) await expectFail(insert(over), /recovery_requests_(succession|trigger|proof_kind|proof_ref)_ck/, "23514");
  });

  it("én åpen recovery per person: en andre åpen er en unik-brudd (23505), en annen person går, og etter at den første er avsluttet kan en ny åpnes", async () => {
    const person = nextPerson();
    const first = await rawRow("requested", { person });
    await expectFail(rawRow("cooling_off", { person }), /recovery_requests_one_open_idx/, "23505");
    await rawRow("approved", { person: nextPerson() });
    await update(first.tenant, first.id, "state = 'cancelled'");
    const again = await rawRow("awaiting_approval", { person });
    expect(await stateOf(again.tenant, again.id)).toBe("awaiting_approval");
    // terminale rader teller ikke
    await rawRow("completed", { person });
    await rawRow("denied", { person });
  });

  it("én åpen per person gjelder ALLE fem åpne tilstander (hver mot hver), og ingen av de fem terminale tilstandene blokkerer eller blokkeres", async () => {
    const open = ["requested", "notifying", "cooling_off", "awaiting_approval", "approved"] as const;
    const terminal = ["completed", "denied", "cancelled", "expired", "blocked_notification"] as const;
    for (const held of open) {
      const person = nextPerson();
      const first = await rawRow(held, { person });
      for (const other of open) await expectFail(rawRow(other, { person }), /recovery_requests_one_open_idx/, "23505", `${held} blokkerer ${other}`);
      for (const done of terminal) await rawRow(done, { person });
      await update(first.tenant, first.id, "state = 'cancelled'");
      // frigitt: en ny åpen er mulig igjen (uansett tilstand), og de terminale radene som alt finnes står urørt
      await rawRow(held, { person });
    }
  });

  it("UTTØMMENDE: alle 90 tilstandspar følger `recoveryTransition` (21 lovlige kanter lykkes med forutsetningene oppfylt, alle andre nektes), og terminale rader er uforanderlige", async () => {
    let legal = 0;
    for (const from of RECOVERY_STATES) {
      for (const to of RECOVERY_STATES) {
        if (from === to) continue;
        const row = await rawRow(from, { lapsed: to === "expired" });
        if (to === "cooling_off") await sentNotification(row.tenant, row.id);
        if (from === "awaiting_approval" && to === "approved") await admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, decision) VALUES ($1, $2, $3, 'operator', 'system:operator_cli', 'approve')", [row.tenant, row.id, `apr-${randomUUID()}`]);
        const expectedLegal = recoveryTransition(from, to).ok;
        const attempt = update(row.tenant, row.id, to === "completed" ? "state = $3, completion_action = 'issue_enrollment_ticket', completion_result = 'ok'" : "state = $3", [to]);
        if (expectedLegal) {
          legal += 1;
          await attempt;
          expect(await stateOf(row.tenant, row.id), `${from} -> ${to}`).toBe(to);
        } else {
          const terminal = !["requested", "notifying", "cooling_off", "awaiting_approval", "approved"].includes(from);
          await expectFail(attempt, terminal ? /recovery_terminal_state_immutable/ : /recovery_illegal_transition/, "23514");
          expect(await stateOf(row.tenant, row.id), `${from} -> ${to}`).toBe(from);
        }
      }
    }
    expect(legal).toBe(21);
  });

  it("samme tilstand: en åpen rad kan røres uten at de vaktede kolonnene endres; en endring av nedkjøling, fullføring eller token-bruk er avvist; en terminal rad kan ikke røres", async () => {
    const open = await rawRow("cooling_off");
    await update(open.tenant, open.id, "last_reason_code = 'notifications_delivered'");
    expect((await rowOf(open.tenant, open.id))["last_reason_code"]).toBe("notifications_delivered");
    await expectFail(update(open.tenant, open.id, "cooling_off_until = cooling_off_until + interval '1 day'"), /recovery_same_state_change_invalid/, "23514");
    await expectFail(update(open.tenant, open.id, "completion_action = 'reset_passkey'"), /recovery_same_state_change_invalid/, "23514");
    await expectFail(update(open.tenant, open.id, "completion_result = 'ok'"), /recovery_same_state_change_invalid/, "23514");
    for (const state of ["completed", "denied", "cancelled", "expired", "blocked_notification"] as const) {
      const terminal = await rawRow(state);
      await expectFail(update(terminal.tenant, terminal.id, "last_reason_code = 'expired'"), /recovery_terminal_state_immutable/, "23514");
    }
  });

  it("identiteten er uforanderlig (person, kind, kanal, kilde, tidspunkt, nedkjøling, levetid, korrelasjon, trigger og bevis), og fremdriftssporet kan kun vokse", async () => {
    const succession = await rawRow("requested", { kind: "succession" });
    const sets: Array<[string, unknown[]]> = [
      ["person_id = 'p-annen'", []], ["kind = 'lost_device'", []], ["initiated_via = 'unauthenticated_web'", []], ["source_ref = $3", ["c".repeat(64)]], ["requested_at = requested_at + interval '1 day'", []], ["cooling_off_s = 172800", []],
      ["expires_at = expires_at + interval '1 day'", []], ["correlation = 'corr-endret-1'", []], ["succession_trigger = 'owner_deceased'", []], ["proof_kind = 'legal_document_reference'", []], ["proof_ref = 'attest-endret'", []], ["recovery_id = $3", [newRecoveryId()]]
    ];
    for (const [set, params] of sets) await expectFail(update(succession.tenant, succession.id, set, params), /recovery_identity_immutable|recovery_requests_/, "23514");
    const steps = await rawRow("requested");
    await update(steps.tenant, steps.id, "verification_steps = ARRAY['platform_notified']::text[]");
    await update(steps.tenant, steps.id, "verification_steps = ARRAY['platform_notified', 'org_owner_notified']::text[]");
    await expectFail(update(steps.tenant, steps.id, "verification_steps = ARRAY['platform_notified']::text[]"), /recovery_steps_shrink/, "23514");
    await expectFail(update(steps.tenant, steps.id, "verification_steps = ARRAY['org_owner_notified']::text[]"), /recovery_steps_shrink/, "23514");
    await expectFail(update(steps.tenant, steps.id, "verification_steps = ARRAY['platform_notified', 'org_owner_notified', 'ukjent_steg']::text[]"), /recovery_requests_steps_ck/, "23514");
  });

  it("engangs-tokenet: settes kun ved requested -> notifying, kan aldri byttes eller fjernes, og token-bruk krever en avbrutt rad og er uforanderlig", async () => {
    const row = await rawRow("requested");
    const hash = "d".repeat(64);
    await expectFail(update(row.tenant, row.id, "cancel_token_hash = $3", [hash]), /recovery_token_immutable/, "23514");
    await update(row.tenant, row.id, "state = 'notifying', cancel_token_hash = $3", [hash]);
    await expectFail(update(row.tenant, row.id, "cancel_token_hash = $3", ["e".repeat(64)]), /recovery_token_immutable/, "23514");
    await expectFail(update(row.tenant, row.id, "cancel_token_hash = NULL"), /recovery_token_immutable/, "23514");
    await expectFail(update(row.tenant, row.id, "cancel_token_used_at = now()"), /recovery_same_state_change_invalid|recovery_requests_cancel_used_ck/, "23514");
    await update(row.tenant, row.id, "state = 'cancelled', cancel_token_used_at = now()");
    expect((await rowOf(row.tenant, row.id))["cancel_token_used_at"]).toBeInstanceOf(Date);
    await expectFail(update(row.tenant, row.id, "cancel_token_used_at = NULL"), /recovery_terminal_state_immutable/, "23514");
    // en token-bruk uten hash er et CHECK-brudd
    const bare = await rawRow("requested");
    await expectFail(update(bare.tenant, bare.id, "state = 'cancelled', cancel_token_used_at = now()"), /recovery_requests_cancel_used_ck/, "23514");
  });

  it("nedkjølingen er DATABASENS: notifying -> cooling_off setter slutten til databasens klokke + valgt varighet (en verdi fra appen overstyres), og kan aldri endres senere", async () => {
    const row = await rawRow("notifying");
    await sentNotification(row.tenant, row.id);
    await update(row.tenant, row.id, "state = 'cooling_off', cooling_off_until = now() - interval '5 days'");
    const stored = (await admin.query("SELECT EXTRACT(EPOCH FROM (cooling_off_until - clock_timestamp()))::float8 AS left_s, cooling_off_s FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id])).rows[0];
    expect(Math.abs(stored.left_s - stored.cooling_off_s)).toBeLessThan(10);
    await expectFail(update(row.tenant, row.id, "state = 'awaiting_approval'"), /recovery_cooling_off_not_elapsed/, "23514");
    await expectFail(update(row.tenant, row.id, "cooling_off_until = now() - interval '1 day'"), /recovery_same_state_change_invalid/, "23514");
    await expectFail(update(row.tenant, row.id, "state = 'cancelled', cooling_off_until = now()"), /recovery_cooling_off_immutable/, "23514");
  });

  it("awaiting_approval krever utløpt nedkjøling (>=, databasens klokke): ikke utløpt og manglende sluttid nektes, utløpt går", async () => {
    const early = await rawRow("cooling_off");
    await withTriggerOff("recovery_requests", "recovery_requests_guard", (c) => c.query("UPDATE recovery_requests SET cooling_off_until = clock_timestamp() + interval '2 seconds' WHERE tenant_id = $1 AND recovery_id = $2", [early.tenant, early.id]));
    await expectFail(update(early.tenant, early.id, "state = 'awaiting_approval'"), /recovery_cooling_off_not_elapsed/, "23514");
    const none = await rawRow("cooling_off");
    await withTriggerOff("recovery_requests", "recovery_requests_guard", (c) => c.query("UPDATE recovery_requests SET cooling_off_until = NULL WHERE tenant_id = $1 AND recovery_id = $2", [none.tenant, none.id]));
    await expectFail(update(none.tenant, none.id, "state = 'awaiting_approval'"), /recovery_cooling_off_not_elapsed/, "23514");
    const cooled = await rawRow("cooling_off");
    await update(cooled.tenant, cooled.id, "state = 'awaiting_approval'");
    expect(await stateOf(cooled.tenant, cooled.id)).toBe("awaiting_approval");
  });

  it("varslingen MÅ være levert før nedkjølingen starter: ingen rader, køede eller feilede rader og rader med et annet formål teller ikke; alle sendt går", async () => {
    const none = await rawRow("notifying");
    await expectFail(update(none.tenant, none.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
    const queued = await rawRow("notifying");
    await admin.query("INSERT INTO recovery_notifications (tenant_id, recovery_id, seq, target_role, channel_kind, purpose) VALUES ($1, $2, 1, 'platform', 'telegram', 'requested')", [queued.tenant, queued.id]);
    await expectFail(update(queued.tenant, queued.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
    const failed = await rawRow("notifying");
    await sentNotification(failed.tenant, failed.id, 1);
    await admin.query("INSERT INTO recovery_notifications (tenant_id, recovery_id, seq, target_role, channel_kind, purpose) VALUES ($1, $2, 2, 'subject', 'telegram', 'requested')", [failed.tenant, failed.id]);
    await admin.query("UPDATE recovery_notifications SET state = 'failed', outcome_code = 'transport_unreachable' WHERE tenant_id = $1 AND recovery_id = $2 AND seq = 2", [failed.tenant, failed.id]);
    await expectFail(update(failed.tenant, failed.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
    const otherPurpose = await rawRow("notifying");
    await sentNotification(otherPurpose.tenant, otherPurpose.id, 1, "cancelled");
    await expectFail(update(otherPurpose.tenant, otherPurpose.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
    const ok = await rawRow("notifying");
    await sentNotification(ok.tenant, ok.id, 1);
    await sentNotification(ok.tenant, ok.id, 2, "requested");
    await update(ok.tenant, ok.id, "state = 'cooling_off'");
    expect(await stateOf(ok.tenant, ok.id)).toBe("cooling_off");
    // fiks-runde 1 (A-L7): plattformraden MÅ være levert (en levert eierrad alene er ikke nok)
    const ownerOnly = await rawRow("notifying");
    await sentNotification(ownerOnly.tenant, ownerOnly.id, 1, "requested", "org_owner");
    await expectFail(update(ownerOnly.tenant, ownerOnly.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
    await sentNotification(ownerOnly.tenant, ownerOnly.id, 2, "requested", "platform");
    await update(ownerOnly.tenant, ownerOnly.id, "state = 'cooling_off'");
    expect(await stateOf(ownerOnly.tenant, ownerOnly.id)).toBe("cooling_off");
    // en UAUTENTISERT start krever at subjektets rad (den som bærer kodene) er levert, i tillegg til plattformen
    const unauth = await rawRow("notifying", { via: "unauthenticated_web" });
    await sentNotification(unauth.tenant, unauth.id, 1, "requested", "platform");
    await expectFail(update(unauth.tenant, unauth.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
    await sentNotification(unauth.tenant, unauth.id, 2, "requested", "org_owner");
    await expectFail(update(unauth.tenant, unauth.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
    await sentNotification(unauth.tenant, unauth.id, 3, "requested", "subject");
    await update(unauth.tenant, unauth.id, "state = 'cooling_off'");
    expect(await stateOf(unauth.tenant, unauth.id)).toBe("cooling_off");
    // en vanlig autentisert/operatør-start trenger ikke subjektraden
    const authed = await rawRow("notifying", { via: "authenticated_session" });
    await sentNotification(authed.tenant, authed.id, 1, "requested", "platform");
    await update(authed.tenant, authed.id, "state = 'cooling_off'");
    expect(await stateOf(authed.tenant, authed.id)).toBe("cooling_off");
    // succession: plattformen alene er IKKE nok (en eier må ha fått vite det), men subjektets egen rad er forsøkt-men-ikke-blokkerende og en annen eiers levering eller subjektets egen er nok
    const succession = await rawRow("notifying", { kind: "succession" });
    await sentNotification(succession.tenant, succession.id, 1, "succession_requested");
    await expectFail(update(succession.tenant, succession.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
    await sentNotification(succession.tenant, succession.id, 2, "succession_requested", "org_owner");
    await update(succession.tenant, succession.id, "state = 'cooling_off'");
    expect(await stateOf(succession.tenant, succession.id)).toBe("cooling_off");
    const subjectDelivered = await rawRow("notifying", { kind: "succession" });
    await sentNotification(subjectDelivered.tenant, subjectDelivered.id, 1, "succession_requested");
    await sentNotification(subjectDelivered.tenant, subjectDelivered.id, 2, "succession_requested", "subject");
    await update(subjectDelivered.tenant, subjectDelivered.id, "state = 'cooling_off'");
    expect(await stateOf(subjectDelivered.tenant, subjectDelivered.id)).toBe("cooling_off");
    // et ulevert (feilet) subjektvarsel for en succession blokkerer IKKE (et dødt nummer skal ikke gjøre en nødarv umulig) så lenge en eier-varsling er levert; en feilet ANNEN rad blokkerer
    const deadSubject = await rawRow("notifying", { kind: "succession" });
    await sentNotification(deadSubject.tenant, deadSubject.id, 1, "succession_requested");
    await sentNotification(deadSubject.tenant, deadSubject.id, 2, "succession_requested", "org_owner");
    await admin.query("INSERT INTO recovery_notifications (tenant_id, recovery_id, seq, target_role, channel_kind, purpose) VALUES ($1, $2, 3, 'subject', 'telegram', 'succession_requested')", [deadSubject.tenant, deadSubject.id]);
    await admin.query("UPDATE recovery_notifications SET state = 'failed', outcome_code = 'transport_unreachable' WHERE tenant_id = $1 AND recovery_id = $2 AND seq = 3", [deadSubject.tenant, deadSubject.id]);
    await update(deadSubject.tenant, deadSubject.id, "state = 'cooling_off'");
    expect(await stateOf(deadSubject.tenant, deadSubject.id)).toBe("cooling_off");
    const deadOwner = await rawRow("notifying", { kind: "succession" });
    await sentNotification(deadOwner.tenant, deadOwner.id, 1, "succession_requested");
    await sentNotification(deadOwner.tenant, deadOwner.id, 2, "succession_requested", "subject");
    await admin.query("INSERT INTO recovery_notifications (tenant_id, recovery_id, seq, target_role, channel_kind, purpose) VALUES ($1, $2, 3, 'org_owner', 'telegram', 'succession_requested')", [deadOwner.tenant, deadOwner.id]);
    await admin.query("UPDATE recovery_notifications SET state = 'failed', outcome_code = 'transport_unreachable' WHERE tenant_id = $1 AND recovery_id = $2 AND seq = 3", [deadOwner.tenant, deadOwner.id]);
    await expectFail(update(deadOwner.tenant, deadOwner.id, "state = 'cooling_off'"), /recovery_notifications_not_delivered/, "23514");
  });

  it("approved krever godkjenninger: ingen, et avslag og for få nektes; en operator-godkjenning er nok for en vanlig recovery", async () => {
    const none = await rawRow("awaiting_approval");
    await expectFail(update(none.tenant, none.id, "state = 'approved'"), /recovery_approvals_insufficient/, "23514");
    const denied = await rawRow("awaiting_approval");
    await admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, decision) VALUES ($1, $2, $3, 'org_owner', 'person:p-eier-1', $4, 'deny')", [denied.tenant, denied.id, `apr-${randomUUID()}`, "1".repeat(64)]);
    await expectFail(update(denied.tenant, denied.id, "state = 'approved'"), /recovery_approvals_insufficient/, "23514");
    const mixed = await rawRow("awaiting_approval");
    await admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, decision) VALUES ($1, $2, $3, 'org_owner', 'person:p-eier-1', $4, 'approve')", [mixed.tenant, mixed.id, `apr-${randomUUID()}`, "2".repeat(64)]);
    await admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, decision) VALUES ($1, $2, $3, 'org_owner', 'person:p-eier-2', $4, 'deny')", [mixed.tenant, mixed.id, `apr-${randomUUID()}`, "3".repeat(64)]);
    await expectFail(update(mixed.tenant, mixed.id, "state = 'approved'"), /recovery_approvals_insufficient/, "23514");
    const ok = await rawRow("awaiting_approval");
    await admin.query("INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, decision) VALUES ($1, $2, $3, 'operator', 'system:operator_cli', 'approve')", [ok.tenant, ok.id, `apr-${randomUUID()}`]);
    await update(ok.tenant, ok.id, "state = 'approved'");
    expect(await stateOf(ok.tenant, ok.id)).toBe("approved");
  });

  it("approved for en SUCCESSION: kvorumet er to custodian-godkjenninger (én er ikke nok), en operatør- eller eier-godkjenning teller aldri med, og et avslag stopper; en vanlig recovery trenger kun én", async () => {
    const one = await rawRow("awaiting_approval", { kind: "succession" });
    await rawApproval(one, { kind: "custodian" });
    await expectFail(update(one.tenant, one.id, "state = 'approved'"), /recovery_approvals_insufficient/, "23514");
    // den andre godkjenningen kommer fra en annen godkjennertype: to `approve`, men en succession godtar kun custodians
    for (const other of ["operator", "org_owner"] as const) {
      const mixed = await rawRow("awaiting_approval", { kind: "succession" });
      await rawApproval(mixed, { kind: "custodian" });
      await rawApproval(mixed, { kind: other });
      await expectFail(update(mixed.tenant, mixed.id, "state = 'approved'"), /recovery_approvals_insufficient/, "23514", other);
      expect(await stateOf(mixed.tenant, mixed.id)).toBe("awaiting_approval");
    }
    // to custodians og et avslag: avslaget stopper
    const denied = await rawRow("awaiting_approval", { kind: "succession" });
    await rawApproval(denied, { kind: "custodian" });
    await rawApproval(denied, { kind: "custodian" });
    await rawApproval(denied, { kind: "custodian", decision: "deny" });
    await expectFail(update(denied.tenant, denied.id, "state = 'approved'"), /recovery_approvals_insufficient/, "23514");
    // to custodians: godkjent
    const ok = await rawRow("awaiting_approval", { kind: "succession" });
    await rawApproval(ok, { kind: "custodian" });
    await rawApproval(ok, { kind: "custodian" });
    await update(ok.tenant, ok.id, "state = 'approved'");
    expect(await stateOf(ok.tenant, ok.id)).toBe("approved");
    // en vanlig recovery har ikke succession-reglene: én eier-godkjenning er nok
    const ordinary = await rawRow("awaiting_approval");
    await rawApproval(ordinary, { kind: "org_owner" });
    await update(ordinary.tenant, ordinary.id, "state = 'approved'");
    expect(await stateOf(ordinary.tenant, ordinary.id)).toBe("approved");
  });

  it("completed krever en fullføringshandling og resultatet ok; fullføringsfeltene kan ikke settes før completed; en vanlig recovery kan ikke fullføres som en succession (handling følger kind)", async () => {
    const row = await rawRow("approved");
    await expectFail(update(row.tenant, row.id, "state = 'completed'"), /recovery_completion_incomplete/, "23514");
    await expectFail(update(row.tenant, row.id, "state = 'completed', completion_action = 'issue_enrollment_ticket'"), /recovery_completion_incomplete/, "23514");
    await expectFail(update(row.tenant, row.id, "state = 'completed', completion_action = 'issue_enrollment_ticket', completion_result = 'ticket_failed'"), /recovery_completion_incomplete/, "23514");
    await expectFail(update(row.tenant, row.id, "state = 'completed', completion_action = 'grant_succession_capabilities', completion_result = 'ok'"), /recovery_completion_action_kind_mismatch/, "23514");
    await expectFail(update(row.tenant, row.id, "state = 'cancelled', completion_action = 'reset_passkey'"), /recovery_completion_early/, "23514");
    // fiks-runde 1 (A-L7): handlingen følger kind NØYAKTIG: en tapt enhet fullføres kun med innrullingsbillett, en ny passnøkkel kun med tilbakestilt passnøkkel, kontogjenoppretting kun med begge
    for (const [kind, right] of [["lost_device", "issue_enrollment_ticket"], ["new_passkey", "reset_passkey"], ["account_recovery", "issue_ticket_and_reset_passkey"]] as const) {
      const wrongOnes = (["issue_enrollment_ticket", "reset_passkey", "issue_ticket_and_reset_passkey"] as const).filter((action) => action !== right);
      const candidate = await rawRow("approved", { kind });
      for (const action of wrongOnes) await expectFail(update(candidate.tenant, candidate.id, "state = 'completed', completion_action = $3, completion_result = 'ok'", [action]), /recovery_completion_action_kind_mismatch/, "23514", `${kind} med ${action}`);
      expect(await stateOf(candidate.tenant, candidate.id)).toBe("approved");
      await update(candidate.tenant, candidate.id, "state = 'completed', completion_action = $3, completion_result = 'ok'", [right]);
      expect(await rowOf(candidate.tenant, candidate.id), kind).toMatchObject({ state: "completed", completion_action: right, completion_result: "ok" });
    }
    await update(row.tenant, row.id, "state = 'completed', completion_action = 'issue_enrollment_ticket', completion_result = 'ok'");
    expect(await rowOf(row.tenant, row.id)).toMatchObject({ state: "completed", completion_action: "issue_enrollment_ticket", completion_result: "ok" });
    const succession = await rawRow("approved", { kind: "succession" });
    for (const action of ["issue_enrollment_ticket", "reset_passkey", "issue_ticket_and_reset_passkey"]) {
      await expectFail(update(succession.tenant, succession.id, "state = 'completed', completion_action = $3, completion_result = 'ok'", [action]), /recovery_completion_action_kind_mismatch/, "23514");
    }
    await expectFail(update(succession.tenant, succession.id, "state = 'completed', completion_action = 'grant_succession_capabilities', completion_result = 'ok'"), /recovery_succession_without_capabilities/, "23514");
  });

  it("expired kun når levetiden er nådd på databasens klokke; en utløpt rad kan ikke gå videre", async () => {
    const open = await rawRow("awaiting_approval");
    await expectFail(update(open.tenant, open.id, "state = 'expired'"), /recovery_expiry_not_reached/, "23514");
    const lapsed = await rawRow("awaiting_approval", { lapsed: true });
    await update(lapsed.tenant, lapsed.id, "state = 'expired'");
    expect(await stateOf(lapsed.tenant, lapsed.id)).toBe("expired");
    await expectFail(update(lapsed.tenant, lapsed.id, "state = 'cancelled'"), /recovery_terminal_state_immutable/, "23514");
  });

  it("(fiks-runde 1, A03) utløpet har INGEN slingringsmonn: 60 s FØR levetiden er nådd avvises, 1 s ETTER tillates; for hver åpen tilstand (store marginer kunne ikke felle en vakt som lot en rad utløpe opptil et døgn for tidlig)", async () => {
    for (const state of ["requested", "notifying", "cooling_off", "awaiting_approval", "approved"] as const) {
      const early = await rawRow(state);
      await withTriggerOff("recovery_requests", "recovery_requests_guard", (c) => c.query("UPDATE recovery_requests SET expires_at = clock_timestamp() + interval '60 seconds' WHERE tenant_id = $1 AND recovery_id = $2", [early.tenant, early.id]));
      await expectFail(update(early.tenant, early.id, "state = 'expired'"), /recovery_expiry_not_reached/, "23514", `${state}: 60 s før utløpet`);
      expect(await stateOf(early.tenant, early.id), state).toBe(state);
      const late = await rawRow(state);
      await withTriggerOff("recovery_requests", "recovery_requests_guard", (c) => c.query("UPDATE recovery_requests SET expires_at = clock_timestamp() - interval '1 second' WHERE tenant_id = $1 AND recovery_id = $2", [late.tenant, late.id]));
      await update(late.tenant, late.id, "state = 'expired'");
      expect(await stateOf(late.tenant, late.id), `${state}: 1 s etter utløpet`).toBe("expired");
    }
  });
});

describe("C2: bekreftelsen for en uautentisert start (fiks-runde 1, A-HIGH-1/B-H1): databasen alene stopper forløpet uten kontaktinnehaverens bekreftelse", () => {
  /** En ekte INNSETTING (innsettingsvakten PÅ) av en uautentisert rad; `over` overstyrer kolonner. Frister er JS-tidspunkter (databasen sammenligner mot sin egen `requested_at`). */
  const unauthInsert = (over: Record<string, unknown> = {}): Promise<pg.QueryResult> => {
    const cols: Record<string, unknown> = {
      tenant_id: T_A, recovery_id: newRecoveryId(), person_id: nextPerson(), kind: "lost_device", initiated_via: "unauthenticated_web", cooling_off_s: 3600, correlation: "corr-mc4b-confirm-1",
      expires_at: new Date(Date.now() + 7 * 86_400_000), confirm_deadline: new Date(Date.now() + 86_400_000), ...over
    };
    const keys = Object.keys(cols);
    return admin.query(`INSERT INTO recovery_requests (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => cols[k]));
  };
  /** En ekte uautentisert rad i `notifying` (begge kodene satt av de lovlige kantene), uten å røre vaktene. */
  async function notifyingUnauth(): Promise<{ tenant: string; id: string }> {
    const id = newRecoveryId();
    await unauthInsert({ recovery_id: id });
    await update(T_A, id, "state = 'notifying', cancel_token_hash = $3, confirm_token_hash = $4", ["c".repeat(64), "d".repeat(64)]);
    return { tenant: T_A, id };
  }

  it("CHECK-ene: fristen er påkrevd for en uautentisert rad og KUN for den, høyst 7 døgn og aldri etter levetiden eller før starten; hashen er et SHA-256; kun en uautentisert rad kan ha en kode eller være bekreftet", async () => {
    await unauthInsert();
    await expectFail(unauthInsert({ confirm_deadline: null }), /recovery_requests_confirm_deadline_ck/, "23514", "uautentisert uten frist");
    await expectFail(unauthInsert({ initiated_via: "operator_cli" }), /recovery_requests_confirm_deadline_ck/, "23514", "operatør med frist");
    await expectFail(unauthInsert({ initiated_via: "authenticated_session" }), /recovery_requests_confirm_deadline_ck/, "23514", "autentisert med frist");
    await expectFail(unauthInsert({ expires_at: new Date(Date.now() + 30 * 86_400_000), confirm_deadline: new Date(Date.now() + 8 * 86_400_000) }), /recovery_requests_confirm_deadline_ck/, "23514", "over 7 døgn");
    await expectFail(unauthInsert({ expires_at: new Date(Date.now() + 2 * 86_400_000), confirm_deadline: new Date(Date.now() + 3 * 86_400_000) }), /recovery_requests_confirm_deadline_ck/, "23514", "etter levetiden");
    await expectFail(unauthInsert({ confirm_deadline: new Date(Date.now() - 3_600_000) }), /recovery_requests_confirm_deadline_ck/, "23514", "før starten");
    await unauthInsert({ confirm_deadline: new Date(Date.now() + 7 * 86_400_000 - 60_000), expires_at: new Date(Date.now() + 8 * 86_400_000) });
    // kodens form og hvem som kan ha den (CHECK settes etter BEFORE-vakten: kantene som setter koden er lovlige)
    const rowId = newRecoveryId();
    await unauthInsert({ recovery_id: rowId });
    await expectFail(update(T_A, rowId, "state = 'notifying', cancel_token_hash = $3, confirm_token_hash = $4", ["c".repeat(64), "xyz"]), /recovery_requests_confirm_token_ck/, "23514");
    const operator = await rawRow("requested");
    await expectFail(update(operator.tenant, operator.id, "state = 'notifying', cancel_token_hash = $3, confirm_token_hash = $4", ["c".repeat(64), "d".repeat(64)]), /recovery_requests_confirm_token_ck/, "23514");
    await expectFail(update(operator.tenant, operator.id, "state = 'notifying', cancel_token_hash = $3, contact_confirmed_at = now()", ["c".repeat(64)]), /recovery_confirm_invalid|recovery_requests_confirmed_ck/, "23514");
  });

  it("INNSETTING: en ferdig bekreftet rad eller en ferdig bekreftelseskode avvises (kun `requested` uten bekreftelse), og en kode kan ikke settes uten at raden går requested -> notifying", async () => {
    await expectFail(unauthInsert({ confirm_token_hash: "d".repeat(64) }), /recovery_insert_state_invalid/, "23514");
    await expectFail(unauthInsert({ contact_confirmed_at: new Date() }), /recovery_insert_state_invalid/, "23514");
    const fresh = await rawRow("requested", { via: "unauthenticated_web" });
    await expectFail(update(fresh.tenant, fresh.id, "confirm_token_hash = $3", ["e".repeat(64)]), /recovery_confirm_token_immutable/, "23514");
    const notifying = await notifyingUnauth();
    await expectFail(update(notifying.tenant, notifying.id, "confirm_token_hash = $3", ["e".repeat(64)]), /recovery_confirm_token_immutable/, "23514");
    await expectFail(update(notifying.tenant, notifying.id, "confirm_token_hash = NULL"), /recovery_confirm_token_immutable/, "23514");
    expect((await rowOf(notifying.tenant, notifying.id))["confirm_token_hash"]).toBe("d".repeat(64));
  });

  it("bekreftelsen: settes ÉN gang (databasens klokke, aldri appens), kun for en uautentisert rad med kode, i notifying/cooling_off og FØR fristen; kan aldri endres eller fjernes", async () => {
    const early = await rawRow("requested", { via: "unauthenticated_web", deadline: "future" });
    await expectFail(update(early.tenant, early.id, "contact_confirmed_at = now()"), /recovery_confirm_invalid/, "23514", "requested");
    const row = await notifyingUnauth();
    await update(row.tenant, row.id, "contact_confirmed_at = '2000-01-01T00:00:00Z', last_reason_code = 'contact_confirmed'");
    const stored = (await rowOf(row.tenant, row.id))["contact_confirmed_at"] as Date;
    expect(Date.now() - stored.getTime()).toBeLessThan(60_000);
    await expectFail(update(row.tenant, row.id, "contact_confirmed_at = now()"), /recovery_confirm_invalid/, "23514", "andre gang");
    await expectFail(update(row.tenant, row.id, "contact_confirmed_at = NULL"), /recovery_confirm_invalid/, "23514", "fjerne");
    // også i cooling_off (bekreftelsen kommer typisk etter at varslene er levert)
    const cooling = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "future" });
    await update(cooling.tenant, cooling.id, "contact_confirmed_at = now()");
    expect((await rowOf(cooling.tenant, cooling.id))["contact_confirmed_at"]).toBeInstanceOf(Date);
    // en operatør-/autentisert rad har ingen bekreftelse (vakten, og CHECK som siste skanse)
    for (const via of ["operator_cli", "authenticated_session"] as const) {
      const other = await rawRow("cooling_off", { via });
      await expectFail(update(other.tenant, other.id, "contact_confirmed_at = now()"), /recovery_confirm_invalid/, "23514", via);
    }
    // etter fristen (databasens klokke) kan ingen bekrefte, og i en annen tilstand (awaiting_approval) heller ikke
    const late = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "past" });
    await expectFail(update(late.tenant, late.id, "contact_confirmed_at = now()"), /recovery_confirm_invalid/, "23514", "etter fristen");
    const waiting = await rawRow("awaiting_approval", { via: "unauthenticated_web", deadline: "future", confirmed: true });
    await expectFail(update(waiting.tenant, waiting.id, "contact_confirmed_at = NULL"), /recovery_confirm_invalid/, "23514", "awaiting");
    // fristen selv og koden kan ikke røres (identitet)
    await expectFail(update(cooling.tenant, cooling.id, "confirm_deadline = confirm_deadline + interval '1 hour'"), /recovery_identity_immutable/, "23514");
  });

  it("awaiting_approval krever bekreftelse for en uautentisert start (kontrakten OG databasen); en bekreftet går, og kantene for andre kanaler er uendret", async () => {
    const unconfirmed = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "future" });
    await expectFail(update(unconfirmed.tenant, unconfirmed.id, "state = 'awaiting_approval'"), /recovery_contact_not_confirmed/, "23514");
    expect(await stateOf(unconfirmed.tenant, unconfirmed.id)).toBe("cooling_off");
    // bekreftelsen og kanten i SAMME setning går (det er `confirmWithToken` + tick i to steg, men databasen godtar begge rekkefølger)
    await update(unconfirmed.tenant, unconfirmed.id, "contact_confirmed_at = now()");
    await update(unconfirmed.tenant, unconfirmed.id, "state = 'awaiting_approval'");
    expect(await stateOf(unconfirmed.tenant, unconfirmed.id)).toBe("awaiting_approval");
    const confirmed = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "future", confirmed: true });
    await update(confirmed.tenant, confirmed.id, "state = 'awaiting_approval'");
    expect(await stateOf(confirmed.tenant, confirmed.id)).toBe("awaiting_approval");
    for (const via of ["operator_cli", "authenticated_session"] as const) {
      const other = await rawRow("cooling_off", { via });
      await update(other.tenant, other.id, "state = 'awaiting_approval'");
      expect(await stateOf(other.tenant, other.id), via).toBe("awaiting_approval");
    }
    // nedkjølingen sjekkes FØR bekreftelsen (en ubekreftet rad med utløpt nedkjøling får bekreftelsesfeilen, en uten utløpt nedkjøling nedkjølingsfeilen)
    const hot = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "future", confirmed: true });
    await withTriggerOff("recovery_requests", "recovery_requests_guard", (c) => c.query("UPDATE recovery_requests SET cooling_off_until = clock_timestamp() + interval '1 hour' WHERE tenant_id = $1 AND recovery_id = $2", [hot.tenant, hot.id]));
    await expectFail(update(hot.tenant, hot.id, "state = 'awaiting_approval'"), /recovery_cooling_off_not_elapsed/, "23514");
  });

  it("en UBEKREFTET uautentisert start utløper når bekreftelsesfristen er passert (levetiden er ikke nådd; ingen enhet er rørt); en bekreftet, en med frist igjen og en annen kanal kan ikke det", async () => {
    for (const state of ["notifying", "cooling_off"] as const) {
      const lapsed = await rawRow(state, { via: "unauthenticated_web", deadline: "past" });
      await update(lapsed.tenant, lapsed.id, "state = 'expired', last_reason_code = 'unconfirmed_expired'");
      expect(await rowOf(lapsed.tenant, lapsed.id), state).toMatchObject({ state: "expired", last_reason_code: "unconfirmed_expired" });
    }
    const future = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "future" });
    await expectFail(update(future.tenant, future.id, "state = 'expired'"), /recovery_expiry_not_reached/, "23514", "frist igjen");
    const confirmed = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "past", confirmed: true });
    await expectFail(update(confirmed.tenant, confirmed.id, "state = 'expired'"), /recovery_expiry_not_reached/, "23514", "bekreftet");
    const operator = await rawRow("cooling_off", { via: "operator_cli" });
    await expectFail(update(operator.tenant, operator.id, "state = 'expired'"), /recovery_expiry_not_reached/, "23514", "operatør");
    // bekrefte og utløpe i SAMME setning etter fristen er heller ikke mulig
    const race = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "past" });
    await expectFail(update(race.tenant, race.id, "state = 'expired', contact_confirmed_at = now()"), /recovery_confirm_invalid/, "23514");
  });

  it("årsakskodene for den nye flyten er lukkede: contact_confirmed, superseded_by_authenticated og unconfirmed_expired; en ukjent kode avvises, og steget contact_confirmed er lovlig", async () => {
    const row = await rawRow("cooling_off", { via: "unauthenticated_web", deadline: "future" });
    for (const code of ["contact_confirmed", "superseded_by_authenticated", "unconfirmed_expired"]) await update(row.tenant, row.id, "last_reason_code = $3", [code]);
    await expectFail(update(row.tenant, row.id, "last_reason_code = 'fri_tekst_her'"), /recovery_requests_reason_ck/, "23514");
    await update(row.tenant, row.id, "verification_steps = ARRAY['contact_confirmed']::text[]");
    await expectFail(update(row.tenant, row.id, "verification_steps = ARRAY['contact_confirmed', 'ukjent']::text[]"), /recovery_requests_steps_ck/, "23514");
  });
});

describe("C3: recovery_attempts (teller-lageret for forsøk; fiks-runde 1, A-L6)", () => {
  const attempt = (over: Record<string, unknown> = {}, pool: pg.Pool | pg.PoolClient = admin): Promise<pg.QueryResult> => {
    const cols: Record<string, unknown> = { tenant_id: T_A, attempt_id: `att-${randomUUID()}`, via: "unauthenticated_web", subject_ref: "1".repeat(64), source_ref: "2".repeat(64), outcome: "started", ...over };
    const keys = Object.keys(cols);
    return pool.query(`INSERT INTO recovery_attempts (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => cols[k]));
  };

  it("CHECK-ene: id-mønster, kun de to uautentiserte-/autentisert-kanalene, referansene er HMAC-hex (aldri en rå IP eller person-id), lukket utfallsliste, kjent tenant; tidspunktet har en standard", async () => {
    await attempt();
    await attempt({ via: "authenticated_session", subject_ref: null, source_ref: null, outcome: "already_open" });
    for (const outcome of ["started", "already_open", "rate_limited", "no_contact", "membership_unusable", "signal_failed"]) await attempt({ outcome });
    await expectFail(attempt({ attempt_id: "att-1" }), /recovery_attempts_id_ck/, "23514");
    await expectFail(attempt({ via: "operator_cli" }), /recovery_attempts_via_ck/, "23514", "operatør telles ikke");
    await expectFail(attempt({ via: "succession" }), /recovery_attempts_via_ck/, "23514");
    await expectFail(attempt({ source_ref: "203.0.113.7" }), /recovery_attempts_source_ck/, "23514", "rå IP");
    await expectFail(attempt({ subject_ref: "person-123" }), /recovery_attempts_subject_ck/, "23514", "rå person-id");
    await expectFail(attempt({ source_ref: "A".repeat(64) }), /recovery_attempts_source_ck/, "23514", "store bokstaver");
    await expectFail(attempt({ outcome: "ok" }), /recovery_attempts_outcome_ck/, "23514");
    await expectFail(attempt({ tenant_id: "t-finnes-ikke-mc4b" }), /recovery_attempts_tenant_id_fkey|violates foreign key/, "23503");
    const stored = (await admin.query("SELECT at FROM recovery_attempts WHERE tenant_id = $1 ORDER BY at DESC LIMIT 1", [T_A])).rows[0];
    expect(Date.now() - (stored.at as Date).getTime()).toBeLessThan(60_000);
  });

  it("runtime-rollen (RLS) kan telle og rydde SINE rader, men aldri endre en, tømme tabellen eller telle for en annen tenant; en annen tenant ser ingenting", async () => {
    await attempt();
    await asApp(T_A, async (c) => {
      await attempt({}, c);
      expect((await c.query("SELECT count(*)::int AS n FROM recovery_attempts")).rows[0].n).toBeGreaterThan(0);
      await expectFail(c.query("SAVEPOINT s1").then(() => c.query("UPDATE recovery_attempts SET outcome = 'started'")), /permission denied/, "42501");
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await expectFail(c.query("TRUNCATE recovery_attempts"), /permission denied/, "42501");
    });
    await asApp(T_A, async (c) => {
      const id = `att-${randomUUID()}`;
      await attempt({ attempt_id: id }, c);
      expect((await c.query("DELETE FROM recovery_attempts WHERE attempt_id = $1", [id])).rowCount).toBe(1);
    });
    await expectFail(asApp(T_B, (c) => attempt({ tenant_id: T_A }, c)), /row-level security/, "42501");
    expect(await asApp(T_B, async (c) => (await c.query("SELECT count(*)::int AS n FROM recovery_attempts WHERE tenant_id = $1", [T_A])).rows[0].n)).toBe(0);
  });
});

describe("D: godkjenninger, varsler, kontakter og capabilities", () => {
  /** En kontakt i en gitt tilstand. Et bytte (`pending_change`) avløser en AKTIV kontakt for samme person (databasen krever det) og bruker neste plass (1); den avløste returneres som `predecessor`. */
  const mkContact = async (state: (typeof RECOVERY_CONTACT_STATES)[number]): Promise<{ id: string; person: string; predecessor: string | null }> => {
    const person = nextPerson();
    const id = `rcn-${randomUUID()}`;
    const change = state === "pending_change";
    const predecessor = change ? await mkActiveFor(person) : null;
    await admin.query(
      "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, state, supersedes_contact_id, change_token_hash, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, $5, $6, $7, 'system:test')",
      [T_A, id, person, recoveryContactSecretKey(T_A, person, change ? 1 : 0), change ? "pending_change" : "pending_test", predecessor, change ? "f".repeat(64) : null]
    );
    if (state === "active" || state === "superseded") await admin.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, id]);
    if (state === "superseded") await admin.query("UPDATE recovery_contacts SET state = 'superseded' WHERE tenant_id = $1 AND contact_id = $2", [T_A, id]);
    if (state === "removed") await admin.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2", [T_A, id]);
    return { id, person, predecessor };
  };
  /** En aktiv, testet kontakt (plass 0) for en gitt person. */
  const mkActiveFor = async (person: string): Promise<string> => {
    const id = `rcn-${randomUUID()}`;
    await admin.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, 'system:test')", [T_A, id, person, recoveryContactSecretKey(T_A, person)]);
    await admin.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, id]);
    return id;
  };
  const contactState = async (id: string): Promise<string> => (await admin.query("SELECT state FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [T_A, id])).rows[0].state as string;

  it("godkjenninger: kun mot en recovery i awaiting_approval, aldri fra subjektet selv, kun custodian for succession (og aldri for en vanlig recovery); unik per person og nøkkel; uforanderlig; tidspunktet er databasens", async () => {
    const row = await rawRow("awaiting_approval", { person: "p-mc4b-subj-1" });
    const insert = (over: Record<string, unknown>, target = row): Promise<pg.QueryResult> => {
      const cols: Record<string, unknown> = { tenant_id: target.tenant, recovery_id: target.id, approval_id: `apr-${randomUUID()}`, approver_kind: "org_owner", approver_ref: "person:p-eier-1", approver_key_fingerprint: "4".repeat(64), decision: "approve", ...over };
      const keys = Object.keys(cols);
      return admin.query(`INSERT INTO recovery_approvals (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => cols[k]));
    };
    await expectFail(insert({ approver_ref: "person:p-mc4b-subj-1" }), /recovery_self_approval/, "23514");
    await expectFail(insert({ approver_kind: "custodian" }), /recovery_custodian_only_for_succession/, "23514");
    await expectFail(insert({ approver_kind: "operator", approver_ref: "system:operator_cli", approver_key_fingerprint: null }, await rawRow("requested")), /recovery_approval_state_invalid/, "23514");
    await expectFail(insert({ recovery_id: newRecoveryId() }), /recovery_approval_state_invalid|recovery_approvals_recovery_id_fkey|violates foreign key/);
    // CHECK-ene: operatøren har ingen nøkkel og en eier må ha en; referansen følger mønsteret; avtrykket er hex
    await expectFail(insert({ approver_kind: "operator", approver_ref: "system:operator_cli" }), /recovery_approvals_key_required_ck/, "23514");
    await expectFail(insert({ approver_key_fingerprint: null }), /recovery_approvals_key_required_ck/, "23514");
    await expectFail(insert({ approver_ref: "system:operator_cli" }), /recovery_approvals_operator_ck/, "23514");
    await expectFail(insert({ approver_ref: "person:med mellomrom" }), /recovery_approvals_ref_ck/, "23514");
    await expectFail(insert({ approver_key_fingerprint: "xyz" }), /recovery_approvals_fp_ck/, "23514");
    await expectFail(insert({ decision: "maybe" }), /recovery_approvals_decision_ck/, "23514");
    await expectFail(insert({ approval_id: "apr-ugyldig" }), /recovery_approvals_id_ck/, "23514");
    await expectFail(insert({ evidence_digest: "ikke-hex" }), /recovery_approvals_digest_ck/, "23514");
    await insert({ decided_at: "2000-01-01T00:00:00Z" });
    const stored = (await admin.query("SELECT decided_at FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id])).rows[0];
    expect(Date.now() - (stored.decided_at as Date).getTime()).toBeLessThan(60_000);
    // unik per person og per nøkkel
    await expectFail(insert({ approver_key_fingerprint: "5".repeat(64) }), /recovery_approvals_person_uq/, "23505");
    await expectFail(insert({ approver_ref: "person:p-eier-2" }), /recovery_approvals_key_uq/, "23505");
    // uforanderlig og uten sletting
    await expectFail(admin.query("UPDATE recovery_approvals SET decision = 'deny' WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id]), /recovery_evidence_append_only/, "23514");
    await expectFail(admin.query("DELETE FROM recovery_approvals WHERE tenant_id = $1", [row.tenant]), /recovery_evidence_append_only/, "23514");
    await expectFail(admin.query("TRUNCATE recovery_approvals"), /recovery_evidence_append_only/, "23514");
  });

  it("varsler: kun `queued` ved innsetting (tidspunktet er databasens), kun queued -> sent|failed (aldri tilbake eller sendt -> feilet), uforanderlig identitet, sent_at settes av databasen og CHECK-ene holder", async () => {
    const row = await rawRow("notifying");
    const insert = (over: Record<string, unknown>): Promise<pg.QueryResult> => {
      const cols: Record<string, unknown> = { tenant_id: row.tenant, recovery_id: row.id, seq: 1, target_role: "platform", channel_kind: "telegram", purpose: "requested", ...over };
      const keys = Object.keys(cols);
      return admin.query(`INSERT INTO recovery_notifications (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => cols[k]));
    };
    await expectFail(insert({ state: "sent" }), /recovery_notification_insert_state_invalid|recovery_notifications_sent_ck/, "23514");
    await expectFail(insert({ outcome_code: "transport_unreachable" }), /recovery_notification_insert_state_invalid/, "23514");
    await expectFail(insert({ target_role: "alle" }), /recovery_notifications_role_ck/, "23514");
    await expectFail(insert({ channel_kind: "email" }), /recovery_notifications_kind_ck/, "23514");
    await expectFail(insert({ purpose: "annet" }), /recovery_notifications_purpose_ck/, "23514");
    await expectFail(insert({ contact_ref: "kontakt-1" }), /recovery_notifications_contact_ck/, "23514");
    await expectFail(insert({ seq: 0 }), /recovery_notifications_seq_ck/, "23514");
    await expectFail(insert({ seq: 65 }), /recovery_notifications_seq_ck/, "23514");
    await insert({ queued_at: "2000-01-01T00:00:00Z" });
    const queued = (await admin.query("SELECT queued_at FROM recovery_notifications WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id])).rows[0];
    expect(Date.now() - (queued.queued_at as Date).getTime()).toBeLessThan(60_000);
    await expectFail(insert({}), /recovery_notifications_pkey/, "23505");
    for (const set of ["target_role = 'subject'", "purpose = 'cancelled'", "channel_kind = 'sms'", "seq = 2", "queued_at = now() - interval '1 day'", "contact_ref = 'rcn-00000000-0000-4000-8000-000000000001'"]) {
      await expectFail(admin.query(`UPDATE recovery_notifications SET ${set}, state = 'sent' WHERE tenant_id = $1 AND recovery_id = $2`, [row.tenant, row.id]), /recovery_notification_identity_immutable/, "23514");
    }
    await expectFail(admin.query("UPDATE recovery_notifications SET state = 'queued' WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id]), /recovery_notification_illegal_transition/, "23514");
    await admin.query("UPDATE recovery_notifications SET state = 'sent', sent_at = '2000-01-01T00:00:00Z' WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id]);
    const sent = (await admin.query("SELECT sent_at FROM recovery_notifications WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id])).rows[0];
    expect(Date.now() - (sent.sent_at as Date).getTime()).toBeLessThan(60_000);
    await expectFail(admin.query("UPDATE recovery_notifications SET state = 'failed', outcome_code = 'transport_error' WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id]), /recovery_notification_illegal_transition|recovery_notifications_sent_ck/, "23514");
    await expectFail(admin.query("UPDATE recovery_notifications SET state = 'sent' WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id]), /recovery_notification_illegal_transition/, "23514");
    await expectFail(admin.query("UPDATE recovery_notifications SET outcome_code = 'Stor Bokstav' WHERE tenant_id = $1 AND recovery_id = $2", [row.tenant, row.id]), /recovery_notification_illegal_transition|recovery_notifications_code_ck/, "23514");
  });

  it("kontakter: UTTØMMENDE 5x5 mot `recoveryContactTransition`, bytte-nedkjøling fra databasens klokke, én aktiv og én ventende per person, aktiv krever bekreftet test, uforanderlig peker", async () => {
    let legal = 0;
    for (const from of RECOVERY_CONTACT_STATES) {
      for (const to of RECOVERY_CONTACT_STATES) {
        if (from === to) continue;
        const contact = await mkContact(from);
        if (from === "pending_change" && to === "active") {
          // nedkjølingen er utløpt og varselet til den gamle kontakten er BEVIST (databasens klokke setter beviset): da, og først da, er kanten lovlig
          await withTriggerOff("recovery_contacts", "recovery_contacts_guard", (c) => c.query("UPDATE recovery_contacts SET activate_after = clock_timestamp() - interval '1 minute' WHERE tenant_id = $1 AND contact_id = $2", [T_A, contact.id]));
          await admin.query("UPDATE recovery_contacts SET old_contact_notified_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, contact.id]);
          // (som tick(): den gamle avløses først, ellers står to aktive for samme person og den unike indeksen nekter)
          await admin.query("UPDATE recovery_contacts SET state = 'superseded' WHERE tenant_id = $1 AND contact_id = $2", [T_A, contact.predecessor]);
        }
        const attempt = admin.query(`UPDATE recovery_contacts SET state = $3${to === "active" ? ", test_confirmed_at = COALESCE(test_confirmed_at, now())" : ""} WHERE tenant_id = $1 AND contact_id = $2`, [T_A, contact.id, to]);
        if (recoveryContactTransition(from, to).ok) {
          legal += 1;
          await attempt;
          expect(await contactState(contact.id), `${from} -> ${to}`).toBe(to);
        } else {
          await expectFail(attempt, /recovery_contact_illegal_transition/, "23514");
          expect(await contactState(contact.id), `${from} -> ${to}`).toBe(from);
        }
      }
    }
    expect(legal).toBe(6);

    // en aktiv kontakt MÅ ha en bekreftet test: kantvakten spør ikke etter den for en førstegangs kontakt, så CHECK-en er det siste laget og nekter alene
    const untested = await mkContact("pending_test");
    await expectFail(admin.query("UPDATE recovery_contacts SET state = 'active' WHERE tenant_id = $1 AND contact_id = $2", [T_A, untested.id]), /recovery_contacts_active_tested_ck/, "23514");
    expect(await contactState(untested.id)).toBe("pending_test");

    // bytte: nedkjølingen (24 t) er databasens, og aktivering før den er nådd, uten bekreftet test eller uten BEVIST varsel til den gamle kontakten nektes (fiks-runde 1, A-M2 b)
    const change = await mkContact("pending_change");
    const stored = (await admin.query("SELECT EXTRACT(EPOCH FROM (activate_after - clock_timestamp()))::float8 AS left_s FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id])).rows[0];
    expect(Math.abs(stored.left_s - 86_400)).toBeLessThan(10);
    await expectFail(admin.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]), /recovery_contact_change_not_ready/, "23514");
    await withTriggerOff("recovery_contacts", "recovery_contacts_guard", (c) => c.query("UPDATE recovery_contacts SET activate_after = clock_timestamp() - interval '1 minute' WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]));
    // nedkjølingen er utløpt, men testen er ikke bekreftet: KANTVAKTEN nekter med sin egen kode (ikke først CHECK-en bak den)
    await expectFail(admin.query("UPDATE recovery_contacts SET state = 'active' WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]), /recovery_contact_change_not_ready/, "23514");
    await expectFail(admin.query("UPDATE recovery_contacts SET activate_after = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]), /recovery_contact_identity_immutable/, "23514");
    // testen er bekreftet og nedkjølingen ute, men varselet til den gamle kontakten er IKKE bevist (prosessen døde før levering): nektes
    await admin.query("UPDATE recovery_contacts SET test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]);
    await expectFail(admin.query("UPDATE recovery_contacts SET state = 'active' WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]), /recovery_contact_change_not_ready/, "23514");
    // avbrytskoden kan byttes mens varselet ikke er levert (en sending som feilet leverte aldri den forrige), men aldri fjernes eller byttes til en ugyldig verdi
    await admin.query("UPDATE recovery_contacts SET change_token_hash = $3 WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id, "e".repeat(64)]);
    await expectFail(admin.query("UPDATE recovery_contacts SET change_token_hash = NULL WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]), /recovery_contact_identity_immutable/, "23514");
    // beviset settes av DATABASENS klokke (verdien klienten oppgir er uten betydning), kun én gang, og kan aldri fjernes eller flyttes
    await admin.query("UPDATE recovery_contacts SET old_contact_notified_at = '2000-01-01T00:00:00Z' WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]);
    const notified = (await admin.query("SELECT old_contact_notified_at FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id])).rows[0].old_contact_notified_at as Date;
    expect(Date.now() - notified.getTime()).toBeLessThan(60_000);
    for (const set of ["old_contact_notified_at = now()", "old_contact_notified_at = NULL"]) {
      await expectFail(admin.query(`UPDATE recovery_contacts SET ${set} WHERE tenant_id = $1 AND contact_id = $2`, [T_A, change.id]), /recovery_contact_notified_invalid/, "23514");
    }
    // etter beviset er koden uforanderlig (en kode som allerede er levert kan ikke byttes ut)
    await expectFail(admin.query("UPDATE recovery_contacts SET change_token_hash = $3 WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id, "d".repeat(64)]), /recovery_contact_identity_immutable/, "23514");
    // beviset finnes kun for en rad som avløser en annen, og kun for et ventende bytte (aldri en vanlig førstegangs kontakt eller en aktiv/fjernet rad)
    const first = await mkContact("pending_test");
    await expectFail(admin.query("UPDATE recovery_contacts SET old_contact_notified_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, first.id]), /recovery_contact_notified_invalid/, "23514");
    // alt er klart, men den gamle kontakten står fortsatt aktiv: den unike indeksen nekter to aktive (tick avløser den gamle FØRST)
    await expectFail(admin.query("UPDATE recovery_contacts SET state = 'active' WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]), /recovery_contacts_one_active_idx/, "23505");
    await admin.query("UPDATE recovery_contacts SET state = 'superseded' WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.predecessor]);
    await admin.query("UPDATE recovery_contacts SET state = 'active' WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id]);
    const activatedRow = (await admin.query("SELECT state, activated_at FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [T_A, change.id])).rows[0];
    expect(activatedRow.state).toBe("active");
    expect(Date.now() - (activatedRow.activated_at as Date).getTime()).toBeLessThan(60_000);
    // innsetting: kun pending-tilstander, aldri en bekreftet test, et bevis, en aktivering/fjerning eller en teller som ikke står på null
    const insert = (over: Record<string, unknown>): Promise<pg.QueryResult> => {
      const person = (over["person_id"] as string | undefined) ?? nextPerson();
      const cols: Record<string, unknown> = { tenant_id: T_A, contact_id: `rcn-${randomUUID()}`, person_id: person, channel_kind: "telegram", secret_path: "/recovery/contacts", secret_key: recoveryContactSecretKey(T_A, person), created_by: "system:test", ...over };
      const keys = Object.keys(cols);
      return admin.query(`INSERT INTO recovery_contacts (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => cols[k]));
    };
    await expectFail(insert({ state: "active" }), /recovery_contact_insert_state_invalid|recovery_contacts_active_tested_ck/, "23514");
    await expectFail(insert({ state: "removed" }), /recovery_contact_insert_state_invalid/, "23514");
    for (const over of [
      { test_confirmed_at: new Date().toISOString() }, { activated_at: new Date().toISOString() }, { removed_at: new Date().toISOString() }, { test_bad_codes: 1, test_bad_in_window: 1 }, { test_sends_in_window: 1 },
      { test_bad_window_start: new Date().toISOString() }, { test_send_window_start: new Date().toISOString() }
    ]) {
      await expectFail(insert(over), /recovery_contact_insert_state_invalid/, "23514");
    }
    // et bytte uten en gyldig forgjenger (ingen, en ukjent, en annen persons eller en som aldri var aktiv) avvises; en vanlig kontakt kan ikke bære bytte-feltene
    await expectFail(insert({ state: "pending_change" }), /recovery_contact_supersedes_invalid/, "23514");
    await expectFail(insert({ state: "pending_change", supersedes_contact_id: `rcn-${randomUUID()}`, change_token_hash: "e".repeat(64) }), /recovery_contact_supersedes_invalid/, "23514");
    await expectFail(insert({ state: "pending_change", supersedes_contact_id: first.id, person_id: first.person, secret_key: recoveryContactSecretKey(T_A, first.person, 1), change_token_hash: "e".repeat(64) }), /recovery_contact_supersedes_invalid/, "23514");
    await expectFail(insert({ state: "pending_change", supersedes_contact_id: change.id, change_token_hash: "e".repeat(64) }), /recovery_contact_supersedes_invalid/, "23514");
    await expectFail(insert({ supersedes_contact_id: `rcn-${randomUUID()}`, change_token_hash: "e".repeat(64), activate_after: new Date().toISOString() }), /recovery_contacts_change_ck/, "23514");
    // pekeren er en referanse, aldri en verdi: stien og nøkkelnavnet har faste mønstre; nøkkelnavnet MÅ være avledet av (tenant, person, plass 0 til 9)
    const longPath = Array.from({ length: 9 }, () => "/" + "a".repeat(24)).join("");
    expect(longPath.length).toBeGreaterThan(200);
    for (const over of [
      { secret_path: "relativ/sti" }, { secret_path: "/" + "a".repeat(30) + "b".repeat(30) }, { secret_path: longPath }, { secret_key: "liten" }, { secret_key: "A" }, { secret_key: "K".repeat(18) + "1".repeat(20) }, { secret_key: "CONTACT_KEY" },
      { secret_key: recoveryContactSecretKey(T_A, "p-en-annen-person") }, { secret_key: recoveryContactSecretKey("t-en-annen-tenant", "p-mc4b-subj-1"), person_id: "p-mc4b-subj-1" }, { secret_key: recoveryContactSecretKey(T_A, "p-mc4b-subj-1", RECOVERY_CONTACT_KEY_SLOTS), person_id: "p-mc4b-subj-1" },
      { secret_key: recoveryContactSecretKey(T_A, "p-mc4b-subj-1").toLowerCase(), person_id: "p-mc4b-subj-1" }, { channel_kind: "email" }, { created_by: "fri tekst" }
    ]) {
      await expectFail(insert(over), /recovery_contacts_(path|key|kind|created_by)_ck/, "23514", JSON.stringify(over));
    }
    // én aktiv og én ventende per person
    const active = await mkContact("active");
    const pending = (): Promise<pg.QueryResult> =>
      admin.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, state, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, 'pending_test', 'system:t')", [T_A, `rcn-${randomUUID()}`, active.person, recoveryContactSecretKey(T_A, active.person, 1)]);
    await pending();
    await expectFail(pending(), /recovery_contacts_one_pending_idx/, "23505");
    await expectFail(admin.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND person_id = $2 AND state = 'pending_test'", [T_A, active.person]), /recovery_contacts_one_active_idx/, "23505");
    // uforanderlig peker, eier, opprettelse og aktiverings-/fjerningstidspunkt, og bekreftet test
    for (const set of ["secret_path = '/recovery/andre'", "secret_key = 'ANNEN_NOKKEL'", "channel_kind = 'sms'", "person_id = 'p-annen'", "created_by = 'system:annet'", "contact_id = $3", "created_at = created_at - interval '1 day'", "activated_at = now()", "removed_at = now()", "supersedes_contact_id = 'rcn-00000000-0000-4000-8000-000000000001'"]) {
      await expectFail(admin.query(`UPDATE recovery_contacts SET ${set} WHERE tenant_id = $1 AND contact_id = $2`, [T_A, active.id, ...(set.includes("$3") ? [`rcn-${randomUUID()}`] : [])]), /recovery_contact_identity_immutable/, "23514", set);
    }
    await expectFail(admin.query("UPDATE recovery_contacts SET test_confirmed_at = now() + interval '1 day' WHERE tenant_id = $1 AND contact_id = $2", [T_A, active.id]), /recovery_contact_test_immutable/, "23514");
  });

  it("kontakter, fiks-runde 1 (A-L1, A-L7): en kontakt som var aktiv og er fjernet siste 24 timer kan kun erstattes ved et BYTTE (grensen er 24 timer på databasens klokke), og tidsstemplene følger tilstanden (CHECK, også uten vakten)", async () => {
    const person = nextPerson();
    const active = await mkActiveFor(person);
    const insertFirst = (key = recoveryContactSecretKey(T_A, person, 1)): Promise<pg.QueryResult> =>
      admin.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, 'system:test')", [T_A, `rcn-${randomUUID()}`, person, key]);
    const moveRemoval = (seconds: number): Promise<unknown> =>
      withTriggerOff("recovery_contacts", "recovery_contacts_guard", (c) => c.query("UPDATE recovery_contacts SET removed_at = clock_timestamp() - make_interval(secs => $3::int) WHERE tenant_id = $1 AND contact_id = $2", [T_A, active, seconds]));
    await admin.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2", [T_A, active]);
    expect(Date.now() - ((await admin.query("SELECT removed_at FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [T_A, active])).rows[0].removed_at as Date).getTime()).toBeLessThan(60_000);
    await expectFail(insertFirst(), /recovery_contact_recent_removal/, "23514");
    await moveRemoval(86_400 - 30);
    await expectFail(insertFirst(), /recovery_contact_recent_removal/, "23514", "23 t 59 min 30 s siden");
    await moveRemoval(86_400 + 30);
    await insertFirst();
    // et bytte (ikke en vanlig kontakt) kan avløse en fjernet kontakt uansett alder, så lenge den en gang var aktiv
    const other = nextPerson();
    const wasActive = await mkActiveFor(other);
    await admin.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2", [T_A, wasActive]);
    await admin.query(
      "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, state, supersedes_contact_id, change_token_hash, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, 'pending_change', $5, $6, 'system:test')",
      [T_A, `rcn-${randomUUID()}`, other, recoveryContactSecretKey(T_A, other, 1), wasActive, "9".repeat(64)]
    );
    // tidsstemplene følger tilstanden (vakten AV: CHECK-ene er siste lag): aktiv/avløst har et aktiveringstidspunkt, ventende har ingen, og `removed_at` finnes nøyaktig for en fjernet kontakt
    const fresh = await mkContact("pending_test");
    await withTriggerOff("recovery_contacts", "recovery_contacts_guard", async (c) => {
      await c.query("SAVEPOINT s1");
      await expectFail(c.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, fresh.id]), /recovery_contacts_activated_ck/, "23514");
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await expectFail(c.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2", [T_A, fresh.id]), /recovery_contacts_removed_ck/, "23514");
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await expectFail(c.query("UPDATE recovery_contacts SET removed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, fresh.id]), /recovery_contacts_removed_ck/, "23514");
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await expectFail(c.query("UPDATE recovery_contacts SET activated_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, fresh.id]), /recovery_contacts_activated_ck/, "23514");
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await expectFail(c.query("UPDATE recovery_contacts SET old_contact_notified_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_A, fresh.id]), /recovery_contacts_notified_ck/, "23514");
      await c.query("ROLLBACK TO SAVEPOINT s1");
    });
  });

  it("nøkkelavledningen: databasens `jarvis_recovery_contact_key_ok` og kontraktenes `recoveryContactSecretKey` er IDENTISKE for plass 0 til 9 (også for ikke-ASCII-tegn), og to (tenant, person) deler aldri en nøkkel", async () => {
    const pairs: Array<[string, string]> = [[T_A, "p-mc4b-subj-1"], [T_B, "p-mc4b-subj-1"], [T_A, "p-mc4b-subj-2"], [T_A, "p-æøå-1"], ["t-æ", "p-1"], ["t-æ1", "p-"], ["t-", "æ1-p-"]];
    const seen = new Set<string>();
    for (const [tenant, person] of pairs) {
      for (let slot = 0; slot < RECOVERY_CONTACT_KEY_SLOTS; slot += 1) {
        const key = recoveryContactSecretKey(tenant, person, slot);
        expect(seen.has(key), `${tenant}|${person}|${slot} kolliderer`).toBe(false);
        seen.add(key);
        const ok = (await admin.query("SELECT jarvis_recovery_contact_key_ok($1, $2, $3) AS ok", [tenant, person, key])).rows[0].ok;
        expect(ok, `${tenant}|${person}|${slot}`).toBe(true);
      }
      expect((await admin.query("SELECT jarvis_recovery_contact_key_ok($1, $2, $3) AS ok", [tenant, person, recoveryContactSecretKey(tenant, person, RECOVERY_CONTACT_KEY_SLOTS)])).rows[0].ok).toBe(false);
      expect((await admin.query("SELECT jarvis_recovery_contact_key_ok($1, $2, $3) AS ok", [tenant, person, recoveryContactSecretKey(tenant, person).toLowerCase()])).rows[0].ok).toBe(false);
    }
    expect(seen.size).toBe(pairs.length * RECOVERY_CONTACT_KEY_SLOTS);
    // en nøkkel fra et annet par, og et navn med riktig form men uten avledning, er aldri ok
    expect((await admin.query("SELECT jarvis_recovery_contact_key_ok($1, $2, $3) AS ok", [T_A, "p-mc4b-subj-1", recoveryContactSecretKey(T_B, "p-mc4b-subj-1")])).rows[0].ok).toBe(false);
    expect((await admin.query("SELECT jarvis_recovery_contact_key_ok($1, $2, $3) AS ok", [T_A, "p-mc4b-subj-1", "RECOVERY_CONTACT_0000000000000000"])).rows[0].ok).toBe(false);
    // (fiks-runde 2, B-INFO a) INJEKTIV: en id med skilletegnet (chr(31)) eier ingen nøkkel. Nøkkelen til (tenant, `A`, plass 1) ville ellers også vært «riktig» for personen `A<chr 31>1` på plass 0 (samme hash).
    const us = String.fromCharCode(31);
    const keyOfA1 = recoveryContactSecretKey(T_A, "A", 1);
    expect((await admin.query("SELECT jarvis_recovery_contact_key_ok($1, $2, $3) AS ok", [T_A, "A", keyOfA1])).rows[0].ok).toBe(true);
    expect((await admin.query("SELECT jarvis_recovery_contact_key_ok($1, $2, $3) AS ok", [T_A, `A${us}1`, keyOfA1])).rows[0].ok).toBe(false);
    expect((await admin.query("SELECT jarvis_recovery_contact_key_ok($1, $2, $3) AS ok", [`${T_A}${us}A`, "1", keyOfA1])).rows[0].ok).toBe(false);
    // funksjonen er IMMUTABLE og STRICT (brukes i en CHECK): NULL inn gir NULL ut (en CHECK slipper NULL igjennom, og kolonnene er NOT NULL)
    const meta = (await admin.query("SELECT provolatile, proisstrict FROM pg_proc WHERE proname = 'jarvis_recovery_contact_key_ok'")).rows[0];
    expect(meta).toEqual({ provolatile: "i", proisstrict: true });
  });

  it("succession-oppsettet: en aktivering krever tidspunkt (enabled <=> enabled_at), en custodian har status og tidspunkt i takt, og begge har aktørformat", async () => {
    const t = "t-mc4b-mig-o3";
    await expectFail(admin.query("INSERT INTO succession_tenants (tenant_id, enabled, enabled_by) VALUES ($1, true, 'system:operator_cli')", [t]), /succession_tenants_at_ck/, "23514");
    await expectFail(admin.query("INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ($1, false, now(), 'system:operator_cli')", [t]), /succession_tenants_at_ck/, "23514");
    await expectFail(admin.query("INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ($1, true, now(), 'hvem som helst')", [t]), /succession_tenants_by_ck/, "23514");
    await admin.query("INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ($1, true, now(), 'person:p-eier-1')", [t]);
    await expectFail(admin.query("INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ('t-finnes-ikke', false, NULL, 'system:operator_cli')"), /succession_tenants_tenant_id_fkey|foreign key/, "23503");
    await expectFail(admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, 'p-c-1', 'removed', 'system:operator_cli')", [t]), /succession_custodians_status_ck/, "23514");
    await expectFail(admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, removed_at, added_by) VALUES ($1, 'p-c-1', 'active', now(), 'system:operator_cli')", [t]), /succession_custodians_status_ck/, "23514");
    await expectFail(admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, 'p-c-1', 'inaktiv', 'system:operator_cli')", [t]), /succession_custodians_status_ck/, "23514");
    await expectFail(admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, '', 'active', 'system:operator_cli')", [t]), /succession_custodians_person_ck/, "23514");
    await expectFail(admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, 'p-c-1', 'active', 'fri tekst')", [t]), /succession_custodians_by_ck/, "23514");
    await admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, 'p-c-1', 'active', 'system:operator_cli')", [t]);
    await expectFail(admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, 'p-c-1', 'active', 'system:operator_cli')", [t]), /succession_custodians_pkey/, "23505");
  });
});

describe("E: lock-policyer og prompt-ledger", () => {
  const validPolicy = {
    policy_format: 1,
    tiers: {
      standard: { step_up_max_age_s: null, idle_lock_s: null, max_session_s: null, switch_requires_step_up: false, risk_class_d_denials: null, risk_trust_would_deny: null, risk_new_device_window_s: null, prompt_rate_max: 5, prompt_rate_window_s: 600, prompt_cooldown_s: 900 },
      elevated: { step_up_max_age_s: 600, idle_lock_s: 300, max_session_s: 900, switch_requires_step_up: true, risk_class_d_denials: 3, risk_trust_would_deny: 5, risk_new_device_window_s: 86_400, prompt_rate_max: 5, prompt_rate_window_s: 600, prompt_cooldown_s: 900 },
      high: { step_up_max_age_s: 300, idle_lock_s: 120, max_session_s: 600, switch_requires_step_up: true, risk_class_d_denials: 2, risk_trust_would_deny: 3, risk_new_device_window_s: 86_400, prompt_rate_max: 3, prompt_rate_window_s: 600, prompt_cooldown_s: 1_800 }
    }
  };
  const digest = "9".repeat(64);
  const policy = (tenant: string, over: Record<string, unknown> = {}): Promise<pg.QueryResult> => {
    const cols: Record<string, unknown> = { tenant_id: tenant, version: 1, policy: JSON.stringify(validPolicy), policy_digest: digest, created_by: "person:p-eier-1", reason: "test", supersedes: null, ...over };
    const keys = Object.keys(cols);
    return admin.query(`INSERT INTO org_lock_policies (${keys.join(", ")}) VALUES (${keys.map((k, i) => (k === "policy" ? `$${i + 1}::jsonb` : `$${i + 1}`)).join(", ")})`, keys.map((k) => cols[k]));
  };

  it("lock-policyer: versjonen MÅ være forrige + 1 (hullfri og monoton, per tenant), supersedes følger, rammen kontrolleres, tidspunktet er databasens og raden er uforanderlig", async () => {
    const t = T_B;
    await expectFail(policy(t, { version: 2, supersedes: 1 }), /org_lock_policy_version_not_next/, "23514");
    await expectFail(policy(t, { version: 0 }), /org_lock_policy_version_not_next/, "23514");
    await policy(t, { version: 1, created_at: "2000-01-01T00:00:00Z" });
    expect(Date.now() - ((await admin.query("SELECT created_at FROM org_lock_policies WHERE tenant_id = $1 AND version = 1", [t])).rows[0].created_at as Date).getTime()).toBeLessThan(60_000);
    await expectFail(policy(t, { version: 1 }), /org_lock_policy_version_not_next/, "23514");
    await expectFail(policy(t, { version: 3, supersedes: 2 }), /org_lock_policy_version_not_next/, "23514");
    await expectFail(policy(t, { version: 2, supersedes: null }), /org_lock_policies_supersedes_ck/, "23514");
    await expectFail(policy(t, { version: 2, supersedes: 5 }), /org_lock_policies_supersedes_ck/, "23514");
    await policy(t, { version: 2, supersedes: 1 });
    // en annen tenant har sin egen teller
    await policy(T_A, { version: 1 });
    // rammen: type, format, de tre tierne, størrelse; digest, aktør og begrunnelse
    const variant = (mutate: (p: { policy_format?: number; tiers?: Record<string, unknown> }) => void): string => {
      const copy = JSON.parse(JSON.stringify(validPolicy)) as { policy_format?: number; tiers?: Record<string, unknown> };
      mutate(copy);
      return JSON.stringify(copy);
    };
    for (const [name, over] of [
      ["ikke et objekt", { policy: JSON.stringify([1, 2]) }], ["format 2", { policy: variant((p) => { p.policy_format = 2; }) }], ["uten tiers", { policy: variant((p) => { delete p.tiers; }) }],
      ["uten high", { policy: variant((p) => { delete (p.tiers as Record<string, unknown>)["high"]; }) }], ["uten format", { policy: variant((p) => { delete p.policy_format; }) }],
      ["tier som liste", { policy: variant((p) => { (p.tiers as Record<string, unknown>)["standard"] = []; }) }], ["for stor", { policy: JSON.stringify({ ...validPolicy, pad: "x".repeat(9000) }) }],
      ["digest", { policy_digest: "ikke-hex" }], ["aktør", { created_by: "hvem som helst" }], ["tom begrunnelse", { reason: "" }], ["for lang begrunnelse", { reason: "x".repeat(501) }]
    ] as Array<[string, Record<string, unknown>]>) {
      await expectFail(policy(T_A, { version: 2, supersedes: 1, ...over }), /org_lock_policies_(policy|digest|created_by|reason)_ck/, "23514", name);
    }
    await expectFail(admin.query("UPDATE org_lock_policies SET reason = 'endret' WHERE tenant_id = $1", [t]), /append_only_table/, "23514");
    await expectFail(admin.query("DELETE FROM org_lock_policies WHERE tenant_id = $1", [t]), /append_only_table/, "23514");
    await expectFail(admin.query("TRUNCATE org_lock_policies"), /append_only_table/, "23514");
  });


  it("prompt-ledgeren: lukkede verdier (kind, path), identifikatorer med bindestrek og punktum er lov, parametrene er KUN en hash, issued <=> utløp, tidspunktet er databasens, og raden er uforanderlig", async () => {
    await insertPrompt(promptRow({ at: "2000-01-01T00:00:00Z" }));
    expect(Date.now() - ((await admin.query("SELECT max(at) AS at FROM approval_prompt_events WHERE tenant_id = $1", [T_A])).rows[0].at as Date).getTime()).toBeLessThan(60_000);
    await insertPrompt(promptRow({ kind: "rejected", expires_at: null, reason_code: "rejected_by_human", path: "human", tool_id: "home-assistant", action: "unlock" }));
    for (const kind of ["issued", "approved", "rejected", "expired", "superseded", "rate_limited", "suppressed"]) await insertPrompt(promptRow({ kind, expires_at: kind === "issued" ? "2099-01-01T00:00:00Z" : null }));
    const bad: Array<[string, Record<string, unknown>, RegExp]> = [
      ["kind", { kind: "annet", expires_at: null }, /approval_prompt_events_kind_ck/], ["path", { path: "api" }, /approval_prompt_events_path_ck/], ["issued uten utløp", { expires_at: null }, /approval_prompt_events_expiry_ck/],
      ["utfall med utløp", { kind: "approved" }, /approval_prompt_events_expiry_ck/], ["event-id", { event_id: "ape-1" }, /approval_prompt_events_event_ck/], ["prompt-id", { prompt_id: "prm-1" }, /approval_prompt_events_prompt_ck/],
      ["verktøy med stor bokstav", { tool_id: "Data" }, /approval_prompt_events_tool_ck/], ["verktøy med mellomrom", { tool_id: "data erasure" }, /approval_prompt_events_tool_ck/], ["handling med stor bokstav", { action: "Grant" }, /approval_prompt_events_tool_ck/],
      ["handling med fritekst", { action: "gi tilgang til alt" }, /approval_prompt_events_tool_ck/], ["hash", { parameters_hash: "abc" }, /approval_prompt_events_hash_ck/], ["bekreftelse", { confirmation_id: "conf-1" }, /approval_prompt_events_confirmation_ck/],
      ["årsakskode", { reason_code: "Fritekst her" }, /approval_prompt_events_reason_ck/], ["godkjenner", { approver_person_id: "" }, /approval_prompt_events_persons_ck/], ["forespørrer", { requester_person_id: "x".repeat(257) }, /approval_prompt_events_persons_ck/]
    ];
    for (const [name, over, pattern] of bad) await expectFail(insertPrompt(promptRow(over)), pattern, "23514", name);
    await expectFail(admin.query("UPDATE approval_prompt_events SET reason_code = 'endret' WHERE tenant_id = $1", [T_A]), /append_only_table/, "23514");
    await expectFail(admin.query("DELETE FROM approval_prompt_events WHERE tenant_id = $1", [T_A]), /append_only_table/, "23514");
    await expectFail(admin.query("TRUNCATE approval_prompt_events"), /append_only_table/, "23514");
  });
});

describe("F: runtime-rollen og tenant-isolasjon (RLS)", () => {
  it("runtime-rollen ser kun egen tenant i HVER ny tabell, og kan ikke skrive til en annen tenant (WITH CHECK) eller bruke rettigheter den ikke har", async () => {
    // radene finnes i T_A fra de tidligere testene (admin); T_B ser ingen av dem
    await admin.query("INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ($1, true, now(), 'system:operator_cli') ON CONFLICT DO NOTHING", [T_A]);
    await admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, 'p-c-rls', 'active', 'system:operator_cli') ON CONFLICT DO NOTHING", [T_A]);
    const aRows: Record<string, number> = {};
    for (const table of NEW_TABLES) {
      aRows[table] = (await asApp(T_A, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number));
      const other = await asApp(T_B, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [T_A])).rows[0].n as number);
      expect(other, table).toBe(0);
    }
    for (const table of ["recovery_requests", "recovery_notifications", "recovery_attempts", "recovery_contacts", "succession_tenants", "succession_custodians", "org_lock_policies", "approval_prompt_events"] as const) expect(aRows[table], table).toBeGreaterThan(0);
    // INSERT mot en annen tenant: RLS WITH CHECK
    await expectFail(asApp(T_B, (c) => c.query("INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, $2, 'p-x', 'lost_device', 'operator_cli', 3600, now() + interval '7 days', 'corr-mc4b-rls-1')", [T_A, newRecoveryId()])), /row-level security/, "42501");
    await expectFail(asApp(T_B, (c) => insertPrompt(promptRow({ tenant_id: T_A }), c)), /row-level security/, "42501");
    await expectFail(asApp(T_B, (c) => c.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, 'p-x', 'telegram', '/recovery/contacts', $3, 'system:t')", [T_A, `rcn-${randomUUID()}`, recoveryContactSecretKey(T_A, "p-x")])), /row-level security/, "42501");
    // egen tenant: lov
    await asApp(T_A, async (c) => {
      const id = newRecoveryId();
      await c.query("INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, $2, $3, 'lost_device', 'operator_cli', 3600, now() + interval '7 days', 'corr-mc4b-rls-2')", [T_A, id, nextPerson()]);
      await c.query("UPDATE recovery_requests SET state = 'cancelled' WHERE tenant_id = $1 AND recovery_id = $2", [T_A, id]);
      await insertPrompt(promptRow(), c);
    });
    // rettighetene som ikke er gitt: 42501 (privilegiefeil), ikke en regelfeil
    const denied = [
      "DELETE FROM recovery_requests", "TRUNCATE recovery_requests", "UPDATE recovery_attempts SET outcome = 'started'", "TRUNCATE recovery_attempts", "UPDATE recovery_approvals SET decision = 'deny'", "INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, decision) VALUES ('x', 'x', 'x', 'operator', 'system:operator_cli', 'approve')",
      "INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ('x', true, now(), 'system:x')", "UPDATE succession_custodians SET status = 'removed'", "INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ('x', 'x', 'x', 'audit_read', now())",
      "INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason) VALUES ('x', 1, '{}'::jsonb, 'x', 'x', 'x')", "UPDATE approval_prompt_events SET reason_code = 'x'", "DELETE FROM approval_prompt_events", "DELETE FROM recovery_contacts", "DELETE FROM recovery_notifications"
    ];
    for (const statement of denied) await expectFail(asApp(T_A, (c) => c.query(statement)), /permission denied/, "42501");
  });

  it("runtime-rollen kan gjøre de LOVLIGE kantene i recovery (requested -> cancelled) men databasevakten gjelder den også: en ulovlig kant er nektet", async () => {
    await asApp(T_A, async (c) => {
      const id = newRecoveryId();
      await c.query("INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, $2, $3, 'lost_device', 'operator_cli', 3600, now() + interval '7 days', 'corr-mc4b-rls-3')", [T_A, id, nextPerson()]);
      await expect(c.query("SAVEPOINT s1").then(() => c.query("UPDATE recovery_requests SET state = 'completed', completion_action = 'issue_enrollment_ticket', completion_result = 'ok' WHERE tenant_id = $1 AND recovery_id = $2", [T_A, id]))).rejects.toMatchObject({ code: "23514" });
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await c.query("UPDATE recovery_requests SET state = 'notifying', cancel_token_hash = $3 WHERE tenant_id = $1 AND recovery_id = $2", [T_A, id, "7".repeat(64)]);
      expect((await c.query("SELECT state FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [T_A, id])).rows[0].state).toBe("notifying");
    });
  });
});

