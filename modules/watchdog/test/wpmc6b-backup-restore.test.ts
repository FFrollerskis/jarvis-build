import { copyFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendOrgModelPolicy, listAiProviderRegistry, listOrgModelPolicies, listSubprocessors, publishRegistryVersion, publishSubprocessorVersion } from "@jarvis/core";
import { BackupService } from "@jarvis/watchdog";
import { ConnectionsKit } from "../../core/test/support/connections-db.ts";

/**
 * WP-MC6b: AI-grensens tre tabeller er med i Tier-1-backupen. En restore går inn i en FERSK database der migrasjon 183 alt har lagt startradene (versjon 1, append-only): senere versjoner, organisasjonens nekt og godkjenninger
 * skal komme tilbake, startradene skal ikke kollidere, og vaktene skal fortsatt virke etterpå. Alt ANNET som kolliderer (målet har en egen nyere versjon, eller en annen versjon 1 enn en startrad) skal stoppe restoren,
 * aldri hoppes over. Alt er sammensatt; ingen verdier som ligner hemmeligheter.
 */
const A = "tenant-a";
const OWNER = "owner-1";
let src: ConnectionsKit;
let dst: ConnectionsKit;
let taken: ConnectionsKit;
let dir: string;

/** En senere versjon lagt av «systemet» (som en migrasjon ville gjort): samme nøkkel som kilden, med eget innhold. */
const seedSecondVersion = (kit: ConnectionsKit, enabled: boolean): Promise<unknown> => kit.db.admin.query(
  `INSERT INTO model_provider_registry (provider_id, service, registry_version, locality, display_name, max_data_class, endpoint_hosts, enabled, changed_by, change_reason)
   SELECT provider_id, service, 2, locality, display_name, max_data_class, endpoint_hosts, $1, 'system:seed', 'seeded' FROM model_provider_registry WHERE provider_id = 'kimi' AND service = 'llm' AND registry_version = 1`,
  [enabled]
);

beforeAll(async () => {
  src = await ConnectionsKit.start("mc6b-bk-src", [A]);
  dst = await ConnectionsKit.start("mc6b-bk-dst", []);
  taken = await ConnectionsKit.start("mc6b-bk-taken", []);
  const admin = { actor_person_id: OWNER, audit_tenant_id: A, change_reason: "owner_cli", dry_run: false };
  await publishRegistryVersion(src.db.admin, { provider_id: "anthropic", service: "llm", verification: { status: "VERIFIED", evidence_ref: "doc:terms", verification_owner: "platform_owner" }, regions: ["eu"] }, admin);
  await publishSubprocessorVersion(src.db.admin, { subprocessor_id: "telegram", transfer_review: "REVIEWED" }, admin);
  await publishSubprocessorVersion(src.db.admin, { subprocessor_id: "own_sub", display_name: "Own sub", role: "other", provider_id: "anthropic" }, admin);
  await appendOrgModelPolicy(src.db.admin, { tenant_id: A, provider_id: "openai", decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_cli" });
  await seedSecondVersion(src, false);
  dir = await mkdtemp(join(tmpdir(), "mc6b-bk-"));
  await new BackupService(src.db.admin).backup(dir);
}, 300_000);
afterAll(async () => {
  await Promise.all([src?.stop(), dst?.stop(), taken?.stop()]);
}, 180_000);

const registryKeys = async (kit: ConnectionsKit): Promise<string[]> =>
  (await kit.db.admin.query("SELECT provider_id || ':' || service || ':' || registry_version || ':' || verification_status || ':' || array_to_string(regions, '+') AS k FROM model_provider_registry ORDER BY 1")).rows.map((r) => (r as { k: string }).k);

/** En mappe med bare de oppgitte tabellfilene fra backupen: hver kollisjon prøves for seg. */
const onlyTables = async (tables: readonly string[]): Promise<string> => {
  const part = await mkdtemp(join(tmpdir(), "mc6b-bk-part-"));
  for (const table of tables) await copyFile(join(dir, `${table}.ndjson`), join(part, `${table}.ndjson`));
  return part;
};

describe("Tier-1 restore: AI-grensen", () => {
  it("backup + restore i en fersk database med startradene: senere versjoner, underdatabehandlere og organisasjonens nekt kommer tilbake, uten kollisjon", async () => {
    for (const table of ["model_provider_registry", "subprocessors", "org_model_policies"]) expect((await readFile(join(dir, `${table}.ndjson`), "utf8")).length, table).toBeGreaterThan(0);
    await new BackupService(src.db.admin).restore(dir, dst.db.admin, { erasureLedger: { kind: "none" } });

    expect(await registryKeys(dst)).toEqual(await registryKeys(src));
    expect((await listAiProviderRegistry(dst.db.admin)).find((r) => r.provider_id === "anthropic" && r.service === "llm")).toMatchObject({ registry_version: 2, verification_status: "VERIFIED", evidence_ref: "doc:terms" });
    expect((await listSubprocessors(dst.db.admin)).find((s) => s.subprocessor_id === "telegram")).toMatchObject({ version: 2, transfer_review: "REVIEWED" });
    expect((await listOrgModelPolicies(dst.db.app, A)).map((p) => `${p.provider_id}:${p.decision}:${p.policy_version}`)).toEqual(["openai:deny:1"]);
  });

  it("vaktene virker i den gjenopprettede databasen: historikken er fortsatt uforanderlig", async () => {
    for (const statement of ["UPDATE model_provider_registry SET enabled = false", "DELETE FROM subprocessors", "UPDATE org_model_policies SET decision = 'allow'"]) {
      await expect(dst.db.admin.query(statement), statement).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("målet har en egen nyere versjon: restoren stopper og skriver ingenting (backupens versjon hoppes aldri stille over)", async () => {
    await seedSecondVersion(taken, true);
    await expect(new BackupService(src.db.admin).restore(await onlyTables(["org_model_policies", "model_provider_registry"]), taken.db.admin, { erasureLedger: { kind: "none" } })).rejects.toMatchObject({ code: "23505" });
    expect((await listOrgModelPolicies(taken.db.admin, A))).toEqual([]);
    expect((await listAiProviderRegistry(taken.db.admin)).find((r) => r.provider_id === "anthropic" && r.service === "llm")?.registry_version).toBe(1);
  });

  it("målet har en annen versjon 1 enn en startrad (eierens egen underdatabehandler): restoren stopper og beholder målets rad", async () => {
    await taken.db.admin.query("INSERT INTO subprocessors (subprocessor_id, version, provider_id, display_name, role, changed_by, change_reason) VALUES ('own_sub', 1, NULL, 'Annet navn', 'other', 'system:seed', 'seeded')");
    await expect(new BackupService(src.db.admin).restore(await onlyTables(["subprocessors"]), taken.db.admin, { erasureLedger: { kind: "none" } })).rejects.toMatchObject({ code: "23505" });
    const rows = await listSubprocessors(taken.db.admin);
    expect(rows.find((s) => s.subprocessor_id === "own_sub")).toMatchObject({ version: 1, display_name: "Annet navn" });
    expect(rows.find((s) => s.subprocessor_id === "telegram")?.version).toBe(1);
  });
});
