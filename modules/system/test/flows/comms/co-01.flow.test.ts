import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, sleep, until,
  type ApiHandle, type ModelCall, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * CO-01: eierens Telegram-chat inn -> samtalemotoren -> svar ut i samme chat. Ekte api-prosess (med Telegram-polleren), ekte Postgres under RLS, modell og Telegram Bot API i FakeWorld.
 * Flyten beviser koblingen: polleren henter meldingen (getUpdates med lagret offset), den server-side eier-autoriteten oppløser eierens identitet og økt, meldingen går i SAMME
 * samtalemotor som /chat (lagret med kanalen `telegram`, med historikk), og svaret sendes med `telegram.notify` gjennom Policy Gateway. Meldinger fra andre chatter, grupper
 * eller andre avsendere flytter offset uten å gi svar, modellkall, rader eller økt. Etter en omstart fortsetter polleren fra lagret offset og besvarer en melding sendt mens api
 * var nede nøyaktig én gang. Tokenet og chat-id-en er komponert i kjøretid og ikke leverandørformet.
 *
 * Flyten kan vare lenger enn et minutt (en omstart, to pollintervaller), så api-ets daglige jobber markeres som kjørt i dag (`settleDailySchedulers`, se runbook).
 */
const flow = defineFlow("CO-01");

const B_WEB_ID = "dev-co01-b-web";
const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = 42_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000);
const FOREIGN_CHAT_ID = TELEGRAM_CHAT_ID + 17;
const BOT_KEY = createHash("sha256").update(TELEGRAM_TOKEN).digest("hex").slice(0, 32);

const REPLY = "Jeg har notert det (sys-fake).";
const FIRST = `Hei, fortell meg noe hyggelig. sys-co01-first-${hex(4)}`;
const SECOND = `Takk, si litt mer om det du sa. sys-co01-second-${hex(4)}`;
const FOREIGN = `Hei fra en fremmed chat sys-co01-foreign-${hex(4)}`;
const GROUP = `Hei i en gruppe sys-co01-group-${hex(4)}`;
const OTHER_SENDER = `Hei fra en annen avsender sys-co01-sender-${hex(4)}`;
const WHILE_DOWN = `Sendt mens api var nede sys-co01-down-${hex(4)}`;
const B_MESSAGE = `Hei fra tenant B sys-co01-b-${hex(4)}`;

const payloadOf = (row: Row | undefined): Record<string, unknown> => (row?.["payload"] ?? {}) as Record<string, unknown>;

describe(`${flow.id} Telegram inn: eierens melding går gjennom samtalemotoren og besvares; fremmede chatter ignoreres`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let ownerSession = "";

  /** Neste Telegram-offset slik polleren har lagret det (0 før første behandling). */
  const pollOffset = async (): Promise<number> => {
    const res = await system.db.adminPool.query("SELECT next_offset FROM telegram_poll_state WHERE bot_key = $1", [BOT_KEY]);
    return res.rows.length === 0 ? 0 : Number((res.rows[0] as { next_offset: string | number }).next_offset);
  };
  /** Venter til polleren har flyttet offset forbi oppdateringen: da er den behandlet (eller bevisst forkastet), så «ingen svar» er et utfall og ikke en rase. */
  const handled = (updateId: number, timeoutMs = 40_000): Promise<number> =>
    until(`oppdatering ${updateId} behandlet`, async () => {
      const offset = await pollOffset();
      return offset > updateId ? offset : undefined;
    }, timeoutMs, 200);
  const sends = () => system.vendors.telegram.sent;
  const messagesOf = async (tenant: TenantSeed): Promise<Row[]> => system.rows.messages(tenant.tenantId);
  const sessionsOf = async (tenant: TenantSeed): Promise<Row[]> => system.rows.of("sessions", tenant.tenantId);
  const auditOf = async (tenant: TenantSeed, type: string): Promise<Row[]> => (await system.rows.audit(tenant.tenantId)).filter((r) => r["type"] === type);
  const telegramPolicy = async (): Promise<Row[]> => (await system.rows.policyDecisions(owner.tenantId)).filter((r) => r["tool_id"] === "telegram" && r["action"] === "notify");
  const modelCallsWith = (text: string): ModelCall[] => (system.vendors.model.chatCalls as ModelCall[]).filter((c) => c.messages.some((m) => m.role === "user" && String(m.content).includes(text)));
  /** Sendt av eieren i eierens private chat. */
  const fromOwner = (text: string) => system.vendors.telegram.enqueueUpdate({ chatId: TELEGRAM_CHAT_ID, fromId: TELEGRAM_CHAT_ID, text });
  /** Venter til antall modellkall har vært uendret i 2 s (minneuttrekket kjører etter svaret). */
  const modelIdle = async (): Promise<number> => {
    let last = -1;
    let since = Date.now();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const now = system.vendors.model.callCount;
      if (now !== last) {
        last = now;
        since = Date.now();
      } else if (Date.now() - since >= 2_000) {
        return now;
      }
      await sleep(100);
    }
    throw new Error("model_never_idle");
  };

  beforeAll(async () => {
    system = await System.create({ label: "co01" });
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    system.vendors.model.setDefault({ kind: "reply", text: REPLY });
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN,
        JARVIS_TELEGRAM_CHAT_ID: String(TELEGRAM_CHAT_ID),
        JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
        JARVIS_BACKGROUND_YIELD_MAX_MS: "0",
        JARVIS_POLICY_AUDIT_SINK: "db"
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("eierens melding går gjennom samtalemotoren og svaret sendes til samme chat via Policy Gateway", async () => {
    const update = fromOwner(FIRST);
    await handled(update.update_id);
    const sent = await until("telegram-svar", () => (sends().length > 0 ? sends() : undefined), 30_000, 200);
    expect(sent.map((s) => [s.chatId, s.text])).toEqual([[String(TELEGRAM_CHAT_ID), REPLY]]);
    // Meldingen nådde modellen (ikke bare en kvittering fra polleren).
    expect(modelCallsWith(FIRST).length).toBeGreaterThanOrEqual(1);

    const rows = (await messagesOf(owner)).filter((m) => m["content"] === FIRST || m["content"] === REPLY);
    expect(rows.map((m) => [m["role"], m["content"], m["channel"]])).toEqual([["user", FIRST, "telegram"], ["assistant", REPLY, "telegram"]]);
    ownerSession = String(rows[0]?.["session_id"]);
    expect(rows[1]?.["session_id"]).toBe(ownerSession);
    const session = (await sessionsOf(owner)).filter((s) => s["session_id"] === ownerSession);
    expect(session.map((s) => [s["person_id"], s["last_channel"], s["last_device_id"], s["status"]])).toEqual([[owner.personId, "telegram", "jarvis-core", "active"]]);
    const resolved = (await auditOf(owner, "identity.resolved")).filter((r) => r["session_id"] === ownerSession);
    expect(resolved.length).toBeGreaterThanOrEqual(1);
    expect(resolved[0]).toMatchObject({ decision: "ALLOW", person_id: owner.personId, device_id: "jarvis-core" });

    // Kanalbindingen i samtalegrafen er konfigurert av eieren (aldri utledet fra meldingen).
    const links = await system.rows.of("conversation_channel_links", owner.tenantId, { column: "channel", value: "telegram" });
    expect(links.map((l) => [l["channel_identifier"], l["match_method"], l["status"], l["created_by_person_id"]])).toEqual([[String(TELEGRAM_CHAT_ID), "owner_configured", "active", owner.personId]]);

    // Utsendingen gikk gjennom Policy Gateway og ble revidert.
    const policy = await until("policy telegram.notify", async () => {
      const found = await telegramPolicy();
      return found.length > 0 ? found : undefined;
    }, 20_000, 200);
    expect(policy.map((p) => [p["decision"], p["person_id"], p["process"]])).toEqual([["ALLOW", owner.personId, "api"]]);
    const executed = await until("audit tool.executed", async () => {
      const found = (await auditOf(owner, "tool.executed")).filter((r) => r["tool_id"] === "telegram" && r["action"] === "notify");
      return found.length > 0 ? found : undefined;
    }, 20_000, 200);
    expect(executed).toHaveLength(1);
    expect(payloadOf(executed[0])["policy_decision_id"]).toBe(policy[0]?.["decision_id"]);
  }, 90_000);

  flow.step("neste melding fortsetter samme samtale, og modellen får forrige tur som historikk", async () => {
    await modelIdle();
    const update = fromOwner(SECOND);
    await handled(update.update_id);
    await until("andre svar", () => (sends().length >= 2 ? sends() : undefined), 30_000, 200);
    expect(sends().map((s) => [s.chatId, s.text])).toEqual([[String(TELEGRAM_CHAT_ID), REPLY], [String(TELEGRAM_CHAT_ID), REPLY]]);
    const turn = modelCallsWith(SECOND)[0];
    expect(turn, "modellen fikk den andre meldingen").toBeDefined();
    const history = (turn as ModelCall).messages.map((m) => [m.role, String(m.content)]);
    expect(history.some(([role, content]) => role === "user" && String(content).includes(FIRST))).toBe(true);
    expect(history.some(([role, content]) => role === "assistant" && content === REPLY)).toBe(true);
    const second = (await messagesOf(owner)).filter((m) => m["content"] === SECOND);
    expect(second.map((m) => [m["role"], m["session_id"], m["channel"]])).toEqual([["user", ownerSession, "telegram"]]);
  }, 60_000);

  flow.negative("fremmed chat, gruppechat og fremmed avsender: ingen svar, ingen modellkall, ingen rader og ingen økt", async () => {
    await modelIdle();
    const before = {
      sends: sends().length,
      model: system.vendors.model.callCount,
      messages: (await messagesOf(owner)).length,
      sessions: (await sessionsOf(owner)).length,
      resolved: (await auditOf(owner, "identity.resolved")).length,
      links: (await system.rows.of("conversation_channel_links", owner.tenantId)).length,
      policy: (await telegramPolicy()).length
    };
    const foreign = system.vendors.telegram.enqueueUpdate({ chatId: FOREIGN_CHAT_ID, fromId: FOREIGN_CHAT_ID, text: FOREIGN });
    const group = system.vendors.telegram.enqueueUpdate({ chatId: TELEGRAM_CHAT_ID, fromId: TELEGRAM_CHAT_ID, text: GROUP, chatType: "group" });
    const sender = system.vendors.telegram.enqueueUpdate({ chatId: TELEGRAM_CHAT_ID, fromId: FOREIGN_CHAT_ID, text: OTHER_SENDER });
    expect([group.update_id, sender.update_id]).toEqual([foreign.update_id + 1, foreign.update_id + 2]);
    await handled(sender.update_id);
    await sleep(2_000);
    for (const text of [FOREIGN, GROUP, OTHER_SENDER]) {
      expect(modelCallsWith(text), text).toEqual([]);
      expect((await messagesOf(owner)).filter((m) => m["content"] === text), text).toEqual([]);
    }
    expect({
      sends: sends().length,
      model: system.vendors.model.callCount,
      messages: (await messagesOf(owner)).length,
      sessions: (await sessionsOf(owner)).length,
      resolved: (await auditOf(owner, "identity.resolved")).length,
      links: (await system.rows.of("conversation_channel_links", owner.tenantId)).length,
      policy: (await telegramPolicy()).length
    }).toEqual(before);
    expect(await messagesOf(tenantB)).toEqual([]);
  }, 60_000);

  flow.step("etter omstart brukes lagret offset: gamle meldinger besvares ikke på nytt, og en melding sendt mens api var nede besvares én gang", async () => {
    await modelIdle();
    const offset = await pollOffset();
    const sentBefore = sends().length;
    await api.proc.stop();
    const update = fromOwner(WHILE_DOWN);
    const requestsBefore = system.world.requests("telegram").length;
    await api.proc.start();
    await handled(update.update_id);
    await until("svar på meldingen sendt mens api var nede", () => (sends().length > sentBefore ? sends() : undefined), 30_000, 200);
    const firstPoll = system.world.requests("telegram").slice(requestsBefore).find((r) => r.path.endsWith("/getUpdates"));
    expect(firstPoll, "den nye prosessen pollet").toBeDefined();
    expect(new URLSearchParams(firstPoll?.query).get("offset")).toBe(String(offset));
    // To nye pollrunder uten flere svar: hver melding er besvart nøyaktig én gang.
    const polls = system.vendors.telegram.methods.filter((m) => m === "getUpdates").length;
    await until("to nye pollrunder", () => (system.vendors.telegram.methods.filter((m) => m === "getUpdates").length >= polls + 2 ? true : undefined), 30_000, 500);
    expect(sends()).toHaveLength(sentBefore + 1);
    const users = (await messagesOf(owner)).filter((m) => m["role"] === "user").map((m) => m["content"]);
    for (const text of [FIRST, SECOND, WHILE_DOWN]) expect(users.filter((c) => c === text), text).toHaveLength(1);
    const down = (await messagesOf(owner)).filter((m) => m["content"] === WHILE_DOWN);
    expect(down.map((m) => [m["channel"], m["session_id"]])).toEqual([["telegram", ownerSession]]);
    expect(await pollOffset()).toBe(update.update_id + 1);
  }, 120_000);

  flow.tenantProbe("tenant B ser aldri eierens Telegram-samtale, og Telegram skriver aldri til en annen tenant", async () => {
    const bWeb = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: B_WEB_ID, kind: "web_browser" });
    await bWeb.authorize({ channel: "web" });
    const res = await bWeb.chat(B_MESSAGE);
    expect(res.status).toBe(200);
    await modelIdle();
    const ownerTexts = [FIRST, SECOND, WHILE_DOWN];
    const visibleToB = await system.rows.visibleTo(tenantB.tenantId, "messages");
    expect(visibleToB.filter((m) => ownerTexts.includes(String(m["content"])) || m["channel"] === "telegram")).toEqual([]);
    expect(visibleToB.filter((m) => m["content"] === B_MESSAGE)).toHaveLength(1);
    expect(await system.rows.visibleTo(tenantB.tenantId, "conversation_channel_links")).toEqual([]);
    expect((await system.rows.visibleTo(owner.tenantId, "messages")).filter((m) => m["content"] === B_MESSAGE)).toEqual([]);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["audit_events", "messages", "sessions"]) expect(report.proven, table).toContain(table);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 90_000);
});
