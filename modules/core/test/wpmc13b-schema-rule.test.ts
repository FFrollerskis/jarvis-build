import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatFailures, loadManifest, readMigrationFiles, runSchemaClassChecks } from "@jarvis/core/testing";
import { startMc13bDb, type Mc13bDb } from "./support/mc13b-db.ts";

/**
 * WP-MC13b (D-537): de append-only bevistabellene (`audit_event_chain`, `audit_checkpoints`, `audit_chain_genesis`) har `tenant_id` uten FK mot `tenants` MED VILJE. Unntaket ligger i REGELEN (ikke i baselinen) og
 * gjelder bare så lenge runtime-rollen verken kan endre, slette eller tømme tabellen.
 */
const FILES = readMigrationFiles(fileURLToPath(new URL("../src/db/migrations", import.meta.url)));
const MANIFEST = loadManifest();
const TABLES = ["audit_event_chain", "audit_checkpoints", "audit_chain_genesis"];

let db: Mc13bDb;
beforeAll(async () => {
  db = await startMc13bDb("mc13b-schema");
}, 300_000);
afterAll(async () => {
  await db?.stop();
});

async function fkViolations(config?: { appendOnlyEvidenceTables: ReadonlySet<string> }): Promise<string[]> {
  const result = await runSchemaClassChecks({ files: FILES, manifest: MANIFEST, db: db.admin, ...(config ? { config } : {}) });
  return result.failures.filter((f) => TABLES.includes(f.table ?? "")).map((f) => `${f.rule}:${f.table}`).sort();
}

describe("D-537: unntaket for append-only bevistabeller", () => {
  it("hele skjemaet er uten brudd, og tre tabeller er det bare fordi unntaket gjelder dem", async () => {
    const result = await runSchemaClassChecks({ files: FILES, manifest: MANIFEST, db: db.admin });
    expect(formatFailures(result.failures)).toBe("(ingen)");
    for (const table of TABLES) expect(result.classes.get(table)?.class, table).toBe("ORG_OWNED");
    expect(await fkViolations({ appendOnlyEvidenceTables: new Set() })).toEqual(TABLES.map((t) => `tenant_fk_missing:${t}`).sort());
  });

  it("gis runtime UPDATE (hele tabellen eller en kolonne), DELETE eller TRUNCATE, faller unntaket bort", async () => {
    const cases: [string, string][] = [
      ["GRANT UPDATE ON audit_event_chain TO jarvis_app", "REVOKE UPDATE ON audit_event_chain FROM jarvis_app"],
      ["GRANT UPDATE (event_hash) ON audit_event_chain TO jarvis_app", "REVOKE UPDATE (event_hash) ON audit_event_chain FROM jarvis_app"],
      ["GRANT DELETE ON audit_event_chain TO jarvis_app", "REVOKE DELETE ON audit_event_chain FROM jarvis_app"],
      ["GRANT TRUNCATE ON audit_event_chain TO jarvis_app", "REVOKE TRUNCATE ON audit_event_chain FROM jarvis_app"]
    ];
    for (const [grant, revoke] of cases) {
      await db.admin.query(grant);
      try {
        expect(await fkViolations(), grant).toContain("tenant_fk_missing:audit_event_chain");
      } finally {
        await db.admin.query(revoke);
      }
    }
    expect(await fkViolations()).toEqual([]);
  });
});
