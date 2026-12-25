import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import type { ChannelSessionAuthority, IdentityService, SessionGrantService, SessionService } from "@jarvis/core";
import {
  AiCouncil, BudgetExceededError, ClaudeBudgetBlockedError, CouncilAutoTriggerLimiter, CouncilSynthesisError, IncompleteCouncilError, LocalModelUnavailableError, MemoryTraceSink, ModelGateway, NoEligibleProviderError,
  classifyContentSensitivity, classifyDecisionImportance
} from "@jarvis/model-gateway";
import type { PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ToolDefinition } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { SURFACE_LIMITS } from "@jarvis/tool-gateway";
import { ConversationEngine, looksLikePastedContent, type ConversationDeps } from "../src/conversation.ts";
import { createApiServer } from "../src/server.ts";

/**
 * PCFIX2: det samme vernet og tydelige svar når råd eller modell ikke er tilgjengelig. Ekte `ConversationEngine` + `ModelGateway` + (der det ikke er en falsk) `AiCouncil`; adapterne er falske (ingen nettverk ut).
 *  1. Forslagsveiens finanslås gjelder også når rådet hoppes over (taket brukt opp, eieren sa nei, ikke konfigurert), ikke bare når rådet faktisk kjører.
 *  2. En SECRET_RESTRICTED-tur uten lokal modell gir et tydelig norsk svar, ikke 500; `503 model_not_configured` kun når ingen modell finnes.
 *  3. En ugyldig syntese (`CouncilSynthesisError`) faller til vanlig samtale ved automatisk råd, og gir et tydelig svar når eieren ba om rådet.
 *  4. Et budsjettstopp inne i rådet vises som budsjettmeldingen (beløpet kun til eieren), aldri «fikk ingen svar» eller 500.
 */
const CLOUD = ["anthropic", "openai", "gemini", "kimi", "gemma_hosted"];
const identity: IdentityContext = { person_id: "p1", tenant_id: "t-pcfix2", memory_space_id: "personal", session_id: "s1", device_id: "d1", channel: "web", auth_strength: "active" };

const HIGH_IMPACT = "Stor beslutning: bør vi bygge om arkitekturen i testprosjektet?";
const SUPPRESSED = `${HIGH_IMPACT} Ikke bruk AI-rådet.`;
const PASTED = `Fra: avsender\nTil: mottaker\n${HIGH_IMPACT}`;
const EXPLICIT = "Bruk AI-rådet: bør vi bytte databasemotor i testprosjektet?";
const ROUTINE = "hva synes du om været i dag?";
const HEALTH = "hva kan jeg gjøre med medisinen min?";
const FINANCE = "hva er saldoen min?";
/** Ingen leverandørnavn, ingen interne koder eller unntaksnavn i det eieren ser. */
const INTERNAL = /anthropic|openai|gemini|gemma|kimi|ollama|local_llm|no_eligible|preference|incomplete_council|no_member|override_|synthesis|sensitiv|Error|internal/i;

const RESTRICTED_NO_LOCAL = "Dette kan bare besvares av en lokal modell, og ingen kunne brukes for denne meldingen. Sett opp en lokal modell, eller prøv igjen om litt uten å velge en bestemt modell.";
const INVALID_REPLY = "AI-rådet klarte ikke å sette sammen en gyldig vurdering, så det er ikke laget noen konklusjon. Du kan prøve igjen, eller stille spørsmålet uten å be om rådet.";
const BUDGET_PREFIX = "Modellkall stoppet av budsjettvakten: ";

const fakePool = (spent: () => number = () => 0): pg.Pool => {
  const query = async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: spent() }], rowCount: 1 } : { rows: [], rowCount: 0 });
  const client = { query, release: () => undefined };
  return { connect: async () => client, query } as unknown as pg.Pool;
};

/** `synthesis` styrer rådets syntesekall: uten = vanlig tekstsvar (rådets medlemmer får da «invalid_json_shape», som i dag). */
function fake(name: string, configured: boolean, synthesis?: "gyldig" | "ugyldig"): { adapter: ModelProviderAdapter; calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  const answer = (request: ModelRequest): string => {
    const system = request.system ?? "";
    // Kun rådets egne prompter (runde 1-3 og syntesen); vanlig prat får tekstsvaret.
    if (synthesis === undefined || !/^Du (er ett [^.]*AI-råd|syntetiserer)/.test(system)) return `svar fra ${name}`;
    if (/syntetiserer/.test(system)) return synthesis === "ugyldig" ? "ikke json" : "{}";
    if (/Kritiser/.test(system)) return JSON.stringify({ critiques: [] });
    return JSON.stringify({ conclusion: "ja", reasoning_summary: "fordi", assumptions: [], evidence_provenance: [], risks: [], confidence: 70, unresolved_questions: [] });
  };
  const adapter: ModelProviderAdapter = {
    name,
    model: `${name}-test`,
    available: () => configured,
    complete: async (request, onToken) => {
      calls.push(request);
      const text = answer(request);
      onToken?.(text);
      return { text, usage: { input_tokens: 1, output_tokens: 1 }, provider: name, model: `${name}-test` };
    }
  };
  return { adapter, calls };
}

interface Row { id: string; role: "user" | "assistant"; content: string; restricted: boolean }
type HarnessOptions = {
  cloud?: boolean; local?: boolean; guard?: boolean; noCouncil?: boolean; council?: ConversationDeps["council"]; synthesis?: "gyldig" | "ugyldig"; spent?: (calls: number) => number; deps?: Partial<ConversationDeps>; gateway?: ConversationDeps["gateway"];
};

function harness(options: HarnessOptions = {}) {
  const adapters = [...CLOUD.map((name) => fake(name, options.cloud === true, options.synthesis)), fake("local_llm", options.local !== false, options.synthesis)];
  const callCount = (): number => adapters.reduce((n, a) => n + a.calls.length, 0);
  const pool = fakePool(() => options.spent?.(callCount()) ?? 0);
  const gateway = options.gateway ?? new ModelGateway({ pool, trace: new MemoryTraceSink(), providers: adapters.map((a) => a.adapter) });
  const trace = new MemoryTraceSink();
  const rows: Row[] = [];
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
    history: async () => rows.map((r) => ({ message_id: r.id, role: r.role, content: r.content, restricted: r.restricted }))
  } as unknown as ConversationDeps["messages"];
  const context = { build: async () => ({ history: rows.map((r) => ({ message_id: r.id, role: r.role, content: r.content, restricted: r.restricted })), open_tasks: [] }) } as unknown as ConversationDeps["context"];
  const engine = new ConversationEngine({
    messages, context, gateway, trace,
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker,
    ...(options.noCouncil ? {} : { council: options.council ?? new AiCouncil(gateway, pool) }),
    ...(options.guard ? { restrictedContextGuard: true } : {}),
    ...options.deps
  });
  const callsTo = (names: string[]): number => adapters.filter((a) => names.includes(a.adapter.name)).reduce((n, a) => n + a.calls.length, 0);
  return {
    engine, rows, trace,
    cloudCalls: () => callsTo(CLOUD),
    localCalls: () => callsTo(["local_llm"]),
    allCalls: callCount,
    suppressed: () => trace.spans.filter((s) => s.kind === "council_suppressed").map((s) => s.name)
  };
}

/** Forslagsveien med finanslås (D-381); `calls` viser når utvalget faktisk ble spurt. */
function lockingGate(behaviour: "lås" | "kast" = "lås") {
  const calls: string[] = [];
  const gate: NonNullable<ConversationDeps["councilProposals"]> = {
    actionsFor: ({ text }) => {
      calls.push(text);
      if (behaviour === "kast") throw new Error("utvalget feilet");
      return { actions: [], min_sensitivity: "SECRET_RESTRICTED" };
    },
    submit: async () => ({ ok: false, reason: "confirmation_unavailable" })
  };
  return { gate, calls };
}

/** Et råd som feiler på en bestemt måte (selve rådet er testet for seg i model-gateway). */
const failingCouncil = (error: () => Error): ConversationDeps["council"] => ({ run: async () => { throw error(); } }) as unknown as AiCouncil;

const claudeBlocked = (): ClaudeBudgetBlockedError => new ClaudeBudgetBlockedError("exhausted", "exhausted" as never, "essential" as never, "exhausted_closed", null, Date.UTC(2026, 11, 31));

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

let warn: ReturnType<typeof vi.spyOn>;
let errorLog: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
beforeEach(() => { errorLog.mockClear(); warn.mockClear(); });
afterAll(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

const warned = (msg: string): Array<Record<string, unknown>> => warn.mock.calls.flatMap((c) => {
  try {
    const parsed = JSON.parse(String(c[0])) as Record<string, unknown>;
    return parsed["msg"] === msg ? [parsed] : [];
  } catch { return []; }
});

describe("testforutsetninger", () => {
  it("setningene utløser det de skal", () => {
    for (const text of [HIGH_IMPACT, SUPPRESSED, PASTED]) expect(classifyDecisionImportance(text).decision_importance, text).toBe("HIGH_IMPACT_DECISION");
    for (const text of [ROUTINE, EXPLICIT]) expect(classifyDecisionImportance(text).decision_importance, text).not.toBe("HIGH_IMPACT_DECISION");
    for (const text of [HEALTH, FINANCE]) expect(classifyContentSensitivity({ texts: [text] }).sensitivity, text).toBe("SECRET_RESTRICTED");
    for (const text of [HIGH_IMPACT, SUPPRESSED, PASTED, ROUTINE, EXPLICIT]) expect(classifyContentSensitivity({ texts: [text] }).sensitivity, text).toBe("PUBLIC_OR_LOW_SENSITIVITY");
    expect(looksLikePastedContent(PASTED)).toBe(true);
  });
});

/** Hvorfor rådet ikke kjører for en høy-innvirkning-melding. */
const SKIPS: Array<{ label: string; text: string; span: string[]; options: () => HarnessOptions }> = [
  { label: "taket for automatisk råd er brukt opp", text: HIGH_IMPACT, span: ["auto_trigger_rate_limited"], options: () => ({ deps: { councilAutoLimiter: new CouncilAutoTriggerLimiter(0) } }) },
  { label: "eieren sa «ikke bruk AI-rådet»", text: SUPPRESSED, span: ["owner_explicit_suppression"], options: () => ({}) },
  { label: "rådet er ikke konfigurert", text: HIGH_IMPACT, span: [], options: () => ({ noCouncil: true }) }
];

describe("forslagsveiens finanslås gjelder også når rådet hoppes over", () => {
  it.each(SKIPS.flatMap((skip) => [false, true].map((guard) => ({ ...skip, guard }))))("$label (vakt $guard): ingen skyadapter får kall", async ({ text, span, options, guard }) => {
    const base = options();
    // Kontroll: uten forslagsveien går nøyaktig samme tur til skyen (ellers sier testen ingenting).
    const open = harness({ ...base, cloud: true, guard });
    await open.engine.handle(identity, text);
    expect(open.cloudCalls()).toBe(1);

    const { gate, calls } = lockingGate();
    const fresh = options();
    const h = harness({ ...fresh, cloud: true, guard, deps: { ...fresh.deps, councilProposals: gate } });
    const reply = await h.engine.handle(identity, text);
    expect(reply.routed).toBe("model");
    expect(reply.reply).toMatch(/^svar fra local_llm/);
    expect(h.cloudCalls()).toBe(0);
    expect(h.localCalls()).toBe(1);
    expect(h.suppressed()).toEqual(span);
    expect(calls).toEqual([text]);
    expect(h.rows.map((r) => r.restricted)).toEqual([guard, guard]);
  });

  it.each([[false, 1], [true, 0]])("vakt %s: en senere nøytral melding følger ikke låsen videre med vakten AV (skykall %i)", async (guard, cloudCallsAfter) => {
    const { gate } = lockingGate();
    const h = harness({ cloud: true, guard, deps: { councilAutoLimiter: new CouncilAutoTriggerLimiter(0), councilProposals: gate } });
    await h.engine.handle(identity, HIGH_IMPACT);
    expect(h.cloudCalls()).toBe(0);
    await h.engine.handle(identity, ROUTINE);
    expect(h.cloudCalls()).toBe(cloudCallsAfter);
  });

  it("meldinger som ikke ville utløst rådet: forslagsveien spørres ikke og ruten er uendret", async () => {
    const { gate, calls } = lockingGate();
    const h = harness({ cloud: true, deps: { councilProposals: gate } });
    await h.engine.handle(identity, ROUTINE);
    expect(calls).toEqual([]);
    expect(h.cloudCalls()).toBe(1);
  });

  it("innlimt tekst er ikke eierens egne ord: forslagsveien spørres ikke (uendret)", async () => {
    const { gate, calls } = lockingGate();
    const h = harness({ cloud: true, deps: { councilProposals: gate, councilAutoLimiter: new CouncilAutoTriggerLimiter(0) } });
    await h.engine.handle(identity, PASTED);
    expect(calls).toEqual([]);
    expect(h.cloudCalls()).toBe(1);
  });

  it("feiler utvalget, er det ingen lås (som før) - og feilen logges", async () => {
    const { gate } = lockingGate("kast");
    const h = harness({ cloud: true, deps: { councilProposals: gate, councilAutoLimiter: new CouncilAutoTriggerLimiter(0) } });
    await h.engine.handle(identity, HIGH_IMPACT);
    expect(h.cloudCalls()).toBe(1);
    expect(errorLog.mock.calls.some((c) => String(c[0]).includes("council_proposal_actions_failed"))).toBe(true);
  });

  it("forslagsveien spørres nøyaktig én gang per tur, også når rådet faller gjennom", async () => {
    const { gate, calls } = lockingGate();
    const h = harness({ deps: { councilProposals: gate } });
    await h.engine.handle(identity, HIGH_IMPACT);
    expect(h.suppressed()).toEqual(["no_member_responded"]);
    expect(calls).toEqual([HIGH_IMPACT]);
  });

  it.each([[false], [true]])("eksplisitt råd uten konfigurert råd (vakt %s): finanslåsen merker radene bare med vakten på", async (guard) => {
    const { gate } = lockingGate();
    const h = harness({ noCouncil: true, guard, deps: { councilProposals: gate } });
    const reply = await h.engine.handle(identity, EXPLICIT);
    expect(reply).toMatchObject({ routed: "blocked", reply: "AI-rådet er ikke konfigurert i denne kjøringen." });
    expect(h.rows.map((r) => r.restricted)).toEqual([guard, guard]);
    const open = harness({ noCouncil: true, guard });
    await open.engine.handle(identity, EXPLICIT);
    expect(open.rows.map((r) => r.restricted)).toEqual([false, false]);
  });
});

describe("SECRET_RESTRICTED uten lokal modell: et tydelig svar, aldri 500", () => {
  it.each([HEALTH, FINANCE].flatMap((text) => [false, true].map((guard) => ({ text, guard }))))("$text (vakt $guard): ingen skykall, norsk svar uten interne navn", async ({ text, guard }) => {
    const h = harness({ cloud: true, local: false, guard });
    const reply = await h.engine.handle(identity, text);
    expect(reply).toEqual({ reply: RESTRICTED_NO_LOCAL, routed: "blocked" });
    expect(h.cloudCalls()).toBe(0);
    expect(reply.reply).not.toMatch(INTERNAL);
    expect(classifyContentSensitivity({ texts: [reply.reply] }).sensitivity).toBe("PUBLIC_OR_LOW_SENSITIVITY");
    expect(h.rows.map((r) => [r.role, r.content, r.restricted])).toEqual([["user", text, guard], ["assistant", RESTRICTED_NO_LOCAL, guard]]);
    // Årsaken logges (skannet), uten meldingsinnholdet.
    expect(warned("pcfix2_restricted_turn_no_local_model")).toHaveLength(1);
    expect(JSON.stringify(warned("pcfix2_restricted_turn_no_local_model"))).not.toContain(text);
  });

  it("også i en verktøytur gjennom den ekte gatewayen (med skyruten for verktøy satt opp): ingen skykall, samme svar, ingen verktøy utført", async () => {
    let executed = 0;
    const tool: ToolDefinition = { name: "tasks__list", description: "liste", input_schema: { type: "object", properties: {} } };
    const tools: NonNullable<ConversationDeps["tools"]> = {
      definitions: [tool],
      executorFor: () => ({ execute: async () => { executed += 1; return { output: { ok: true } } as never; } }),
      select: ({ surface }) => ({ definitions: [tool], limits: SURFACE_LIMITS[surface], tool_ids: ["tasks"] })
    };
    const h = harness({ cloud: true, local: false, deps: { tools, toolTurnRoute: { provider: "anthropic", model: "claude-sonnet-5-5" } } });
    const reply = await h.engine.handle(identity, FINANCE);
    expect(reply).toEqual({ reply: RESTRICTED_NO_LOCAL, routed: "blocked" });
    expect(h.cloudCalls()).toBe(0);
    expect(executed).toBe(0);
  });

  it("automatisk råd som faller gjennom: samme tydelige svar (ingen medlemmer, ingen lokal modell)", async () => {
    const h = harness({ cloud: true, local: false, guard: true });
    const reply = await h.engine.handle(identity, "Stor beslutning: hva bør jeg gjøre med lånet mitt?");
    expect(reply).toEqual({ reply: RESTRICTED_NO_LOCAL, routed: "blocked" });
    expect(h.suppressed()).toEqual(["no_member_responded"]);
    expect(h.cloudCalls()).toBe(0);
    expect(h.rows.map((r) => r.restricted)).toEqual([true, true]);
  });

  it("HTTP: JSON 200 og SSE token+done med routed blocked, ingen error-event", async () => {
    const json = await ask(await serve(harness({ cloud: true, local: false }).engine), FINANCE);
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({ reply: RESTRICTED_NO_LOCAL, routed: "blocked" });
    const sse = await (await ask(await serve(harness({ cloud: true, local: false }).engine), FINANCE, "text/event-stream")).text();
    expect(sse).toContain("event: token");
    expect(sse).toContain("event: done");
    expect(sse).toContain('"routed":"blocked"');
    expect(sse).not.toContain("event: error");
  });

  it("uten NOEN konfigurert modell: feilen kastes videre og gir 503 model_not_configured", async () => {
    const h = harness({ local: false });
    await expect(h.engine.handle(identity, FINANCE)).rejects.toBeInstanceOf(NoEligibleProviderError);
    const res = await ask(await serve(harness({ local: false }).engine), FINANCE);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "model_not_configured" });
  });

  it("eieren velger en skymodell for et begrenset emne: tydelig svar, ingen kall", async () => {
    const h = harness({ cloud: true });
    const reply = await h.engine.handle(identity, `bruk claude: ${FINANCE}`);
    expect(reply).toEqual({ reply: RESTRICTED_NO_LOCAL, routed: "blocked" });
    expect(h.allCalls()).toBe(0);
  });

  it("«bruk bare lokale modeller» uten lokal modell: samme tydelige svar (LocalModelUnavailableError)", async () => {
    const h = harness({ cloud: true, local: false });
    const reply = await h.engine.handle(identity, `bruk bare lokale modeller: ${FINANCE}`);
    expect(reply).toEqual({ reply: RESTRICTED_NO_LOCAL, routed: "blocked" });
    expect(h.cloudCalls()).toBe(0);
  });

  it("ikke-begrensede turer med samme rutefeil er uendret (feilen kastes videre)", async () => {
    const h = harness({ cloud: true, local: false });
    await expect(h.engine.handle(identity, `bruk bare lokale modeller: ${ROUTINE}`)).rejects.toBeInstanceOf(LocalModelUnavailableError);
  });

  it("er noe alt strømmet eller utført, kastes feilen (et ferdig svar ville vært usant)", async () => {
    const tool: ToolDefinition = { name: "tasks__list", description: "liste", input_schema: { type: "object", properties: {} } };
    const tools: NonNullable<ConversationDeps["tools"]> = {
      definitions: [tool],
      executorFor: () => ({ execute: async () => ({ output: { ok: true } }) as never }),
      select: ({ surface }) => ({ definitions: [tool], limits: SURFACE_LIMITS[surface], tool_ids: ["tasks"] })
    };
    const scripted = (run: "nothing" | "text" | "tool"): ConversationDeps["gateway"] => {
      const fail = () => new NoEligibleProviderError("ingen konfigurert provider dekker []");
      return {
        providerOverview: () => [{ provider: "anthropic", configured: true }],
        complete: async () => { throw fail(); },
        stream: async (_input: unknown, onEvent: (e: unknown) => void) => { if (run === "text") onEvent({ type: "text_delta", text: "Saldoen er " }); throw fail(); },
        completeWithTools: async (_input: unknown, options: { executor: { execute: (call: unknown, ctx: unknown) => Promise<unknown> } }) => {
          if (run === "tool") await options.executor.execute({ tool_call_id: "c1", tool_name: "tasks__list", arguments: {} }, {});
          throw fail();
        }
      } as unknown as ConversationDeps["gateway"];
    };
    const clear = await harness({ gateway: scripted("nothing") }).engine.handle(identity, FINANCE, () => undefined);
    expect(clear.routed).toBe("blocked");
    await expect(harness({ gateway: scripted("text") }).engine.handle(identity, FINANCE, () => undefined)).rejects.toBeInstanceOf(NoEligibleProviderError);
    const withTools = await harness({ gateway: scripted("nothing"), deps: { tools } }).engine.handle(identity, FINANCE);
    expect(withTools.routed).toBe("blocked");
    await expect(harness({ gateway: scripted("tool"), deps: { tools } }).engine.handle(identity, FINANCE)).rejects.toBeInstanceOf(NoEligibleProviderError);
  });
});

describe("ugyldig syntese (CouncilSynthesisError)", () => {
  it("automatisk råd: faller til vanlig samtale, sporet og logget", async () => {
    const h = harness({ cloud: true, synthesis: "ugyldig" });
    const reply = await h.engine.handle(identity, HIGH_IMPACT);
    expect(reply.routed).toBe("model");
    expect(reply.reply).toMatch(/^svar fra /);
    expect(h.suppressed()).toEqual(["synthesis_invalid"]);
    expect(h.rows.map((r) => [r.role, r.content])).toEqual([["user", HIGH_IMPACT], ["assistant", reply.reply]]);
    expect(warned("pcfix2_council_synthesis_invalid")).toHaveLength(1);
  });

  it("eksplisitt «bruk AI-rådet»: tydelig norsk svar (blocked), ingen erstatningsprat", async () => {
    const h = harness({ cloud: true, synthesis: "ugyldig" });
    const reply = await h.engine.handle(identity, EXPLICIT);
    expect(reply).toEqual({ reply: INVALID_REPLY, routed: "blocked" });
    expect(reply.reply).not.toMatch(INTERNAL);
    expect(classifyContentSensitivity({ texts: [reply.reply] }).sensitivity).toBe("PUBLIC_OR_LOW_SENSITIVITY");
    expect(h.suppressed()).toEqual([]);
    expect(h.rows.map((r) => r.content)).toEqual([EXPLICIT, INVALID_REPLY]);
  });

  it("HTTP: begge veier gir 200 og SSE done, aldri error-event", async () => {
    for (const text of [HIGH_IMPACT, EXPLICIT]) {
      const json = await ask(await serve(harness({ cloud: true, synthesis: "ugyldig" }).engine), text);
      expect(json.status, text).toBe(200);
      const sse = await (await ask(await serve(harness({ cloud: true, synthesis: "ugyldig" }).engine), text, "text/event-stream")).text();
      expect(sse, text).toContain("event: done");
      expect(sse, text).not.toContain("event: error");
    }
  });

  it.each([[false], [true]])("rådets nivå (finanslåsen) følger med gjennomfallet (vakt %s): chatten holder seg lokal", async (guard) => {
    const { gate } = lockingGate();
    const h = harness({ cloud: true, guard, council: failingCouncil(() => new CouncilSynthesisError("x")), deps: { councilProposals: gate } });
    const reply = await h.engine.handle(identity, HIGH_IMPACT);
    expect(reply.reply).toMatch(/^svar fra local_llm/);
    expect(h.cloudCalls()).toBe(0);
  });
});

describe("budsjettstopp inne i rådet bærer budsjettmeldingen", () => {
  const SPENT = 1_234_500; // over hardgrensen; 12345 kr
  const overBudget = (): number => SPENT;

  it.each([[true, "(12345 kr)"], [false, undefined]])("eksplisitt, alle medlemmer stoppet (eier %s): budsjettmeldingen, beløpet kun til eieren", async (owner, amount) => {
    const h = harness({ cloud: true, spent: overBudget, deps: { isOwnerIdentity: () => owner } });
    const reply = await h.engine.handle(identity, EXPLICIT);
    expect(reply.routed).toBe("blocked");
    expect(reply.reply.startsWith(BUDGET_PREFIX)).toBe(true);
    expect(reply.reply).not.toContain("AI-rådet fikk ingen svar");
    if (amount) expect(reply.reply).toContain(amount);
    else expect(reply.reply).not.toContain("kr)");
    expect(h.allCalls()).toBe(0);
    expect(h.rows.map((r) => r.content)).toEqual([EXPLICIT, reply.reply]);
  });

  it("automatisk: faller til vanlig samtale, som stoppes av samme vakt og sier det (aldri 500)", async () => {
    const h = harness({ cloud: true, spent: overBudget });
    const reply = await h.engine.handle(identity, HIGH_IMPACT);
    expect(reply.routed).toBe("blocked");
    expect(reply.reply.startsWith(BUDGET_PREFIX)).toBe(true);
    expect(h.suppressed()).toEqual(["budget_stop"]);
  });

  // Vakten slår inn midt i kjøringen: fire medlemmer (Gemma-familien er ikke løst her) x tre runder er 12 kall, så syntesen (det 13.) stoppes og feilen kommer rett fra rådet (ikke pakket).
  it.each([["eksplisitt", EXPLICIT, []], ["automatisk", HIGH_IMPACT, ["budget_stop"]]])("syntesen stoppes (%s): budsjettmeldingen, aldri 500", async (_label, text, span) => {
    const h = harness({ cloud: true, synthesis: "gyldig", spent: (calls) => (calls >= 12 ? SPENT : 0) });
    const reply = await h.engine.handle(identity, text as string);
    expect(h.allCalls()).toBe(12);
    expect(reply.routed).toBe("blocked");
    expect(reply.reply.startsWith(BUDGET_PREFIX)).toBe(true);
    expect(h.suppressed()).toEqual(span);
  });

  it.each([
    { label: "pakket i IncompleteCouncilError", error: () => new IncompleteCouncilError([{ provider: "anthropic", reason: "x" }], claudeBlocked()) },
    { label: "kastet direkte", error: () => claudeBlocked() }
  ])("Claude-kreditten ($label): eksplisitt gir kreditt-meldingen", async ({ error }) => {
    const h = harness({ cloud: true, council: failingCouncil(error) });
    const reply = await h.engine.handle(identity, EXPLICIT);
    expect(reply).toEqual({ reply: claudeBlocked().message, routed: "blocked" });
    expect(reply.reply).toContain("Claude-kreditten");
  });

  it.each([
    { label: "pakket", error: (): Error => new IncompleteCouncilError([], new BudgetExceededError("needs_approval", 500)) },
    { label: "direkte", error: (): Error => new BudgetExceededError("needs_approval", 500) }
  ])("uten eier-predikat ($label) vises aldri beløp", async ({ error }) => {
    const h = harness({ cloud: true, council: failingCouncil(error) });
    const reply = await h.engine.handle(identity, EXPLICIT);
    expect(reply.reply).toBe(`${BUDGET_PREFIX}${new BudgetExceededError("needs_approval", 500).message}`);
    expect(reply.reply).not.toContain("kr)");
  });

  it("HTTP: 200 med budsjettmeldingen", async () => {
    const res = await ask(await serve(harness({ cloud: true, spent: overBudget }).engine), EXPLICIT);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ routed: "blocked", reply: expect.stringContaining("budsjettvakten") });
  });

  it("uten NOEN konfigurert modell er det fortsatt 503 (ikke en budsjettmelding)", async () => {
    const h = harness({ local: false, council: failingCouncil(() => new IncompleteCouncilError([], new BudgetExceededError("hard_blocked", SPENT))) });
    await expect(h.engine.handle(identity, EXPLICIT)).rejects.toBeInstanceOf(IncompleteCouncilError);
  });

  it("en annen rådsfeil svelges ikke, verken automatisk eller eksplisitt", async () => {
    for (const text of [HIGH_IMPACT, EXPLICIT]) {
      const h = harness({ cloud: true, council: failingCouncil(() => new Error("noe annet")) });
      await expect(h.engine.handle(identity, text), text).rejects.toThrow("noe annet");
      expect(h.suppressed(), text).toEqual([]);
    }
  });
});
