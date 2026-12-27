import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXTERNAL_TENANT_POLICY_TEMPLATE, OWNER_DEFAULT_POLICY, authorityPolicyDigest, readAuthorityPolicyRow } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { BackupService } from "@jarvis/watchdog";

/**
 * WP-MC7 fiks-runde 1 (A-F6, migrasjon 165/166): `authority_policies` er med i Tier-1-backupen (rett etter `tenants`: fremmednøkkel), og restoren er tapsfri: policyhistorikken er BEVISET for hvilken autoritet en organisasjon hadde, og en logisk restore som mistet den
 * ville gjort en ekstern tenant uten policy (fail closed) uten at historikken fantes. Radene overlever med kontrollsummene intakte (leses av `readAuthorityPolicyRow`), v2-kolonnene i `approvals` (166) følger med, og vaktene virker i den gjenopprettede databasen (restoren slår dem kun av MIDLERTIDIG).
 * `device_trust_events` (MC-4a) er et åpent gap i MC-4a og røres ikke her.
 */
const BACKUP_SOURCE = readFileSync(fileURLToPath(new URL("../src/backup.ts", import.meta.url)), "utf8");
let stop: (() => Promise<void>) | undefined;
let epg: InstanceType<typeof EmbeddedPostgres>;
let port = 0;
let admin: pg.Pool;
const A = "t-mc7-bk-a";
const B = "t-mc7-bk-b";
const HEX = "cd".repeat(32);

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc7-bk-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  epg = leased.postgres;
  port = leased.port;
  await epg.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Eier', 'business'), ($2, 'Ekstern', 'business')", [A, B]);
  const insert = (tenant: string, version: number, policy: unknown, digest: string): Promise<unknown> =>
    admin.query(
      "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, 'system:test_seed', 'test', $5)",
      [tenant, version, JSON.stringify(policy), digest, version === 1 ? null : version - 1]
    );
  await insert(A, 1, OWNER_DEFAULT_POLICY, authorityPolicyDigest(OWNER_DEFAULT_POLICY));
  await insert(B, 1, EXTERNAL_TENANT_POLICY_TEMPLATE, authorityPolicyDigest(EXTERNAL_TENANT_POLICY_TEMPLATE));
  await insert(B, 2, OWNER_DEFAULT_POLICY, authorityPolicyDigest(OWNER_DEFAULT_POLICY));
  // en v1-godkjenning og en v2-godkjenning (166-kolonnene) i hver sin tenant
  await admin.query(
    `INSERT INTO approvals (nonce, tenant_id, action, parameters, approving_device_id, expires_at, tool_id, parameters_hash, requester_person_id, approver_person_id, issued_at)
     VALUES ('n-mc7bk-v1-aaaaaaaaaaaaaaaaaaaa', $1, 'act', '{}', 'dev-x', now() + interval '1 hour', 'tool', $2, 'p-req', 'p-app', now())`,
    [A, "0".repeat(64)]
  );
  await admin.query(
    `INSERT INTO approvals (nonce, tenant_id, action, parameters, approving_device_id, expires_at, tool_id, parameters_hash, requester_person_id, approver_person_id, issued_at,
                            contract_version, policy_version, request_digest, amount_minor, currency, target, approver_epoch)
     VALUES ('n-mc7bk-v2-bbbbbbbbbbbbbbbbbbbb', $1, 'act', '{}', 'dev-y', now() + interval '1 hour', 'tool', $2, 'p-req', 'p-app', now(), 2, 2, $3, 12500, 'NOK', $3, 4)`,
    [B, "1".repeat(64), HEX]
  );
}, 300_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

describe("A: authority_policies er med i Tier-1-backupen, rett etter tenants", () => {
  it("kildelisten har `authority_policies` rett etter `tenants` (fremmednøkkel først), og en backup skriver én fil med alle versjonene (ingen policyhistorikk mistet)", async () => {
    expect(BACKUP_SOURCE).toContain('"tenants", "authority_policies", "people"');
    const dir = await mkdtemp(join(tmpdir(), "jarvis-backup-mc7-"));
    const backup = await new BackupService(admin).backup(dir);
    expect(backup.tables).toBeGreaterThan(30);
    const lines = (await readFile(join(dir, "authority_policies.ndjson"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { tenant_id: string; version: number });
    expect(lines.map((row) => `${row.tenant_id}:${row.version}`).sort()).toEqual([`${A}:1`, `${B}:1`, `${B}:2`]);
  });
});

describe("B: restoren er tapsfri og vaktene virker etterpå", () => {
  it("authority_policies og approvals (inkl. v2-kolonnene) er rad-for-rad like etter restore; hver policyrad er LESELIG (kontrollsummen intakt)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-backup-mc7r-"));
    const service = new BackupService(admin);
    const backup = await service.backup(dir);
    await epg.createDatabase("jarvis_restore_mc7");
    const target = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_restore_mc7", user: "postgres", password: "pw" });
    target.on("error", () => undefined);
    try {
      await runMigrations(target);
      const restore = await service.restore(dir, target, { erasureLedger: { kind: "none" } });
      expect(restore.rows).toBe(backup.rows);
      const dump = async (pool: pg.Pool, table: string, order: string): Promise<string> => JSON.stringify((await pool.query(`SELECT * FROM ${table} ORDER BY ${order}`)).rows);
      expect(await dump(target, "authority_policies", "tenant_id, version")).toBe(await dump(admin, "authority_policies", "tenant_id, version"));
      expect(await dump(target, "approvals", "nonce")).toBe(await dump(admin, "approvals", "nonce"));
      const restoredPolicies = (await target.query("SELECT tenant_id, version, policy, policy_digest FROM authority_policies ORDER BY tenant_id, version")).rows;
      expect(restoredPolicies).toHaveLength(3);
      for (const row of restoredPolicies) expect(readAuthorityPolicyRow(row), `${row.tenant_id}:${row.version}`).not.toBeNull();
      const v2 = (await target.query("SELECT contract_version, policy_version, request_digest, amount_minor::text AS amount, currency, target, approver_epoch::text AS epoch FROM approvals WHERE nonce = 'n-mc7bk-v2-bbbbbbbbbbbbbbbbbbbb'")).rows[0];
      expect(v2).toEqual({ contract_version: 2, policy_version: 2, request_digest: HEX, amount: "12500", currency: "NOK", target: HEX, epoch: "4" });
      expect((await target.query("SELECT contract_version FROM approvals WHERE nonce = 'n-mc7bk-v1-aaaaaaaaaaaaaaaaaaaa'")).rows).toEqual([{ contract_version: null }]);

      // vaktene virker i den gjenopprettede databasen (restoren slo dem kun av MIDLERTIDIG via session_replication_role)
      await expect(target.query("UPDATE authority_policies SET reason = 'endret' WHERE tenant_id = $1", [A])).rejects.toThrow(/append_only_table/);
      await expect(target.query("DELETE FROM authority_policies WHERE tenant_id = $1", [A])).rejects.toThrow(/append_only_table/);
      await expect(
        target.query("INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 5, $2::jsonb, $3, 'system:test_seed', 'hull', 4)", [A, JSON.stringify(OWNER_DEFAULT_POLICY), authorityPolicyDigest(OWNER_DEFAULT_POLICY)])
      ).rejects.toThrow(/authority_policy_version_not_next/);
      expect((await target.query("SHOW session_replication_role")).rows[0]).toEqual({ session_replication_role: "origin" });
    } finally {
      await target.end();
    }
  });
});
