import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SecretRefRegistry, withTenantTransaction } from "@jarvis/core";
import { BackupService } from "@jarvis/watchdog";
import { runbookSql } from "../../core/test/support/wpmc5b-runbook-sql.ts";
import { startMc3Db, type Mc3Db } from "../../core/test/support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b fiksrunde 2 (N-L3): de fire no-mutate-triggerne i migrasjon 174 er `ENABLE ALWAYS` (`tgenabled = 'A'`), men det taper seg stille ved en vanlig DATA-ONLY restore. Her er det bevist, med runbookens egne SQL-blokker kjort ordrett:
 *  1. Tier-1-sikkerhetskopien (`BackupService.backup`/`restore`: INSERT under `SET LOCAL session_replication_role = replica`) gir rader som er like rad for rad, `tgenabled` forblir `A`, og vaktene virker etterpa (ogsa under `replica`).
 *  2. En restore med `pg_dump --data-only --disable-triggers` skriver `ALTER TABLE ... DISABLE TRIGGER ALL` for dataene og `ENABLE TRIGGER ALL` etter: ALLE triggere blir `O` (de fire er ikke lenger ALWAYS: `DELETE FROM secret_ref_events` under `replica` godtas).
 *     Setningene er emulert uten verktoy (alltid), og med det ekte `pg_dump`/`psql` nar de finnes pa maskinen.
 *  3. Kontrollspørringen og `ENABLE ALWAYS`-blokken i runbooken (§2) finner de fire og gjenoppretter `A`.
 * Rod-forst: runbooken hadde verken forbeholdet, kontrollspørringen eller blokken (4f85b620). Alle id-er er sammensatt; ingen verdier som ligner hemmeligheter.
 */
const A = "t-fix2-bk-a";
const B = "t-fix2-bk-b";
const ACTOR = "person:owner1";
const NOW = new Date("2026-12-10T12:00:00Z");
const FOUR = ["secret_ref_events_append_only", "secret_ref_events_no_truncate", "secret_refs_no_delete", "secret_refs_no_truncate"];
const CHECK = runbookSql("kontroll-tgenabled");
const ENABLE_ALWAYS = runbookSql("enable-always");
const HAS_PG_TOOLS = ["pg_dump", "psql"].every((tool) => spawnSync(tool, ["--version"]).status === 0);

let src: Mc3Db;
let dst: Mc3Db;
let n = 0;
const reg = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  n += 1;
  const tenant = (over["tenant_id"] as string | undefined) ?? A;
  return {
    tenant_id: tenant, environment: "prod", purpose: "payments", connector_id: null, credential_ref: null, vault_locator: `orgs/${tenant}/prod/bk${n}`, risk_class: "C", rotation_max_age_days: null,
    allowed_job_classes: ["interactive", "background_job"], last_rotated_at: "2026-12-01T00:00:00Z", ...over
  };
};

const triggerStates = async (db: Mc3Db): Promise<Record<string, string>> =>
  Object.fromEntries(((await db.admin.query(CHECK)).rows as Array<{ tgname: string; tgenabled: string }>).map((r) => [r.tgname, r.tgenabled]));
const ALL_ORIGIN = { secret_ref_events_append_only: "O", secret_ref_events_insert_guard: "O", secret_ref_events_no_truncate: "O", secret_refs_insert_guard: "O", secret_refs_no_delete: "O", secret_refs_no_truncate: "O", secret_refs_requires_event_trg: "O", secret_refs_update_guard: "O" };
const EXPECTED = { ...ALL_ORIGIN, ...Object.fromEntries(FOUR.map((name) => [name, "A"])) };

/** SQLSTATE (eller ACCEPT) for en setning, valgfritt under `replica`-rollen; alltid rullet tilbake sa tilstanden er uendret. */
async function outcome(db: Mc3Db, sql: string, replica: boolean): Promise<string> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    if (replica) await client.query("SET LOCAL session_replication_role = replica");
    await client.query(sql);
    return "ACCEPT";
  } catch (err) {
    return (err as { code?: string }).code ?? "ERROR";
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
const GUARDS: Array<[string, string]> = [["UPDATE secret_ref_events", "UPDATE secret_ref_events SET reason_code = 'leak'"], ["DELETE secret_ref_events", "DELETE FROM secret_ref_events"], ["TRUNCATE secret_ref_events", "TRUNCATE secret_ref_events"], ["DELETE secret_refs", "DELETE FROM secret_refs"]];
const guardOutcomes = async (db: Mc3Db, replica: boolean): Promise<Record<string, string>> => Object.fromEntries(await Promise.all(GUARDS.map(async ([name, sql]) => [name, await outcome(db, sql, replica)] as const)));
const REJECTED = { "UPDATE secret_ref_events": "23514", "DELETE secret_ref_events": "23514", "TRUNCATE secret_ref_events": "23514", "DELETE secret_refs": "23514" };

const SQL_REFS = `SELECT secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, status, allowed_job_classes, created_by,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') AS c, to_char(last_rotated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') AS r, to_char(last_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') AS u,
  to_char(status_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') AS s FROM secret_refs ORDER BY secret_ref_id`;
const SQL_EVENTS = `SELECT event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor, correlation, txid::text AS tx, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') AS o
  FROM secret_ref_events ORDER BY event_id`;
const dump = async (db: Mc3Db, sql: string): Promise<string> => JSON.stringify((await db.admin.query(sql)).rows);

beforeAll(async () => {
  [src, dst] = await Promise.all([startMc3Db("mc5b-fix2-bk-src"), startMc3Db("mc5b-fix2-bk-dst")]);
  await src.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business'), ($2, 'B', 'business')", [A, B]);
  const registry = new SecretRefRegistry(src.admin, { now: () => NOW });
  const active = await registry.register(reg({ credential_ref: "BK_ACTIVE" }), ACTOR, "b1");
  const required = await registry.register(reg(), ACTOR, "b2");
  await registry.markRotationRequired(A, required.secret_ref_id, "leak", ACTOR, "b3");
  const rotating = await registry.register(reg(), ACTOR, "b4");
  await registry.startRotation(A, rotating.secret_ref_id, ACTOR, "b5");
  const revoked = await registry.register(reg(), ACTOR, "b6");
  await registry.revoke(A, revoked.secret_ref_id, "leak", ACTOR, "b7");
  const retired = await registry.register(reg({ tenant_id: B }), ACTOR, "b8");
  await registry.retire(B, retired.secret_ref_id, "superseded", ACTOR, "b9");
  const done = await registry.register(reg({ risk_class: "special" }), ACTOR, "b10");
  await registry.startRotation(A, done.secret_ref_id, ACTOR, "b11");
  await registry.completeRotation(A, done.secret_ref_id, new Date("2026-12-09T10:00:00Z"), ACTOR, "b12");
  await withTenantTransaction(src.app, A, async (c) => void (await c.query("UPDATE secret_refs SET last_used_at = clock_timestamp() WHERE secret_ref_id = $1", [active.secret_ref_id])));
}, 300_000);
afterAll(async () => {
  await Promise.all([src?.stop(), dst?.stop()]);
}, 120_000);

describe("N-L3: Tier-1-restore (BackupService) bevarer ENABLE ALWAYS, og vaktene virker etterpa", () => {
  it("kilden: de fire er `A`, alle andre triggere `O` (runbookens kontrollspørring), og vaktene avviser selv under replica", async () => {
    expect(await triggerStates(src)).toEqual(EXPECTED);
    expect(await guardOutcomes(src, false)).toEqual(REJECTED);
    expect(await guardOutcomes(src, true)).toEqual(REJECTED);
  });

  it("backup + restore: radene er like rad for rad, tgenabled forblir A, og vaktene avviser UPDATE/DELETE/TRUNCATE ogsa under replica", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mc5b-fix2-bk-"));
    const backup = await new BackupService(src.admin).backup(dir);
    expect(backup.rows).toBeGreaterThan(0);
    const files: Record<string, number> = {};
    for (const f of ["secret_refs", "secret_ref_events"]) files[f] = (await readFile(join(dir, `${f}.ndjson`), "utf8")).split("\n").filter(Boolean).length;
    expect(files).toEqual({ secret_refs: 6, secret_ref_events: 12 });
    await new BackupService(src.admin).restore(dir, dst.admin, { erasureLedger: { kind: "none" } });
    expect(await dump(dst, SQL_REFS)).toBe(await dump(src, SQL_REFS));
    expect(await dump(dst, SQL_EVENTS)).toBe(await dump(src, SQL_EVENTS));
    expect((await dst.admin.query("SELECT (SELECT count(*) FROM secret_refs)::int AS refs, (SELECT count(*) FROM secret_ref_events)::int AS events")).rows[0]).toEqual({ refs: 6, events: 12 });
    expect(await triggerStates(dst)).toEqual(EXPECTED);
    expect(await guardOutcomes(dst, false)).toEqual(REJECTED);
    expect(await guardOutcomes(dst, true)).toEqual(REJECTED);
  });
});

describe("N-L3: en data-only restore med --disable-triggers taper ALWAYS stille; kontrollspørringen og ENABLE ALWAYS-blokken gjenoppretter det", () => {
  it("setningene pg_dump --disable-triggers skriver (emulert): alle triggere blir O, replica-DELETE godtas, kontrollspørringen finner de fire, blokken gjenoppretter A", async () => {
    // de to tabellene, i samme rekkefolge som en dump: DISABLE ... (data) ... ENABLE (ingen data her: poenget er tilstanden etterpa)
    const client = await dst.admin.connect();
    try {
      await client.query("ALTER TABLE public.secret_refs DISABLE TRIGGER ALL");
      await client.query("ALTER TABLE public.secret_refs ENABLE TRIGGER ALL");
      await client.query("ALTER TABLE public.secret_ref_events DISABLE TRIGGER ALL");
      await client.query("ALTER TABLE public.secret_ref_events ENABLE TRIGGER ALL");
    } finally {
      client.release();
    }
    expect(await triggerStates(dst)).toEqual(ALL_ORIGIN);
    const states = await triggerStates(dst);
    expect(FOUR.filter((name) => states[name] !== "A")).toEqual(FOUR);
    // ALWAYS er tapt uten at noe feiler: replica-rollen omgar na vaktene
    const lost = await guardOutcomes(dst, true);
    expect(lost["DELETE secret_ref_events"]).toBe("ACCEPT");
    expect(lost["UPDATE secret_ref_events"]).toBe("ACCEPT");
    expect(lost["DELETE secret_refs"]).toBe("ACCEPT");
    expect(lost["TRUNCATE secret_ref_events"]).toBe("ACCEPT");
    // vanlig modus avviser fortsatt (vaktene er paa, bare ikke ALWAYS)
    expect(await guardOutcomes(dst, false)).toEqual(REJECTED);
    // runbookens ENABLE ALWAYS-blokk (ordrett) gjenoppretter tilstanden
    await dst.admin.query(ENABLE_ALWAYS);
    expect(await triggerStates(dst)).toEqual(EXPECTED);
    expect(await guardOutcomes(dst, true)).toEqual(REJECTED);
    expect(await guardOutcomes(dst, false)).toEqual(REJECTED);
    // blokken er idempotent
    await dst.admin.query(ENABLE_ALWAYS);
    expect(await triggerStates(dst)).toEqual(EXPECTED);
  });

  it.runIf(HAS_PG_TOOLS)("med det EKTE pg_dump --data-only --disable-triggers og psql: samme resultat (alle O), radene er med, og blokken gjenoppretter A", async () => {
    const third = await startMc3Db("mc5b-fix2-bk-pg");
    try {
      const file = join(await mkdtemp(join(tmpdir(), "mc5b-fix2-dump-")), "data.sql");
      const env = { ...process.env, PGPASSWORD: "pw" };
      const target = (port: number): string[] => ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "jarvis_test"];
      execFileSync("pg_dump", [...target(src.port), "--data-only", "--disable-triggers", "-t", "secret_refs", "-t", "secret_ref_events", "-f", file], { env });
      const text = await readFile(file, "utf8");
      expect(text).toContain("ALTER TABLE public.secret_refs DISABLE TRIGGER ALL;");
      expect(text).toContain("ALTER TABLE public.secret_ref_events ENABLE TRIGGER ALL;");
      expect(await triggerStates(third)).toEqual(EXPECTED);
      execFileSync("psql", [...target(third.port), "-v", "ON_ERROR_STOP=1", "-q", "-f", file], { env });
      expect((await third.admin.query("SELECT (SELECT count(*) FROM secret_refs)::int AS refs, (SELECT count(*) FROM secret_ref_events)::int AS events")).rows[0]).toEqual({ refs: 6, events: 12 });
      expect(await triggerStates(third)).toEqual(ALL_ORIGIN);
      expect((await guardOutcomes(third, true))["DELETE secret_ref_events"]).toBe("ACCEPT");
      await third.admin.query(ENABLE_ALWAYS);
      expect(await triggerStates(third)).toEqual(EXPECTED);
      expect(await guardOutcomes(third, true)).toEqual(REJECTED);
    } finally {
      await third.stop();
    }
  }, 300_000);
});
