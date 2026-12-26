import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, unsettledSchedulerRows, until,
  type ApiHandle, type ModelCall, type Row, type TenantSeed
} from "../../../src/index.ts";
import { extractionReply, memoryBlock, modelIdle, textOf } from "../../support/memory-flow.ts";

/**
 * ME-04: de fire nattlige minnesveipene (oppbevaring, re-embedding, resensitivisering, profil) kjøres av api-ets egen `DailyScheduler` (med kill switch og varige jobbrader)
 * og virker på ekte rader i Postgres. Minnene lages gjennom samtaleveien (modellen er FakeWorld).
 *
 * «Tidssprang» er simulert uten klokke-fake: episodiske minner tilbakedateres forbi oppbevaringsfristen, en vektor fjernes (modellbytte eller feilet vektorskriving), et
 * helseminne får for lavt nivå (lagret før ordlisten ble utvidet), og jobbradene for dagen fjernes slik at neste tikk (60 s) kjører jobbene (klokkeslett 0 = alltid forfalt).
 */
const flow = defineFlow("ME-04");

const TRIP_A = "husk at jeg var på fjelltur til Gaustatoppen";
const SOUP_A = "husk at jeg spiste fiskesuppe på turen";
const CINEMA_A = "husk at jeg var på kino i går";
const TEA_A = "husk at jeg drikker grønn jasminte hver morgen";
const HEALTH_A = "husk at jeg tar sysmedol mot migrene";
const WALK_B = "husk at jeg gikk en tur i Bymarka";
const FIRST_SWEEPS = ["memory-reembed-sweep", "memory-resensitize-sweep", "memory-retention-sweep"];
const PROFILE_SWEEP = "memory-profile-sweep";

describe(`${flow.id} de nattlige minnesveipene konsoliderer, re-embedder, hever nivå og bygger profilen`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  const ids: Record<string, string> = {};

  const items = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("memory_items", tenant.tenantId);
  const item = async (id: string, tenant: TenantSeed = owner): Promise<Row> => (await items(tenant)).find((r) => r["memory_item_id"] === id) as Row;
  const summaries = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("summaries", tenant.tenantId);
  const vectors = async (kind: string, id: string): Promise<Row[]> =>
    (await system.rows.of("memory_vectors", owner.tenantId)).filter((v) => v["ref_kind"] === kind && v["ref_id"] === id);
  /** Sammendragskallene modellen fikk (brukermeldingen starter med «Dag: »). */
  const summaryCalls = (from: number): string[] =>
    (system.vendors.model.chatCalls.slice(from) as ModelCall[]).map((c) => textOf(c, "user")).filter((t) => t.startsWith("Dag: "));
  const admin = (sql: string, values: unknown[]): Promise<unknown> => system.db.adminPool.query(sql, values);

  async function remember(device: OwnerDevice, tenant: TenantSeed, key: string, message: string, type: string, subject: string, content: string): Promise<void> {
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply({ type, subject, content }));
    const res = await device.chat(message);
    expect(res.status, res.text).toBe(200);
    const row = await until(`minne ${subject}`, async () => (await items(tenant)).find((r) => r["subject"] === subject), 30_000, 200);
    ids[key] = String(row["memory_item_id"]);
  }

  /** Lar jobbene kjøre ved neste tikk og venter til alle er fullført uten feil. */
  async function runJobs(jobs: readonly string[]): Promise<void> {
    await admin("DELETE FROM scheduler_state WHERE job_name = ANY($1::text[])", [jobs]);
    await until(`jobbene ${jobs.join(",")}`, async () => {
      const done = await system.db.adminPool.query(
        "SELECT job_name FROM scheduler_state WHERE job_name = ANY($1::text[]) AND completed_at IS NOT NULL AND last_error IS NULL", [jobs]);
      return done.rows.length === jobs.length ? true : undefined;
    }, 150_000, 1_000);
  }

  beforeAll(async () => {
    system = await System.create({ label: "me04" });
    system.vendors.model.setDefault({ kind: "reply", text: "Ok." });
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_MEMORY_RESENSITIZE: "apply",
        JARVIS_MEMORY_RETENTION_SWEEP_HOUR: "0",
        JARVIS_MEMORY_REEMBED_SWEEP_HOUR: "0",
        JARVIS_MEMORY_RESENSITIZE_SWEEP_HOUR: "0",
        JARVIS_MEMORY_PROFILE_SWEEP_HOUR: "0",
        JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
        JARVIS_BACKGROUND_YIELD_MAX_MS: "0"
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-me04-a" });
    await deviceA.authorize();
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-me04-b" });
    await deviceB.authorize();
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("etter tidssprang konsoliderer sveipet gamle episodiske minner til dagssammendrag, re-embedder manglende vektorer og hever for lavt nivå", async () => {
    await remember(deviceA, owner, "trip", TRIP_A, "episodic", "eier.fjelltur", "Jeg var på fjelltur til Gaustatoppen.");
    await remember(deviceA, owner, "soup", SOUP_A, "episodic", "eier.fiskesuppe", "Jeg spiste fiskesuppe på turen.");
    await remember(deviceA, owner, "cinema", CINEMA_A, "episodic", "eier.kino", "Jeg var på kino i går.");
    await remember(deviceA, owner, "tea", TEA_A, "preference", "eier.morgendrikk", "Jeg drikker grønn jasminte hver morgen.");
    await remember(deviceA, owner, "health", HEALTH_A, "preference", "eier.medisin", "Jeg tar sysmedol mot migrene.");
    await remember(deviceB, tenantB, "walk", WALK_B, "episodic", "eier.tur", "Jeg gikk en tur i Bymarka.");
    await modelIdle(system);
    expect((await item(ids["health"] as string))["sensitivity"]).toBe("special");

    // Tidssprang: alt som skal være gammelt tilbakedateres forbi fristen (kinoturen er fersk), vektorene til te-preferansen fjernes og helseminnet får gammelt, for lavt nivå.
    const old = [ids["trip"], ids["soup"], ids["tea"], ids["walk"]];
    await admin("UPDATE memory_items SET observed_at = observed_at - interval '70 days' WHERE memory_item_id = ANY($1::text[])", [old]);
    const teaEpisode = (await system.rows.of("memory_episodes", owner.tenantId)).find((e) => e["content"] === TEA_A) as Row;
    await admin("DELETE FROM memory_vectors WHERE ref_id = ANY($1::text[])", [[ids["tea"], String(teaEpisode["episode_id"])]]);
    await admin("UPDATE memory_items SET sensitivity = 'normal' WHERE memory_item_id = $1", [ids["health"]]);
    expect(await vectors("item", ids["tea"] as string)).toEqual([]);
    expect(await summaries(owner)).toEqual([]);

    const before = system.vendors.model.chatCalls.length;
    await runJobs(FIRST_SWEEPS);

    // Oppbevaring: de gamle episodiske er trukket og finnes i dagssammendraget; fersk episodisk og preferansen står.
    for (const id of [ids["trip"], ids["soup"]]) expect(await item(id as string)).toMatchObject({ status: "invalidated" });
    expect(await item(ids["cinema"] as string)).toMatchObject({ status: "active" });
    expect(await item(ids["tea"] as string)).toMatchObject({ status: "active" });
    const mine = await summaries(owner);
    expect(mine.map((s) => [s["scope"], s["space"]])).toEqual([["daily", "personal"]]);
    expect([...(mine[0]?.["evidence_item_ids"] as string[])].sort()).toEqual([ids["trip"], ids["soup"], ids["tea"]].sort());
    expect(String(mine[0]?.["content"])).toContain("Gaustatoppen");
    expect(String(mine[0]?.["content"])).not.toContain("Bymarka");
    // Re-embedding: vektorene til te-preferansen og episoden er tilbake.
    expect(await vectors("item", ids["tea"] as string)).toHaveLength(1);
    expect(await vectors("episode", String(teaEpisode["episode_id"]))).toHaveLength(1);
    // Resensitivisering (apply): nivået heves igjen, med revisjonsspor.
    expect((await item(ids["health"] as string))["sensitivity"]).toBe("special");
    const audit = (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "memory.resensitize").map((r) => r["payload"]);
    expect(audit).toEqual([{ memory_item_id: ids["health"], from: "normal", to: "special" }]);

    // Sammendraget laget ved sveipet gjenfinnes i en ny samtale.
    await modelIdle(system);
    const summaryTexts = summaryCalls(before);
    expect(summaryTexts).toHaveLength(2);
    expect(summaryTexts.filter((t) => t.includes("Gaustatoppen") && !t.includes("Bymarka") && !t.includes("sysmedol"))).toHaveLength(1);
    expect(summaryTexts.filter((t) => t.includes("Bymarka") && !t.includes("Gaustatoppen"))).toHaveLength(1);
    expect((await deviceA.chat("ny samtale")).body).toMatchObject({ routed: "fast" });
    const asked = system.vendors.model.chatCalls.length;
    expect((await deviceA.chat("hva skjedde på fjellturen til Gaustatoppen?")).status).toBe(200);
    const block = memoryBlock(system.vendors.model.chatCalls[asked] as ModelCall);
    expect(block).toContain("Dagssammendrag");
    expect(block).toContain("Gaustatoppen");
  }, 240_000);

  flow.step("profilsveipet bygger profilen av varige, ubeskyttede fakta (aldri det hevede helseminnet)", async () => {
    await modelIdle(system);
    await admin("DELETE FROM memory_profiles WHERE tenant_id = $1", [owner.tenantId]);
    expect(await system.rows.of("memory_profiles", owner.tenantId)).toEqual([]);
    await runJobs([PROFILE_SWEEP]);
    const profiles = await system.rows.of("memory_profiles", owner.tenantId);
    expect(profiles.map((p) => p["space"])).toEqual(["personal"]);
    const content = String(profiles[0]?.["content"]);
    expect(content).toContain("jasminte");
    for (const excluded of ["sysmedol", "Gaustatoppen", "fiskesuppe", "Bymarka"]) expect(content, excluded).not.toContain(excluded);
    expect((profiles[0]?.["source_item_ids"] as string[])).toEqual([ids["tea"]]);
    // Kun de fire minnejobbene har kjørt av api-ets daglige jobber.
    expect((await unsettledSchedulerRows(system.db.adminPool)).map((r) => r.job_name)).toEqual([PROFILE_SWEEP, ...FIRST_SWEEPS].sort());
  }, 180_000);

  flow.tenantProbe("sveipene behandler hver tenant for seg: en annen tenants sammendrag og gjenfinning bærer kun dens egne minner", async () => {
    const theirs = await summaries(tenantB);
    expect(theirs).toHaveLength(1);
    expect(theirs[0]?.["evidence_item_ids"]).toEqual([ids["walk"]]);
    expect(String(theirs[0]?.["content"])).toContain("Bymarka");
    expect(String(theirs[0]?.["content"])).not.toContain("Gaustatoppen");
    expect(await item(ids["walk"] as string, tenantB)).toMatchObject({ status: "invalidated", tenant_id: tenantB.tenantId });

    await modelIdle(system);
    const before = system.vendors.model.chatCalls.length;
    expect((await deviceB.chat("hva gjorde jeg på turen i Bymarka?")).status).toBe(200);
    const call = system.vendors.model.chatCalls[before] as ModelCall;
    expect(memoryBlock(call)).toContain("Bymarka");
    expect(textOf(call)).not.toContain("Gaustatoppen");
    expect(textOf(call)).not.toContain("jasminte");
    await modelIdle(system);
    expect((await system.rows.isolationReport([owner.tenantId, tenantB.tenantId])).violations).toEqual([]);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`ME-04 timings ${JSON.stringify(system.timings)} modellkall=${system.vendors.model.callCount}`);
  }, 120_000);
});
