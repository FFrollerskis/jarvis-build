import { join } from "node:path";
import { readdir } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, settleDailySchedulers, until, type ApiHandle, type ManagedProcess, type ModelCall, type Row, type TenantSeed } from "../../../src/index.ts";
import { ageKeygen, backupLayout, restoreSet, scheduleTick, startScratchPostgres, type AgeKey, type BackupLayout, type ScratchPostgres } from "../../support/backup-tool.ts";
import { extractionReply, memoryBlock, modelIdle, runtimeRows, textOf } from "../../support/memory-flow.ts";
import { migrateDatabase, queryDatabase, reapplyErasuresCli, tablesContaining } from "../../support/restore-flow.ts";

/**
 * OP-02: katastrofegjenoppretting i riktig rekkefølge (docs/DATA_ERASURE.md §8): planlagt kopi med det ekte verktøyet (age) og verifisert før bruk, eierens sletting ETTER kopien, «katastrofe» (api og worker stoppes, basen
 * settes til side og settet gjenopprettes i en ny base med samme navn), `migrate` stopper, slettingene gjenanvendes fra den gamle basen, og api og worker STARTES PÅ NYTT mot den gjenopprettede basen.
 * Bevist: hver tenant ser kun sitt eget etter gjenstarten (også gjennom samtalens minneblokk), slettet innhold kommer ikke tilbake, eierens gamle økt virker ikke, og migrate slipper ikke basen gjennom før gjenanvendelsen.
 * IKKE bevist: ny vert/ny klynge (roller fra globals.sql og datamappe-kopi), compose-rekkefølgen, NAS og en full katastrofeøvelse der den gamle basen er tapt (journal fra nyere kopi dekkes av modultester, ikke her).
 */
const flow = defineFlow("OP-02");

const OWNER_REMEMBER = "husk at jeg drikker grønn jasminte hver morgen";
const OWNER_FACT = "Jeg drikker grønn jasminte hver morgen.";
const B_REMEMBER = "husk at jeg drikker sort kaffe hver morgen";
const B_FACT = "Jeg drikker sort kaffe hver morgen.";
const QUESTION = "hva drikker jeg hver morgen?";
const MARKERS = ["jasminte"] as const;
const ROUTE = "/owner/memory-data";
const OLD_DATABASE = "jarvis_sys_old";
const API_FLAGS = (world: string): Record<string, string> => ({
  JARVIS_CONTROL_CENTER_MEMORY_ERASURE: "on",
  JARVIS_GEMMA_LOCAL_URL: `${world}/model/gemma-local`,
  JARVIS_BACKGROUND_YIELD_MAX_MS: "0"
});

describe(`${flow.id} gjenoppretting, gjenstart, tenant-isolasjon og sletting på nytt`, () => {
  let system: System;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  let layout: BackupLayout;
  let age: AgeKey;
  let scratch: ScratchPostgres;
  let setDir = "";
  /** Grants utstedt FØR kopien ble tatt: eierens skal være borte etter gjenanvendelsen, B sin (ikke slettet) skal fortsatt virke. */
  let grantOwnerBefore = "";
  let grantBBefore = "";

  const data = (device: OwnerDevice, body: Record<string, unknown>) => device.post(ROUTE, { grant_token: device.grantToken, ...body });
  const items = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("memory_items", tenant.tenantId);

  async function remember(device: OwnerDevice, message: string, content: string, tenant: TenantSeed): Promise<void> {
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject: "eier.morgendrikk", content }));
    const res = await device.chat(message);
    expect(res.status, res.text).toBe(200);
    await until(`minne ${tenant.name}`, async () => (await items(tenant))[0], 30_000, 200);
  }

  async function ask(device: OwnerDevice): Promise<{ block: string; prompt: string }> {
    await modelIdle(system);
    const before = system.vendors.model.chatCalls.length;
    const res = await device.chat(QUESTION);
    expect(res.status, res.text).toBe(200);
    const calls = system.vendors.model.chatCalls.slice(before) as ModelCall[];
    expect(calls).toHaveLength(1);
    return { block: memoryBlock(calls[0]), prompt: textOf(calls[0]) };
  }

  /** Basen settes til side under et annet navn (beste slettejournal) og en ny, tom base får det gamle navnet. */
  async function replaceDatabase(): Promise<void> {
    const admin = new pg.Client({ host: system.db.host, port: system.db.port, user: system.db.adminUser, password: system.db.adminPassword, database: "postgres" });
    await admin.connect();
    try {
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [system.db.database]);
      await admin.query(`ALTER DATABASE ${system.db.database} RENAME TO ${OLD_DATABASE}`);
      await admin.query(`CREATE DATABASE ${system.db.database}`);
    } finally {
      await admin.end();
    }
  }

  beforeAll(async () => {
    system = await System.create({ label: "op02" });
    system.vendors.model.setDefault({ kind: "reply", text: "Notert (sys-fake)." });
    layout = await backupLayout(system);
    age = await ageKeygen(system, "op02-owner");
    scratch = await startScratchPostgres();
    owner = system.db.owner;
    tenantB = await system.db.addTenant("Op02B");
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({ flags: API_FLAGS(system.world.url) });
    worker = await system.startWorker();
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-op02-a", kind: "web_browser" });
    grantOwnerBefore = await deviceA.authorize({ channel: "web" });
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-op02-b", kind: "web_browser" });
    grantBBefore = await deviceB.authorize({ channel: "web" });
    await remember(deviceA, OWNER_REMEMBER, OWNER_FACT, owner);
    await remember(deviceB, B_REMEMBER, B_FACT, tenantB);
  }, 240_000);

  afterAll(async () => {
    try {
      await system?.stop();
      await scratch?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("kopien tas med det planlagte verktøyet og er restore-verifisert før den brukes", async () => {
    await modelIdle(system);
    const tick = await scheduleTick(system, { layout, age, scratch });
    expect(tick.code, tick.output).toBe(0);
    expect(JSON.parse(tick.stdout)).toMatchObject({ ok: true, actions: ["backup", "offsite", "verify"], failed: [] });
    const sets = (await readdir(layout.outDir)).filter((n) => n.startsWith("jarvis-backup-"));
    expect(sets).toHaveLength(1);
    setDir = join(layout.outDir, sets[0]!);
  }, 240_000);

  flow.step("etter kopien sletter eieren alt om seg selv; ingen rad i den løpende basen bærer innholdet", async () => {
    await modelIdle(system);
    const plan = await data(deviceA, { action: "erasure_plan", scope: "person" });
    expect(plan.status, plan.text).toBe(200);
    const digest = (plan.body as { data: { plan_digest: string } }).data.plan_digest;
    const done = await data(deviceA, { action: "erase", scope: "person", idempotency_key: "sys-op02-erase-0001", confirm: true, confirm_plan_digest: digest });
    expect(done.status, done.text).toBe(200);
    expect(done.body).toMatchObject({ data: { status: "completed" } });
    expect(await tablesContaining(system, system.db.database, MARKERS)).toEqual([]);
    expect((await items(tenantB)).map((r) => r["content"])).toEqual([B_FACT]);
  }, 120_000);

  flow.step("katastrofe: api og worker stoppes, basen settes til side og kopien gjenopprettes i en ny base (slettede data er tilbake i den)", async () => {
    await modelIdle(system);
    await worker.stop();
    await api.proc.stop();
    await replaceDatabase();
    await restoreSet(system, setDir, age.identityFile, system.db.database);
    expect(await tablesContaining(system, system.db.database, MARKERS)).toEqual(expect.arrayContaining(["memory_items", "messages"]));
    expect(await tablesContaining(system, OLD_DATABASE, MARKERS)).toEqual([]);
  }, 180_000);

  flow.negative("før slettingene er gjenanvendt slipper migrate ikke basen gjennom, og uten journalvalg gjøres ingenting", async () => {
    const blocked = await migrateDatabase(system, system.db.database);
    expect(blocked.code, blocked.output).toBe(1);
    expect(blocked.output).toContain('"msg":"restored_database_not_registered"');
    const missing = await reapplyErasuresCli(system, system.db.database, []);
    expect(missing.code, missing.output).toBe(2);
    for (const [refused, why] of [[blocked, "migrate skal avvise en gjenopprettet base før slettingene er gjenanvendt"], [missing, "eier-CLI-en skal avvise et manglende journalvalg"]] as const) system.allowRefusedCli(refused.name, why);
    expect(await tablesContaining(system, system.db.database, MARKERS)).toEqual(expect.arrayContaining(["memory_items", "messages"]));
  }, 180_000);

  flow.step("slettingene gjenanvendes fra den gamle basen, og migrate registrerer og godkjenner den nye", async () => {
    const done = await reapplyErasuresCli(system, system.db.database, ["--ledger-db", OLD_DATABASE]);
    expect(done.code, done.output).toBe(0);
    expect(done.output).toContain('"msg":"restore_erasures_reapplied"');
    expect(done.output).toContain('"erasures_reapplied":1');
    expect(await tablesContaining(system, system.db.database, MARKERS)).toEqual([]);
    expect((await queryDatabase(system, system.db.database, "SELECT reason FROM audit_events WHERE tenant_id = $1 AND type = 'security.restore_erasures_reapplied'", [owner.tenantId])).map((r) => r["reason"])).toEqual(["ledger_database"]);
    const accepted = await migrateDatabase(system, system.db.database);
    expect(accepted.code, accepted.output).toBe(0);
    expect(accepted.output).toContain('"state":"registered"');
  }, 200_000);

  flow.step("api og worker startes på nytt mot den gjenopprettede basen: eieren er slettet, eierens gamle økt virker ikke, B sin gamle økt virker fortsatt", async () => {
    api = await system.startApi({ name: "api-restored", flags: API_FLAGS(system.world.url) });
    worker = await system.startWorker({ name: "worker-restored" });
    deviceA = deviceA.via(api.baseUrl);
    deviceB = deviceB.via(api.baseUrl);
    // Kontrasten: kopien hadde begge øktene. Person-slettingen er gjenanvendt, så eierens er borte; B (ikke slettet) bruker sin som før.
    expect((await deviceB.chat("status", { grant: grantBBefore })).status).toBe(200);
    const stale = await deviceA.chat("status", { grant: grantOwnerBefore });
    expect(stale.status, stale.text).toBe(403);
    await deviceA.authorize({ channel: "web" });
    await deviceB.authorize({ channel: "web" });
    const exported = await data(deviceA, { action: "export", scope: "person" });
    expect(exported.status, exported.text).toBe(200);
    expect(exported.text).not.toContain("jasminte");
    const answer = await ask(deviceA);
    expect(answer.block).toBe("");
    expect(answer.prompt).not.toContain("jasminte");
  }, 180_000);

  flow.tenantProbe("i den gjenopprettede basen ser hver tenant kun sitt eget: i samtalens minneblokk, på eierruten og i radene (RLS)", async () => {
    const answerB = await ask(deviceB);
    expect(answerB.block).toContain(B_FACT);
    expect(answerB.prompt).not.toContain("jasminte");
    // Eierruten er fortsatt kun for systemets eier: B kan ikke eksportere noe fra den gjenopprettede basen.
    const exportedB = await data(deviceB, { action: "export", scope: "person" });
    expect([exportedB.status, exportedB.text.includes("jasminte")]).toEqual([403, false]);
    expect((await runtimeRows(system, tenantB, "memory_items")).map((r) => [r["tenant_id"], r["content"]])).toEqual([[tenantB.tenantId, B_FACT]]);
    expect(await runtimeRows(system, owner, "memory_items")).toEqual([]);
    await modelIdle(system);
    expect((await system.rows.isolationReport([owner.tenantId, tenantB.tenantId])).violations).toEqual([]);
  }, 150_000);

  flow.step("ingen uventet utgående trafikk, ingen hemmeligheter i logg og ingen udekkede feillinjer", async () => {
    // Harnessen har ingen skyleverandør: en verktøytur som etter standardvalget ville gått til Anthropic faller synlig tilbake til den lokale modellen (D-354). Linjen kommer kun av det.
    system.allowStderr({ msg: "d354_gemma_default_preference_exhausted_fallback", reason: "ingen skyleverandør er satt opp i harnessen, så standardvalget faller synlig tilbake til lokal modell" });
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`OP-02 timings ${JSON.stringify(system.timings)}`);
  });
});
