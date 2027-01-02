import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations, withTenantTransaction } from "@jarvis/core";
import { BackupService } from "../../watchdog/src/backup.ts";
import { seedBusiness, startTierDb, type TierDb } from "./support/db.ts";
import { seedHome } from "./support/empire-fixtures.ts";

/**
 * WP-MCE2: sammensetningen (historikkradene og epoken) er med i den logiske (Tier-1) sikkerhetskopien; ellers ville en restore stille løse empiren, og grantens epoke gjenbrukes fra null.
 * Gjenoppretting skjer uten at epoken dobbelttelles (triggerne er av i restore-transaksjonen) og vaktene virker etterpå. Grant-postene tas bevisst ikke med (kortlivede, følger sesjonsgrantene).
 */
const HOME = "t-mce2bk-home";
const OWNER = "person-mce2bk-owner";
const ENTITIES = ["t-mce2bk-a", "t-mce2bk-b"] as const;
let db: TierDb;
let target: pg.Pool;
let dir: string;

const dump = async (pool: pg.Pool, table: string, order: string): Promise<string> => JSON.stringify((await pool.query(`SELECT * FROM ${table} ORDER BY ${order}`)).rows);

beforeAll(async () => {
  db = await startTierDb();
  await seedHome(db.adminPool, HOME, OWNER);
  for (const tenant of ENTITIES) await seedBusiness(db.adminPool, tenant, OWNER);
  await withTenantTransaction(db.appPool, HOME, async (client) => {
    await client.query("INSERT INTO empires (empire_id, tenant_id, person_id, source) VALUES ('emp-bk', $1, $2, 'api')", [HOME, OWNER]);
    for (const [index, tenant] of ENTITIES.entries()) {
      await client.query("INSERT INTO empire_entities (entry_id, tenant_id, empire_id, entity_tenant_id, added_by, source) VALUES ($1, $2, 'emp-bk', $3, $4, 'api')", [`entry-bk-${index}`, HOME, tenant, OWNER]);
    }
    await client.query("UPDATE empire_entities SET removed_at = now(), removed_by = $1 WHERE entry_id = 'entry-bk-1'", [OWNER]);
  });
  dir = await mkdtemp(join(tmpdir(), "jarvis-backup-mce2-"));
  await new BackupService(db.adminPool).backup(dir);
  target = await db.createDatabase("jarvis_restore_mce2");
  await runMigrations(target);
  await new BackupService(db.adminPool).restore(dir, target, { erasureLedger: { kind: "none" } });
}, 300_000);

afterAll(async () => {
  await db?.stop();
});

describe("MCE2 logisk sikkerhetskopi: sammensetningen overlever", () => {
  it("empiren og alle historikkrader (også fjernede) gjenopprettes rad for rad, epoken ikke dobbelttelt, grant-poster tas ikke med", async () => {
    expect((await readFile(join(dir, "empires.ndjson"), "utf8")).split("\n").filter(Boolean)).toHaveLength(1);
    expect((await readFile(join(dir, "empire_entities.ndjson"), "utf8")).split("\n").filter(Boolean)).toHaveLength(2);
    await expect(readFile(join(dir, "empire_sessions.ndjson"), "utf8")).rejects.toThrow(/ENOENT/);
    expect(await dump(target, "empires", "empire_id")).toBe(await dump(db.adminPool, "empires", "empire_id"));
    expect(await dump(target, "empire_entities", "entry_id")).toBe(await dump(db.adminPool, "empire_entities", "entry_id"));
    expect((await target.query("SELECT composition_epoch::int AS e FROM empires WHERE empire_id = 'emp-bk'")).rows[0]).toEqual({ e: 3 });
  });

  it("vaktene virker i den gjenopprettede databasen, og neste endring øker epoken fra den gjenopprettede verdien", async () => {
    await expect(target.query("DELETE FROM empire_entities")).rejects.toThrow(/empire_delete_forbidden/);
    await expect(target.query("UPDATE empires SET composition_epoch = 0")).rejects.toThrow(/empire_composition_epoch_invalid/);
    await target.query("UPDATE empire_entities SET removed_at = now(), removed_by = 'x' WHERE entry_id = 'entry-bk-0'");
    expect((await target.query("SELECT composition_epoch::int AS e FROM empires WHERE empire_id = 'emp-bk'")).rows[0]).toEqual({ e: 4 });
    expect((await target.query("SHOW session_replication_role")).rows[0]).toEqual({ session_replication_role: "origin" });
  });
});
