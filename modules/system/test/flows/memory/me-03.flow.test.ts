import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type ModelCall, type Row, type TenantSeed
} from "../../../src/index.ts";
import { cloudWire, extractionReply, memoryBlock, modelIdle, runtimeRows, textOf, type ScriptedCandidate } from "../../support/memory-flow.ts";

/**
 * ME-03: et helseminne holdes unna skymodellen, men brukes av den lokale, og den samme beskyttelsen gjelder tale- og Telegram-kanalen (kanalregelen). Ekte api-prosess med
 * BÅDE en skynøkkel (OpenAI-kompatibel wire i FakeWorld, først i chat-kjeden) og en lokal modell, ekte Telegram-poller og ekte Postgres under RLS. Verktøyrute til
 * Anthropic er AV (`JARVIS_TOOL_TURN_MODEL=off`): den verten er ikke modellert i FakeWorld, så den ruten er IKKE bevist her.
 *
 * Bevist: porten er selektiv (vanlig prat og et ufarlig minne går til sky); helsefaktum, uttrekk og spørsmål går kun lokalt; et nøytralt spørsmål som henter
 * helseminnet holdes lokalt; eierens eksplisitte sky-valg nektes; på tale og Telegram får verken modellen (heller ikke den lokale) helseminnet, mens det ufarlige
 * minnet fortsatt brukes; på tale og Telegram (samme sesjon som web) holdes også helsehistorikken ute; på web er det der fortsatt. Ingen byte på skytråden og ingen logg
 * inneholder helsemarkøren.
 */
const flow = defineFlow("ME-03");

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = 43_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000);
const BOT_KEY = createHash("sha256").update(TELEGRAM_TOKEN).digest("hex").slice(0, 32);
const CLOUD_HOST = "api.openai.com";

/** Syntetisk helsefaktum: «sysmedol» er markøren som aldri skal stå på skytråden, i en logg eller i et kall på tale/Telegram. */
const HEALTH_MARK = "sysmedol";
const HEALTH_REMEMBER = "husk at jeg tar sysmedol mot migrene hver morgen";
const HEALTH_FACT = "Jeg tar sysmedol mot migrene hver morgen.";
/** Ufarlig faktum i samme samtale: det positive motstykket (porten er selektiv og kanalregelen skjuler ikke alt). */
const TEA_MARK = "jasminte";
const TEA_REMEMBER = "husk at jeg drikker grønn jasminte hver morgen";
const TEA_FACT = "Jeg drikker grønn jasminte hver morgen.";

/** Et nøytralt spørsmål som treffer begge minnene, ett som bare treffer det ufarlige, og ett som selv er et helsespørsmål. */
const BOTH = "hva gjør jeg hver morgen?";
const TEA_QUESTION = "hva slags te drikker jeg?";
const HEALTH_QUESTION = "hva tar jeg mot migrene?";
const ANSWER = "Notert (sys-fake).";
/** Den nøytrale linjen utenfor eierens kanaler. */
const HIDDEN_NOTE = "kan være utelatt på denne kanalen";
/** Linjen når historikkrader er utelatt på kanalen. */
const HIDDEN_HISTORY_NOTE = "Noen tidligere meldinger i samtalen vises ikke på denne kanalen";
const HEALTH_LOG = "jeg har tatt sysmedol mot migrene to ganger i dag";

describe(`${flow.id} helseminnet når aldri skymodellen, brukes lokalt, og hentes ikke på tale eller Telegram`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  let healthItemId = "";

  const chatCallsSince = (before: number): ModelCall[] => system.vendors.model.chatCalls.slice(before) as ModelCall[];
  const hosts = (calls: readonly ModelCall[]): Array<string | null> => calls.map((c) => c.host);
  const items = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("memory_items", tenant.tenantId);
  const waitForItem = (subject: string): Promise<Row> =>
    until(`minne ${subject}`, async () => (await items(owner)).find((r) => r["subject"] === subject), 30_000, 200);

  /** Én chat-tur: venter til tidligere uttrekk er ferdig, legger eventuelle uttrekkssvar i kø og returnerer chat-kallene (ikke uttrekket) turen ga. */
  async function say(message: string, options: { extract?: ScriptedCandidate[]; provider?: string; device?: OwnerDevice } = {}): Promise<{ body: Record<string, unknown>; calls: ModelCall[] }> {
    await modelIdle(system);
    if (options.extract) system.vendors.model.scriptStructured(extractionReply(...options.extract));
    const before = system.vendors.model.chatCalls.length;
    const res = await (options.device ?? deviceA).chat(message, options.provider === undefined ? {} : { provider: options.provider });
    expect(res.status, res.text).toBe(200);
    return { body: res.body as Record<string, unknown>, calls: chatCallsSince(before) };
  }
  async function newConversation(): Promise<void> {
    const reset = await say("ny samtale");
    expect(reset.body).toMatchObject({ routed: "fast" });
    expect(reset.calls).toEqual([]);
  }

  /**
   * Telegram: melding inn fra eieren; venter til polleren har behandlet den og svaret er sendt. Den fake modellen gjentar linjene den fikk som nevner en av markørene,
   * så det som sendes på Telegram viser hva modellen så. Returnerer modellkallet som fikk meldingen og svaret som gikk ut.
   */
  async function viaTelegram(text: string): Promise<{ call: ModelCall; reply: string }> {
    await modelIdle(system);
    system.vendors.model.script({ kind: "reply", text: ANSWER, echoLines: [HEALTH_MARK, TEA_MARK] });
    const before = system.vendors.model.chatCalls.length;
    const sentBefore = system.vendors.telegram.sent.length;
    const update = system.vendors.telegram.enqueueUpdate({ chatId: TELEGRAM_CHAT_ID, fromId: TELEGRAM_CHAT_ID, text });
    await until(`telegram ${update.update_id} behandlet`, async () => {
      const res = await system.db.adminPool.query("SELECT next_offset FROM telegram_poll_state WHERE bot_key = $1", [BOT_KEY]);
      return res.rows.length > 0 && Number((res.rows[0] as { next_offset: string }).next_offset) > update.update_id ? true : undefined;
    }, 45_000, 200);
    const sent = await until("telegram-svar", () => (system.vendors.telegram.sent.length > sentBefore ? system.vendors.telegram.sent.slice(sentBefore) : undefined), 30_000, 200);
    expect(sent).toHaveLength(1);
    const reply = String(sent[0]?.text);
    expect(reply).not.toContain(HEALTH_MARK);
    const calls = chatCallsSince(before).filter((c) => textOf(c, "user").includes(text));
    expect(calls, text).toHaveLength(1);
    return { call: calls[0] as ModelCall, reply };
  }

  beforeAll(async () => {
    system = await System.create({ label: "me03" });
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    // Helseinnholdet skal heller aldri havne i api-loggene (kanarifugl på markøren).
    system.scanner.addCanary("health_marker", HEALTH_MARK);
    system.vendors.model.setDefault({ kind: "reply", text: ANSWER });
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        OPENAI_API_KEY: ["sys", "me03", "only"].join("-"),
        JARVIS_CHAT_CANDIDATES: "openai,gemma_local",
        JARVIS_TOOL_TURN_MODEL: "off",
        JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
        JARVIS_BACKGROUND_YIELD_MAX_MS: "0",
        JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN,
        JARVIS_TELEGRAM_CHAT_ID: String(TELEGRAM_CHAT_ID)
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-me03-a", kind: "web_browser" });
    await deviceA.authorize({ channel: "web" });
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-me03-b" });
    await deviceB.authorize();
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("kontroll: vanlig prat og et ufarlig minne går til skymodellen (porten er selektiv, skyen er ikke bare avstengt)", async () => {
    const general = await say("hva er hovedstaden i Norge?");
    expect(general.body).toMatchObject({ routed: "model", reply: ANSWER });
    expect(hosts(general.calls)).toEqual([CLOUD_HOST]);
    const stored = await say(TEA_REMEMBER, { extract: [{ type: "preference", subject: "eier.morgendrikk", content: TEA_FACT, keywords: ["jasminte", "te"] }] });
    expect(hosts(stored.calls)).toEqual([CLOUD_HOST]);
    expect(await waitForItem("eier.morgendrikk")).toMatchObject({ content: TEA_FACT, status: "active", sensitivity: "normal" });
    await newConversation();
    const tea = await say(TEA_QUESTION);
    expect(hosts(tea.calls)).toEqual([CLOUD_HOST]);
    expect(memoryBlock(tea.calls[0])).toContain(TEA_FACT);
  }, 90_000);

  flow.step("helsefaktumet tas kun av den lokale modellen (svar og uttrekk), lagres som «special» og meldingen merkes begrenset", async () => {
    await modelIdle(system);
    const before = system.vendors.model.calls.length;
    const turn = await say(HEALTH_REMEMBER, { extract: [{ type: "semantic", subject: "eier.medisin", content: HEALTH_FACT, keywords: [HEALTH_MARK, "migrene"] }] });
    expect(turn.body).toMatchObject({ routed: "model", reply: ANSWER });
    expect(turn.calls.map((c) => [c.identity, c.host])).toEqual([["gemma-local", null]]);
    const item = await waitForItem("eier.medisin");
    expect(item).toMatchObject({ content: HEALTH_FACT, status: "active", trust_level: "trusted", sensitivity: "special", owner_person_id: owner.personId, space: "personal" });
    healthItemId = String(item["memory_item_id"]);
    await modelIdle(system);
    const extractions = system.vendors.model.calls.slice(before).filter((c) => c.structured);
    expect(extractions.map((c) => [c.identity, c.host])).toEqual([["gemma-local", null]]);
    const message = (await system.rows.messages(owner.tenantId)).find((m) => m["content"] === HEALTH_REMEMBER);
    // `turn_restricted` merkes uansett begrenset-vakten: det er den raden kanalregelen for historikken bruker.
    expect(message).toMatchObject({ turn_restricted: true });
  }, 90_000);

  flow.step("i en ny samtale på web får den lokale modellen helseminnet; skymodellen kalles ikke", async () => {
    await newConversation();
    const turn = await say(HEALTH_QUESTION);
    expect(hosts(turn.calls)).toEqual([null]);
    expect(memoryBlock(turn.calls[0])).toContain(HEALTH_FACT);
  }, 90_000);

  flow.step("etter at helsemeldingene har falt ut av samtalevinduet går det ufarlige spørsmålet til sky uten helseminnet, og et nøytralt spørsmål som henter det holdes lokalt", async () => {
    await newConversation();
    await say("hva er høyeste fjellet i Norge?");
    await say("og hvor dyp er den dypeste innsjøen?");
    const tea = await say(TEA_QUESTION);
    expect(hosts(tea.calls)).toEqual([CLOUD_HOST]);
    expect(memoryBlock(tea.calls[0])).toContain(TEA_FACT);
    expect(textOf(tea.calls[0])).not.toContain(HEALTH_MARK);
    // Nå henter søket helseminnet: hele forespørselen blir begrenset og går lokalt, selv om spørsmålet er nøytralt.
    const both = await say(BOTH);
    expect(hosts(both.calls)).toEqual([null]);
    expect(memoryBlock(both.calls[0])).toContain(HEALTH_FACT);
    expect(memoryBlock(both.calls[0])).toContain(TEA_FACT);
  }, 120_000);

  flow.negative("eierens eksplisitte valg av skymodell for et helsespørsmål nektes uten skykall", async () => {
    await newConversation();
    const turn = await say(HEALTH_QUESTION, { provider: "openai" });
    expect(turn.body).toMatchObject({ routed: "blocked" });
    expect(String(turn.body["reply"])).toMatch(/^Dette kan bare besvares av en lokal modell/);
    expect(turn.calls).toEqual([]);
    // Den ene (forventede) logglinjen for nektelsen: vises FØR den tillates (en tillatelse skal aldri skjule en tom detektor), og kun med nøyaktig denne feilteksten.
    const lines = await until("pcfix2-linjen", async () => {
      const found = (await system.startupFailures()).filter((line) => line.includes('"pcfix2_restricted_turn_no_local_model"'));
      return found.length > 0 ? found : undefined;
    }, 10_000, 250);
    expect(lines).toHaveLength(1);
    const error = (JSON.parse(String(lines[0]).slice(String(lines[0]).indexOf("{"))) as { error: string }).error;
    expect(error).toContain("override_sensitivity_blocked");
    system.allowStderr({ msg: "pcfix2_restricted_turn_no_local_model", match: { error }, reason: "eieren ba eksplisitt om en skymodell for et helsespørsmål: nektelsen logges, ingen skykall" });
  }, 60_000);

  flow.negative("talekanalen får verken helseminnet eller helsehistorikken (heller ikke lokalt), men bruker det ufarlige minnet og får de nøytrale linjene", async () => {
    await newConversation();
    // Helsehistorikk skrevet på web etter grensen: på web ser modellen den (positiv kontroll, så «skjult» ikke er tomt).
    await say(HEALTH_LOG);
    const onWeb = await say("hva sa jeg nettopp?");
    expect(hosts(onWeb.calls)).toEqual([null]);
    expect(textOf(onWeb.calls[0], "user")).toContain(HEALTH_LOG);
    await deviceA.authorize({ channel: "voice" });
    const both = await say(BOTH);
    expect(both.calls).toHaveLength(1);
    expect(textOf(both.calls[0])).not.toContain(HEALTH_MARK);
    expect(textOf(both.calls[0])).not.toContain("migrene");
    expect(memoryBlock(both.calls[0])).toContain(TEA_FACT);
    expect(textOf(both.calls[0], "system")).toContain(HIDDEN_NOTE);
    expect(textOf(both.calls[0], "system")).toContain(HIDDEN_HISTORY_NOTE);
    // Selv når spørsmålet i seg selv er et helsespørsmål (lokal modell), hentes ikke minnet på tale.
    const health = await say(HEALTH_QUESTION);
    expect(hosts(health.calls)).toEqual([null]);
    expect(textOf(health.calls[0])).not.toContain(HEALTH_MARK);
    expect(textOf(health.calls[0], "system")).toContain(HIDDEN_NOTE);
  }, 90_000);

  flow.negative("Telegram får ikke helseminnet (heller ikke lokalt), men bruker det ufarlige minnet, og svaret inneholder ingen helsedata", async () => {
    // Telegram deler sesjonen med web og tale (én aktiv sesjon per person), så web-historikken med helseopplysningen er med i samtalen og holdes ute også her.
    const both = await viaTelegram(BOTH);
    // Positiv kontroll for svaret: det ufarlige minnet nådde modellen og ses i det som ble sendt, så fraværet av helsemarkøren der betyr noe.
    expect(both.reply).toContain(TEA_MARK);
    expect(textOf(both.call)).not.toContain(HEALTH_MARK);
    expect(memoryBlock(both.call)).toContain(TEA_FACT);
    expect(textOf(both.call, "system")).toContain(HIDDEN_NOTE);
    expect(textOf(both.call, "system")).toContain(HIDDEN_HISTORY_NOTE);
    const health = await viaTelegram(HEALTH_QUESTION);
    expect(health.call.host).toBeNull();
    expect(textOf(health.call)).not.toContain(HEALTH_MARK);
    expect(textOf(health.call, "system")).toContain(HIDDEN_NOTE);
  }, 120_000);

  flow.step("tilbake på web er helseminnet der fortsatt: kanalen skjulte det, det er ikke slettet", async () => {
    await deviceA.authorize({ channel: "web" });
    await newConversation();
    const turn = await say(HEALTH_QUESTION);
    expect(hosts(turn.calls)).toEqual([null]);
    expect(memoryBlock(turn.calls[0])).toContain(HEALTH_FACT);
    expect(textOf(turn.calls[0], "system")).not.toContain(HIDDEN_NOTE);
    expect((await items(owner)).find((r) => r["memory_item_id"] === healthItemId)).toMatchObject({ status: "active" });
  }, 90_000);

  flow.tenantProbe("en annen tenant får aldri eierens minner, verken i skyen eller lokalt, og hele skytråden og alle logger er rene for helsemarkøren", async () => {
    for (const question of [BOTH, HEALTH_QUESTION, TEA_QUESTION]) {
      const turn = await say(question, { device: deviceB });
      expect(turn.calls.length, question).toBeGreaterThan(0);
      for (const call of turn.calls) {
        expect(textOf(call), question).not.toContain(HEALTH_MARK);
        expect(textOf(call), question).not.toContain(TEA_MARK);
        expect(memoryBlock(call), question).toBe("");
      }
    }
    for (const table of ["memory_items", "memory_sources", "memory_episodes", "memory_vectors"]) {
      expect((await runtimeRows(system, tenantB, table)).filter((r) => r["tenant_id"] !== tenantB.tenantId), table).toEqual([]);
      expect((await runtimeRows(system, owner, table)).length, table).toBeGreaterThan(0);
    }
    await modelIdle(system);
    expect((await system.rows.isolationReport([owner.tenantId, tenantB.tenantId])).violations).toEqual([]);

    // Bevis på wiren: skytråden fikk ekte kall (med det ufarlige minnet), men aldri noe fra helsefaktumet - verken i chat, uttrekk eller sammendrag.
    const cloud = cloudWire(system);
    expect(cloud).toContain(TEA_MARK);
    expect(cloud).not.toContain(HEALTH_MARK);
    expect(cloud).not.toContain("migrene");

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`ME-03 timings ${JSON.stringify(system.timings)} modellkall=${system.vendors.model.callCount} skykall=${system.world.requests("model").filter((r) => r.originalHost !== null).length}`);
  }, 120_000);
});
