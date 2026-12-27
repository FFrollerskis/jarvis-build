import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type ModelCall, type Row, type TenantSeed
} from "../../../src/index.ts";
import { extractionReply, memoryBlock, modelIdle, runtimeRows, textOf } from "../../support/memory-flow.ts";

/**
 * ME-01: eierens «husk at …» over `/chat` -> minneuttrekket (lokal modell, strukturert svar) -> `memory_items` med proveniens -> «ny samtale» -> et nytt spørsmål
 * gjenfinner minnet fra databasen -> vises i Minne-senteret. Ekte api-prosess og ekte Postgres under RLS; modellen er FakeWorld (det uttrekket «svarer» er skriptet,
 * alt som skjer med det etterpå er produksjonskoden).
 *
 * Bevist: raden har tenant, rom, eier, tillit, kilde (samtaleøkten) og ordrett episode; neste samtale får minnet i systemprompten uten at den gamle historikken er
 * med; Minne-senteret teller det (aldri innhold); usikre og usporbare «fakta» blir karantene og kommer aldri i en prompt; en annen tenant verken ser eller får minnet.
 */
const flow = defineFlow("ME-01");

const REMEMBER = "husk at jeg drikker grønn jasminte hver morgen";
const FACT = "Jeg drikker grønn jasminte hver morgen.";
const QUESTION = "hva drikker jeg hver morgen?";
const NOTED = "Det skal jeg huske (sys-fake).";
const ANSWER = "Grønn jasminte (sys-fake).";
const RESET = "ny samtale";
const B_REMEMBER = "husk at jeg drikker sort kaffe hver morgen";
const B_FACT = "Jeg drikker sort kaffe hver morgen.";

type Section = { id: string; items: { id: string; facts?: Record<string, unknown> }[] };

describe(`${flow.id} «husk at»: uttrekk, lagring med proveniens, gjenfinning i neste samtale og Minne-senteret`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  let sessionA = "";

  const items = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("memory_items", tenant.tenantId);
  const extractionCalls = (): ModelCall[] => system.vendors.model.calls.filter((c) => c.structured);
  const waitForItems = (tenant: TenantSeed, count: number): Promise<Row[]> =>
    until(`${count} minner lagret`, async () => {
      const rows = await items(tenant);
      return rows.length >= count ? rows : undefined;
    }, 30_000, 200);
  /** Venter til uttrekket er stille, skriver «ny samtale» (kontekstgrensen) og stiller spørsmålet: returnerer chat-kallet modellen fikk. */
  async function askInNewConversation(device: OwnerDevice, question: string): Promise<ModelCall> {
    await modelIdle(system);
    const reset = await device.chat(RESET);
    expect(reset.body).toMatchObject({ routed: "fast" });
    expect(String((reset.body as { reply?: string }).reply)).toContain("Ny samtale startet");
    const before = system.vendors.model.chatCalls.length;
    system.vendors.model.script({ kind: "reply", text: ANSWER });
    const res = await device.chat(question);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ reply: ANSWER, routed: "model" });
    const calls = system.vendors.model.chatCalls.slice(before);
    expect(calls).toHaveLength(1);
    return calls[0] as ModelCall;
  }
  const memoryCenter = async (device: OwnerDevice) => device.post("/control/center", { grant_token: device.grantToken, center: "memory" });
  const facts = (body: unknown, section: string, item: string): Record<string, unknown> | undefined =>
    (body as { data: { report: { sections: Section[] } } }).data.report.sections.find((s) => s.id === section)?.items.find((i) => i.id === item)?.facts;

  beforeAll(async () => {
    system = await System.create({ label: "me01" });
    system.vendors.model.setDefault({ kind: "reply", text: NOTED });
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_CONTROL_CENTER_MEMORY: "on",
        JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
        JARVIS_BACKGROUND_YIELD_MAX_MS: "0"
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-me01-a" });
    await deviceA.authorize();
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-me01-b" });
    await deviceB.authorize();
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("«husk at …» gir ett uttrekk på den lokale modellen, og faktumet lagres som betrodd, aktivt minne med eier, rom, kilde, økt og ordrett episode", async () => {
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject: "eier.morgendrikk", content: FACT, keywords: ["jasminte"] }));
    const res = await deviceA.chat(REMEMBER);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ reply: NOTED, routed: "model" });
    sessionA = String((res.body as { session_id: string }).session_id);

    const stored = await waitForItems(owner, 1);
    expect(stored).toHaveLength(1);
    const item = stored[0] as Row;
    expect(item).toMatchObject({
      tenant_id: owner.tenantId, space: "personal", owner_person_id: owner.personId, type: "preference", subject: "eier.morgendrikk", content: FACT,
      status: "active", trust_level: "trusted", sensitivity: "normal", version: 1
    });

    const sources = await system.rows.of("memory_sources", owner.tenantId);
    expect(sources.map((s) => [s["source_id"], s["kind"], s["ref"], s["trust_level"]])).toEqual([[item["source_id"], "conversation", sessionA, "trusted"]]);
    const episodes = await system.rows.of("memory_episodes", owner.tenantId);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({
      episode_id: item["evidence_episode_id"], space: "personal", owner_person_id: owner.personId, session_id: sessionA, channel: "api", role: "user", content: REMEMBER,
      trust_level: "trusted", sensitivity: "normal"
    });
    // Vektorene (lokal hash, ingen nettverk) finnes for både faktumet og episoden: det er de gjenfinningen leser.
    const vectors = await system.rows.of("memory_vectors", owner.tenantId);
    expect(vectors.map((v) => [v["ref_kind"], v["ref_id"], v["model"]]).sort()).toEqual(
      [["episode", episodes[0]?.["episode_id"], "local-hash-v1"], ["item", item["memory_item_id"], "local-hash-v1"]].sort()
    );
    const added = await until("revisjon memory.add", async () => {
      const found = (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "memory.add");
      return found.length > 0 ? found : undefined;
    }, 10_000, 200);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ person_id: owner.personId, session_id: sessionA });
    expect(added[0]?.["payload"]).toMatchObject({ memory_item_id: item["memory_item_id"], status: "active" });

    const extractions = extractionCalls();
    expect(extractions).toHaveLength(1);
    expect(extractions[0]).toMatchObject({ identity: "gemma-local", host: null });
    expect(textOf(extractions[0], "system")).toContain("minne-uttrekkssystem");
    expect(textOf(extractions[0], "user")).toBe(REMEMBER);
  }, 90_000);

  flow.step("etter «ny samtale» får et nytt spørsmål minnet fra databasen i systemprompten, uten at den gamle historikken sendes, og raden merkes brukt", async () => {
    const call = await askInNewConversation(deviceA, QUESTION);
    expect(memoryBlock(call)).toContain(FACT);
    expect(memoryBlock(call)).toContain(`[kilde: conversation:${sessionA}]`);
    // Historikken før grensen er ute: det eneste spørsmålet i samtalen er det nye, og «husk at …» står ikke noe sted i det modellen fikk.
    expect(textOf(call, "user")).toBe(QUESTION);
    expect(textOf(call)).not.toContain(REMEMBER);
    const used = (await items(owner))[0] as Row;
    expect(used["last_accessed_at"]).not.toBeNull();
    expect(Number(used["access_count"])).toBeGreaterThanOrEqual(1);
  }, 90_000);

  flow.step("Minne-senteret (eieren) teller det nye minnet per status, rom, type og kilde, uten å vise innhold", async () => {
    const res = await memoryCenter(deviceA);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { found: true } });
    expect(facts(res.body, "memories", "status:active")).toMatchObject({ count: 1 });
    expect(facts(res.body, "memories", "status:quarantined")).toMatchObject({ count: 0 });
    expect(facts(res.body, "memories", "spaces")).toMatchObject({ space_personal: 1 });
    expect(facts(res.body, "memories", "types")).toMatchObject({ type_preference: 1 });
    expect(facts(res.body, "memories", "access")?.["last_accessed_at"]).toEqual(expect.any(String));
    expect(facts(res.body, "provenance", "source:conversation:trusted")).toMatchObject({ count: 1 });
    expect(facts(res.body, "provenance", "untrusted_active")).toMatchObject({ count: 0 });
    // Selve senterdataene (svarkonvoluttens `session_id` er forespørrerens egen): verken innhold, emne eller kildereferanse (økten er minnets `ref`).
    const report = JSON.stringify((res.body as { data: unknown }).data);
    for (const secret of ["jasminte", "eier.morgendrikk", sessionA]) expect(report, secret).not.toContain(secret);
  });

  flow.negative("en gjetning (lav sikkerhet) og et «faktum» eieren aldri sa blir karantene, ikke aktivt minne, og kommer aldri i en prompt", async () => {
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply(
      { type: "preference", subject: "eier.bakst", content: "Jeg liker kanelboller med rosiner.", confidence: 0.3 },
      { type: "semantic", subject: "eier.brenneri", content: "Kaffebrenneriet Ultramarin leverer 999 poser i uken.", confidence: 0.95 }
    ));
    const res = await deviceA.chat("jeg tror kanskje jeg liker kanelboller med rosiner");
    expect(res.status, res.text).toBe(200);
    const stored = await waitForItems(owner, 3);
    expect(stored).toHaveLength(3);
    const bySubject = new Map(stored.map((r) => [String(r["subject"]), r]));
    const guess = bySubject.get("eier.bakst") as Row;
    const invented = bySubject.get("eier.brenneri") as Row;
    expect(guess).toMatchObject({ status: "quarantined", trust_level: "trusted" });
    expect(invented).toMatchObject({ status: "quarantined", trust_level: "untrusted" });
    const sources = new Map((await system.rows.of("memory_sources", owner.tenantId)).map((s) => [s["source_id"], s]));
    expect(sources.get(invented["source_id"])).toMatchObject({ kind: "conversation", ref: `${sessionA}:quarantine`, trust_level: "untrusted" });
    const reasons = (await system.rows.audit(owner.tenantId))
      .filter((r) => r["type"] === "memory.add")
      .map((r) => r["payload"] as { memory_item_id: string; reason?: string });
    expect(reasons.find((p) => p.memory_item_id === guess["memory_item_id"])?.reason).toBe("low_confidence");
    expect(reasons.find((p) => p.memory_item_id === invented["memory_item_id"])?.reason).toBe("untraced_to_owner_text");
    // Ingen vektor for karantene: den kan ikke engang treffes av søket.
    const vectorRefs = (await system.rows.of("memory_vectors", owner.tenantId)).map((v) => v["ref_id"]);
    expect(vectorRefs).not.toContain(guess["memory_item_id"]);
    expect(vectorRefs).not.toContain(invented["memory_item_id"]);

    const call = await askInNewConversation(deviceA, "hva heter kaffebrenneriet, og liker jeg kanelboller?");
    expect(textOf(call)).not.toContain("Ultramarin");
    expect(textOf(call, "system")).not.toContain("rosiner");
    const center = await memoryCenter(deviceA);
    expect(facts(center.body, "memories", "status:quarantined")).toMatchObject({ count: 2 });
    expect(facts(center.body, "memories", "status:active")).toMatchObject({ count: 1 });
  }, 90_000);

  flow.negative("uten gyldig grant skrives ingenting til minnet og Minne-senteret avviser", async () => {
    const calls = await modelIdle(system);
    const before = (await items(owner)).length;
    const forged = await deviceA.chat("husk at jeg bytter til mynte hver kveld", { grant: "ikke-et-grant" });
    expect(forged.status).toBe(403);
    expect((await deviceA.post("/control/center", { grant_token: "ikke-et-grant", center: "memory" })).status).toBe(403);
    expect((await deviceA.post("/control/center", { center: "memory" })).status).not.toBe(200);
    expect(await modelIdle(system)).toBe(calls);
    expect((await items(owner)).length).toBe(before);
  }, 60_000);

  flow.tenantProbe("en annen tenant får verken eierens minne eller senter; hver tenant gjenfinner bare sitt eget", async () => {
    await modelIdle(system);
    const beforeB = system.vendors.model.chatCalls.length;
    system.vendors.model.script({ kind: "reply", text: ANSWER });
    const asked = await deviceB.chat(QUESTION);
    expect(asked.status, asked.text).toBe(200);
    const callsB = system.vendors.model.chatCalls.slice(beforeB);
    expect(callsB.length).toBeGreaterThan(0);
    for (const call of callsB) {
      expect(textOf(call)).not.toContain("jasminte");
      expect(memoryBlock(call)).toBe("");
    }
    expect((await memoryCenter(deviceB)).status).toBe(403);

    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject: "eier.morgendrikk", content: B_FACT, keywords: ["kaffe"] }));
    expect((await deviceB.chat(B_REMEMBER)).status).toBe(200);
    const mine = await waitForItems(tenantB, 1);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ tenant_id: tenantB.tenantId, owner_person_id: tenantB.personId, content: B_FACT, status: "active" });
    // Samme emne i to tenants er to rader, aldri en oppdatering av den andres.
    expect((await items(owner)).filter((r) => r["subject"] === "eier.morgendrikk")).toMatchObject([{ content: FACT, version: 1 }]);
    const asA = await askInNewConversation(deviceA, QUESTION);
    expect(memoryBlock(asA)).toContain(FACT);
    expect(textOf(asA)).not.toContain("sort kaffe");

    for (const table of ["memory_items", "memory_sources", "memory_episodes", "memory_vectors"]) {
      const seenByB = await runtimeRows(system, tenantB, table);
      const seenByA = await runtimeRows(system, owner, table);
      expect(seenByB.length, table).toBeGreaterThan(0);
      expect(seenByA.length, table).toBeGreaterThan(0);
      expect(seenByB.every((r) => r["tenant_id"] === tenantB.tenantId), table).toBe(true);
      expect(seenByA.every((r) => r["tenant_id"] === owner.tenantId), table).toBe(true);
    }
    await modelIdle(system);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`ME-01 timings ${JSON.stringify(system.timings)} modellkall=${system.vendors.model.callCount}`);
  }, 120_000);
});
