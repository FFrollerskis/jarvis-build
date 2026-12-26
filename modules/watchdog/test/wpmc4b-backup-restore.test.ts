import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPANY_LOCK_DEFAULT_THRESHOLDS, DEFAULT_ORG_LOCK_POLICY, orgLockPolicyDigest, parseOrgLockPolicy, readOrgLockPolicyRow, recoveryContactSecretKey, type OrgLockPolicy } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { BackupService } from "@jarvis/watchdog";

/**
 * WP-MC4b (migrasjon 167/168): KONFIGURASJONEN som strammer sikkerheten er med i Tier-1-backupen: de versjonerte lock-tersklene (`org_lock_policies`), gjenopprettingskontaktene (pekere) og succession-oppsettet (aktivering, custodians). Uten dem ville en logisk restore stille løse en skjerpet organisasjon.
 * Selve forløpene (recovery, godkjenninger, varsler, capabilities, prompt-ledgeren) er flyktig bevis med revisjonsloggen som varig spor og er BEVISST ikke med (en restore starter uten åpne forløp: fail closed). Radene overlever uforandret, kontrollsummene er intakte, og vaktene virker i den gjenopprettede databasen.
 */
const BACKUP_SOURCE = readFileSync(fileURLToPath(new URL("../src/backup.ts", import.meta.url)), "utf8");
let stop: (() => Promise<void>) | undefined;
let epg: InstanceType<typeof EmbeddedPostgres>;
let port = 0;
let admin: pg.Pool;
const A = "t-mc4b-bk-a";
const B = "t-mc4b-bk-b";
const CONTACT_PATH = "/recovery/contacts";

const tightened: OrgLockPolicy = {
  policy_format: 1,
  tiers: { standard: COMPANY_LOCK_DEFAULT_THRESHOLDS.standard, elevated: { ...COMPANY_LOCK_DEFAULT_THRESHOLDS.elevated, idle_lock_s: 120, max_session_s: 600 }, high: COMPANY_LOCK_DEFAULT_THRESHOLDS.high }
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4b-bk-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  epg = leased.postgres;
  port = leased.port;
  await epg.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Org A', 'business'), ($2, 'Org B', 'business')", [A, B]);
  const policy = (tenant: string, version: number, value: OrgLockPolicy): Promise<unknown> =>
    admin.query("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, 'system:test_seed', 'test', $5)", [tenant, version, JSON.stringify(value), orgLockPolicyDigest(value), version === 1 ? null : version - 1]);
  await policy(A, 1, DEFAULT_ORG_LOCK_POLICY);
  await policy(A, 2, tightened);
  await policy(B, 1, tightened);
  const contact = async (tenant: string, id: string, person: string): Promise<void> => {
    await admin.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'system:test_seed')", [tenant, id, person, CONTACT_PATH, recoveryContactSecretKey(tenant, person)]);
    await admin.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [tenant, id]);
  };
  await contact(A, "rcn-00000000-0000-4000-8000-0000000000a1", "p-mc4b-bk-1");
  await contact(B, "rcn-00000000-0000-4000-8000-0000000000b1", "p-mc4b-bk-2");
  await admin.query("INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ($1, true, now(), 'system:test_seed'), ($2, false, NULL, 'system:test_seed')", [A, B]);
  await admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, added_by) VALUES ($1, 'p-mc4b-bk-1', 'active', 'system:test_seed')", [A]);
  await admin.query("INSERT INTO succession_custodians (tenant_id, person_id, status, removed_at, added_by) VALUES ($1, 'p-mc4b-bk-2', 'removed', now(), 'system:test_seed')", [A]);
  // et åpent forløp og en capability-rad finnes i kilden, men er IKKE med i backupen (flyktig bevis)
  await admin.query(
    "INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, 'rec-00000000-0000-4000-8000-0000000000c1', 'p-mc4b-bk-1', 'lost_device', 'operator_cli', 3600, now() + interval '7 days', 'corr-mc4b-backup-1')",
    [A]
  );
}, 300_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

describe("A: konfigurasjonen er med i Tier-1-backupen; det flyktige beviset er det ikke", () => {
  it("kildelisten har de fire konfigurasjonstabellene, og INGEN av de flyktige forløpstabellene", async () => {
    expect(BACKUP_SOURCE).toContain('"org_lock_policies", "recovery_contacts", "succession_tenants", "succession_custodians"');
    for (const volatile of ["recovery_requests", "recovery_approvals", "recovery_notifications", "succession_capabilities", "approval_prompt_events"]) expect(BACKUP_SOURCE, volatile).not.toMatch(new RegExp(`"${volatile}"`));
    const dir = await mkdtemp(join(tmpdir(), "jarvis-backup-mc4b-"));
    await new BackupService(admin).backup(dir);
    const rows = async (table: string): Promise<Array<Record<string, unknown>>> => (await readFile(join(dir, `${table}.ndjson`), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect((await rows("org_lock_policies")).map((r) => `${String(r["tenant_id"])}:${String(r["version"])}`).sort()).toEqual([`${A}:1`, `${A}:2`, `${B}:1`]);
    expect((await rows("recovery_contacts")).map((r) => r["tenant_id"]).sort()).toEqual([A, B]);
    expect((await rows("succession_tenants")).map((r) => `${String(r["tenant_id"])}:${String(r["enabled"])}`).sort()).toEqual([`${A}:true`, `${B}:false`]);
    expect((await rows("succession_custodians")).map((r) => `${String(r["person_id"])}:${String(r["status"])}`).sort()).toEqual(["p-mc4b-bk-1:active", "p-mc4b-bk-2:removed"]);
  });
});

describe("B: restoren er tapsfri og vaktene virker etterpå", () => {
  it("de fire tabellene er rad-for-rad like etter restore, hver lock-policy er LESELIG (kontrollsummen intakt og kun strammer), og et åpent forløp følger IKKE med", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-backup-mc4br-"));
    const service = new BackupService(admin);
    const backup = await service.backup(dir);
    await epg.createDatabase("jarvis_restore_mc4b");
    const target = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_restore_mc4b", user: "postgres", password: "pw" });
    target.on("error", () => undefined);
    try {
      await runMigrations(target);
      const restore = await service.restore(dir, target, { erasureLedger: { kind: "none" } });
      expect(restore.rows).toBe(backup.rows);
      const dump = async (pool: pg.Pool, table: string, order: string): Promise<string> => JSON.stringify((await pool.query(`SELECT * FROM ${table} ORDER BY ${order}`)).rows);
      expect(await dump(target, "org_lock_policies", "tenant_id, version")).toBe(await dump(admin, "org_lock_policies", "tenant_id, version"));
      expect(await dump(target, "recovery_contacts", "tenant_id, contact_id")).toBe(await dump(admin, "recovery_contacts", "tenant_id, contact_id"));
      expect(await dump(target, "succession_tenants", "tenant_id")).toBe(await dump(admin, "succession_tenants", "tenant_id"));
      expect(await dump(target, "succession_custodians", "tenant_id, person_id")).toBe(await dump(admin, "succession_custodians", "tenant_id, person_id"));
      const restored = (await target.query("SELECT tenant_id, version, policy, policy_digest FROM org_lock_policies ORDER BY tenant_id, version")).rows;
      expect(restored).toHaveLength(3);
      for (const row of restored) {
        expect(readOrgLockPolicyRow(row), `${row.tenant_id}:${row.version}`).not.toBeNull();
        expect(parseOrgLockPolicy(row.policy).ok).toBe(true);
      }
      // det flyktige beviset er ikke gjenopprettet
      expect((await target.query("SELECT count(*)::int AS n FROM recovery_requests")).rows[0].n).toBe(0);
      expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests")).rows[0].n).toBe(1);
    } finally {
      await target.end();
    }
  });

  it("vaktene virker i den gjenopprettede databasen: policyene er append-only med hullfri versjonsteller, kontaktene kan ikke slettes og har høyst én aktiv per person, og restoren slo vaktene kun av MIDLERTIDIG", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-backup-mc4bg-"));
    const service = new BackupService(admin);
    await service.backup(dir);
    await epg.createDatabase("jarvis_restore_mc4b_guards");
    const target = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_restore_mc4b_guards", user: "postgres", password: "pw" });
    target.on("error", () => undefined);
    try {
      await runMigrations(target);
      await service.restore(dir, target, { erasureLedger: { kind: "none" } });
      await expect(target.query("UPDATE org_lock_policies SET reason = 'endret' WHERE tenant_id = $1", [A])).rejects.toThrow(/append_only_table/);
      await expect(target.query("DELETE FROM org_lock_policies WHERE tenant_id = $1", [A])).rejects.toThrow(/append_only_table/);
      await expect(
        target.query("INSERT INTO org_lock_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 5, $2::jsonb, $3, 'system:test_seed', 'hull', 4)", [A, JSON.stringify(tightened), orgLockPolicyDigest(tightened)])
      ).rejects.toThrow(/org_lock_policy_version_not_next/);
      await expect(target.query("DELETE FROM recovery_contacts WHERE tenant_id = $1", [A])).rejects.toThrow(/recovery_evidence_append_only/);
      await expect(
        target.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, 'rcn-00000000-0000-4000-8000-0000000000a2', 'p-mc4b-bk-1', 'telegram', $2, $3, 'system:test_seed')", [A, CONTACT_PATH, recoveryContactSecretKey(A, "p-mc4b-bk-1", 1)])
      ).resolves.toBeDefined();
      // en ny kontakt (`pending_test`) kan legges til ved siden av den aktive, men en andre ventende for samme person er ikke tillatt (én ventende per person)
      await expect(
        target.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, 'rcn-00000000-0000-4000-8000-0000000000a3', 'p-mc4b-bk-1', 'telegram', $2, $3, 'system:test_seed')", [A, CONTACT_PATH, recoveryContactSecretKey(A, "p-mc4b-bk-1", 2)])
      ).rejects.toMatchObject({ code: "23505" });
      await expect(target.query("UPDATE recovery_contacts SET state = 'active' WHERE tenant_id = $1 AND contact_id = 'rcn-00000000-0000-4000-8000-0000000000a2'", [A])).rejects.toMatchObject({ code: "23514" });
      expect((await target.query("SHOW session_replication_role")).rows[0]).toEqual({ session_replication_role: "origin" });
    } finally {
      await target.end();
    }
  });
});
