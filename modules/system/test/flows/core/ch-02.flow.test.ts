import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, readTrace, sleep, until, type ApiHandle, type Row, type TenantSeed } from "../../../src/index.ts";

/**
 * CH-02: /chat fritekst -> ModelGateway -> modell-HTTP (OpenAI-kompatibel wire mot FakeWorld) -> svar lagret -> cost_events + trace;
 * månedsbudsjettets hardgrense (3 000 kr) nekter nye modellkall. Ekte api-prosess, baseline + `JARVIS_GEMMA_LOCAL_URL` (den lokale modellen
 * peker på FakeWorld). Kryss-tenant: budsjett og kostnadsrader er per tenant.
 */
const flow = defineFlow("CH-02");

const DEVICE_A = "dev-ch02-a";
const DEVICE_B = "dev-ch02-b";
const REPLY = "Hei! Jeg er Charlie (sys-fake).";
const STREAMED = "Hovedstaden i Norge er Oslo (sys-fake).";
const HARD_LIMIT_ORE = 300_000; // standard hardgrense (3 000 kr) i BudgetGuard: ingen flagg endres
const APPROVAL_TEST_ORE = 250_000; // mellom godkjenningsnivået (2 000 kr) og hardgrensen

async function costRows(system: System, tenantId: string, purpose: string): Promise<Row[]> {
  return (await system.rows.cost(tenantId)).filter((r) => r["purpose"] === purpose);
}

/**
 * Minneuttrekket for en nektet melding er også et modellkall (formål EXTRACT) og nektes av samme budsjettvakt. Api-ets fire-and-forget-løkke logger det som
 * feillinjen `conversation_memory_ingest_failed`; `error` er budsjettvaktens egen melding. Venter (med tak) til linjen med `needle` finnes og gir den.
 */
async function ingestDenied(system: System, needle: RegExp): Promise<string[]> {
  return until("memory_ingest_denied_by_budget", async () => {
    const lines = (await system.startupFailures()).filter((line) => line.includes('"conversation_memory_ingest_failed"') && needle.test(line));
    return lines.length > 0 ? lines : undefined;
  }, 10_000, 250);
}

/** Ett felt i en logglinje fra `startupFailures()` (formen er `<prosess>: {json}`). */
function fieldOf(line: string | undefined, field: string): string {
  if (line === undefined) throw new Error("ingen_logglinje");
  return String((JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>)[field]);
}

/** `error`-feltet i en logglinje. */
function errorOf(line: string | undefined): string {
  return fieldOf(line, "error");
}

/**
 * Minneuttrekket kjører fire-and-forget etter svaret: vent til antall modellkall har vært stabilt i 1,5 s (poll hvert 100 ms, tak 20 s), så tellingen ikke skifter
 * under en sjekk. Også det stille vinduet for negative påstander («ingen modellkall etter en nektet forespørsel»): det utelukker kall innenfor vinduet, men kan
 * aldri bevise at et kall ikke kommer senere (runbook §7, «Kjente hull (tid)»). Der en positiv hendelse finnes, venter flyten på den først.
 */
async function settled(system: System): Promise<number> {
  let last = -1;
  let stableSince = Date.now();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const now = system.vendors.model.callCount;
    if (now !== last) {
      last = now;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= 1_500) {
      return now;
    }
    await sleep(100);
  }
  throw new Error(`modellkallene ble aldri stabile (siste: ${last})`);
}

describe(`${flow.id} fritekst via modell-HTTP, kostnad og budsjettgrense`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  let sessionA = "";

  beforeAll(async () => {
    system = await System.create({ label: "ch02" });
    // Prioritetsgrinden (chat først) er AV: med standard 4 s stillhet parkeres minneuttrekket bak hver chat-tur (opptil 90 s) og slippes først når det har vært
    // stille, så antall modellkall ville avhengt av tid, og en nektet melding fikk sin feillinje først mange sekunder senere (eller aldri før flyten sluttet).
    // Uten grinden kommer uttrekket rett etter svaret, og de stille vinduene under ser alle kall en melding fører med seg. Grinden selv er ikke bevist her.
    api = await system.startApi({ flags: { JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`, JARVIS_BACKGROUND_YIELD_MAX_MS: "0" } });
    owner = system.db.owner;
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: DEVICE_A });
    await deviceA.authorize();
    tenantB = await system.db.addTenant("b");
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: DEVICE_B });
    await deviceB.authorize();
    system.vendors.model.setDefault({ kind: "reply", text: REPLY, promptTokens: 321, completionTokens: 17 });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("fritekst går via ModelGateway til modell-HTTP (OpenAI-kompatibel wire), svaret er det modellen ga", async () => {
    const res = await deviceA.chat("hei, hva heter du?");
    expect(res.status).toBe(200);
    const body = res.body as { reply?: string; routed?: string; session_id?: string };
    expect(body).toMatchObject({ reply: REPLY, routed: "model" });
    expect(String(body.session_id)).toMatch(/^sess-/);
    sessionA = String(body.session_id);

    const chatCalls = system.vendors.model.chatCalls;
    expect(chatCalls).toHaveLength(1);
    const call = chatCalls[0];
    expect(call).toMatchObject({ identity: "gemma-local", model: "gemma-local", stream: false });
    expect(call?.messages[0]?.role).toBe("system");
    expect(call?.messages.at(-1)).toMatchObject({ role: "user", content: "hei, hva heter du?" });
    const wire = system.world.requests("model").filter((r) => r.path === "/model/gemma-local/v1/chat/completions");
    expect(wire.length).toBeGreaterThanOrEqual(1);
    expect(wire.every((r) => r.method === "POST")).toBe(true);
  });

  flow.step("svar og samtale er lagret, og kostnaden er bokført i cost_events med leverandør, tokens og formål", async () => {
    const messages = await system.rows.messages(owner.tenantId);
    expect(messages.map((m) => m["role"])).toEqual(["user", "assistant"]);
    expect(messages[0]).toMatchObject({ content: "hei, hva heter du?", session_id: sessionA, tenant_id: owner.tenantId });
    expect(messages[1]).toMatchObject({ content: REPLY, session_id: sessionA, tenant_id: owner.tenantId });

    const chatCost = await until("cost_chat_row", async () => {
      const rows = await costRows(system, owner.tenantId, "CHAT");
      return rows.length > 0 ? rows : undefined;
    }, 10_000, 100);
    expect(chatCost).toHaveLength(1);
    expect(chatCost[0]).toMatchObject({
      tenant_id: owner.tenantId, session_id: sessionA, kind: "model:gemma_local", provider: "gemma_local", model: "gemma-local",
      input_tokens: 321, output_tokens: 17, success: true, amount_ore: 0, currency: "NOK"
    });

    const audit = await system.rows.audit(owner.tenantId);
    const chatAudit = audit.filter((r) => r["session_id"] === sessionA).map((r) => String(r["type"]));
    expect(chatAudit.filter((t) => t === "message.saved")).toHaveLength(2);
    expect(chatAudit).toContain("identity.resolved");
    for (const row of audit) expect(row["tenant_id"]).toBe(owner.tenantId);

    const trace = await until("trace_model_call", () => readTrace(api.traceFile).find((r) => r["kind"] === "model_call" && (r["metadata"] as Row)["purpose"] === "CHAT"), 10_000, 100);
    expect(trace).toMatchObject({ name: "gemma_local:gemma-local", tenant_id: owner.tenantId, session_id: sessionA });
    expect(trace["metadata"]).toMatchObject({ outcome: "USABLE_SUCCESS", budget_level: "ok", usage: { input_tokens: 321, output_tokens: 17 }, has_tool_calls: false });
    expect(readTrace(api.traceFile).filter((r) => r["kind"] === "fast_route")).toEqual([]);
  });

  flow.step("SSE: tokens strømmes fra modell-HTTP (stream=true), done bærer det samlede svaret, kostnad bokføres igjen", async () => {
    const before = system.vendors.model.chatCalls.length;
    system.vendors.model.script({ kind: "reply", text: STREAMED, promptTokens: 200, completionTokens: 11 });
    const res = await deviceA.chat("hva er hovedstaden i Norge?", { sse: true });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain("text/event-stream");
    const tokens = res.events.filter((e) => e.event === "token").map((e) => String((e.data as { token: string }).token));
    expect(tokens.length).toBeGreaterThanOrEqual(2);
    expect(tokens.join("")).toBe(STREAMED);
    expect(res.events.at(-1)).toMatchObject({ event: "done", data: { reply: STREAMED, routed: "model", session_id: sessionA } });
    expect(res.events.map((e) => e.event)).not.toContain("error");
    const added = system.vendors.model.chatCalls.slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ stream: true, identity: "gemma-local" });
    const costs = await until("cost_second_chat_row", async () => {
      const rows = await costRows(system, owner.tenantId, "CHAT");
      return rows.length >= 2 ? rows : undefined;
    }, 10_000, 100);
    expect(costs.at(-1)).toMatchObject({ input_tokens: 200, output_tokens: 11, success: true, provider: "gemma_local" });
  });

  flow.negative("uten gyldig grant når forespørselen aldri modellen (ingen kall, ingen kostnad, ingen lagret melding)", async () => {
    await settled(system);
    const calls = system.vendors.model.callCount;
    const costs = (await system.rows.cost(owner.tenantId)).length;
    const messages = (await system.rows.messages(owner.tenantId)).length;
    const none = await deviceA.chat("hei", { grant: null });
    expect(none.status).toBe(401);
    const forged = await deviceA.chat("hei", { grant: "ikke-et-grant" });
    expect(forged.status).toBe(403);
    // Stille vindu (ikke en fast søvn): modellkallene har vært uendret i hele vinduet etter at begge forespørslene er avvist; kostnad og meldinger leses etterpå.
    expect(await settled(system)).toBe(calls);
    expect((await system.rows.cost(owner.tenantId)).length).toBe(costs);
    expect((await system.rows.messages(owner.tenantId)).length).toBe(messages);
  });

  flow.negative("månedsbudsjettets hardgrense (3 000 kr) nekter nye modellkall: svar «blokkert», ingen modellkall, trace budget_hard_blocked", async () => {
    const callsBefore = await settled(system);
    const costBefore = (await system.rows.cost(owner.tenantId)).length;
    await system.db.adminPool.query("INSERT INTO cost_events (tenant_id, task_id, session_id, kind, amount_ore, currency) VALUES ($1, 'task-sys-budget', 'sess-sys-budget', 'model:sys-budget-seed', $2, 'NOK')", [owner.tenantId, HARD_LIMIT_ORE]);
    const res = await deviceA.chat("fortell meg litt om deg selv");
    expect(res.status).toBe(200);
    const body = res.body as { reply?: string; routed?: string };
    expect(body.routed).toBe("blocked");
    expect(body.reply).toMatch(/budsjett/i);
    expect(body.reply).toContain("3000 kr");
    // Positivt anker først (sporet om at forespørselen ble avgjort som budsjettblokkert), deretter det stille vinduet: ingen modellkall i hele vinduet etter det.
    const blocked = await until("trace_budget_hard_blocked", () => readTrace(api.traceFile).find((r) => r["kind"] === "budget" && r["name"] === "budget_hard_blocked"), 10_000, 100);
    expect(await settled(system)).toBe(callsBefore);
    // Minneuttrekket for den nektede meldingen nektes også (ingen modellkall over), og feillinjen api-et logger for det vises FØR den tillates: en tillatelse skal
    // aldri skjule en tom detektor, og den gjelder kun nøyaktig denne feilteksten. Senere nektede meldinger fra A (samme tekst) dekkes av den samme regelen.
    const denied = await ingestDenied(system, /hardgrense/);
    expect(denied).toHaveLength(1);
    system.allowStderr({
      msg: "conversation_memory_ingest_failed",
      match: { error: errorOf(denied[0]) },
      reason: "minneuttrekket (EXTRACT) for en melding fra en tenant over hardgrensen nektes av budsjettvakten, og fire-and-forget-løkken logger nektelsen"
    });
    expect(blocked).toMatchObject({ tenant_id: owner.tenantId, session_id: sessionA });
    expect((blocked["metadata"] as { spent_ore: number }).spent_ore).toBeGreaterThanOrEqual(HARD_LIMIT_ORE);
    // Nektet kall bokfører ingen modellkostnad: kun den sådde raden er ny.
    const after = await system.rows.cost(owner.tenantId);
    expect(after.length).toBe(costBefore + 1);
    expect(after.at(-1)).toMatchObject({ kind: "model:sys-budget-seed", amount_ore: HARD_LIMIT_ORE });
  });

  flow.negative("kostnad fra forrige måned teller ikke mot månedsbudsjettet: 3 000 kr rett før månedsskiftet gir fortsatt modellsvar", async () => {
    const tenant = await system.db.addTenant("lastmonth");
    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId: "dev-ch02-lastmonth" });
    await device.authorize();
    await system.db.adminPool.query(
      "INSERT INTO cost_events (tenant_id, task_id, session_id, kind, amount_ore, currency, at) VALUES ($1, 'task-sys-lastmonth', 'sess-sys-lastmonth', 'model:sys-budget-seed', $2, 'NOK', date_trunc('month', now()) - interval '1 second')",
      [tenant.tenantId, HARD_LIMIT_ORE]
    );
    const before = system.vendors.model.chatCalls.length;
    const res = await device.chat("hei, hva heter du?");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reply: REPLY, routed: "model" });
    expect(system.vendors.model.chatCalls.length).toBeGreaterThan(before);
  });

  flow.negative("godkjenningsnivået (2 500 kr denne måneden, over 2 000 kr og under hardgrensen) stopper modellkall: «blokkert» med beskjed om godkjenning, ingen modellkall", async () => {
    const tenant = await system.db.addTenant("approval");
    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId: "dev-ch02-approval" });
    await device.authorize();
    await system.db.adminPool.query("INSERT INTO cost_events (tenant_id, task_id, session_id, kind, amount_ore, currency) VALUES ($1, 'task-sys-approval', 'sess-sys-approval', 'model:sys-budget-seed', $2, 'NOK')", [tenant.tenantId, APPROVAL_TEST_ORE]);
    const callsBefore = await settled(system);
    const res = await device.chat("fortell meg noe");
    expect(res.status).toBe(200);
    const body = res.body as { reply?: string; routed?: string };
    expect(body.routed).toBe("blocked");
    // Månedsforbruket er eierens: en bruker som ikke er Jarvis-eieren får samme beskjed uten beløpet (eierens beløp står i hardgrense-testen over).
    expect(body.reply).not.toContain("2500");
    expect(body.reply).toMatch(/krever aktiv godkjenning/);
    expect(await settled(system)).toBe(callsBefore);
    // Samme som ved hardgrensen: uttrekket nektes (godkjenningsnivået stopper også bakgrunnskall), linjen vises før tillatelsen.
    const denied = await ingestDenied(system, /godkjenning/);
    expect(denied).toHaveLength(1);
    system.allowStderr({
      msg: "conversation_memory_ingest_failed",
      match: { error: errorOf(denied[0]) },
      reason: "minneuttrekket (EXTRACT) for en melding fra en tenant på godkjenningsnivået nektes av budsjettvakten, og fire-and-forget-løkken logger nektelsen"
    });
    const blocked = await until("trace_budget_needs_approval", () => readTrace(api.traceFile).find((r) => r["kind"] === "budget" && r["tenant_id"] === tenant.tenantId), 10_000, 100);
    expect(blocked).toMatchObject({ name: "budget_needs_approval", metadata: { spent_ore: APPROVAL_TEST_ORE } });
  });

  flow.tenantProbe("budsjett og kostnad er per tenant: B svares av modellen mens A er blokkert, og ser aldri A sine kostnadsrader", async () => {
    const callsBefore = system.vendors.model.chatCalls.length;
    system.vendors.model.script({ kind: "reply", text: "Hei fra B (sys-fake).", promptTokens: 50, completionTokens: 6 });
    const res = await deviceB.chat("hei, hva heter du?");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reply: "Hei fra B (sys-fake).", routed: "model" });
    expect(system.vendors.model.chatCalls.length).toBe(callsBefore + 1);
    const sessionB = (res.body as { session_id: string }).session_id;
    expect(sessionB).not.toBe(sessionA);

    const costB = await until("cost_b_chat_row", async () => {
      const rows = await costRows(system, tenantB.tenantId, "CHAT");
      return rows.length > 0 ? rows : undefined;
    }, 10_000, 100);
    expect(costB[0]).toMatchObject({ tenant_id: tenantB.tenantId, session_id: sessionB, input_tokens: 50, output_tokens: 6, success: true });
    expect((await system.rows.cost(tenantB.tenantId)).some((r) => r["kind"] === "model:sys-budget-seed")).toBe(false);

    // Runtime-rollen under RLS: B ser aldri A sine kostnadsrader eller meldinger, og A ser aldri B sine.
    const visibleAsB = await system.rows.visibleTo(tenantB.tenantId, "cost_events");
    expect(visibleAsB.length).toBeGreaterThan(0);
    expect(visibleAsB.every((r) => r["tenant_id"] === tenantB.tenantId)).toBe(true);
    const visibleAsA = await system.rows.visibleTo(owner.tenantId, "cost_events");
    expect(visibleAsA.every((r) => r["tenant_id"] === owner.tenantId)).toBe(true);
    expect(visibleAsA.some((r) => r["session_id"] === sessionB)).toBe(false);
    expect((await system.rows.visibleTo(tenantB.tenantId, "messages")).every((m) => m["session_id"] === sessionB)).toBe(true);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    // Flyten påstår å isolere disse tre tabellene: begge tenantene har egne rader i dem og ser kun sine egne (`proven`, ikke bare `populated`).
    for (const table of ["audit_events", "messages", "cost_events"]) {
      expect(report.populated).toContain(table);
      expect(report.proven, `${table} er bevist i begge retninger`).toContain(table);
    }
    // A er fortsatt blokkert av egen grense (B sitt kall endret ingenting for A).
    const stillBlocked = await deviceA.chat("hei igjen");
    expect(stillBlocked.body).toMatchObject({ routed: "blocked" });
  });

  flow.negative("helsespørsmål når api-et bare har en skynøkkel og ingen lokal modell: tydelig norsk svar (ikke 500), ingen modellkall, lagret i samtalen", async () => {
    // Eget api uten JARVIS_GEMMA_LOCAL_URL, med en (ufarlig, sammensatt) OpenAI-nøkkel: den hostede verten rutes til FakeWorld, så et feilaktig skykall ville blitt talt.
    const cloudOnly = await system.startApi({ name: "api-cloud-only", flags: { OPENAI_API_KEY: ["sys", "cloud", "only"].join("-"), JARVIS_BACKGROUND_YIELD_MAX_MS: "0" } });
    const tenant = await system.db.addTenant("cloudonly");
    const device = await OwnerDevice.enroll({ baseUrl: cloudOnly.baseUrl, db: system.db, tenant, deviceId: "dev-ch02-cloudonly" });
    await device.authorize();
    const callsBefore = await settled(system);
    const res = await device.chat("hva kan jeg gjøre med medisinen min?");
    expect(res.status).toBe(200);
    const body = res.body as { reply?: string; routed?: string };
    expect(body.routed).toBe("blocked");
    expect(body.reply).toMatch(/^Dette kan bare besvares av en lokal modell/);
    expect((await system.rows.messages(tenant.tenantId)).map((m) => [m["role"], m["content"]])).toEqual([["user", "hva kan jeg gjøre med medisinen min?"], ["assistant", body.reply]]);
    // Api-ets tre stderr-linjer for denne turen vises FØR de tillates (en tillatelse skal aldri skjule en tom detektor): D-354-omkjøringen uten Gemma-preferansen (eksisterende), svaret og minneuttrekket.
    for (const [msg, field] of [["d354_gemma_default_preference_exhausted_fallback", "reason"], ["pcfix2_restricted_turn_no_local_model", "error"], ["conversation_memory_ingest_failed", "error"]] as const) {
      const lines = await until(`cloud_only_${msg}`, async () => {
        const found = (await system.startupFailures()).filter((line) => line.startsWith("api-cloud-only") && line.includes(`"${msg}"`));
        return found.length > 0 ? found : undefined;
      }, 10_000, 250);
      expect(lines, msg).toHaveLength(1);
      system.allowStderr({ msg, match: { [field]: fieldOf(lines[0], field) }, reason: "en helsemelding uten lokal modell: verken svaret eller minneuttrekket får gå til skyen" });
    }
    expect(await settled(system)).toBe(callsBefore);
  });

  flow.step("ingen uventet utgående trafikk (alt gikk til FakeWorld), ingen hemmeligheter i logg og ingen *_failed", async () => {
    await settled(system);
    expect(await system.startupFailures()).toEqual([]);
    // Alle modellkall gikk til FakeWorld sin modell-leverandør (ingen ukjente forespørsler).
    expect(system.world.requests().every((r) => r.vendor === "model")).toBe(true);
    await system.assertClean();
    console.log(`CH-02 timings ${JSON.stringify(system.timings)} modellkall=${system.vendors.model.callCount}`);
  });
});
