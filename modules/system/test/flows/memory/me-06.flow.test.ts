import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type ModelCall, type ModelMessage, type Row, type TenantSeed
} from "../../../src/index.ts";
import { extractionReply, memoryBlock, modelIdle } from "../../support/memory-flow.ts";

/**
 * ME-06: dashbordets minneforslag (`POST /memory/proposals`): karanteneforslag (fra samtaleuttrekket og fra modellens `memory.propose`) listes, og eierens godkjenning
 * eller avvisning endrer `memory_items.status` slik at gjenfinningen følger valget. Ekte api-prosess mot ekte Postgres (RLS); modellen er FakeWorld.
 *
 * Bevist: et forslag er verken aktivt eller gjenfinnbart før godkjenning; godkjent forslag blir aktivt og kommer i neste samtales minneblokk, avvist forslag blir
 * trukket og kommer aldri; et avgjort forslag kan ikke avgjøres på nytt; modellen har ikke godkjenningsverktøy; godkjenning kan ikke gis over tale eller Telegram (403 med årsak, revidert);
 * en annen tenant kan verken se eller godkjenne eierens forslag.
 */
const flow = defineFlow("ME-06");

const ROUTE = "/memory/proposals";
const TEA_TALK = "Jeg lurer på om jeg skal begynne med grønn jasminte om morgenen.";
const TEA_FACT = "Jeg drikker grønn jasminte om morgenen.";
const MOUNTAIN_TALK = "Kan du foreslå et minne om fjellene jeg liker?";
const MOUNTAIN_FACT = "Eieren liker Galdhøpiggen best.";
const BOAT_TALK = "Jeg har tenkt litt på å kjøpe en seilbåt.";
const BOAT_FACT = "Jeg har tenkt på å kjøpe en seilbåt.";
const B_TALK = "Jeg lurer på om jeg skal begynne med sort kaffe om morgenen.";
const B_FACT = "Jeg drikker sort kaffe om morgenen.";
const QUESTION = "hva vet du om morgenen min, fjellet mitt og båten?";
const ANSWER = "Ok (sys-fake).";

interface Proposal {
  readonly memory_item_id: string;
  readonly subject: string;
  readonly content: string;
  readonly total_open: number;
}

describe(`${flow.id} eieren godkjenner eller avviser karanteneforslag, og gjenfinningen følger valget`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  let telegramDevice: OwnerDevice;
  const ids: Record<string, string> = {};

  const items = (tenant: TenantSeed = owner): Promise<Row[]> => system.rows.of("memory_items", tenant.tenantId);
  const item = async (id: string, tenant: TenantSeed = owner): Promise<Row | undefined> => (await items(tenant)).find((r) => r["memory_item_id"] === id);
  const state = async (): Promise<unknown[]> => (await items()).map((r) => [r["memory_item_id"], r["status"], r["trust_level"]]).sort();
  const vectorsFor = async (id: string): Promise<Row[]> => (await system.rows.of("memory_vectors", owner.tenantId)).filter((v) => v["ref_id"] === id);
  const audit = async (type: string): Promise<string[]> =>
    (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === type).map((r) => String((r["payload"] as { memory_item_id?: string }).memory_item_id));
  const proposals = async (device: OwnerDevice, action: string, parameters: Record<string, unknown> = {}) =>
    device.post(ROUTE, { grant_token: device.grantToken, action, parameters });
  const list = async (device: OwnerDevice): Promise<Proposal[]> => {
    const res = await proposals(device, "list_proposals");
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: Proposal[] }).data;
  };
  const decide = async (device: OwnerDevice, action: string, id: string): Promise<boolean> => {
    const res = await proposals(device, action, { memory_item_id: id });
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: { done: boolean } }).data.done;
  };

  /** Ett forslag fra samtaleuttrekket med lav konfidens (havner i karantene). */
  async function extracted(device: OwnerDevice, message: string, subject: string, content: string, tenant: TenantSeed): Promise<Row> {
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject, content, confidence: 0.3 }));
    const res = await device.chat(message);
    expect(res.status, res.text).toBe(200);
    return until(`forslag ${subject}`, async () => (await items(tenant)).find((r) => r["subject"] === subject), 30_000, 200);
  }

  /** Spørsmålet etter «ny samtale»: minneblokken modellen får. */
  async function askedBlock(device: OwnerDevice): Promise<string> {
    await modelIdle(system);
    expect((await device.chat("ny samtale")).body).toMatchObject({ routed: "fast" });
    const before = system.vendors.model.chatCalls.length;
    const res = await device.chat(QUESTION);
    expect(res.status, res.text).toBe(200);
    const call = system.vendors.model.chatCalls[before] as ModelCall;
    expect(call.messages.filter((m) => m.role === "user").at(-1)?.content).toBe(QUESTION);
    return memoryBlock(call);
  }

  beforeAll(async () => {
    system = await System.create({ label: "me06" });
    system.vendors.model.setDefault({ kind: "reply", text: ANSWER });
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
        JARVIS_BACKGROUND_YIELD_MAX_MS: "0",
        JARVIS_TOOL_TURN_MODEL: "off"
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-me06-a", kind: "web_browser" });
    await deviceA.authorize({ channel: "web" });
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-me06-b" });
    await deviceB.authorize();
    telegramDevice = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-me06-tg", kind: "telegram_gateway" });
    await telegramDevice.authorize({ channel: "telegram" });
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("forslag fra samtaleuttrekket og fra modellens propose-verktøy ligger i listen og er verken aktive eller gjenfinnbare", async () => {
    ids["tea"] = String((await extracted(deviceA, TEA_TALK, "eier.morgendrikk", TEA_FACT, owner))["memory_item_id"]);

    await modelIdle(system);
    system.vendors.model.script(
      { kind: "tool_calls", calls: [{ name: "suggest_memory", arguments: { subject: "eier.favorittfjell", content: MOUNTAIN_FACT, type: "preference" } }] },
      { kind: "reply", text: "Foreslått (sys-fake)." }
    );
    const before = system.vendors.model.chatCalls.length;
    const res = await deviceA.chat(MOUNTAIN_TALK);
    expect(res.status, res.text).toBe(200);
    const turn = system.vendors.model.chatCalls.slice(before) as ModelCall[];
    expect(turn[0]?.tools).toContain("suggest_memory");
    const reply = (turn[1]?.messages ?? []).filter((m: ModelMessage) => m.role === "tool").at(-1);
    expect(String(reply?.content)).toContain('"success":true');
    const mountain = await until("forslaget", async () => (await items()).find((r) => r["subject"] === "eier.favorittfjell"), 30_000, 200);
    ids["mountain"] = String(mountain["memory_item_id"]);

    const open = await list(deviceA);
    expect(open.map((p) => [p.subject, p.content]).sort()).toEqual([["eier.favorittfjell", MOUNTAIN_FACT], ["eier.morgendrikk", TEA_FACT]]);
    expect(open.map((p) => p.total_open)).toEqual([2, 2]);
    // Lav konfidens fra eierens egen samtale beholder kildens tillit; modellens eget forslag er ubetrodd. Begge er i karantene, uten vektor.
    for (const [id, trust] of [[ids["tea"], "trusted"], [ids["mountain"], "untrusted"]] as const) {
      expect(await item(id as string)).toMatchObject({ status: "quarantined", trust_level: trust, tenant_id: owner.tenantId, owner_person_id: owner.personId });
      expect(await vectorsFor(id as string)).toEqual([]);
    }
    const block = await askedBlock(deviceA);
    expect(block).not.toContain(TEA_FACT);
    expect(block).not.toContain(MOUNTAIN_FACT);
  }, 120_000);

  flow.step("godkjent forslag blir aktivt og gjenfinnes i neste samtale, avvist forslag trekkes og gjenfinnes aldri", async () => {
    expect(await decide(deviceA, "approve_proposal", ids["tea"] as string)).toBe(true);
    expect(await decide(deviceA, "reject_proposal", ids["mountain"] as string)).toBe(true);
    expect(await item(ids["tea"] as string)).toMatchObject({ status: "active", trust_level: "internal" });
    expect((await vectorsFor(ids["tea"] as string)).length).toBe(1);
    const rejected = await item(ids["mountain"] as string);
    expect(rejected).toMatchObject({ status: "invalidated" });
    expect(rejected?.["valid_to"]).not.toBeNull();
    expect(await vectorsFor(ids["mountain"] as string)).toEqual([]);
    expect(await audit("memory.promoted")).toEqual([ids["tea"]]);
    expect(await audit("memory.rejected")).toEqual([ids["mountain"]]);
    expect(await list(deviceA)).toEqual([]);

    const block = await askedBlock(deviceA);
    expect(block).toContain(TEA_FACT);
    expect(block).not.toContain(MOUNTAIN_FACT);
  }, 90_000);

  flow.negative("et avgjort forslag kan ikke avgjøres på nytt, ukjente handlinger og falske grant nektes, og modellen har ikke godkjenningsverktøy", async () => {
    const boat = await extracted(deviceA, BOAT_TALK, "eier.seilbaat", BOAT_FACT, owner);
    ids["boat"] = String(boat["memory_item_id"]);
    const before = await state();

    expect(await decide(deviceA, "approve_proposal", ids["tea"] as string)).toBe(false);
    expect(await decide(deviceA, "approve_proposal", ids["mountain"] as string)).toBe(false);
    expect(await decide(deviceA, "reject_proposal", ids["tea"] as string)).toBe(false);
    expect(await decide(deviceA, "approve_proposal", "mem-finnes-ikke")).toBe(false);
    const wrongAction = await proposals(deviceA, "promote_quarantined", { memory_item_id: ids["boat"] });
    expect([wrongAction.status, (wrongAction.body as { reason?: string }).reason]).toEqual([400, "action_not_allowed"]);
    expect((await deviceA.post(ROUTE, { grant_token: "ikke-et-grant", action: "approve_proposal", parameters: { memory_item_id: ids["boat"] } })).status).toBe(403);
    expect(await state()).toEqual(before);

    // Modellen har ikke godkjenningsverktøyene: et forsøk fra en tur gir en feilkonvolutt og endrer ingenting.
    await modelIdle(system);
    system.vendors.model.script(
      { kind: "tool_calls", calls: [{ name: "memory__approve_proposal", arguments: { memory_item_id: ids["boat"] } }] },
      { kind: "reply", text: ANSWER }
    );
    const first = system.vendors.model.chatCalls.length;
    expect((await deviceA.chat("Godkjenn forslaget om båten i minnet mitt.")).status).toBe(200);
    const turn = system.vendors.model.chatCalls.slice(first) as ModelCall[];
    expect(turn[0]?.tools.filter((tool) => /approve_proposal|reject_proposal|list_proposals/.test(tool))).toEqual([]);
    const reply = (turn[1]?.messages ?? []).filter((m: ModelMessage) => m.role === "tool").at(-1);
    expect(String(reply?.content)).toContain('"success":false');
    expect(await item(ids["boat"] as string)).toMatchObject({ status: "quarantined" });
    expect(await audit("memory.promoted")).toEqual([ids["tea"]]);
  }, 120_000);

  flow.negative("tale og Telegram kan ikke godkjenne: 403 med årsak, forslaget blir stående og avslaget revideres", async () => {
    await modelIdle(system);
    const before = await state();
    await deviceA.authorize({ channel: "voice" });
    for (const [device, channel] of [[deviceA, "voice"], [telegramDevice, "telegram"]] as const) {
      const res = await proposals(device, "approve_proposal", { memory_item_id: ids["boat"] });
      expect([res.status, res.body], channel).toEqual([403, { error: "tool_denied", reason: `written_surface_required:channel_${channel}_not_allowed` }]);
    }
    await deviceA.authorize({ channel: "web" });

    expect(await state()).toEqual(before);
    expect(await item(ids["boat"] as string)).toMatchObject({ status: "quarantined" });
    expect(await vectorsFor(ids["boat"] as string)).toEqual([]);
    expect(await audit("memory.promoted")).toEqual([ids["tea"]]);
    const denied = (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "tool.denied" && String(r["reason"]).startsWith("written_surface_required:"));
    expect(denied.map((r) => r["reason"])).toEqual(["written_surface_required:channel_voice_not_allowed", "written_surface_required:channel_telegram_not_allowed"]);
  }, 60_000);

  flow.tenantProbe("en annen tenant ser ikke eierens forslag og kan ikke godkjenne dem, men avgjør sine egne", async () => {
    expect(await list(deviceB)).toEqual([]);
    expect(await decide(deviceB, "approve_proposal", ids["boat"] as string)).toBe(false);
    expect(await decide(deviceB, "reject_proposal", ids["boat"] as string)).toBe(false);
    expect(await item(ids["boat"] as string)).toMatchObject({ status: "quarantined" });

    const own = await extracted(deviceB, B_TALK, "eier.morgendrikk", B_FACT, tenantB);
    expect((await list(deviceB)).map((p) => p.content)).toEqual([B_FACT]);
    expect((await list(deviceA)).map((p) => p.content)).toEqual([BOAT_FACT]);
    expect(await decide(deviceB, "approve_proposal", String(own["memory_item_id"]))).toBe(true);
    expect(await item(String(own["memory_item_id"]), tenantB)).toMatchObject({ status: "active", tenant_id: tenantB.tenantId });
    const block = await askedBlock(deviceB);
    expect(block).toContain(B_FACT);
    expect(block).not.toContain(TEA_FACT);
    await modelIdle(system);
    expect((await system.rows.isolationReport([owner.tenantId, tenantB.tenantId])).violations).toEqual([]);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`ME-06 timings ${JSON.stringify(system.timings)} modellkall=${system.vendors.model.callCount}`);
  }, 120_000);
});
