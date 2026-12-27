import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type ModelCall, type Row, type TenantSeed
} from "../../../src/index.ts";
import { extractionReply, memoryBlock, modelIdle, runtimeRows, textOf } from "../../support/memory-flow.ts";
import { backupDatabase, migrateDatabase, queryDatabase, reapplyErasuresCli, restoreDatabase, tablesContaining } from "../../support/restore-flow.ts";

/**
 * ME-05: eierens eksport og sletting av minne over den ekte ruten `POST /owner/memory-data` (klasse D), og gjenoppretting etterpå. Ekte api-prosess, ekte Postgres under RLS; minnene lages gjennom den vanlige
 * samtaleveien (modellen er FakeWorld). Gjenopprettingen er ekte `pg_dump`/`pg_restore` (verten må ha `postgresql-client`), den ekte `migrate`-inngangen og eier-CLI-en `reapply-erasures`.
 *
 * Bevist: eksporten inneholder eierens minner (aldri en annen tenants); uten eier, gyldig grant, step-up (talekanal nektes) og bekreftet slettplan skjer ingenting; med planens digest slettes minneområdet
 * (`memory_space` personal); samme nøkkel sletter ikke på nytt. En plan som ikke lenger stemmer godkjennes ikke. Personomfanget sletter nøyaktig det planen lister (samtaler, episoder, vektorer, graf og kilder
 * med), ingen rad i basen bærer innholdet etterpå, og en ny samtale finner ingenting. En kopi tatt før slettingen inneholder innholdet; `migrate` stopper på den gjenopprettede basen (ny database) til CLI-en har
 * utført slettingen på nytt og registrert basen; uten journalvalg eller med en journal som ikke går forbi basen endres ingenting. En annen tenant er urørt, også i den gjenopprettede basen.
 * IKKE bevist: kopiering og gjenoppretting på NAS-en, compose-rekkefølgen (dekket av en tekstvakt), og den logiske restoren (`BackupService`, dekket av modultester). Gjenoppretting over samme database, en
 * fysisk kopi og en dump fra før migrasjon 317 oppdages ikke av `migrate`. Tenant-omfanget kjøres ikke her.
 */
const flow = defineFlow("ME-05");

const ROUTE = "/owner/memory-data";
const TEA_REMEMBER = "husk at jeg drikker grønn jasminte hver morgen";
const TEA_FACT = "Jeg drikker grønn jasminte hver morgen.";
const MOUNTAIN_REMEMBER = "husk at favorittfjellet mitt er Galdhøpiggen";
const MOUNTAIN_FACT = "Favorittfjellet mitt er Galdhøpiggen.";
const B_REMEMBER = "husk at jeg drikker sort kaffe hver morgen";
const B_FACT = "Jeg drikker sort kaffe hver morgen.";
const QUESTION = "hva drikker jeg hver morgen, og hvilket fjell liker jeg?";
const KEY = "sys-me05-erase-0001";
/** Det første sletteomfanget: hele minneområdet «personal». Det andre: alt om eieren. */
const SPACE = { scope: "memory_space", space: "personal" } as const;
const PERSON = { scope: "person" } as const;
const KEY_PERSON = "sys-me05-erase-person-0001";
/** Tekster som bare eierens innhold bærer (tenant B bruker andre ord): søkes etter i alle tabeller. */
const MARKERS = ["jasminte", "Galdhøpiggen"] as const;
/** Tabeller der eierens innhold ligger før person-slettingen og ingen rader skal stå etterpå. */
const PERSON_TABLES = ["memory_items", "memory_vectors", "memory_episodes", "memory_profiles", "memory_item_entities", "entities", "messages", "sessions"] as const;

interface PlanView {
  readonly plan_digest: string;
  readonly deleted: ReadonlyArray<{ readonly table: string; readonly count: number }>;
  readonly retained: ReadonlyArray<{ readonly id: string }>;
}

describe(`${flow.id} eksport og bekreftet sletting av eierens minne over eierruten (klasse D)`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  const backups: { early: string; beforePerson: string } = { early: "", beforePerson: "" };

  const planOf = (res: { body: unknown }): PlanView => (res.body as { data: PlanView }).data;
  const ownerCount = async (table: string): Promise<number> => (await system.rows.of(table, owner.tenantId)).length;

  const items = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("memory_items", tenant.tenantId);
  const auditTypes = async (tenant: TenantSeed, prefix: string): Promise<Row[]> => (await system.rows.audit(tenant.tenantId)).filter((r) => String(r["type"]).startsWith(prefix));
  const data = (device: OwnerDevice, body: Record<string, unknown>) => device.post(ROUTE, { grant_token: device.grantToken, ...body });

  async function remember(device: OwnerDevice, message: string, subject: string, content: string, tenant: TenantSeed, entities: ReadonlyArray<{ kind: string; name: string }> = []): Promise<void> {
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject, content, entities }));
    const res = await device.chat(message);
    expect(res.status, res.text).toBe(200);
    await until(`minne ${subject}`, async () => (await items(tenant)).find((r) => r["subject"] === subject), 30_000, 200);
  }

  beforeAll(async () => {
    system = await System.create({ label: "me05" });
    system.vendors.model.setDefault({ kind: "reply", text: "Notert (sys-fake)." });
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_CONTROL_CENTER_MEMORY_ERASURE: "on",
        JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
        JARVIS_BACKGROUND_YIELD_MAX_MS: "0"
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-me05-a", kind: "web_browser" });
    await deviceA.authorize({ channel: "web" });
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-me05-b" });
    await deviceB.authorize();
    // En tidlig kopi, før noen sletting: brukes som «for gammel journal» i gjenopprettingen.
    backups.early = await backupDatabase(system, "early");
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("eksporten gir eierens egne minner (aldri en annen tenants) og revideres med tellere, ikke innhold", async () => {
    await remember(deviceA, TEA_REMEMBER, "eier.morgendrikk", TEA_FACT, owner);
    await remember(deviceA, MOUNTAIN_REMEMBER, "eier.favorittfjell", MOUNTAIN_FACT, owner);
    await remember(deviceB, B_REMEMBER, "eier.morgendrikk", B_FACT, tenantB);

    const res = await data(deviceA, { action: "export", scope: "person" });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true });
    expect(res.text).toContain(TEA_FACT);
    expect(res.text).toContain(MOUNTAIN_FACT);
    expect(res.text).not.toContain("sort kaffe");
    const audit = await auditTypes(owner, "memory_data.");
    expect(audit.map((r) => [r["type"], r["decision"], r["capability_class"], r["person_id"]])).toEqual([["memory_data.exported", "ALLOW", "A", owner.personId]]);
    expect(JSON.stringify(audit[0]?.["payload"])).not.toContain("jasminte");
  }, 90_000);

  flow.negative("uten eier, gyldig grant, step-up eller bekreftet plan skjer ingenting", async () => {
    await modelIdle(system);
    const before = (await items(owner)).length;
    expect(before).toBeGreaterThanOrEqual(2);

    // Talekanalen kan ikke (heller ikke planen eller eksporten): klasse D krever signert enhet og eierens skjermkanal.
    await deviceA.authorize({ channel: "voice" });
    for (const body of [{ action: "erasure_plan", ...SPACE }, { action: "export", scope: "person" }, { action: "erase", ...SPACE, idempotency_key: KEY, confirm: true, confirm_plan_digest: "0".repeat(64) }]) {
      const res = await data(deviceA, body);
      expect([res.status, (res.body as { error?: string }).error], body.action).toEqual([403, "step_up_required"]);
    }
    await deviceA.authorize({ channel: "web" });

    const unconfirmed = await data(deviceA, { action: "erase", ...SPACE, idempotency_key: KEY });
    expect([unconfirmed.status, (unconfirmed.body as { error?: string }).error]).toEqual([409, "confirmation_required"]);
    // Riktig plandigest UTEN uttrykkelig bekreftelse er heller ikke nok.
    const plan = await data(deviceA, { action: "erasure_plan", ...SPACE });
    const digestOnly = await data(deviceA, { action: "erase", ...SPACE, idempotency_key: KEY, confirm: false, confirm_plan_digest: (plan.body as { data: { plan_digest: string } }).data.plan_digest });
    expect([digestOnly.status, (digestOnly.body as { error?: string }).error]).toEqual([409, "confirmation_required"]);
    const wrongDigest = await data(deviceA, { action: "erase", ...SPACE, idempotency_key: KEY, confirm: true, confirm_plan_digest: "0".repeat(64) });
    expect([wrongDigest.status, (wrongDigest.body as { error?: string }).error]).toEqual([409, "plan_changed"]);

    const notOwner = await data(deviceB, { action: "export", scope: "person" });
    expect(notOwner.status).toBe(403);
    expect(notOwner.text).not.toContain("jasminte");
    expect((await deviceA.post(ROUTE, { grant_token: "ikke-et-grant", action: "export", scope: "person" })).status).toBe(403);

    expect((await items(owner)).length).toBe(before);
    expect(await system.rows.of("erasure_requests", owner.tenantId)).toEqual([]);
    expect((await auditTypes(owner, "memory_data.erase")).length).toBe(0);
  }, 90_000);

  flow.step("med planens digest slettes minneområdet (minner, vektorer, episoder, profil); kvitteringen og revisjonen bærer kun tellere, og en ny samtale finner ingenting", async () => {
    const planRes = await data(deviceA, { action: "erasure_plan", ...SPACE });
    expect(planRes.status, planRes.text).toBe(200);
    const digest = (planRes.body as { data: { plan_digest: string } }).data.plan_digest;
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    // Planen sier uttrykkelig at samtalene beholdes ved dette omfanget (de har ikke noe minneområde).
    expect((planRes.body as { data: PlanView }).data.retained.map((r) => r.id)).toContain("conversation_history");
    // Planen er en tørrkjøring: ingenting er borte.
    expect((await items(owner)).length).toBeGreaterThanOrEqual(2);
    expect((await runtimeRows(system, owner, "memory_episodes")).length).toBeGreaterThanOrEqual(2);

    const res = await data(deviceA, { action: "erase", ...SPACE, idempotency_key: KEY, confirm: true, confirm_plan_digest: digest });
    expect(res.status, res.text).toBe(200);
    const done = (res.body as { data: { status: string; rows_deleted: number; record_counts: Record<string, number>; idempotent_replay: boolean } }).data;
    expect(done).toMatchObject({ status: "completed", idempotent_replay: false });
    expect(done.record_counts["memory_items"]).toBeGreaterThanOrEqual(2);
    expect(done.record_counts["memory_episodes"]).toBeGreaterThanOrEqual(2);
    expect(done.record_counts["memory_vectors"]).toBeGreaterThanOrEqual(4);
    expect(res.text).not.toContain("jasminte");

    for (const table of ["memory_items", "memory_vectors", "memory_episodes", "memory_profiles"]) expect(await runtimeRows(system, owner, table), table).toEqual([]);
    const receipts = await system.rows.of("erasure_requests", owner.tenantId);
    expect(receipts.map((r) => r["status"])).toEqual(["completed"]);
    const audit = await auditTypes(owner, "memory_data.erase");
    expect(audit.map((r) => [r["type"], r["decision"], r["capability_class"]])).toEqual([
      ["memory_data.erase_requested", "ALLOW", "D"],
      ["memory_data.erase_completed", "ALLOW", "D"]
    ]);
    expect(JSON.stringify([audit.map((r) => r["payload"]), receipts])).not.toContain("jasminte");

    // Et spørsmål i en ny samtale finner verken minne, episode eller profil.
    await modelIdle(system);
    await deviceA.authorize({ channel: "web" });
    expect((await deviceA.chat("ny samtale")).body).toMatchObject({ routed: "fast" });
    const callsBefore = system.vendors.model.chatCalls.length;
    const asked = await deviceA.chat(QUESTION);
    expect(asked.status, asked.text).toBe(200);
    const later = system.vendors.model.chatCalls.slice(callsBefore) as ModelCall[];
    expect(later).toHaveLength(1);
    expect(memoryBlock(later[0])).toBe("");
    expect(textOf(later[0])).not.toContain("jasminte");
    expect(textOf(later[0])).not.toContain("Galdhøpiggen er");
    expect(textOf(later[0], "user")).toBe(QUESTION);
  }, 90_000);

  flow.negative("samme nøkkel sletter ikke på nytt, og samme nøkkel med et annet omfang nektes", async () => {
    await modelIdle(system);
    // Noe nytt lagres etter slettingen: en gjentatt nøkkel skal ikke slette det.
    await remember(deviceA, TEA_REMEMBER, "eier.morgendrikk", TEA_FACT, owner);
    const replay = await data(deviceA, { action: "erase", ...SPACE, idempotency_key: KEY });
    expect(replay.status, replay.text).toBe(200);
    expect((replay.body as { data: { idempotent_replay: boolean } }).data.idempotent_replay).toBe(true);
    expect((await items(owner)).map((r) => r["content"])).toEqual([TEA_FACT]);
    const other = await data(deviceA, { action: "erase", scope: "person", idempotency_key: KEY, confirm: true, confirm_plan_digest: "0".repeat(64) });
    expect([other.status, (other.body as { error?: string }).error]).toEqual([409, "idempotency_key_scope_mismatch"]);
    expect((await system.rows.of("erasure_requests", owner.tenantId)).length).toBe(1);
  }, 60_000);

  flow.negative("en slettplan som ikke lenger stemmer godkjennes ikke: kommer det noe nytt etter planen, slettes ingenting før en ny plan er bekreftet", async () => {
    await modelIdle(system);
    await deviceA.authorize({ channel: "web" });
    const res = await data(deviceA, { action: "erasure_plan", ...PERSON });
    expect(res.status, res.text).toBe(200);
    const digest = planOf(res).plan_digest;
    await remember(deviceA, MOUNTAIN_REMEMBER, "eier.favorittfjell", MOUNTAIN_FACT, owner, [{ kind: "sted", name: "Galdhøpiggen" }]);
    const before = await Promise.all(PERSON_TABLES.map(ownerCount));

    const stale = await data(deviceA, { action: "erase", ...PERSON, idempotency_key: KEY_PERSON, confirm: true, confirm_plan_digest: digest });
    expect([stale.status, (stale.body as { error?: string }).error]).toEqual([409, "plan_changed"]);
    expect(await Promise.all(PERSON_TABLES.map(ownerCount))).toEqual(before);
    expect((await system.rows.of("erasure_requests", owner.tenantId)).length).toBe(1);
  }, 90_000);

  flow.step("personomfanget sletter nøyaktig det planen lister, ingen rad bærer innholdet etterpå, og en ny samtale finner ingenting", async () => {
    await modelIdle(system);
    backups.beforePerson = await backupDatabase(system, "before-person");
    // Positiv kontroll: innholdet finnes i flere lag før slettingen.
    expect(await tablesContaining(system, system.db.database, MARKERS)).toEqual(expect.arrayContaining(["memory_episodes", "memory_items", "messages"]));
    for (const table of PERSON_TABLES) expect(await ownerCount(table), table).toBeGreaterThan(0);

    const planRes = await data(deviceA, { action: "erasure_plan", ...PERSON });
    expect(planRes.status, planRes.text).toBe(200);
    const plan = planOf(planRes);
    const planned = Object.fromEntries(plan.deleted.map((d) => [d.table, d.count]));
    expect(Object.keys(planned)).toEqual(expect.arrayContaining([...PERSON_TABLES]));
    expect(plan.retained.map((r) => r.id)).toEqual(
      expect.arrayContaining(["person_scope_knowledge", "person_scope_tasks", "person_scope_unlinked", "person_scope_shared_data", "memory_source_pointers", "append_only_evidence", "deletion_ledger", "backups"])
    );

    const res = await data(deviceA, { action: "erase", ...PERSON, idempotency_key: KEY_PERSON, confirm: true, confirm_plan_digest: plan.plan_digest });
    expect(res.status, res.text).toBe(200);
    const done = (res.body as { data: { status: string; record_counts: Record<string, number>; retained: Array<{ id: string }> } }).data;
    expect(done.status).toBe("completed");
    // Kvitteringen er nøyaktig planen: ingen stille utvidelse og ingen stille hull.
    expect(Object.fromEntries(Object.entries(done.record_counts).filter(([, n]) => n > 0))).toEqual(planned);
    expect(done.retained.map((r) => r.id)).toEqual(plan.retained.map((r) => r.id));
    expect(await tablesContaining(system, system.db.database, MARKERS)).toEqual([]);
    for (const table of PERSON_TABLES) expect(await ownerCount(table), table).toBe(0);

    // Øktene er slettet: eieren logger inn på nytt, og en ny samtale finner verken minne, episode eller historikk.
    await deviceA.authorize({ channel: "web" });
    expect((await deviceA.chat("ny samtale")).body).toMatchObject({ routed: "fast" });
    const callsBefore = system.vendors.model.chatCalls.length;
    const asked = await deviceA.chat(QUESTION);
    expect(asked.status, asked.text).toBe(200);
    const later = system.vendors.model.chatCalls.slice(callsBefore) as ModelCall[];
    expect(later).toHaveLength(1);
    expect(memoryBlock(later[0])).toBe("");
    expect(textOf(later[0])).not.toContain("jasminte");
    expect(textOf(later[0])).not.toContain("Galdhøpiggen er");
    expect(textOf(later[0], "user")).toBe(QUESTION);
  }, 120_000);

  flow.step("en gjenoppretting fra kopien tatt før slettingen stopper migrate til slettingen er utført på nytt (pg_dump, pg_restore, migrate og eier-CLI-en)", async () => {
    await modelIdle(system);
    await restoreDatabase(system, backups.beforePerson, "jarvis_restored");
    // Positiv kontroll: kopien har fortsatt det slettede.
    expect(await tablesContaining(system, "jarvis_restored", MARKERS)).toEqual(expect.arrayContaining(["memory_episodes", "memory_items", "messages"]));

    // Den ekte migreringen nekter en database som ikke er den registrerte (api og worker venter på den og starter ikke).
    const blocked = await migrateDatabase(system, "jarvis_restored");
    expect(blocked.code, blocked.output).toBe(1);
    expect(blocked.output).toContain('"msg":"restored_database_not_registered"');
    system.allowRefusedCli(blocked.name, "migrate skal avvise en gjenopprettet base før slettingene er gjenanvendt");

    const done = await reapplyErasuresCli(system, "jarvis_restored", ["--ledger-db", system.db.database]);
    expect(done.code, done.output).toBe(0);
    expect(done.output).toContain('"msg":"restore_erasures_reapplied"');
    // Minneområde-slettingen er alt med i kopien; kun person-slettingen utføres på nytt.
    expect(done.output).toContain('"erasures_reapplied":1');
    expect(await tablesContaining(system, "jarvis_restored", MARKERS)).toEqual([]);
    expect((await queryDatabase(system, "jarvis_restored", "SELECT status FROM erasure_requests WHERE tenant_id = $1", [owner.tenantId])).map((r) => r["status"])).toEqual(["completed", "completed"]);
    const trace = await queryDatabase(system, "jarvis_restored", "SELECT reason FROM audit_events WHERE tenant_id = $1 AND type = 'security.restore_erasures_reapplied'", [owner.tenantId]);
    expect(trace.map((r) => r["reason"])).toEqual(["ledger_database"]);
    const accepted = await migrateDatabase(system, "jarvis_restored");
    expect(accepted.code, accepted.output).toBe(0);
    expect(accepted.output).toContain('"state":"registered"');
    expect(accepted.output).toContain('"msg":"migrations_complete"');
  }, 200_000);

  flow.negative("uten et journalvalg, eller med en journal som ikke går forbi basen, gjennomføres ingenting og migrate slipper fortsatt ikke den gjenopprettede basen gjennom", async () => {
    await modelIdle(system);
    await restoreDatabase(system, backups.beforePerson, "jarvis_restored_stale");
    await restoreDatabase(system, backups.early, "jarvis_ledger_old");
    const missing = await reapplyErasuresCli(system, "jarvis_restored_stale", []);
    expect(missing.code, missing.output).toBe(2);
    const older = await reapplyErasuresCli(system, "jarvis_restored_stale", ["--ledger-db", "jarvis_ledger_old"]);
    expect(older.code, older.output).toBe(1);
    expect(older.output).toContain('"reason":"restore_erasure_ledger_missing_newest_row"');
    for (const refused of [missing, older]) system.allowRefusedCli(refused.name, "eier-CLI-en skal avvise et manglende eller eldre journalvalg");

    const blocked = await migrateDatabase(system, "jarvis_restored_stale");
    expect(blocked.code, blocked.output).toBe(1);
    system.allowRefusedCli(blocked.name, "migrate skal fortsatt avvise en gjenopprettet base der gjenanvendelsen er nektet");
    expect(await tablesContaining(system, "jarvis_restored_stale", MARKERS)).toEqual(expect.arrayContaining(["memory_episodes", "memory_items", "messages"]));
    expect(await queryDatabase(system, "jarvis_restored_stale", "SELECT 1 FROM audit_events WHERE type = 'security.restore_erasures_reapplied'")).toEqual([]);
  }, 150_000);

  flow.tenantProbe("en annen tenants minne er urørt av eierens sletting (også i den gjenopprettede basen) og gjenfinnes av den tenanten", async () => {
    expect((await items(tenantB)).map((r) => r["content"])).toEqual([B_FACT]);
    expect((await queryDatabase(system, "jarvis_restored", "SELECT content FROM memory_items WHERE tenant_id = $1", [tenantB.tenantId])).map((r) => r["content"])).toEqual([B_FACT]);
    expect((await runtimeRows(system, tenantB, "memory_items")).map((r) => r["tenant_id"])).toEqual([tenantB.tenantId]);
    await modelIdle(system);
    const before = system.vendors.model.chatCalls.length;
    expect((await deviceB.chat(QUESTION)).status).toBe(200);
    const calls = system.vendors.model.chatCalls.slice(before) as ModelCall[];
    expect(memoryBlock(calls[0])).toContain(B_FACT);
    expect(textOf(calls[0])).not.toContain("jasminte");
    await modelIdle(system);
    expect((await system.rows.isolationReport([owner.tenantId, tenantB.tenantId])).violations).toEqual([]);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`ME-05 timings ${JSON.stringify(system.timings)} modellkall=${system.vendors.model.callCount}`);
  }, 120_000);
});
