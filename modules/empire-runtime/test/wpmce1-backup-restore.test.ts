import { randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionRegistry, PgApprovalStore, runMigrations } from "@jarvis/core";
import { BackupService } from "../../watchdog/src/backup.ts";
import { applyOwnerTierChange, readTierView, reconcileTier, type TierActor } from "../src/index.ts";
import { TEST_CATALOG, registerConnection, seedBusiness, startTierDb, type TierDb } from "./support/db.ts";

/**
 * WP-MCE1: begge nivåtabellene er med i den logiske (Tier-1) sikkerhetskopien, ellers ville en restore stille løse et nivå som aldri skal senkes automatisk: neste avstemming ville tildelt det på nytt fra gulvet.
 * Ekte Postgres og ekte BackupService: to virksomheter med et nivå som er høyere enn gulvet (hevet av eier; hevet av en tilkobling som siden er trukket tilbake) gjenopprettes i en fersk database.
 */
const ACTOR: TierActor = { person_id: "owner-a", source: "api" };
const OWNER_RAISED = "t-bk-owner";
const CAPABILITY_RAISED = "t-bk-cap";
const FLOOR_ONLY = "t-bk-plain";
let db: TierDb;
let target: pg.Pool;
let dir: string;
let ownerRef: string;
let backedUpRows: number;

const dump = async (pool: pg.Pool, table: string, order: string): Promise<string> => JSON.stringify((await pool.query(`SELECT * FROM ${table} ORDER BY ${order}`)).rows);
const lines = async (table: string): Promise<number> => (await readFile(join(dir, `${table}.ndjson`), "utf8")).split("\n").filter(Boolean).length;

beforeAll(async () => {
  db = await startTierDb();
  for (const tenant of [OWNER_RAISED, CAPABILITY_RAISED, FLOOR_ONLY]) await seedBusiness(db.adminPool, tenant, "owner-a");
  // Eieren hever et nivå over gulvet (T1 -> T4).
  const seen = (await reconcileTier(db.appPool, TEST_CATALOG, OWNER_RAISED, ACTOR)).view;
  ownerRef = `nonce-${randomBytes(12).toString("hex")}`;
  expect(await new PgApprovalStore(db.appPool).consume({
    nonce: ownerRef, tenant_id: OWNER_RAISED, tool_id: "empire_tier", action: "set_tier", parameters: {}, parameters_hash: "0".repeat(64), requester_person_id: "owner-a", approver_person_id: "owner-a",
    approving_device_id: "device-test", issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString()
  })).toBe(true);
  expect((await applyOwnerTierChange(db.appPool, TEST_CATALOG, { tenant_id: OWNER_RAISED, from_tier: "T1", to_tier: "T4", inventory_digest: seen.inventory_digest as string, tier_epoch: 1 }, ACTOR, ownerRef)).ok).toBe(true);
  // En tilkobling hever et nivå (T3), og trekkes så tilbake: gulvet faller, nivået blir.
  const connection = await registerConnection(db.adminPool, CAPABILITY_RAISED, "github");
  expect((await reconcileTier(db.appPool, TEST_CATALOG, CAPABILITY_RAISED, ACTOR)).view.stored?.tier).toBe("T3");
  await new ConnectionRegistry(db.adminPool).revoke(CAPABILITY_RAISED, connection, "owner_decision", "person:owner-a");
  await reconcileTier(db.appPool, TEST_CATALOG, FLOOR_ONLY, ACTOR);

  dir = await mkdtemp(join(tmpdir(), "jarvis-backup-mce1-"));
  const backup = await new BackupService(db.adminPool).backup(dir);
  backedUpRows = backup.rows;
  target = await db.createDatabase("jarvis_restore_mce1");
  await runMigrations(target);
  const restored = await new BackupService(db.adminPool).restore(dir, target, { erasureLedger: { kind: "none" } });
  expect(restored.rows).toBe(backedUpRows);
}, 300_000);

afterAll(async () => {
  await db?.stop();
});

describe("MCE1 logisk sikkerhetskopi: nivåene og historikken overlever", () => {
  it("backupen har en fil per nivåtabell med alle radene, og restoren gjengir dem rad for rad (nivå, epoke og godkjennings-ID)", async () => {
    expect(await lines("entity_security_tiers")).toBe(3);
    expect(await lines("entity_security_tier_events")).toBe(4);
    expect(await dump(target, "entity_security_tiers", "tenant_id")).toBe(await dump(db.adminPool, "entity_security_tiers", "tenant_id"));
    expect(await dump(target, "entity_security_tier_events", "event_id")).toBe(await dump(db.adminPool, "entity_security_tier_events", "event_id"));
    const owner = (await target.query("SELECT tier, tier_epoch::text AS epoch, assigned_by_kind, approval_ref FROM entity_security_tiers WHERE tenant_id = $1", [OWNER_RAISED])).rows[0];
    expect(owner).toEqual({ tier: "T4", epoch: "2", assigned_by_kind: "person", approval_ref: ownerRef });
  });

  it("neste avstemming i den gjenopprettede databasen senker ingenting, og en ny hendelse skrives uten kollisjon (sekvensen er tilbakestilt)", async () => {
    const owner = await reconcileTier(target, TEST_CATALOG, OWNER_RAISED, ACTOR);
    expect(owner.view.stored?.tier).toBe("T4");
    const before = (await target.query("SELECT max(event_id)::int AS m, count(*)::int AS n FROM entity_security_tier_events")).rows[0] as { m: number; n: number };
    // Kilden ble ikke avstemt etter tilbakekallingen, så gulvendringen skrives som en NY hendelse her.
    const revoked = await reconcileTier(target, TEST_CATALOG, CAPABILITY_RAISED, ACTOR);
    expect(revoked.view.stored?.tier).toBe("T3");
    expect(revoked.view.floor).toBe("T1");
    const after = (await target.query("SELECT max(event_id)::int AS m, count(*)::int AS n FROM entity_security_tier_events")).rows[0] as { m: number; n: number };
    expect(after.n).toBe(before.n + 1);
    expect(after.m).toBeGreaterThan(before.m);
    expect((await readTierView(target, TEST_CATALOG, CAPABILITY_RAISED)).effective_tier).toBe("T3");
  });

  it("vaktene virker i den gjenopprettede databasen (restoren slo dem kun av midlertidig)", async () => {
    await expect(
      target.query("UPDATE entity_security_tiers SET tier = 'T1', tier_epoch = tier_epoch + 1, assigned_by_kind = 'system', assigned_by = 'tier_rules', approval_ref = NULL WHERE tenant_id = $1", [OWNER_RAISED])
    ).rejects.toThrow(/empire_tier_automatic_downgrade/);
    await expect(target.query("DELETE FROM entity_security_tiers WHERE tenant_id = $1", [OWNER_RAISED])).rejects.toThrow(/empire_tier_delete_forbidden/);
    await expect(target.query("DELETE FROM entity_security_tier_events WHERE tenant_id = $1", [OWNER_RAISED])).rejects.toThrow(/append_only_table/);
    expect((await target.query("SHOW session_replication_role")).rows[0]).toEqual({ session_replication_role: "origin" });
  });
});
