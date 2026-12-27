import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import type { ChannelSessionAuthority, IdentityService, SessionGrantService, SessionService } from "@jarvis/core";
import {
  AiCouncil, CouncilAutoTriggerLimiter, IncompleteCouncilError, MemoryTraceSink, ModelGateway, classifyContentSensitivity, classifyDecisionImportance
} from "@jarvis/model-gateway";
import type { PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ToolDefinition } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { SURFACE_LIMITS } from "@jarvis/tool-gateway";
import { ConversationEngine, type ConversationDeps } from "../src/conversation.ts";
import { createApiServer } from "../src/server.ts";

/**
 * PCFIX1 (reviewerens funn): med bare lokal modell har AI-rådet ingen medlemmer (`local_llm`/Ollama sitter ikke i rådet), `AiCouncil` kastet `IncompleteCouncilError` og `POST /chat` ga 500 - både når eieren ba om rådet og når klassifisereren utløste det.
 * Samme når meldingen er `SECRET_RESTRICTED` og bare en lokal modell får se den. Ekte `ConversationEngine` + `AiCouncil` + `ModelGateway`; adapterne er falske (ingen nettverk ut).
 */
const CLOUD = ["anthropic", "openai", "gemini", "kimi", "gemma_hosted"];
const identity: IdentityContext = { person_id: "p1", tenant_id: "t-pcfix1", memory_space_id: "personal", session_id: "s1", device_id: "d1", channel: "web", auth_strength: "active" };

const HIGH_IMPACT = "Stor beslutning: bør vi bygge om arkitekturen i testprosjektet?";
const HIGH_IMPACT_HEALTH = "Stor beslutning: bør jeg bytte medisin nå?";
const HIGH_IMPACT_FINANCE = "Stor beslutning: hva bør jeg gjøre med lånet mitt?";
const HIGH_IMPACT_PR = "Stor beslutning: bør vi lukke alle PR-er i github nå?";
const EXPLICIT = "Bruk AI-rådet: bør vi bytte databasemotor i testprosjektet?";
const EXPLICIT_HEALTH = "Bruk AI-rådet: bør jeg bytte medisin?";
/** Ingen leverandørnavn, ingen interne koder eller unntaksnavn i det eieren ser. */
const INTERNAL = /anthropic|openai|gemini|gemma|kimi|ollama|local_llm|incomplete_council|no_member|override_|sensitiv|Error|internal/i;

const fakePool = (): pg.Pool => {
  const query = async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }], rowCount: 1 } : { rows: [], rowCount: 0 });
  const client = { query, release: () => undefined };
  return { connect: async () => client, query } as unknown as pg.Pool;
};

function fake(name: string, configured: boolean): { adapter: ModelProviderAdapter; calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  const adapter: ModelProviderAdapter = {
    name,
    model: `${name}-test`,
    available: () => configured,
    complete: async (request, onToken) => {
      calls.push(request);
      const text = `svar fra ${name}`;
      onToken?.(text);
      return { text, usage: { input_tokens: 1, output_tokens: 1 }, provider: name, model: `${name}-test` };
    }
  };
  return { adapter, calls };
}

interface Row { id: string; role: "user" | "assistant"; content: string; restricted: boolean }

function harness(options: { cloud?: boolean; local?: boolean; guard?: boolean; council?: ConversationDeps["council"]; deps?: Partial<ConversationDeps>; prior?: Array<{ role: "user" | "assistant"; content: string }> } = {}) {
  const adapters = [...CLOUD.map((name) => fake(name, options.cloud === true)), fake("local_llm", options.local !== false)];
  const gateway = new ModelGateway({ pool: fakePool(), trace: new MemoryTraceSink(), providers: adapters.map((a) => a.adapter) });
  const trace = new MemoryTraceSink();
  const rows: Row[] = (options.prior ?? []).map((m, i) => ({ id: `pre-${i}`, role: m.role, content: m.content, restricted: false }));
  const messages = {
    save: async (_identity: unknown, role: Row["role"], content: string, extra?: { restricted?: boolean }) => {
      const id = `m${rows.length}`;
      rows.push({ id, role, content, restricted: extra?.restricted === true });
      return id;
    },
    markRestricted: async (_identity: unknown, id: string) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.restricted = true;
      return row !== undefined;
    },
    markTurnRestricted: async (_identity: unknown, id: string) => rows.some((r) => r.id === id),
    settleTurn: async () => true,
    // Samme form som den ekte historikken (med message_id), ellers regnes hver rad som «bak grensen» og testene av skyvarianten sier ingenting.
    history: async () => rows.map((r) => ({ message_id: r.id, role: r.role, content: r.content, restricted: r.restricted }))
  } as unknown as ConversationDeps["messages"];
  const context = { build: async () => ({ history: rows.map((r) => ({ message_id: r.id, role: r.role, content: r.content, restricted: r.restricted })), open_tasks: [] }) } as unknown as ConversationDeps["context"];
  const engine = new ConversationEngine({
    messages, context, gateway, trace,
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker,
    council: options.council ?? new AiCouncil(gateway, fakePool()),
    ...(options.guard ? { restrictedContextGuard: true } : {}),
    ...options.deps
  });
  const callsTo = (names: string[]): number => adapters.filter((a) => names.includes(a.adapter.name)).reduce((n, a) => n + a.calls.length, 0);
  return {
    engine, rows, trace,
    cloudCalls: () => callsTo(CLOUD),
    cloudToolCalls: () => adapters.filter((a) => CLOUD.includes(a.adapter.name)).reduce((n, a) => n + a.calls.filter((c) => c.tools !== undefined).length, 0),
    localCalls: () => callsTo(["local_llm"]),
    suppressed: () => trace.spans.filter((s) => s.kind === "council_suppressed").map((s) => s.name)
  };
}

const servers: Array<ReturnType<typeof createApiServer>> = [];

async function serve(conversation: ConversationEngine): Promise<string> {
  const grants = {
    verify: async () => ({ ok: true, grant: { tenant_id: identity.tenant_id, person_id: identity.person_id, device_id: identity.device_id, session_id: identity.session_id, memory_space: "personal", channel: "web", auth_strength: "signed", expires_at_ms: Date.now() + 60_000 } })
  } as unknown as SessionGrantService;
  const identities = { resolveIdentity: async (input: Record<string, unknown>) => ({ ok: true, identity: { ...input, memory_space_id: "personal" } }) } as unknown as IdentityService;
  const server = createApiServer({
    identity: identities, grants, conversation,
    sessions: {} as unknown as SessionService, policy: {} as unknown as PolicyGateway, worker: {} as unknown as InProcessWorker, channelAuthority: {} as unknown as ChannelSessionAuthority
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const ask = (base: string, message: string, accept?: string): Promise<Response> =>
  fetch(`${base}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(accept ? { accept } : {}) },
    body: JSON.stringify({ grant_token: "irrelevant-in-this-fake", message })
  });

beforeAll(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

describe("testforutsetninger", () => {
  it("setningene utløser det de skal: høy innvirkning, og helse/økonomi er SECRET_RESTRICTED", () => {
    for (const text of [HIGH_IMPACT, HIGH_IMPACT_HEALTH, HIGH_IMPACT_FINANCE, HIGH_IMPACT_PR]) expect(classifyDecisionImportance(text).decision_importance, text).toBe("HIGH_IMPACT_DECISION");
    for (const text of [HIGH_IMPACT_HEALTH, HIGH_IMPACT_FINANCE, EXPLICIT_HEALTH]) expect(classifyContentSensitivity({ texts: [text] }).sensitivity, text).toBe("SECRET_RESTRICTED");
    for (const text of [HIGH_IMPACT, HIGH_IMPACT_PR, EXPLICIT]) expect(classifyContentSensitivity({ texts: [text] }).sensitivity, text).toBe("PUBLIC_OR_LOW_SENSITIVITY");
  });
});

describe("automatisk utløst råd uten svarende medlemmer: vanlig samtale, aldri en feil", () => {
  it("bare lokal modell: svaret kommer fra den lokale modellen og sporet sier hvorfor rådet ikke kjørte", async () => {
    const h = harness();
    const reply = await h.engine.handle(identity, HIGH_IMPACT);
    expect(reply.routed).toBe("model");
    // Vanlig samtale: kjeden av standardkandidater er tom, så reserven er den lokale modellen (med den vanlige merknaden bak svaret).
    expect(reply.reply).toMatch(/^svar fra local_llm/);
    expect(h.suppressed()).toEqual(["no_member_responded"]);
    const span = h.trace.spans.find((s) => s.kind === "council_suppressed");
    // Kun årsakskoder, aldri leverandørenes feiltekst.
    expect(span?.metadata).toEqual({ decision_importance: "HIGH_IMPACT_DECISION", trigger_reasons: classifyDecisionImportance(HIGH_IMPACT).trigger_reasons });
    expect(h.rows.map((r) => [r.role, r.content])).toEqual([["user", HIGH_IMPACT], ["assistant", reply.reply]]);
  });

  it("ikke-sensitivt: gjennomfallet legger ingen ekstra begrensning, vanlig samtale ruter som ellers", async () => {
    const council = { run: async () => { throw new IncompleteCouncilError([]); } } as unknown as AiCouncil;
    const h = harness({ cloud: true, council });
    const reply = await h.engine.handle(identity, HIGH_IMPACT);
    expect(reply.routed).toBe("model");
    expect(h.cloudCalls()).toBe(1);
    expect(h.localCalls()).toBe(0);
    expect(h.suppressed()).toEqual(["no_member_responded"]);
  });

  it("HTTP: JSON 200 og SSE done, ingen error-event", async () => {
    const json = await ask(await serve(harness().engine), HIGH_IMPACT);
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({ reply: expect.stringContaining("svar fra local_llm"), routed: "model" });
    const sse = await (await ask(await serve(harness().engine), HIGH_IMPACT, "text/event-stream")).text();
    expect(sse).toContain("event: done");
    expect(sse).not.toContain("event: error");
  });

  it("kostnadstaket er uendret: en tur som falt gjennom teller fortsatt mot taket", async () => {
    const h = harness({ deps: { councilAutoLimiter: new CouncilAutoTriggerLimiter(1) } });
    await h.engine.handle(identity, HIGH_IMPACT);
    await h.engine.handle(identity, HIGH_IMPACT);
    expect(h.suppressed()).toEqual(["no_member_responded", "auto_trigger_rate_limited"]);
  });

  // Vakten er AV som standard: rutingen må være lokal uansett, mens radene kun merkes med vakten PÅ.
  it.each([
    { label: "helse", text: HIGH_IMPACT_HEALTH, guard: true }, { label: "helse", text: HIGH_IMPACT_HEALTH, guard: false },
    { label: "økonomi", text: HIGH_IMPACT_FINANCE, guard: true }, { label: "økonomi", text: HIGH_IMPACT_FINANCE, guard: false }
  ])("SECRET_RESTRICTED ($label, vakt $guard) med skynøkler satt: ingen skyadapter får kall, den lokale svarer", async ({ text, guard }) => {
    const h = harness({ cloud: true, guard });
    const reply = await h.engine.handle(identity, text);
    expect(reply.routed).toBe("model");
    expect(reply.reply).toMatch(/^svar fra local_llm/);
    expect(h.cloudCalls()).toBe(0);
    expect(h.localCalls()).toBe(1);
    expect(h.suppressed()).toEqual(["no_member_responded"]);
    expect(h.rows.map((r) => [r.role, r.restricted])).toEqual([["user", guard], ["assistant", guard]]);
  });

  // Vakten AV er den harde varianten: da er det ingen merket rad i historikken som løfter turen, kun rådets nivå.
  it.each([[false], [true]])("forslagsveiens finanslås (SECRET_RESTRICTED uten at teksten er det) gjelder også etter gjennomfallet (vakt %s): ingen skyadapter får kall", async (guard) => {
    const proposals: NonNullable<ConversationDeps["councilProposals"]> = {
      actionsFor: () => ({ actions: [], min_sensitivity: "SECRET_RESTRICTED" }),
      submit: async () => ({ ok: false, reason: "confirmation_unavailable" })
    };
    // Kontroll: uten forslagsveiens lås går den samme (ikke-sensitive) meldingen til skyen (rådsmedlemmene og chatten).
    const open = harness({ cloud: true });
    await open.engine.handle(identity, HIGH_IMPACT);
    expect(open.cloudCalls()).toBeGreaterThan(0);
    const h = harness({ cloud: true, guard, deps: { councilProposals: proposals } });
    const reply = await h.engine.handle(identity, HIGH_IMPACT);
    expect(reply).toMatchObject({ reply: expect.stringMatching(/^svar fra local_llm/), routed: "model" });
    expect(h.cloudCalls()).toBe(0);
    expect(h.localCalls()).toBe(1);
    expect(h.rows.map((r) => r.restricted)).toEqual([guard, guard]);
  });

  it("finanslåsen slår også av skyvarianten: en verktøytur med følsom historikk går likevel aldri til skyen", async () => {
    const tool: ToolDefinition = { name: "github__list_pull_requests", description: "liste", input_schema: { type: "object", properties: {} } };
    const tools: NonNullable<ConversationDeps["tools"]> = {
      definitions: [tool],
      executorFor: () => ({ execute: async () => { throw new Error("uventet verktøykall"); } }),
      select: ({ surface, text }) => ({ definitions: /github/i.test(text) ? [tool] : [], limits: SURFACE_LIMITS[surface], tool_ids: ["github"] })
    };
    const prior = [{ role: "user" as const, content: "Hva er saldoen min?" }, { role: "assistant" as const, content: "Jeg sjekker det." }];
    const deps: Partial<ConversationDeps> = { tools, toolTurnRoute: { provider: "anthropic", model: "claude-sonnet-5-5" } };
    const proposals: NonNullable<ConversationDeps["councilProposals"]> = {
      actionsFor: () => ({ actions: [], min_sensitivity: "SECRET_RESTRICTED" }),
      submit: async () => ({ ok: false, reason: "confirmation_unavailable" })
    };
    // Kontroll: uten låsen går verktøyturen til skyen uten den følsomme historikken (Q-51 D).
    const open = harness({ cloud: true, prior, deps });
    await open.engine.handle(identity, HIGH_IMPACT_PR);
    // Verktøykall til skyen, ikke bare rådsrunden: den alene oppfyller ikke kontrollen.
    expect(open.cloudToolCalls()).toBeGreaterThan(0);
    const h = harness({ cloud: true, prior, deps: { ...deps, councilProposals: proposals } });
    const reply = await h.engine.handle(identity, HIGH_IMPACT_PR);
    expect(reply.routed).toBe("model");
    expect(h.cloudCalls()).toBe(0);
    expect(h.localCalls()).toBeGreaterThan(0);
  });
});

describe("eksplisitt «bruk AI-rådet» uten svarende medlemmer: et tydelig norsk svar", () => {
  it("routed blocked, ingen interne navn, lagret, og ingen modell får en erstatningsprat", async () => {
    const h = harness();
    const reply = await h.engine.handle(identity, EXPLICIT);
    expect(reply.routed).toBe("blocked");
    expect(reply.reply).toContain("AI-rådet fikk ingen svar");
    expect(reply.reply).not.toMatch(INTERNAL);
    expect(classifyContentSensitivity({ texts: [reply.reply] }).sensitivity).toBe("PUBLIC_OR_LOW_SENSITIVITY");
    expect(h.localCalls()).toBe(0);
    expect(h.rows.map((r) => [r.role, r.content, r.restricted])).toEqual([["user", EXPLICIT, false], ["assistant", reply.reply, false]]);
  });

  it("SECRET_RESTRICTED: ingen adapter i det hele tatt får kall, og begge rader merkes begrenset", async () => {
    const h = harness({ cloud: true, guard: true });
    const reply = await h.engine.handle(identity, EXPLICIT_HEALTH);
    expect(reply.routed).toBe("blocked");
    expect(h.cloudCalls()).toBe(0);
    expect(h.localCalls()).toBe(0);
    expect(h.rows.map((r) => r.restricted)).toEqual([true, true]);
  });

  it("HTTP: JSON 200 og SSE done med routed blocked, ingen error-event", async () => {
    const json = await ask(await serve(harness().engine), EXPLICIT);
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({ routed: "blocked", reply: expect.stringContaining("AI-rådet fikk ingen svar") });
    const sse = await (await ask(await serve(harness().engine), EXPLICIT, "text/event-stream")).text();
    expect(sse).toContain("event: token");
    expect(sse).toContain("event: done");
    expect(sse).toContain('"routed":"blocked"');
    expect(sse).not.toContain("event: error");
  });
});

describe("uendret", () => {
  it.each([["automatisk", HIGH_IMPACT], ["eksplisitt", EXPLICIT]])("uten NOEN konfigurert modell (%s): IncompleteCouncilError kastes videre og gir 503 model_not_configured", async (_label, text) => {
    const h = harness({ local: false });
    await expect(h.engine.handle(identity, text)).rejects.toBeInstanceOf(IncompleteCouncilError);
    const res = await ask(await serve(harness({ local: false }).engine), text);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "model_not_configured" });
  });

  // PCFIX2: en ugyldig syntese har fått sin egen vei (pcfix2-unavailable-model.test.ts); andre feil svelges fortsatt ikke.
  it("en annen rådsfeil svelges ikke, verken ved automatisk eller eksplisitt utløsning", async () => {
    const council = { run: async () => { throw new Error("uventet rådsfeil"); } } as unknown as AiCouncil;
    for (const text of [HIGH_IMPACT, EXPLICIT]) {
      const h = harness({ council });
      await expect(h.engine.handle(identity, text), text).rejects.toThrow("uventet rådsfeil");
      expect(h.suppressed(), text).toEqual([]);
    }
  });
});
