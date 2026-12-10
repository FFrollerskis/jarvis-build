import { copyFile, mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEVICE_TRUST_REASON_CODES, DEVICE_TRUST_REASON_STATE, DEVICE_TRUST_SOURCES, DEVICE_TRUST_SOURCE_REASONS, DEVICE_TRUST_STATES, ENROLLMENT_METHOD_VALUES, OS_FAMILIES, POSTURE_EVIDENCE_KINDS, POSTURE_SOURCES, validatePostureValue,
  isValidPostureKindSource, isValidTrustSourceReason
} from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC4a K2: migrasjon 163 OPPOVER fra skjemaet før 163 (alle migrasjoner < 163) med eksisterende enheter hos FLERE personer i FLERE tenants. Beviser (A) bakfyllen (idempotent, fail-safe, en historikkrad per enhet), (B) skjemaet (kolonner,
 * CHECK-er uttømmende mot kontraktens tabeller, evidenstabellen), (C) databasevakten (lovlige overganger, `revoked` terminal, `revoked` <=> `revoked_at` også for ELDRE kodeveier som setter `revoked_at`, den vaktede tjenestestien), (D) den
 * append-only historikken (også for admin), (E) rettigheter og RLS med to tenants og flere personer, og (F) kildevaktene for migrasjonsfilen (expand-only, låst search_path i HVER funksjonsdefinisjon).
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const MIGRATION_FILE = "163_device_trust.sql";
const T_A = "t-mc4a-a";
const T_B = "t-mc4a-b";
const P1 = "p-mc4a-1";
const P2 = "p-mc4a-2";
const P3 = "p-mc4a-3";
const OWNER_REF = `person:${P1}`;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let applied: string[] = [];
interface Snapshot { device_id: string; kind: string; public_key_pem: string | null; device_kind: string; device_kind_source: string; revoked_at: Date | null; revoked_reason: string | null }
let before: Snapshot[] = [];
let migrationSql = "";

async function withTenant<T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>, role: pg.Pool = app): Promise<T> {
  const client = await role.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
const asApp = <T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => withTenant(tenant, fn, app);
/** Forventer en feil med gitt tekst (rullet tilbake). */
async function expectFail(tenant: string, fn: (c: pg.PoolClient) => Promise<unknown>, pattern: RegExp): Promise<void> {
  let thrown: unknown;
  try { await asApp(tenant, fn); } catch (err) { thrown = err; }
  expect(thrown, `forventet feil ${String(pattern)}`).toBeDefined();
  expect(String((thrown as Error).message)).toMatch(pattern);
}
const authorize = async (c: pg.PoolClient, extra: Record<string, string> = {}): Promise<void> => {
  await c.query("SELECT set_config('jarvis.device_trust_change', 'on', true)");
  for (const [k, v] of Object.entries(extra)) await c.query("SELECT set_config($1, $2, true)", [k, v]);
};
const row = async (id: string): Promise<Record<string, unknown>> => (await admin.query("SELECT * FROM devices WHERE device_id = $1", [id])).rows[0] as Record<string, unknown>;
const events = async (id: string): Promise<Array<Record<string, unknown>>> => (await admin.query("SELECT * FROM device_trust_events WHERE device_id = $1 ORDER BY event_id", [id])).rows;
const audits = async (id: string): Promise<Array<Record<string, unknown>>> => (await admin.query("SELECT * FROM audit_events WHERE device_id = $1 AND type = 'device.trust_changed' ORDER BY audit_id", [id])).rows;

let counter = 0;
/** En frisk enhet (som admin, ELDRE kolonner kun, dvs. akkurat det eldre kode skriver). */
async function newDevice(tenant: string, person: string, extra: { revoked?: boolean; keyed?: boolean; reason?: string } = {}): Promise<string> {
  counter += 1;
  const id = `d-mc4a-new-${counter}`;
  await admin.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, revoked_at, revoked_reason) VALUES ($1, $2, $3, 'web', $4, $5, $6)",
    [id, tenant, person, extra.keyed === false ? null : `pem-${id}`, extra.revoked === true ? new Date() : null, extra.revoked === true ? (extra.reason ?? "test") : null]
  );
  return id;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4a-mig-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  // 1) skjemaet FØR 163 (kopier i en midlertidig katalog; ingenting slettes)
  const earlier = await mkdtemp(join(tmpdir(), "jarvis-mig-before163-"));
  for (const file of (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) < 163)) await copyFile(join(MIGRATIONS, file), join(earlier, file));
  const first = await runMigrations(admin, earlier);
  expect(first.some((f) => f.startsWith("163_"))).toBe(false);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_A}', 'MC4a A', 'person'), ('${T_B}', 'MC4a B', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${P1}', 'En'), ('${P2}', 'To'), ('${P3}', 'Tre');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${P1}', '${T_A}'), ('${P2}', '${T_A}'), ('${P1}', '${T_B}'), ('${P3}', '${T_B}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-mc4a-a', '${T_A}', 'personal'), ('sp-mc4a-b', '${T_B}', 'business');`);
  const dev = (id: string, tenant: string, person: string, label: string, key: string | null, revoked: { at: string; reason: string } | null = null) =>
    admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, revoked_at, revoked_key_fingerprint, revoked_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [id, tenant, person, label, key, revoked?.at ?? null, revoked === null ? null : "fp-" + id, revoked?.reason ?? null]);
  await dev("d-act-1", T_A, P1, "iphone", "pem-act-1");
  await dev("d-act-2", T_A, P2, "web", "pem-act-2");
  await dev("d-keyless", T_A, P1, "service", null);
  await dev("d-rev-key", T_A, P1, "iphone", null, { at: "2026-01-02T03:04:05Z", reason: "tapt" });
  await dev("d-rev-legacy", T_A, P2, "watch", null, { at: "2026-02-03T04:05:06Z", reason: "legacy_null_key" });
  await dev("e-act-1", T_B, P1, "iphone", "pem-e-1");
  await dev("e-act-2", T_B, P3, "web", "pem-e-2");
  await dev("e-rev", T_B, P3, "web", null, { at: "2026-03-04T05:06:07Z", reason: "stjålet" });
  await admin.query("INSERT INTO device_enrollment_tickets (ticket_id, tenant_id, person_id, expires_at) VALUES ('ticket-mc4a', $1, $2, now() + interval '10 minutes')", [T_A, P1]);
  before = (await admin.query("SELECT device_id, kind, public_key_pem, device_kind, device_kind_source, revoked_at, revoked_reason FROM devices ORDER BY device_id")).rows as Snapshot[];
  // 2) oppover: 163 (og senere)
  migrationSql = await readFile(join(MIGRATIONS, MIGRATION_FILE), "utf8").catch(() => "");
  applied = await runMigrations(admin);
  expect(applied.some((f) => f === MIGRATION_FILE), "163_device_trust.sql er anvendt").toBe(true);
  await admin.query("CREATE ROLE jarvis_mc4a_app LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc4a_app");
  app = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc4a_app", password: "pw2" });
  app.on("error", () => undefined);
}, 300_000);

afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);

describe("A: bakfyll (K2): idempotent, fail-safe, en historikkrad per enhet", () => {
  it("alle ikke-tilbakekalte enheter blir trusted/migration/backfill_active; tilbakekalte blir revoked/migration/backfill_revoked med tidspunktet fra revoked_at", async () => {
    for (const id of ["d-act-1", "d-act-2", "d-keyless", "e-act-1", "e-act-2"]) {
      expect(await row(id), id).toMatchObject({ trust_state: "trusted", trust_state_source: "migration", trust_reason_code: "backfill_active", trust_changed_by: null });
    }
    for (const id of ["d-rev-key", "d-rev-legacy", "e-rev"]) {
      const r = await row(id);
      expect(r, id).toMatchObject({ trust_state: "revoked", trust_state_source: "migration", trust_reason_code: "backfill_revoked", trust_changed_by: null });
      expect((r["trust_changed_at"] as Date).getTime(), id).toBe((r["revoked_at"] as Date).getTime());
    }
    expect(((await row("d-rev-key"))["trust_changed_at"] as Date).toISOString()).toBe("2026-01-02T03:04:05.000Z");
  });

  it("ingen eksisterende kolonne er endret (eldre kode ser nøyaktig det samme), og antall rader er uendret", async () => {
    const after = (await admin.query("SELECT device_id, kind, public_key_pem, device_kind, device_kind_source, revoked_at, revoked_reason FROM devices WHERE device_id = ANY($1) ORDER BY device_id", [before.map((b) => b.device_id)])).rows as Snapshot[];
    expect(after).toEqual(before);
    expect(before).toHaveLength(8);
  });

  it("nøyaktig én historikkrad per enhet (fra NULL, kilde migration, aktør system:migration), fordelt på flere personer og tenants", async () => {
    const rows = (await admin.query("SELECT d.device_id, d.person_id, d.tenant_id, e.from_state, e.to_state, e.source, e.reason_code, e.actor_ref, e.correlation, e.tenant_id AS ev_tenant, e.at, d.trust_changed_at FROM devices d JOIN device_trust_events e ON e.device_id = d.device_id AND e.tenant_id = d.tenant_id WHERE d.device_id = ANY($1) ORDER BY d.device_id", [before.map((b) => b.device_id)])).rows;
    expect(rows).toHaveLength(8);
    for (const r of rows) {
      expect(r.from_state, r.device_id).toBeNull();
      expect(r.source, r.device_id).toBe("migration");
      expect(r.actor_ref, r.device_id).toBe("system:migration");
      expect(r.correlation, r.device_id).toBe("migration_163");
      expect(r.ev_tenant, r.device_id).toBe(r.tenant_id);
      expect(r.reason_code, r.device_id).toBe(r.to_state === "revoked" ? "backfill_revoked" : "backfill_active");
      expect((r.at as Date).getTime(), r.device_id).toBe((r.trust_changed_at as Date).getTime());
    }
    expect(rows.filter((r) => r.to_state === "revoked").map((r) => r.device_id).sort()).toEqual(["d-rev-key", "d-rev-legacy", "e-rev"]);
    expect(new Set(rows.map((r) => r.person_id))).toEqual(new Set([P1, P2, P3]));
  });

  it("bakfyllen skriver ingen revisjonsrader (historikken er dagens tilstand, ikke en overgang)", async () => {
    const n = (await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'device.trust_changed' AND device_id = ANY($1)", [before.map((b) => b.device_id)])).rows[0].n as number;
    expect(n).toBe(0);
  });

  it("de to UPDATE-setningene i migrasjonen er idempotente (kjørt på nytt endrer INGENTING: full øyeblikksbilde-likhet, og ingen ny historikk)", async () => {
    const stmts = [...migrationSql.matchAll(/^UPDATE devices SET trust_state[\s\S]*?;$/gm)].map((m) => m[0]);
    expect(stmts, "backfill-UPDATE-ene finnes i filen").toHaveLength(2);
    const snap = async () => (await admin.query("SELECT * FROM devices ORDER BY device_id")).rows;
    const eventCount = async () => (await admin.query("SELECT count(*)::int AS n FROM device_trust_events")).rows[0].n as number;
    const s1 = await snap();
    const e1 = await eventCount();
    for (let i = 0; i < 2; i += 1) for (const sql of stmts) await admin.query(sql);
    expect(await snap()).toEqual(s1);
    expect(await eventCount()).toBe(e1);
  });
});

describe("B: skjema og CHECK-er (K2)", () => {
  it("kolonnene på devices har riktige typer, nullbarhet og standarder", async () => {
    const r = (await admin.query("SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'devices' AND column_name LIKE 'trust_%' ORDER BY column_name")).rows;
    expect(r.map((c) => [c.column_name, c.data_type, c.is_nullable])).toEqual([
      ["trust_changed_at", "timestamp with time zone", "NO"], ["trust_changed_by", "text", "YES"], ["trust_reason_code", "text", "NO"], ["trust_state", "text", "NO"], ["trust_state_source", "text", "NO"]
    ]);
    const defaults = Object.fromEntries(r.map((c) => [c.column_name, c.column_default]));
    expect(defaults["trust_state"]).toMatch(/'trusted'/);
    expect(defaults["trust_state_source"]).toMatch(/'default'/);
    expect(defaults["trust_reason_code"]).toMatch(/'initial_enrollment'/);
    expect(defaults["trust_changed_by"]).toBeNull();
  });

  it("en NY enhet (rå INSERT akkurat som eldre kode) blir trusted/default/initial_enrollment uten historikkrad", async () => {
    const id = await newDevice(T_A, P2);
    expect(await row(id)).toMatchObject({ trust_state: "trusted", trust_state_source: "default", trust_reason_code: "initial_enrollment", trust_changed_by: null });
    expect(await events(id)).toEqual([]);
  });

  it("(tilstand, kilde, årsak): nøyaktig de 16 lovlige tripler godtas av CHECK-en, alle 288 kombinasjoner prøvd (triggere avslått i en rullet tilbake transaksjon)", async () => {
    const valid = new Set(["trusted:default:initial_enrollment", "trusted:migration:backfill_active", "revoked:migration:backfill_revoked", "limited:owner:owner_downgraded", "trusted:owner:owner_restored",
      "limited:posture_policy:app_version_below_minimum", "limited:posture_policy:os_version_below_minimum", "trusted:posture_policy:posture_restored",
      "limited:signal:recovery_started", "limited:signal:login_anomaly", "limited:signal:stepup_anomaly", "limited:signal:org_tamper_suspected",
      "revoked:revocation:key_revoked", "revoked:revocation:legacy_null_key", "revoked:revocation:owner_revoked", "revoked:revocation:revoke_all"]);
    const scratch = await newDevice(T_A, P1);
    const client = await admin.connect();
    let accepted = 0;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      for (const state of DEVICE_TRUST_STATES) for (const source of DEVICE_TRUST_SOURCES) for (const reason of DEVICE_TRUST_REASON_CODES) {
        await client.query("SAVEPOINT s");
        let ok = true;
        try {
          await client.query("UPDATE devices SET trust_state = $2, trust_state_source = $3, trust_reason_code = $4, revoked_at = CASE WHEN $2 = 'revoked' THEN now() ELSE NULL END WHERE device_id = $1", [scratch, state, source, reason]);
        } catch { ok = false; }
        await client.query("ROLLBACK TO SAVEPOINT s");
        const key = `${state}:${source}:${reason}`;
        expect(ok, key).toBe(valid.has(key));
        if (ok) accepted += 1;
      }
      await client.query("ROLLBACK");
    } finally { client.release(); }
    expect(accepted).toBe(16);
    // speilet av kontraktens tabeller (kilde -> årsaker, årsak -> tilstand)
    const fromContract = new Set<string>();
    for (const source of DEVICE_TRUST_SOURCES) for (const reason of DEVICE_TRUST_SOURCE_REASONS[source]) fromContract.add(`${DEVICE_TRUST_REASON_STATE[reason]}:${source}:${reason}`);
    expect(fromContract).toEqual(valid);
    for (const source of DEVICE_TRUST_SOURCES) for (const reason of DEVICE_TRUST_REASON_CODES) expect(isValidTrustSourceReason(source, reason)).toBe(DEVICE_TRUST_SOURCE_REASONS[source].includes(reason));
  });

  it("`revoked` <=> `revoked_at` er en CHECK (ikke bare en trigger): begge retninger avvises selv uten triggere", async () => {
    const scratch = await newDevice(T_A, P1);
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("SAVEPOINT a");
      await expect(client.query("UPDATE devices SET trust_state = 'revoked', trust_state_source = 'revocation', trust_reason_code = 'key_revoked' WHERE device_id = $1", [scratch])).rejects.toThrow(/devices_trust_revoked_sync_ck/);
      await client.query("ROLLBACK TO SAVEPOINT a");
      await client.query("SAVEPOINT b");
      await expect(client.query("UPDATE devices SET revoked_at = now() WHERE device_id = $1", [scratch])).rejects.toThrow(/devices_trust_revoked_sync_ck/);
      await client.query("ROLLBACK TO SAVEPOINT b");
      await client.query("ROLLBACK");
    } finally { client.release(); }
  });

  it("trust_changed_by: kun `person:<id>` eller `system:<kilde>` (ingen fritekst)", async () => {
    const scratch = await newDevice(T_A, P1);
    const ok = ["person:p-1", "person:a.b-c_d:e", `person:${"x".repeat(127)}1`, "system:posture_policy", "system:owner"];
    const bad = ["", "p-1", "person:", "person: p-1", "person:æ", "system:", "system:Owner", "system:a b", "x".repeat(300), `person:${"x".repeat(130)}`, "Person:p-1", "person:p\n1"];
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      for (const [list, expectOk] of [[ok, true], [bad, false]] as const) {
        for (const v of list) {
          await client.query("SAVEPOINT s");
          let accepted = true;
          try { await client.query("UPDATE devices SET trust_changed_by = $2 WHERE device_id = $1", [scratch, v]); } catch { accepted = false; }
          await client.query("ROLLBACK TO SAVEPOINT s");
          expect(accepted, JSON.stringify(v)).toBe(expectOk);
        }
      }
      await client.query("ROLLBACK");
    } finally { client.release(); }
  });

  it("device_posture_evidence: kolonner, primærnøkkel og sammensatt FK med kaskade til devices", async () => {
    const cols = (await admin.query("SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'device_posture_evidence' ORDER BY ordinal_position")).rows;
    expect(cols.map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}`)).toEqual([
      "tenant_id:text:NO", "device_id:text:NO", "evidence_kind:text:NO", "value:text:NO", "source:text:NO", "observed_at:timestamp with time zone:NO", "expires_at:timestamp with time zone:NO"
    ]);
    const pk = (await admin.query("SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.conrelid = 'device_posture_evidence'::regclass AND c.contype = 'p'")).rows[0].def as string;
    expect(pk).toBe("PRIMARY KEY (tenant_id, device_id, evidence_kind, source)");
    const fk = (await admin.query("SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.conrelid = 'device_posture_evidence'::regclass AND c.contype = 'f'")).rows.map((r) => r.def as string);
    expect(fk.some((d) => /FOREIGN KEY \(tenant_id, device_id\) REFERENCES devices\(tenant_id, device_id\) ON DELETE CASCADE/.test(d)), fk.join("|")).toBe(true);
    const id = await newDevice(T_A, P2);
    await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '1.2', 'client_reported', now(), now() + interval '1 day')", [T_A, id]);
    // en enhet i en ANNEN tenant kan aldri få evidens under denne tenanten (komposittnøkkel)
    await expect(admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '1.2', 'client_reported', now(), now() + interval '1 day')", [T_B, id])).rejects.toThrow(/foreign key/);
    // sletter enheten (kun admin kan; ingen historikkrad finnes for en ny enhet), følger evidensen med (kaskade)
    await admin.query("DELETE FROM devices WHERE device_id = $1", [id]);
    expect((await admin.query("SELECT count(*)::int AS n FROM device_posture_evidence WHERE device_id = $1", [id])).rows[0].n).toBe(0);
  });

  it("evidens: verdien valideres PER TYPE i databasen (samme regler som kontrakten), kilde per type, utløp etter observasjon, og unik per (enhet, type, kilde)", async () => {
    const id = await newDevice(T_A, P2);
    const attempt = async (kind: string, value: string, source: string, expires = "now() + interval '1 day'", observed = "now()"): Promise<boolean> => {
      const client = await admin.connect();
      try {
        await client.query("BEGIN");
        await client.query(`INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, $3, $4, $5, ${observed}, ${expires})`, [T_A, id, kind, value, source]);
        return true;
      } catch { return false; } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    };
    const values: Array<[string, string]> = [
      ["app_version", "1"], ["app_version", "17.2.1"], ["app_version", "1.2.3.4"], ["app_version", "1.2.3.4.5"], ["app_version", "v1"], ["app_version", ""], ["app_version", "1234567"], ["app_version", "1.2-beta"], ["app_version", "1..2"], ["app_version", " 1"],
      ["os_version", "ios:17.2"], ["os_version", "macos:14"], ["os_version", "other:1.2.3.4"], ["os_version", "17.2"], ["os_version", "iOS:17"], ["os_version", "plan9:1"], ["os_version", "ios:"], ["os_version", "ios:17.2.1.1.1"],
      ["attestation", "passed"], ["attestation", "failed"], ["attestation", "ok"], ["attestation", "PASSED"],
      ["enrollment_method", "enrollment_ticket"], ["enrollment_method", "trusted_provisioning"], ["enrollment_method", "device_proof"], ["enrollment_method", "legacy_label"], ["enrollment_method", "ticket"],
      ["last_seen", "seen"], ["last_seen", "2026-01-01"], ["last_seen", "Seen"], ["firmware", "1"]
    ];
    for (const kind of [...POSTURE_EVIDENCE_KINDS, "firmware"]) {
      for (const source of [...POSTURE_SOURCES, "unknown"]) {
        for (const [k, v] of values.filter(([vk]) => vk === kind)) {
          const want = validatePostureValue(k, v) && isValidPostureKindSource(k, source);
          expect(await attempt(k, v, source), `${k}=${JSON.stringify(v)} (${source})`).toBe(want);
        }
      }
    }
    for (const os of OS_FAMILIES) expect(await attempt("os_version", `${os}:1`, "client_reported"), os).toBe(true);
    for (const m of ENROLLMENT_METHOD_VALUES) expect(await attempt("enrollment_method", m, "server_observed"), m).toBe(true);
    expect(await attempt("app_version", "1", "client_reported", "now()")).toBe(false); // utløp = observasjon er ugyldig
    expect(await attempt("app_version", "1", "client_reported", "now() - interval '1 second'")).toBe(false);
    expect(await attempt("app_version", "1", "client_reported", "now() + interval '1 microsecond'")).toBe(true);
    // unik: samme (enhet, type, kilde) to ganger avvises; samme type fra en annen kilde er en egen rad
    await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '1', 'client_reported', now(), now() + interval '1 day')", [T_A, id]);
    await expect(admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '2', 'client_reported', now(), now() + interval '1 day')", [T_A, id])).rejects.toThrow(/duplicate key/);
    await admin.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '2', 'server_observed', now(), now() + interval '1 day')", [T_A, id]);
  });
});

describe("C: databasevakten på devices (K2)", () => {
  it("ELDRE kodeveier som kun setter revoked_at (revokeDeviceKeyOn-SQL ordrett) holder tilstandene i takt: trusted/limited -> revoked, source revocation, historikk + revisjon skrevet", async () => {
    for (const startLimited of [false, true]) {
      const id = await newDevice(T_A, P1);
      if (startLimited) await asApp(T_A, async (c) => { await authorize(c, { "jarvis.device_trust_actor": OWNER_REF }); await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = $2 WHERE device_id = $1", [id, OWNER_REF]); });
      // NØYAKTIG SQL-en `DeviceService.revokeDeviceKeyOn` kjører på main (ingen kjennskap til trust_*)
      await asApp(T_A, (c) => c.query("UPDATE devices SET revoked_at = now(), revoked_key_fingerprint = $3, revoked_reason = $4, public_key_pem = NULL WHERE device_id = $1 AND tenant_id = $2", [id, T_A, "fp", "mistet telefonen"]));
      expect(await row(id)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "key_revoked", trust_changed_by: null });
      const ev = await events(id);
      expect(ev.at(-1), `start limited=${startLimited}`).toMatchObject({ from_state: startLimited ? "limited" : "trusted", to_state: "revoked", source: "revocation", reason_code: "key_revoked", actor_ref: "system:revocation", correlation: null });
      expect(ev).toHaveLength(startLimited ? 2 : 1);
      const a = await audits(id);
      expect(a.at(-1)).toMatchObject({ decision: "ALLOW", reason: "key_revoked", tenant_id: T_A, person_id: P1, actor_kind: "system" });
    }
  });

  it("legacy_null_key som revoked_reason gir årsaken legacy_null_key; ellers key_revoked", async () => {
    const id = await newDevice(T_A, P2);
    await asApp(T_A, (c) => c.query("UPDATE devices SET revoked_at = now(), revoked_reason = 'legacy_null_key', public_key_pem = NULL WHERE device_id = $1", [id]));
    expect(await row(id)).toMatchObject({ trust_state: "revoked", trust_reason_code: "legacy_null_key" });
  });

  it("den vaktede tjenestestien kan gi revisjonen en rikere årsak, aktør og korrelasjon (kun via variablene), men aldri en ugyldig årsak", async () => {
    const id = await newDevice(T_A, P1);
    await asApp(T_A, async (c) => {
      await c.query("SELECT set_config('jarvis.device_trust_reason', 'revoke_all', true)");
      await c.query("SELECT set_config('jarvis.device_trust_actor', $1, true)", [OWNER_REF]);
      await c.query("SELECT set_config('jarvis.device_trust_correlation', 'rv_20261203_1', true)");
      await c.query("UPDATE devices SET revoked_at = now(), revoked_reason = 'x', public_key_pem = NULL WHERE device_id = $1", [id]);
    });
    expect(await row(id)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "revoke_all", trust_changed_by: OWNER_REF });
    expect((await events(id)).at(-1)).toMatchObject({ reason_code: "revoke_all", actor_ref: OWNER_REF, correlation: "rv_20261203_1" });
    expect(((await audits(id)).at(-1)?.["payload"]) as Record<string, unknown>).toEqual({ from: "trusted", to: "revoked", source: "revocation", reason_code: "revoke_all", correlation: "rv_20261203_1" });
    // en årsak som hører til en annen tilstand kan ikke smugles inn via variabelen (CHECK-en avviser tripelet)
    const id2 = await newDevice(T_A, P1);
    for (const bad of ["owner_downgraded", "owner_restored", "posture_restored", "backfill_revoked", "bogus", "'; DROP TABLE devices; --"]) {
      await expectFail(T_A, async (c) => {
        await c.query("SELECT set_config('jarvis.device_trust_reason', $1, true)", [bad]);
        await c.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE device_id = $1", [id2]);
      }, /devices_trust_(triple|reason|state|source)|violates check constraint/);
    }
    expect(await row(id2)).toMatchObject({ trust_state: "trusted" });
  });

  it("uten tillatelsesvariabelen avvises HVER endring av tilstand og metadata (også en rå UPDATE som runtime)", async () => {
    const id = await newDevice(T_A, P1);
    for (const sql of [
      "UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = 'person:p' WHERE device_id = $1",
      "UPDATE devices SET trust_state_source = 'signal', trust_reason_code = 'login_anomaly', trust_state = 'limited' WHERE device_id = $1",
      "UPDATE devices SET trust_reason_code = 'backfill_active' WHERE device_id = $1",
      "UPDATE devices SET trust_changed_by = 'person:x' WHERE device_id = $1",
      "UPDATE devices SET trust_changed_at = now() - interval '1 day' WHERE device_id = $1",
      "UPDATE devices SET trust_state_source = 'owner' WHERE device_id = $1"
    ]) await expectFail(T_A, (c) => c.query(sql, [id]), /device_trust_change_not_authorized/);
    expect(await row(id)).toMatchObject({ trust_state: "trusted", trust_state_source: "default" });
    expect(await events(id)).toEqual([]);
  });

  it("med tillatelse: nøyaktig de lovlige KANTENE og kildene går gjennom (trusted<->limited), alt annet avvises; hver endring gir én historikkrad og én revisjon med faste koder", async () => {
    // `err`: den vakten som eier avvisningen (meldingen er kontrakten; en bortfalt vakt ville ellers bare fanges av en CHECK med en annen melding).
    // `start`: årsaken enheten har FØR forsøket når den er `limited` (standard: eier). Fiks-runde 1 (A-M1/A-L2): en posture-gjenoppretting er kun lovlig når den nåværende begrensningen selv skyldes posture; en fornyet begrensning
    // (`limited -> limited`) er lovlig kun for kildene eier og signal.
    type Case = { from: "trusted" | "limited"; to: "trusted" | "limited"; source: string; reason: string; by: string | null; ok: boolean; err?: RegExp; start?: { source: string; reason: string; by: string | null } };
    const POSTURE_APP = { source: "posture_policy", reason: "app_version_below_minimum", by: null } as const;
    const POSTURE_OS = { source: "posture_policy", reason: "os_version_below_minimum", by: null } as const;
    const cases: Case[] = [
      { from: "trusted", to: "limited", source: "owner", reason: "owner_downgraded", by: OWNER_REF, ok: true },
      { from: "trusted", to: "limited", source: "posture_policy", reason: "app_version_below_minimum", by: null, ok: true },
      { from: "trusted", to: "limited", source: "posture_policy", reason: "os_version_below_minimum", by: null, ok: true },
      { from: "trusted", to: "limited", source: "signal", reason: "recovery_started", by: null, ok: true },
      { from: "trusted", to: "limited", source: "signal", reason: "login_anomaly", by: null, ok: true },
      { from: "trusted", to: "limited", source: "signal", reason: "stepup_anomaly", by: null, ok: true },
      { from: "trusted", to: "limited", source: "signal", reason: "org_tamper_suspected", by: null, ok: true },
      { from: "limited", to: "trusted", source: "owner", reason: "owner_restored", by: OWNER_REF, ok: true },
      { from: "limited", to: "trusted", source: "posture_policy", reason: "posture_restored", by: null, ok: true, start: POSTURE_APP },
      { from: "limited", to: "trusted", source: "posture_policy", reason: "posture_restored", by: null, ok: true, start: POSTURE_OS },
      { from: "limited", to: "trusted", source: "posture_policy", reason: "posture_restored", by: null, ok: false, err: /device_trust_posture_cannot_restore/ }, // en EIERbegrensning løftes aldri av posture
      { from: "limited", to: "trusted", source: "posture_policy", reason: "posture_restored", by: null, ok: false, err: /device_trust_posture_cannot_restore/, start: { source: "signal", reason: "login_anomaly", by: null } }, // ... og en signalbegrensning heller ikke
      { from: "limited", to: "limited", source: "signal", reason: "login_anomaly", by: null, ok: true }, // fornyet begrensning (eier -> signal)
      { from: "limited", to: "limited", source: "signal", reason: "org_tamper_suspected", by: null, ok: true, start: POSTURE_APP }, // en signalbegrensning erstatter en posture-begrensning (posture kan da aldri gjenopprette)
      { from: "limited", to: "limited", source: "owner", reason: "owner_downgraded", by: OWNER_REF, ok: true, start: POSTURE_OS },
      { from: "limited", to: "limited", source: "posture_policy", reason: "app_version_below_minimum", by: null, ok: false, err: /device_trust_meta_only_change/ }, // posture kan aldri fornye en begrensning
      { from: "limited", to: "limited", source: "owner", reason: "owner_downgraded", by: null, ok: false, err: /device_trust_owner_requires_actor/, start: POSTURE_APP },
      { from: "limited", to: "limited", source: "revocation", reason: "key_revoked", by: null, ok: false, err: /device_trust_meta_only_change/ },
      { from: "limited", to: "trusted", source: "signal", reason: "login_anomaly", by: null, ok: false, err: /device_trust_signal_cannot_restore/ }, // et signal kan aldri gjenopprette
      { from: "limited", to: "trusted", source: "revocation", reason: "key_revoked", by: null, ok: false, err: /device_trust_source_illegal/ },
      { from: "limited", to: "trusted", source: "default", reason: "initial_enrollment", by: null, ok: false, err: /device_trust_source_illegal/ },
      { from: "limited", to: "trusted", source: "migration", reason: "backfill_active", by: null, ok: false, err: /device_trust_source_illegal/ },
      { from: "trusted", to: "limited", source: "revocation", reason: "key_revoked", by: null, ok: false, err: /device_trust_source_illegal/ },
      { from: "trusted", to: "limited", source: "owner", reason: "owner_downgraded", by: null, ok: false, err: /device_trust_owner_requires_actor/ } // eier-endring uten hvem
    ];
    for (const c of cases) {
      const id = await newDevice(T_A, P2);
      if (c.from === "limited") {
        const start = c.start ?? { source: "owner", reason: "owner_downgraded", by: OWNER_REF };
        await asApp(T_A, async (cl) => { await authorize(cl); await cl.query("UPDATE devices SET trust_state = 'limited', trust_state_source = $2, trust_reason_code = $3, trust_changed_by = $4 WHERE device_id = $1", [id, start.source, start.reason, start.by]); });
      }
      const baseEvents = (await events(id)).length;
      const run = (): Promise<unknown> => asApp(T_A, async (cl) => {
        await authorize(cl, { "jarvis.device_trust_correlation": "case_1" });
        await cl.query("UPDATE devices SET trust_state = $2, trust_state_source = $3, trust_reason_code = $4, trust_changed_by = $5 WHERE device_id = $1", [id, c.to, c.source, c.reason, c.by]);
      });
      const label = `${c.from}->${c.to} ${c.source}/${c.reason}`;
      if (c.ok) {
        await run();
        expect(await row(id), label).toMatchObject({ trust_state: c.to, trust_state_source: c.source, trust_reason_code: c.reason, trust_changed_by: c.by });
        const ev = await events(id);
        expect(ev, label).toHaveLength(baseEvents + 1);
        expect(ev.at(-1), label).toMatchObject({ from_state: c.from, to_state: c.to, source: c.source, reason_code: c.reason, actor_ref: c.by ?? `system:${c.source}`, correlation: "case_1" });
        expect(((await audits(id)).at(-1)?.["payload"]) as Record<string, unknown>, label).toEqual({ from: c.from, to: c.to, source: c.source, reason_code: c.reason, correlation: "case_1" });
      } else {
        await expect(run(), label).rejects.toThrow(c.err);
        expect(await row(id), label).toMatchObject({ trust_state: c.from });
        expect(await events(id), label).toHaveLength(baseEvents);
      }
    }
  });

  it("`revoked` kan aldri nås via den vaktede stien uten å fjerne nøkkelen (revoked_at), og en tilstand til seg selv eller en endring bare av metadata er ingen overgang", async () => {
    const id = await newDevice(T_A, P1);
    // Hver avvisning kommer fra NETTOPP den vakten som eier regelen (meldingen er kontrakten): CHECK-ene er et SEPARAT, senere lag (mutantene M04-M06/M07 viste at en løs regex lot en bortfalt vakt passere bak CHECK-en).
    await expectFail(T_A, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state = 'revoked', trust_state_source = 'owner', trust_reason_code = 'owner_revoked', trust_changed_by = $2 WHERE device_id = $1", [id, OWNER_REF]); }, /device_trust_transition_illegal/);
    await expectFail(T_A, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state = 'trusted', trust_state_source = 'owner', trust_reason_code = 'owner_restored', trust_changed_by = $2 WHERE device_id = $1", [id, OWNER_REF]); }, /device_trust_meta_only_change/);
    await expectFail(T_A, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state_source = 'posture_policy', trust_reason_code = 'posture_restored' WHERE device_id = $1", [id]); }, /device_trust_meta_only_change/);
    expect(await row(id)).toMatchObject({ trust_state: "trusted", trust_state_source: "default" });
  });

  it("`revoked` er TERMINAL: hverken tilstand, metadata eller revoked_at kan flyttes, ikke engang med tillatelse; andre kolonner (som `kind`) kan fortsatt endres som før", async () => {
    const id = await newDevice(T_A, P1);
    await asApp(T_A, (c) => c.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE device_id = $1", [id]));
    for (const sql of [
      "UPDATE devices SET revoked_at = NULL WHERE device_id = $1",
      "UPDATE devices SET trust_state = 'trusted', trust_state_source = 'owner', trust_reason_code = 'owner_restored', trust_changed_by = 'person:p', revoked_at = NULL WHERE device_id = $1",
      "UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = 'person:p' WHERE device_id = $1",
      "UPDATE devices SET trust_reason_code = 'revoke_all' WHERE device_id = $1",
      "UPDATE devices SET revoked_at = now() + interval '1 day' WHERE device_id = $1"
    ]) await expectFail(T_A, async (c) => { await authorize(c); await c.query(sql, [id]); }, /device_trust_revoked_is_terminal/);
    await asApp(T_A, (c) => c.query("UPDATE devices SET kind = 'omdøpt' WHERE device_id = $1", [id]));
    expect(await row(id)).toMatchObject({ trust_state: "revoked", kind: "omdøpt" });
  });

  it("tidspunktet settes av serveren: en oppgitt trust_changed_at ignoreres ved en vaktet endring", async () => {
    const id = await newDevice(T_A, P1);
    const t0 = Date.now();
    await asApp(T_A, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'signal', trust_reason_code = 'login_anomaly', trust_changed_at = '2001-01-01T00:00:00Z' WHERE device_id = $1", [id]); });
    const at = ((await row(id))["trust_changed_at"] as Date).getTime();
    expect(at).toBeGreaterThanOrEqual(t0 - 2000);
    expect(at).toBeLessThanOrEqual(Date.now() + 2000);
    expect(((await events(id)).at(-1)?.["at"] as Date).getFullYear()).toBeGreaterThan(2020);
  });

  it("rå INSERT med revoked_at (slik eldre tester og sikkerhetskopier gjør) blir `revoked` i takt; en inkonsistent tilstand avvises; ON CONFLICT DO UPDATE (registerDeviceOn) rører ingen tillitskolonner", async () => {
    const revoked = await newDevice(T_A, P1, { revoked: true, keyed: false });
    expect(await row(revoked)).toMatchObject({ trust_state: "revoked", trust_state_source: "revocation", trust_reason_code: "key_revoked" });
    const legacy = await newDevice(T_A, P1, { revoked: true, keyed: false, reason: "legacy_null_key" });
    expect(await row(legacy)).toMatchObject({ trust_state: "revoked", trust_reason_code: "legacy_null_key" });
    await expect(admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, trust_state, trust_state_source, trust_reason_code) VALUES ('d-mc4a-bad', $1, $2, 'web', 'revoked', 'revocation', 'key_revoked')", [T_A, P1])).rejects.toThrow(/devices_trust_revoked_sync_ck/);
    // registerDeviceOn-lignende upsert på en eksisterende, aktiv enhet: ingen endring av tillit, ingen historikk
    const live = await newDevice(T_A, P2);
    const e0 = (await events(live)).length;
    await asApp(T_A, (c) => c.query(
      `INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web2', 'pem-new')
       ON CONFLICT (device_id) DO UPDATE SET public_key_pem = EXCLUDED.public_key_pem, kind = EXCLUDED.kind WHERE devices.tenant_id = EXCLUDED.tenant_id AND devices.person_id = EXCLUDED.person_id AND devices.revoked_at IS NULL`, [live, T_A, P2]));
    expect(await row(live)).toMatchObject({ kind: "web2", trust_state: "trusted", trust_state_source: "default" });
    expect(await events(live)).toHaveLength(e0);
  });

  it("flere personer i samme tenant: en endring på ÉN enhet rører aldri en annen persons enhet, og hver historikkrad bærer sin egen tenant", async () => {
    const a = await newDevice(T_A, P1);
    const b = await newDevice(T_A, P2);
    const c2 = await newDevice(T_B, P3);
    await asApp(T_A, async (c) => { await authorize(c, { "jarvis.device_trust_correlation": "iso" }); await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'signal', trust_reason_code = 'recovery_started' WHERE device_id = $1", [a]); });
    expect(await row(a)).toMatchObject({ trust_state: "limited" });
    expect(await row(b)).toMatchObject({ trust_state: "trusted" });
    expect(await row(c2)).toMatchObject({ trust_state: "trusted" });
    expect(await events(b)).toEqual([]);
    expect((await events(a)).at(-1)).toMatchObject({ tenant_id: T_A });
    // en tenant kan aldri endre en annen tenants enhet (RLS): 0 rader, ingen tillitsendring
    await asApp(T_A, async (c) => { await authorize(c); const r = await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = 'person:p' WHERE device_id = $1", [c2]); expect(r.rowCount).toBe(0); });
    expect(await row(c2)).toMatchObject({ trust_state: "trusted" });
  });

  it("S1-vakten (`devices_kind_guard`) og tillitsvakten er uavhengige: en endring av device_kind utløser ikke tillitshistorikk, og omvendt", async () => {
    const id = await newDevice(T_A, P2);
    await asApp(T_A, async (c) => { await c.query("SELECT set_config('jarvis.device_kind_change', 'on', true)"); await c.query("UPDATE devices SET device_kind = 'iphone', device_kind_source = 'enrollment_ticket' WHERE device_id = $1", [id]); });
    expect(await events(id)).toEqual([]);
    expect(await row(id)).toMatchObject({ device_kind: "iphone", trust_state: "trusted" });
    await asApp(T_A, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'signal', trust_reason_code = 'login_anomaly' WHERE device_id = $1", [id]); });
    expect(await row(id)).toMatchObject({ device_kind: "iphone", device_kind_source: "enrollment_ticket", trust_state: "limited" });
    await expectFail(T_A, (c) => c.query("UPDATE devices SET device_kind = 'mac', device_kind_source = 'enrollment_ticket' WHERE device_id = $1", [id]), /device_kind_change_not_authorized/);
  });
});

describe("D: append-only historikk (også for admin) og innsettingsvakten", () => {
  it("UPDATE, DELETE og TRUNCATE avvises for ALLE roller (admin og runtime)", async () => {
    const id = await newDevice(T_A, P1);
    await asApp(T_A, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'signal', trust_reason_code = 'login_anomaly' WHERE device_id = $1", [id]); });
    for (const pool of [admin, app]) {
      const who = pool === admin ? "admin" : "app";
      for (const sql of ["UPDATE device_trust_events SET reason_code = 'x'", "UPDATE device_trust_events SET tenant_id = 'x'", "DELETE FROM device_trust_events", "TRUNCATE device_trust_events"]) {
        let thrown: unknown;
        try {
          if (pool === app) await asApp(T_A, (c) => c.query(sql)); else await pool.query(sql);
        } catch (err) { thrown = err; }
        expect(String((thrown as Error | undefined)?.message), `${who}: ${sql}`).toMatch(/append_only_table|permission denied/);
      }
    }
    // admin rammes av selve triggeren (ikke bare av manglende rettigheter)
    await expect(admin.query("DELETE FROM device_trust_events WHERE device_id = $1", [id])).rejects.toThrow(/append_only_table/);
    await expect(admin.query("TRUNCATE device_trust_events")).rejects.toThrow(/append_only_table/);
  });

  it("runtime kan ikke forfalske historikk: en rad må beskrive enhetens FAKTISKE tilstand og kjede seg på forrige rad (innsettingsvakten); admin-banen (bakfyll, restore) er uberørt", async () => {
    const id = await newDevice(T_A, P1);
    const ins = (to: string, from: string | null, device = id, tenant = T_A): ((c: pg.PoolClient) => Promise<unknown>) => (c) =>
      c.query("INSERT INTO device_trust_events (tenant_id, device_id, from_state, to_state, source, reason_code, actor_ref) VALUES ($1, $2, $3, $4, 'owner', $5, 'person:p')", [tenant, device, from, to, to === "limited" ? "owner_downgraded" : "owner_restored"]);
    // enheten er trusted: en hendelse som sier at den ble limited er løgn
    await expectFail(T_A, ins("limited", "trusted"), /device_trust_event_state_mismatch/);
    // ukjent enhet / enhet i en annen tenant
    await expectFail(T_A, ins("limited", "trusted", "d-finnes-ikke"), /device_trust_event_device_unknown/);
    await expectFail(T_B, ins("limited", "trusted", id, T_B), /device_trust_event_device_unknown/);
    // en annen tenants kontekst kan ikke skrive for denne tenanten (RLS WITH CHECK)
    await expectFail(T_B, ins("limited", "trusted", id, T_A), /row-level security|device_trust_event/);
    // en ekte endring + en etterfølgende, ukjedet hendelse
    await asApp(T_A, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = 'person:p' WHERE device_id = $1", [id]); });
    await expectFail(T_A, ins("limited", "trusted"), /device_trust_event_chain_broken|violates check|device_trust_event_state_mismatch/);
    // admin (superbruker) er unntatt innsettingsvakten (bakfyll/restore): en rad som ikke stemmer med enhetens tilstand kan skrives av admin, aldri av runtime
    const other = await newDevice(T_A, P2);
    await admin.query("INSERT INTO device_trust_events (tenant_id, device_id, from_state, to_state, source, reason_code, actor_ref) VALUES ($1, $2, NULL, 'revoked', 'migration', 'backfill_revoked', 'system:migration')", [T_A, other]);
    expect(await events(other)).toHaveLength(1);
    expect(await row(other)).toMatchObject({ trust_state: "trusted" });
  });

  it("historikk-CHECK-ene: kilde/årsak/tilstand-tripler, lovlige kanter, `from` NULL kun for migrasjonen, aktør- og korrelasjonsformat", async () => {
    const id = await newDevice(T_A, P1);
    const attempt = async (cols: Record<string, string | null>): Promise<boolean> => {
      const base: Record<string, string | null> = { tenant_id: T_A, device_id: id, from_state: "trusted", to_state: "limited", source: "owner", reason_code: "owner_downgraded", actor_ref: "person:p", correlation: null };
      const all = { ...base, ...cols };
      const client = await admin.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        const keys = Object.keys(all);
        await client.query(`INSERT INTO device_trust_events (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => all[k]));
        return true;
      } catch { return false; } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    };
    expect(await attempt({})).toBe(true);
    expect(await attempt({ from_state: "limited", to_state: "trusted", source: "owner", reason_code: "owner_restored" })).toBe(true);
    expect(await attempt({ from_state: "trusted", to_state: "revoked", source: "revocation", reason_code: "revoke_all" })).toBe(true);
    expect(await attempt({ from_state: "limited", to_state: "revoked", source: "revocation", reason_code: "key_revoked" })).toBe(true);
    expect(await attempt({ from_state: null, to_state: "trusted", source: "migration", reason_code: "backfill_active", actor_ref: "system:migration" })).toBe(true);
    expect(await attempt({ from_state: null, to_state: "revoked", source: "migration", reason_code: "backfill_revoked", actor_ref: "system:migration" })).toBe(true);
    // Fiks-runde 1 (A-M1): en fornyet begrensning (`limited>limited`) er lovlig kun for kildene eier og signal
    expect(await attempt({ from_state: "limited", to_state: "limited", source: "owner", reason_code: "owner_downgraded" })).toBe(true);
    expect(await attempt({ from_state: "limited", to_state: "limited", source: "signal", reason_code: "org_tamper_suspected", actor_ref: "system:signal" })).toBe(true);
    for (const bad of [
      { from_state: "revoked", to_state: "trusted", source: "owner", reason_code: "owner_restored" }, { from_state: "trusted", to_state: "trusted", source: "owner", reason_code: "owner_restored" },
      { from_state: "limited", to_state: "limited", source: "posture_policy", reason_code: "app_version_below_minimum", actor_ref: "system:posture_policy" },
      { from_state: "limited", to_state: "limited", source: "migration", reason_code: "backfill_active", actor_ref: "system:migration" },
      { from_state: "revoked", to_state: "revoked", source: "revocation", reason_code: "revoke_all", actor_ref: "system:revocation" }, { from_state: "trusted", to_state: "trusted", source: "signal", reason_code: "login_anomaly", actor_ref: "system:signal" },
      { from_state: null, to_state: "limited", source: "owner", reason_code: "owner_downgraded" },
      { from_state: "trusted", to_state: "limited", source: "migration", reason_code: "backfill_active" }, { source: "bogus" }, { reason_code: "bogus" }, { to_state: "bogus" }, { from_state: "bogus" },
      { source: "signal", reason_code: "owner_downgraded" }, { to_state: "revoked", source: "owner", reason_code: "owner_downgraded" },
      { actor_ref: "" }, { actor_ref: "p-1" }, { actor_ref: "person:" }, { actor_ref: "system:Owner" }, { actor_ref: null }, { source: "owner", actor_ref: "system:owner" },
      { correlation: "a b" }, { correlation: "x".repeat(65) }, { correlation: "" }, { tenant_id: null }, { device_id: null }
    ]) expect(await attempt(bad), JSON.stringify(bad)).toBe(false);
    expect(await attempt({ correlation: "ok_1.2:3-4" })).toBe(true);
  });
});

describe("E: rettigheter og RLS (to tenants, flere personer)", () => {
  it("runtime-rollen har akkurat det den trenger: events SELECT+INSERT; evidens SELECT+INSERT og UPDATE kun av value/observed_at/expires_at; ingen TRUNCATE/REFERENCES/TRIGGER/DELETE", async () => {
    const privs = async (table: string): Promise<string[]> => (await admin.query("SELECT privilege_type FROM information_schema.table_privileges WHERE grantee = 'jarvis_app' AND table_name = $1 ORDER BY 1", [table])).rows.map((r) => r.privilege_type as string);
    expect(await privs("device_trust_events")).toEqual(["INSERT", "SELECT"]);
    expect(await privs("device_posture_evidence")).toEqual(["INSERT", "SELECT"]);
    const colUpdate = async (col: string): Promise<boolean> => (await admin.query("SELECT has_column_privilege('jarvis_app', 'device_posture_evidence', $1, 'UPDATE') AS ok", [col])).rows[0].ok as boolean;
    for (const col of ["value", "observed_at", "expires_at"]) expect(await colUpdate(col), col).toBe(true);
    for (const col of ["tenant_id", "device_id", "evidence_kind", "source"]) expect(await colUpdate(col), col).toBe(false);
    // devices: ingen NY rettighet (tabell-UPDATE finnes fra 005, uendret) og ingen rettighet til de to nye tabellene for PUBLIC
    for (const table of ["device_trust_events", "device_posture_evidence"]) expect((await admin.query("SELECT count(*)::int AS n FROM information_schema.table_privileges WHERE grantee = 'PUBLIC' AND table_name = $1", [table])).rows[0].n).toBe(0);
  });

  it("RLS er FORCE med tenant-policy (USING og WITH CHECK) på begge tabeller", async () => {
    for (const table of ["device_trust_events", "device_posture_evidence"]) {
      const c = (await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass", [table])).rows[0];
      expect(c, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const p = (await admin.query("SELECT cmd, qual, with_check, roles::text AS roles FROM pg_policies WHERE tablename = $1", [table])).rows;
      expect(p, table).toHaveLength(1);
      expect(p[0].qual, table).toMatch(/tenant_id = current_setting\('jarvis\.tenant_id'/);
      expect(p[0].with_check, table).toMatch(/tenant_id = current_setting\('jarvis\.tenant_id'/);
    }
  });

  it("tenant-isolasjon i begge retninger med flere personer: en tenant ser og skriver kun sine egne rader; uten kontekst ser den ingenting", async () => {
    const da = await newDevice(T_A, P1);
    const db = await newDevice(T_B, P3);
    await asApp(T_A, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'signal', trust_reason_code = 'login_anomaly' WHERE device_id = $1", [da]); });
    await asApp(T_B, async (c) => { await authorize(c); await c.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'signal', trust_reason_code = 'login_anomaly' WHERE device_id = $1", [db]); });
    await asApp(T_A, async (c) => {
      await c.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '3', 'client_reported', now(), now() + interval '1 day')", [T_A, da]);
      const seen = (await c.query("SELECT DISTINCT tenant_id FROM device_trust_events")).rows.map((r) => r.tenant_id);
      expect(seen).toEqual([T_A]);
      expect((await c.query("SELECT count(*)::int AS n FROM device_posture_evidence WHERE device_id = $1", [db])).rows[0].n).toBe(0);
    });
    await asApp(T_B, async (c) => {
      expect((await c.query("SELECT DISTINCT tenant_id FROM device_trust_events")).rows.map((r) => r.tenant_id)).toEqual([T_B]);
      expect((await c.query("SELECT count(*)::int AS n FROM device_posture_evidence WHERE device_id = $1", [da])).rows[0].n).toBe(0);
    });
    await expectFail(T_B, (c) => c.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'app_version', '3', 'client_reported', now(), now() + interval '1 day')", [T_A, da]), /row-level security/);
    const client = await app.connect();
    try {
      expect((await client.query("SELECT count(*)::int AS n FROM device_trust_events")).rows[0].n).toBe(0);
      expect((await client.query("SELECT count(*)::int AS n FROM device_posture_evidence")).rows[0].n).toBe(0);
    } finally { client.release(); }
  });

  it("evidens kan oppdateres i verdi/tidspunkter av runtime, men aldri flyttes til en annen tenant, enhet, type eller kilde", async () => {
    const id = await newDevice(T_A, P2);
    await asApp(T_A, (c) => c.query("INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at) VALUES ($1, $2, 'os_version', 'ios:17', 'client_reported', now(), now() + interval '1 day')", [T_A, id]));
    await asApp(T_A, (c) => c.query("UPDATE device_posture_evidence SET value = 'ios:18', observed_at = now(), expires_at = now() + interval '2 days' WHERE device_id = $1", [id]));
    for (const col of ["tenant_id = 'x'", "device_id = 'x'", "evidence_kind = 'app_version'", "source = 'attested'"]) {
      await expectFail(T_A, (c) => c.query(`UPDATE device_posture_evidence SET ${col} WHERE device_id = $1`, [id]), /permission denied/);
    }
    await expectFail(T_A, (c) => c.query("DELETE FROM device_posture_evidence WHERE device_id = $1", [id]), /permission denied/);
  });
});

describe("F: kildevakter for migrasjonsfilen (expand-only, låst search_path, WIN1252)", () => {
  const code = (): string => migrationSql.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");

  it("filen finnes, er ASCII/WIN1252-trygg og har ingen destruktive setninger (DROP, RENAME, TRUNCATE, DELETE, SECURITY DEFINER, ALTER ... TYPE)", () => {
    expect(migrationSql.length).toBeGreaterThan(2000);
    expect([...migrationSql].filter((ch) => (ch.codePointAt(0) ?? 0) > 0xff), "tegn utenfor Latin-1").toEqual([]);
    for (const forbidden of [/\bDROP\s+(TABLE|COLUMN|CONSTRAINT|TRIGGER|FUNCTION|INDEX|POLICY)\b/i, /\bRENAME\b/i, /\bTRUNCATE\b(?!\s+ON)/i, /\bDELETE\s+FROM\b/i, /\bSECURITY\s+DEFINER\b/i, /\bALTER\s+COLUMN\b/i, /\bDISABLE\s+(ROW\s+LEVEL|TRIGGER)\b/i, /\bNO\s+FORCE\b/i]) {
      expect(code(), String(forbidden)).not.toMatch(forbidden);
    }
  });

  it("HVER `CREATE FUNCTION` bærer `SET search_path = pg_catalog, public, pg_temp` i SIN EGEN definisjon (WP-SHADOW1): antall funksjoner = antall låser, og katalogen sier det samme", async () => {
    const creates = [...code().matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-z_0-9]+)\s*\(([\s\S]*?)\$\$/gi)];
    expect(creates.length).toBeGreaterThanOrEqual(4);
    for (const m of creates) expect(m[0], m[1]).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/);
    const names = creates.map((m) => m[1] as string);
    const cat = (await admin.query("SELECT proname, proconfig, prosecdef FROM pg_proc WHERE proname = ANY($1) AND pronamespace = 'public'::regnamespace", [names])).rows;
    expect(cat.map((r) => r.proname).sort()).toEqual([...names].sort());
    for (const r of cat) {
      expect(r.proconfig, r.proname).toContain("search_path=pg_catalog, public, pg_temp");
      expect(r.prosecdef, r.proname).toBe(false);
    }
  });

  it("begge nye tabeller er annotert ORG_OWNED (MC8a), og filen har ingen annen CREATE TABLE", () => {
    expect([...code().matchAll(/^CREATE TABLE ([a-z_]+)/gm)].map((m) => m[1]).sort()).toEqual(["device_posture_evidence", "device_trust_events"]);
    expect(migrationSql).toMatch(/^-- jarvis-class: device_posture_evidence ORG_OWNED$/m);
    expect(migrationSql).toMatch(/^-- jarvis-class: device_trust_events ORG_OWNED$/m);
  });

  it("migrasjonen er den ENE filen som skaper pakkens egne objekter: nøyaktig én anvendt `163_`-fil (= MIGRATION_FILE), og ingen annen migrasjon oppretter pakkens tabeller, indeks, triggere eller funksjoner (andre pakkers migrasjoner i nummerområdet, som 164, er ikke et løfte denne testen gir)", async () => {
    // Flettekollisjon funnet etter MC13a (164 er en annen pakkes): testen sier ikke lenger noe om HVILKE andre filer som finnes i 160-189, kun at 163 er én og pakkens og at ingen annen fil skaper pakkens objekter.
    expect(applied.filter((f) => /^163_/.test(f))).toEqual([MIGRATION_FILE]);
    const own = [...code().matchAll(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|TRIGGER|FUNCTION)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_0-9]+)/gim)].map((m) => ({ kind: (m[1] as string).toUpperCase(), name: m[2] as string }));
    // 163 er frosset (sjekksum): to tabeller, én indeks, seks triggere og fem funksjoner; en parser som finner færre ville svekket vakten stille
    expect(own.filter((o) => o.kind === "TABLE").map((o) => o.name).sort()).toEqual(["device_posture_evidence", "device_trust_events"]);
    expect(own.filter((o) => o.kind === "INDEX")).toHaveLength(1);
    expect(own.filter((o) => o.kind === "TRIGGER")).toHaveLength(6);
    expect(own.filter((o) => o.kind === "FUNCTION")).toHaveLength(5);
    const others = (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_.*\.sql$/.test(f) && f !== MIGRATION_FILE);
    expect(others.length, "flere migrasjoner enn 163 finnes").toBeGreaterThan(100);
    for (const file of others) {
      const sql = (await readFile(join(MIGRATIONS, file), "utf8")).split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
      for (const o of own) {
        const creates = new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:UNIQUE\\s+)?${o.kind}\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:public\\.)?${o.name}\\b`, "i");
        expect(sql, `${file} oppretter ${o.kind} ${o.name}, som 163 eier`).not.toMatch(creates);
      }
    }
  });

  it("alle triggere på devices og historikken finnes med forventede navn og er INVOKER", async () => {
    const t = (await admin.query("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('devices'::regclass, 'device_trust_events'::regclass) ORDER BY tgname")).rows.map((r) => r.tgname);
    expect(t).toEqual(expect.arrayContaining(["devices_kind_guard", "devices_trust_event_writer", "devices_trust_guard", "devices_trust_insert_guard", "device_trust_events_append_only", "device_trust_events_insert_guard", "device_trust_events_no_truncate"]));
  });
});
