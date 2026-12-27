import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrgLifecycleService, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { BackupService } from "@jarvis/watchdog";

/**
 * WP-MC2 (HF3 MC-2, migrasjon 160): organisasjonsmodellen er med i Tier-1-backup og restoren er tapsfri. Migrasjonen la en `text[]`-kolonne (`person_tenants.org_roles`) til en Tier-1-tabell, og den gamle restoren sendte ALLE objekter/arrayer
 * som JSON-tekst - en tom rolleliste ble «[]» og ga «malformed array literal», så HELE restoren stoppet (også med flagget AV: migrasjonen gjelder uansett). Denne testen låser:
 *  A. restoren gjenskaper array-kolonner som ekte arrayer, jsonb som jsonb, og bevarer `membership_epoch` (triggere er avslått under restore, så epoken ikke nullstilles);
 *  B. `org_lifecycle_events` og `business_units` er med i backupen, og raden-for-rad-likhet gjelder for alle fire MC-tabellene;
 *  C. etter restore virker vaktene i den gjenopprettede databasen (historikken er fortsatt append-only, epoken fortsatt server-eid).
 */
let stop: (() => Promise<void>) | undefined;
let epg: InstanceType<typeof EmbeddedPostgres>;
let port = 0;
let admin: pg.Pool;
const T = "t-mc2-bk";
const OWNER = "p-mc2-bk-owner";
const MEMBER = "p-mc2-bk-member";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-bk-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  epg = leased.postgres;
  port = leased.port;
  await epg.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Biz', 'business'), ('t-mc2-bk-plain', 'Plain', 'business')", [T]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier'), ($2, 'Medlem')", [OWNER, MEMBER]);
  // legacy-medlem (tom rolleliste, standardverdier) + et medlem med typede roller, grenser og flere epoke-steg
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, T]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, 't-mc2-bk-plain', 'member')", [MEMBER]);
  await admin.query("UPDATE person_tenants SET org_roles = ARRAY['owner']::text[] WHERE person_id = $1 AND tenant_id = $2", [OWNER, T]);
  await admin.query("UPDATE person_tenants SET org_roles = ARRAY['owner', 'viewer_auditor']::text[], limits = '{\"approval_limit_minor\": 100000, \"approval_currency\": \"NOK\"}'::jsonb WHERE person_id = $1 AND tenant_id = $2", [OWNER, T]);
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, owner_person_id, legal_name, registration_id, jurisdiction) VALUES ('org-bk', $1, 'Biz', 'external', $2, 'Eksempel Holding AS', '999 888 777', 'NO')", [T, OWNER]);
  await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ('orgev-bk-1', $1, NULL, 'active', 'owner', $2, 'opprettet')", [T, OWNER]);
  const moved = await new OrgLifecycleService(admin).transition({ tenant_id: T, to: "suspended", reason: "test", actor_person_id: OWNER });
  expect(moved.ok).toBe(true);
  await admin.query("INSERT INTO business_units (business_unit_id, tenant_id, name, budget_profile) VALUES ('bu-1', $1, 'Salg', 'standard')", [T]);
}, 300_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

const dump = async (pool: pg.Pool, table: string, order: string): Promise<string> => JSON.stringify((await pool.query(`SELECT * FROM ${table} ORDER BY ${order}`)).rows);

describe("A+B: backup og restore av organisasjonsmodellen", () => {
  it("restoren stopper ikke på text[]-kolonner, og person_tenants/organizations/org_lifecycle_events/business_units er rad-for-rad like etter restore (epoke, roller, grenser, juridisk identitet og historikk bevart)", async () => {
    const backupDir = await mkdtemp(join(tmpdir(), "jarvis-backup-mc2-"));
    const service = new BackupService(admin);
    const backup = await service.backup(backupDir);
    expect(backup.rows).toBeGreaterThan(8);

    await epg.createDatabase("jarvis_restore_mc2");
    const target = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_restore_mc2", user: "postgres", password: "pw" });
    target.on("error", () => undefined);
    try {
      await runMigrations(target);
      const restore = await service.restore(backupDir, target, { erasureLedger: { kind: "none" } });
      expect(restore.rows).toBe(backup.rows);

      for (const [table, order] of [["person_tenants", "tenant_id, person_id"], ["organizations", "tenant_id"], ["org_lifecycle_events", "tenant_id, event_id"], ["business_units", "tenant_id, business_unit_id"]] as const) {
        expect(await dump(target, table, order), table).toBe(await dump(admin, table, order));
      }
      // konkret: array-kolonnen er en ekte array, jsonb er jsonb, og epoken er bevart (ikke nullstilt til 1)
      const restored = (await target.query("SELECT org_roles, limits, membership_epoch::text AS epoch, array_length(org_roles, 1) AS n FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [OWNER, T])).rows[0] as { org_roles: string[]; limits: Record<string, unknown>; epoch: string; n: number };
      expect(restored.org_roles).toEqual(["owner", "viewer_auditor"]);
      expect(restored.limits).toEqual({ approval_limit_minor: 100000, approval_currency: "NOK" });
      expect(Number(restored.epoch)).toBeGreaterThanOrEqual(3);
      expect(restored.epoch).toBe(((await admin.query("SELECT membership_epoch::text AS epoch FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [OWNER, T])).rows[0] as { epoch: string }).epoch);
      // legacy-raden med tom rolleliste (standardverdi) overlever også - dette var tilfellet som ga «malformed array literal»
      expect((await target.query("SELECT org_roles FROM person_tenants WHERE person_id = $1", [MEMBER])).rows).toEqual([{ org_roles: [] }]);
      expect((await target.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [T])).rows).toEqual([{ lifecycle_state: "suspended" }]);

      // C: vaktene virker i den gjenopprettede databasen (restoren slo dem kun av MIDLERTIDIG via session_replication_role)
      await expect(target.query("UPDATE org_lifecycle_events SET reason = 'endret' WHERE tenant_id = $1", [T])).rejects.toThrow();
      await expect(target.query("UPDATE person_tenants SET membership_epoch = 99 WHERE person_id = $1 AND tenant_id = $2", [OWNER, T])).rejects.toThrow();
    } finally {
      await target.end();
    }
  }, 180_000);

  it("backupen består av MC-tabellene (en ny Tier-1-tabell uten backup ville vært et stille hull)", async () => {
    const backupDir = await mkdtemp(join(tmpdir(), "jarvis-backup-mc2-files-"));
    await new BackupService(admin).backup(backupDir);
    const { readdir } = await import("node:fs/promises");
    const files = await readdir(backupDir);
    for (const table of ["person_tenants", "organizations", "org_lifecycle_events", "business_units"]) expect(files, table).toContain(`${table}.ndjson`);
  }, 120_000);
});
