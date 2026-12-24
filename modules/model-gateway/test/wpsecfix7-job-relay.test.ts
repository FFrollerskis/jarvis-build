import { mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { AnthropicAdapter, sanitizeRelayBody, type SanitizedRelayBody } from "@jarvis/provider-adapters";
import {
  ClaudeBudgetEnforcer, DEFAULT_JOB_RELAY_TIMINGS, DEFAULT_PRICING, MemoryTraceSink, ModelGateway, claudeBudgetConfigFromEnv, neverSent,
  type GatewayOptions, type JobRelayGuards, type JobRelayJob, type JobRelayReply, type JobRelayTimings, type ProviderPauseSource
} from "../src/index.ts";

/**
 * WP-SECFIX7 (M3): jobbreléet i ModelGateway mot ekte Postgres og en falsk leverandør på loopback. Ingen ekte nøkkel og ingen nettverkstilgang: nøkkelen settes sammen ved kjøring og sjekkes kun mot den falske leverandøren.
 */
const KEY = ["fake", "vendor", "key", "for", "test"].join("-");
let stopPostgres: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let vendor: Server;
let vendorUrl = "";

interface Seen { headers: IncomingMessage["headers"]; body: Record<string, unknown>; raw: string }
let seen: Seen[] = [];
type Responder = (req: Seen, res: ServerResponse) => void | Promise<void>;
let respond: Responder;

const START = (input: number) => ({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", usage: { input_tokens: input, output_tokens: 1 } } });
const DELTA = (output: number) => ({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: output } });
const STOP = { type: "message_stop" };
const frame = (event: { type: string }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

const sseOk = (input = 1_000, output = 200): Responder => (_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_1", "x-internal": "hidden" });
  res.write(frame(START(input)));
  res.write(frame(DELTA(output)));
  res.end(frame(STOP));
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-secfix7-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopPostgres = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_test LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_test");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-a','Tenant A','person'), ('tenant-b','Tenant B','person');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_test", password: "pw2" });
  vendor = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const entry: Seen = { headers: req.headers, body: JSON.parse(raw) as Record<string, unknown>, raw };
      seen.push(entry);
      void respond(entry, res);
    });
  });
  await new Promise<void>((resolve) => vendor.listen(0, "127.0.0.1", resolve));
  vendorUrl = `http://127.0.0.1:${(vendor.address() as AddressInfo).port}`;
}, 240_000);

afterAll(async () => {
  vendor?.closeAllConnections();
  await new Promise<void>((resolve) => vendor.close(() => resolve()));
  await appPool?.end();
  await adminPool?.end();
  await stopPostgres?.();
}, 120_000);

beforeEach(async () => {
  seen = [];
  respond = sseOk();
  await adminPool.query("DELETE FROM cost_events");
});

class Pause implements ProviderPauseSource {
  names = new Set<string>();
  fail = false;
  async pausedProviders(): Promise<ReadonlySet<string>> {
    if (this.fail) throw new Error("db");
    return new Set(this.names);
  }
}
const brake = (): JobRelayGuards & { on: boolean; fail: boolean } => ({
  on: false, fail: false,
  async brakeActive() {
    if (this.fail) throw new Error("x");
    return this.on;
  }
});

interface Rig { gateway: ModelGateway; pause: Pause; guards: ReturnType<typeof brake> }
function rig(over: Partial<GatewayOptions> = {}, opts: { key?: string | undefined; url?: string; timings?: Partial<JobRelayTimings> } = {}): Rig {
  const pause = new Pause();
  const key = "key" in opts ? opts.key : KEY;
  const gateway = new ModelGateway({
    pool: appPool, trace: new MemoryTraceSink(), providerPause: pause,
    providers: [new AnthropicAdapter(key, "claude-sonnet-5-5", opts.url ?? vendorUrl)],
    jobRelayTimings: { ...DEFAULT_JOB_RELAY_TIMINGS, watch_ms: 20, ...opts.timings },
    ...over
  });
  return { gateway, pause, guards: brake() };
}

let jobSeq = 0;
const job = (over: Partial<JobRelayJob> = {}): JobRelayJob => ({
  tenant_id: "tenant-a", task_id: `task-${(jobSeq += 1)}`, session_id: "worker-coding", budget_ore: 1_000, max_calls: 40, daily_cap_ore: 0, ...over
});

const request = (over: Record<string, unknown> = {}): SanitizedRelayBody => {
  const result = sanitizeRelayBody({ model: "claude-sonnet-5-5", max_tokens: 128_000, stream: true, metadata: { user_id: "x" }, messages: [{ role: "user", content: "hei" }], ...over });
  if (!result.ok) throw new Error(result.reason);
  return result.value;
};

async function send(r: Rig, j: JobRelayJob, over: Record<string, unknown> = {}, signal = new AbortController().signal): Promise<JobRelayReply> {
  return r.gateway.relayJobCall(j, "claude-sonnet-5-5", { request: request(over), signal, anthropicBeta: "context-management-2025-06-27", anthropicVersion: "2023-06-01" }, r.guards);
}
/** Leser hele svaret og bokfører. */
async function drain(reply: JobRelayReply): Promise<{ text: string; settlement: Awaited<ReturnType<Extract<JobRelayReply, { kind: "response" }>["settle"]>> }> {
  if (reply.kind !== "response") throw new Error(`avslått: ${reply.reason}`);
  const chunks: Uint8Array[] = [];
  try {
    for await (const chunk of reply.body) chunks.push(chunk);
  } catch {
    // avbrutt strøm - bokføringen skjer uansett
  }
  return { text: Buffer.concat(chunks).toString("utf8"), settlement: await reply.settle() };
}
const refusal = (reply: JobRelayReply): { status: number; reason: string } => {
  if (reply.kind !== "refused") throw new Error("forventet avslag");
  return { status: reply.status, reason: reply.reason };
};
const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 500 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(condition()).toBe(true);
};
const rows = async (taskId: string) =>
  (await adminPool.query("SELECT tenant_id, task_id, session_id, kind, amount_ore, provider, model, input_tokens, output_tokens, purpose, success, stream FROM cost_events WHERE task_id = $1 ORDER BY cost_id", [taskId])).rows as Array<Record<string, unknown>>;
const seed = async (amount: number, taskId: string | null = null, tenant = "tenant-a") =>
  adminPool.query("INSERT INTO cost_events (tenant_id, task_id, kind, amount_ore) VALUES ($1, $2, 'model:test', $3)", [tenant, taskId, amount]);

describe("plan: portene før jobben får en modell", () => {
  it("alle porter åpne: jobbens modell", async () => {
    const r = rig();
    expect(await r.gateway.planJobModel(job(), "claude-sonnet-5-5", r.guards)).toEqual({ ok: true, model: "claude-sonnet-5-5" });
    expect(await rows(`task-${jobSeq}`)).toEqual([]);
  });

  const cases: Array<[string, string, (r: Rig) => Promise<{ over?: Partial<JobRelayJob>; model?: string }>]> = [
    ["nødbremsen på", "kill_switch_active", async (r) => { r.guards.on = true; return {}; }],
    ["bremsen kan ikke leses", "kill_switch_unreadable", async (r) => { r.guards.fail = true; return {}; }],
    ["Anthropic pauset eller nøkkelen tilbakekalt", "provider_paused", async (r) => { r.pause.names.add("anthropic"); return {}; }],
    ["pausetilstanden kan ikke leses", "pause_state_unavailable", async (r) => { r.pause.fail = true; return {}; }],
    ["en modell uten prisrad", "model_not_priced", async () => ({ model: "claude-opus-5-6" })],
    ["jobbens budsjett er for lite til ett kall", "job_budget_exhausted", async () => ({ over: { budget_ore: 5 } })],
    ["jobben har brukt budsjettet (tidligere forsøk teller)", "job_budget_exhausted", async () => { await seed(990, "task-used"); return { over: { task_id: "task-used" } }; }],
    ["kalltaket er nådd", "job_call_limit", async () => { await seed(1, "task-full"); await seed(1, "task-full"); return { over: { task_id: "task-full", max_calls: 2 } }; }],
    ["dagstaket er nådd", "daily_cap_reached", async () => { await seed(995); return { over: { daily_cap_ore: 1_000 } }; }],
    ["månedsgrensen (hard)", "budget_hard_blocked", async () => { await seed(400_000); return {}; }],
    ["godkjenningsgrensen", "budget_needs_approval", async () => { await seed(250_000); return {}; }],
    ["månedssummen kan ikke leses", "spend_unreadable", async (r) => { r.gateway["guard"].evaluate = async () => { throw new Error("db"); }; return {}; }]
  ];
  it.each(cases)("%s: %s", async (_name, reason, arrange) => {
    const r = rig();
    const { over, model } = await arrange(r);
    expect(await r.gateway.planJobModel(job(over), model ?? "claude-sonnet-5-5", r.guards)).toEqual({ ok: false, reason });
    expect(seen).toHaveLength(0);
  });

  it("uten nøkkel i worker: provider_not_configured", async () => {
    const r = rig({}, { key: undefined });
    expect(await r.gateway.planJobModel(job(), "claude-sonnet-5-5", r.guards)).toEqual({ ok: false, reason: "provider_not_configured" });
  });

  it("Claude-kreditten brukt opp: claude_budget_closed, og kallet nektes også", async () => {
    const config = claudeBudgetConfigFromEnv({ JARVIS_CLAUDE_BUDGET_USD: "1" })!;
    const enforcer = new ClaudeBudgetEnforcer({ config, pool: appPool, trace: new MemoryTraceSink(), actor_person_id: "owner-1" });
    await adminPool.query("INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model) VALUES ('tenant-a', 'model:anthropic', $1, 'anthropic', 'claude-sonnet-5-5')", [config.budget_ore * 2]);
    const r = rig({ claudeBudget: enforcer });
    expect(await r.gateway.planJobModel(job(), "claude-sonnet-5-5", r.guards)).toEqual({ ok: false, reason: "claude_budget_closed" });
    expect(refusal(await send(r, job()))).toEqual({ status: 403, reason: "claude_budget_closed" });
    expect(seen).toHaveLength(0);
  });
});

describe("call: videresending", () => {
  it("leverandøren får den EKTE nøkkelen og en rensket, kappet kropp; strømmen går uendret tilbake og forbruket bokføres på jobben", async () => {
    const r = rig();
    const j = job({ budget_ore: 20_000 });
    const reply = await send(r, j);
    expect(reply.kind === "response" && reply.headers).toEqual({ "content-type": "text/event-stream", "request-id": "req_1" });
    const { text, settlement } = await drain(reply);
    expect(text).toBe(frame(START(1_000)) + frame(DELTA(200)) + frame(STOP));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers["x-api-key"]).toBe(KEY);
    expect(seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen[0]!.headers["anthropic-beta"]).toBe("context-management-2025-06-27");
    expect(seen[0]!.body["max_tokens"]).toBe(32_000);
    expect(seen[0]!.body["metadata"]).toBeUndefined();
    expect(settlement).toEqual({ cost_ore: 5, complete: true, abort_reason: null });
    expect(await rows(j.task_id)).toEqual([{
      tenant_id: "tenant-a", task_id: j.task_id, session_id: "worker-coding", kind: "model:anthropic", amount_ore: 5, provider: "anthropic", model: "claude-sonnet-5-5",
      input_tokens: 1_000, output_tokens: 200, purpose: "CODE", success: true, stream: true
    }]);
  });

  it("adapteren filtrerer anthropic-beta selv: ukjente navn går aldri til leverandøren", async () => {
    const r = rig();
    const anthropicBeta = "context-1m-2025-08-07,context-management-2025-06-27";
    await drain(await r.gateway.relayJobCall(job(), "claude-sonnet-5-5", { request: request(), signal: new AbortController().signal, anthropicBeta }, r.guards));
    expect(seen[0]!.headers["anthropic-beta"]).toBe("context-management-2025-06-27");
  });

  it("ikke-strømmet svar bokføres fra usage i JSON", async () => {
    const r = rig();
    respond = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [], stop_reason: "end_turn", usage: { input_tokens: 500, output_tokens: 100 } }));
    };
    const j = job();
    const { settlement } = await drain(await send(r, j, { stream: false }));
    expect(settlement).toMatchObject({ complete: true, cost_ore: 3 });
  });

  it("max_tokens kappes til det restbudsjettet tåler, og tenkekvoten holdes under", async () => {
    const r = rig();
    const j = job({ budget_ore: 50 });
    await drain(await send(r, j, { thinking: { type: "enabled", budget_tokens: 30_000 } }));
    const sent = seen[0]!.body as { max_tokens: number; thinking: { budget_tokens: number } };
    expect(sent.max_tokens).toBeGreaterThanOrEqual(2_048);
    expect(sent.max_tokens).toBeLessThanOrEqual(Math.floor((50 * 1000) / 10.5));
    expect(sent.thinking.budget_tokens).toBe(sent.max_tokens - 1);
  });

  it("når budsjettet ikke rekker til kallet nektes det uten å kontakte leverandøren", async () => {
    const r = rig();
    const j = job({ budget_ore: 1_000 });
    await seed(985, j.task_id);
    expect(refusal(await send(r, j))).toEqual({ status: 403, reason: "job_budget_exhausted" });
    expect(seen).toHaveLength(0);
  });

  it("jobbudsjettet kappes til kontraktens øvre grense (20 000 øre), også når jobben ber om mer", async () => {
    const r = rig();
    const j = job({ budget_ore: 1_000_000 });
    await seed(20_000, j.task_id);
    expect(refusal(await send(r, j))).toEqual({ status: 403, reason: "job_budget_exhausted" });
    expect(seen).toHaveLength(0);
  });

  it("budsjettet deles mellom gateway-instanser (nytt forsøk eller omstart)", async () => {
    const j = job({ budget_ore: 30 });
    respond = sseOk(2_000, 2_000);
    await drain(await send(rig(), j));
    expect((await rows(j.task_id))[0]).toMatchObject({ amount_ore: 26 });
    expect(refusal(await send(rig(), j))).toEqual({ status: 403, reason: "job_budget_exhausted" });
  });

  it("to samtidige kall kan ikke overskride budsjettet: reservasjonen til det første blokkerer det andre", async () => {
    const r = rig();
    const j = job({ budget_ore: 350 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    respond = async (_req, res) => {
      await held;
      sseOk()(_req, res);
    };
    const first = send(r, j);
    // Det første kallet må ha reservert og være sendt før det andre starter (rekkefølgen gjennom portene er ellers ikke gitt).
    await waitFor(() => seen.length === 1);
    const second = await send(r, j);
    expect(refusal(second)).toEqual({ status: 403, reason: "job_budget_exhausted" });
    release();
    await drain(await first);
    expect(seen).toHaveLength(1);
    // Etter bokføringen er reservasjonen frigitt: neste kall slipper til.
    respond = sseOk();
    await drain(await send(r, j));
    expect(seen).toHaveLength(2);
  });

  it("et bokført kall frigir reservasjonen sin også mens et annet kall fra samme jobb pågår", async () => {
    const r = rig();
    const j = job({ budget_ore: 500 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    respond = async (req, res) => {
      if (seen.length === 2) await held;
      sseOk()(req, res);
    };
    // Det første reserverer full utdata (ca. 336 øre), det andre resten; det andre holdes hos leverandøren.
    const first = await send(r, j);
    const second = send(r, j);
    await waitFor(() => seen.length === 2);
    await drain(first);
    // Kun 5 øre ble bokført for det første, så det tredje får nesten full utdata igjen mens det andre fortsatt er reservert.
    await drain(await send(r, j));
    expect(seen[2]!.body["max_tokens"]).toBeGreaterThan(30_000);
    // Men ikke full utdata: det andre kallets reservasjon skal fortsatt telle mot jobbens budsjett.
    expect(seen[2]!.body["max_tokens"]).toBeLessThan(32_000);
    release();
    await drain(await second);
    expect(seen).toHaveLength(3);
  });

  it("samtidige kall kan ikke passere kalltaket", async () => {
    const r = rig();
    const j = job({ max_calls: 1, budget_ore: 20_000 });
    const results = await Promise.all([send(r, j), send(r, j), send(r, j)]);
    expect(results.filter((x) => x.kind === "response")).toHaveLength(1);
    for (const x of results) {
      if (x.kind === "response") await drain(x);
      else expect(x.reason).toBe("job_call_limit");
    }
    expect(seen).toHaveLength(1);
  });

  it("dagstaket gjelder også per kall, og en annen tenant påvirkes ikke", async () => {
    const r = rig();
    await seed(995);
    expect(refusal(await send(r, job({ daily_cap_ore: 1_000 })))).toEqual({ status: 403, reason: "daily_cap_reached" });
    const other = job({ tenant_id: "tenant-b", daily_cap_ore: 1_000 });
    await drain(await send(r, other));
    expect(seen).toHaveLength(1);
  });

  it("nødbremsen og pausen stopper et kall før det sendes", async () => {
    const r = rig();
    r.guards.on = true;
    expect(refusal(await send(r, job()))).toEqual({ status: 403, reason: "kill_switch_active" });
    r.guards.on = false;
    r.pause.names.add("anthropic");
    expect(refusal(await send(r, job()))).toEqual({ status: 403, reason: "provider_paused" });
    expect(seen).toHaveLength(0);
  });

  it("annen modell enn billettens (eller uten prisrad) nektes uten å bli sendt", async () => {
    const r = rig();
    expect(refusal(await send(r, job(), { model: "claude-haiku-4-5-20251001" }))).toEqual({ status: 400, reason: "model_not_allowed" });
    expect(refusal(await send(r, job(), { model: "claude-opus-5-6" }))).toEqual({ status: 400, reason: "model_not_allowed" });
    expect(seen).toHaveLength(0);
  });

  it("delt rate limit: over grensen gir 429 med retry-after", async () => {
    const r = rig({ maxCallsPerMinute: 1 });
    await drain(await send(r, job()));
    const reply = await send(r, job());
    expect(reply).toMatchObject({ kind: "refused", status: 429, reason: "rate_limited", retryAfterSeconds: 10 });
  });

  it("avslåtte kall bruker ikke opp rate-grensen: bare kall som sendes videre teller", async () => {
    const r = rig({ maxCallsPerMinute: 1 });
    r.guards.on = true;
    for (let i = 0; i < 3; i += 1) expect(refusal(await send(r, job()))).toEqual({ status: 403, reason: "kill_switch_active" });
    r.guards.on = false;
    expect(refusal(await send(r, job({ budget_ore: 5 })))).toEqual({ status: 403, reason: "job_budget_exhausted" });
    expect(refusal(await send(r, job(), { model: "claude-haiku-4-5-20251001" }))).toEqual({ status: 400, reason: "model_not_allowed" });
    const gone = new AbortController();
    gone.abort();
    expect(refusal(await send(r, job(), {}, gone.signal))).toEqual({ status: 403, reason: "client_gone" });
    await drain(await send(r, job()));
    expect(refusal(await send(r, job()))).toEqual({ status: 429, reason: "rate_limited" });
    expect(seen).toHaveLength(1);
  });

  it("et kall som nektes av rate-grensen reserverer ingenting", async () => {
    const r = rig({ maxCallsPerMinute: 1 });
    await drain(await send(r, job()));
    const j = job({ max_calls: 1 });
    expect(refusal(await send(r, j))).toEqual({ status: 429, reason: "rate_limited" });
    // Rate-vinduet tømmes. Hadde reservasjonen ligget igjen, ville kalltaket (1) stoppet neste forsøk.
    r.gateway["callTimestamps"].clear();
    await drain(await send(r, j));
    expect(seen).toHaveLength(2);
  });
});

describe("call: input reserveres konservativt (tekstdokument og verktøy-input er tekst, ikke media)", () => {
  /** ~100 000 tokens: ca. 262 øre inn (skrivepris på cachen) i tillegg til 336 øre for 32 000 tokens ut. */
  const long = "a".repeat(300_000);
  const textDocument = [{ role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: long } }] }];
  const toolInput = [{ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Write", input: { data: long } }] }];

  it.each([["et tekstdokument", textDocument], ["et verktøy-input med feltet data", toolInput]])(
    "input alene over budsjettet nektes uten at leverandøren kontaktes: %s", async (_name, messages) => {
      const r = rig();
      expect(refusal(await send(r, job({ budget_ore: 200 }), { messages }))).toEqual({ status: 403, reason: "job_budget_exhausted" });
      expect(seen).toHaveLength(0);
    });

  it("gratis utdata: en input som alene er over budsjettet nektes fortsatt", async () => {
    const pricing = { ...DEFAULT_PRICING, rates: { ...DEFAULT_PRICING.rates, "anthropic:claude-sonnet-5-5": { input_per_1k_ore: 2.1, output_per_1k_ore: 0 } } };
    const r = rig({ pricing });
    expect(refusal(await send(r, job({ budget_ore: 200 }), { messages: textDocument }))).toEqual({ status: 403, reason: "job_budget_exhausted" });
    expect(seen).toHaveLength(0);
  });

  it("input trekkes fra før utdataene: max_tokens kappes til det som er igjen", async () => {
    const r = rig();
    respond = sseOk(100_000, 200);
    await drain(await send(r, job({ budget_ore: 400 }), { messages: textDocument }));
    const sent = seen[0]!.body["max_tokens"] as number;
    expect(sent).toBeGreaterThanOrEqual(2_048);
    expect(sent).toBeLessThan(14_000);
  });

  it("parallelle kall kan ikke overskride jobbtaket når inputen teller", async () => {
    const r = rig();
    const j = job({ budget_ore: 800 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    respond = async (_req, res) => {
      await held;
      sseOk(100_000, 200)(_req, res);
    };
    const first = send(r, j, { messages: textDocument });
    await waitFor(() => seen.length === 1);
    expect(refusal(await send(r, j, { messages: textDocument }))).toEqual({ status: 403, reason: "job_budget_exhausted" });
    release();
    await drain(await first);
    expect(seen).toHaveLength(1);
    expect((await rows(j.task_id))[0]!["amount_ore"]).toBeLessThanOrEqual(800);
  });

  it("en PDF kan ikke passere jobb- eller dagstaket: den sendes aldri, så leverandøren får ingen sider å regne", async () => {
    // Falsk leverandør som tar betalt per side: får den et PDF-dokument, melder den sidenes tokens (600 sider).
    respond = (req, res) => sseOk(req.raw.includes("application/pdf") ? 900_000 : 1_000, 100)(req, res);
    const r = rig();
    const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: `JVBERi0x${"A".repeat(7_000)}` } };
    const messages = [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [pdf] }, pdf] }];
    const j = job({ budget_ore: 100, daily_cap_ore: 150 });
    const replies = await Promise.all([1, 2, 3, 4].map(() => send(r, j, { messages })));
    for (const reply of replies) if (reply.kind === "response") await drain(reply);
    const booked = (await rows(j.task_id)).reduce((sum, row) => sum + Number(row["amount_ore"]), 0);
    expect(booked).toBeGreaterThan(0);
    expect(booked).toBeLessThanOrEqual(100);
    expect(seen.every((call) => !call.raw.includes("JVBERi0"))).toBe(true);
  });

  it("parallelle kall fra TO jobber deler dagstaket: den andre nektes mens den første er underveis", async () => {
    const r = rig();
    const first = job({ budget_ore: 20_000, daily_cap_ore: 800 });
    const second = job({ budget_ore: 20_000, daily_cap_ore: 800 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    respond = async (_req, res) => {
      await held;
      sseOk(100_000, 200)(_req, res);
    };
    const running = send(r, first, { messages: textDocument });
    await waitFor(() => seen.length === 1);
    expect(refusal(await send(r, second, { messages: textDocument }))).toEqual({ status: 403, reason: "daily_cap_reached" });
    release();
    await drain(await running);
    expect(seen).toHaveLength(1);
  });
});

describe("call: avbrudd og ukjent bruk bokfører reservasjonen", () => {
  const hanging: Responder = (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame(START(1_000)));
  };
  const abortCase = async (arrange: (r: Rig, client: AbortController) => void, timings: Partial<JobRelayTimings> = {}) => {
    const r = rig({}, { timings });
    const j = job({ budget_ore: 20_000 });
    respond = hanging;
    const client = new AbortController();
    const reply = await send(r, j, {}, client.signal);
    arrange(r, client);
    const { settlement } = await drain(reply);
    const booked = await rows(j.task_id);
    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({ success: false });
    expect(booked[0]!["amount_ore"]).toBeGreaterThan(300);
    return settlement;
  };

  it("nødbremsen mens svaret strømmer", async () => {
    const settlement = await abortCase((r) => { r.guards.on = true; });
    expect(settlement).toMatchObject({ complete: false, abort_reason: "kill_switch_active" });
  });

  it("bremsen blir uleselig mens svaret strømmer", async () => {
    const settlement = await abortCase((r) => { r.guards.fail = true; });
    expect(settlement).toMatchObject({ abort_reason: "kill_switch_unreadable" });
  });

  it("pause eller tilbakekall mens svaret strømmer", async () => {
    const settlement = await abortCase((r) => { r.pause.names.add("anthropic"); });
    expect(settlement).toMatchObject({ abort_reason: "provider_paused" });
  });

  it("pausetilstanden blir uleselig (og siste kjente for gammel) mens svaret strømmer", async () => {
    // Gatewayen bruker siste kjente tilstand en kort stund; klokken hoppes forbi den grensen.
    let skew = 0;
    const r = rig({ now: () => Date.now() + skew });
    respond = hanging;
    const reply = await send(r, job({ budget_ore: 20_000 }));
    r.pause.fail = true;
    skew = 3_600_000;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect((await drain(reply)).settlement).toMatchObject({ complete: false, abort_reason: "pause_state_unavailable" });
    } finally {
      log.mockRestore();
    }
  });

  it("jobben går fra forespørselen", async () => {
    const settlement = await abortCase((_r, client) => { setTimeout(() => client.abort(), 30); });
    expect(settlement).toMatchObject({ abort_reason: "client_gone" });
  });

  it("leverandøren henger midt i strømmen (tomgangsfrist)", async () => {
    const settlement = await abortCase(() => undefined, { idle_ms: 100 });
    expect(settlement).toMatchObject({ abort_reason: "vendor_timeout" });
  });

  it("total frist gjelder også en strøm som drypper", async () => {
    const r = rig({}, { timings: { total_ms: 150, idle_ms: 10_000 } });
    const j = job({ budget_ore: 20_000 });
    respond = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const timer = setInterval(() => res.write(": ping\n\n"), 20);
      res.on("close", () => clearInterval(timer));
    };
    const { settlement } = await drain(await send(r, j));
    expect(settlement).toMatchObject({ complete: false, abort_reason: "vendor_timeout" });
  });

  it("jobben går etter at sluttregnskapet er mottatt: den faktiske bruken bokføres, ikke reservasjonen", async () => {
    const r = rig();
    const j = job({ budget_ore: 20_000 });
    respond = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame(START(1_000)) + frame(DELTA(200)) + frame(STOP));
      // Leverandøren holder strømmen åpen; jobben legger på.
    };
    const client = new AbortController();
    const reply = await send(r, j, {}, client.signal);
    if (reply.kind !== "response") throw new Error(reply.reason);
    const iterator = reply.body[Symbol.asyncIterator]();
    let text = "";
    while (!text.includes("message_stop")) text += Buffer.from((await iterator.next()).value as Uint8Array).toString("utf8");
    client.abort();
    expect(await reply.settle()).toEqual({ cost_ore: 5, complete: true, abort_reason: "client_gone" });
    expect((await rows(j.task_id))[0]).toMatchObject({ amount_ore: 5, success: true });
  });

  it("strømmen ender uten message_stop: reservasjonen bokføres", async () => {
    const r = rig();
    const j = job({ budget_ore: 20_000 });
    respond = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame(START(1_000)));
    };
    const { settlement } = await drain(await send(r, j));
    expect(settlement.complete).toBe(false);
    expect((await rows(j.task_id))[0]!["amount_ore"]).toBeGreaterThan(300);
  });

  it("ingen svarhoder innen fristen: 504, reservasjonen bokføres", async () => {
    const r = rig({}, { timings: { headers_ms: 100 } });
    const j = job({ budget_ore: 20_000 });
    respond = () => undefined;
    expect(refusal(await send(r, j))).toEqual({ status: 504, reason: "vendor_timeout" });
    expect((await rows(j.task_id))[0]!["amount_ore"]).toBeGreaterThan(300);
  });
});

describe("call: leverandørfeil", () => {
  const failing = (status: number, body: unknown, headers: Record<string, string> = {}): Responder => (_req, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };

  it("429 og 529 beholder status og retry-after; kallet bokføres med 0 øre (og teller mot kalltaket)", async () => {
    const r = rig();
    const j = job({ max_calls: 2 });
    respond = failing(429, { error: { type: "rate_limit_error", message: "slow" } }, { "retry-after": "7" });
    expect(await send(r, j)).toMatchObject({ kind: "refused", status: 429, reason: "vendor_rate_limited", retryAfterSeconds: 7 });
    respond = failing(529, {});
    expect(await send(r, j)).toMatchObject({ kind: "refused", status: 529, reason: "vendor_server_error" });
    expect((await rows(j.task_id)).map((x) => [x["amount_ore"], x["success"]])).toEqual([[0, false], [0, false]]);
    expect(refusal(await send(r, j))).toEqual({ status: 403, reason: "job_call_limit" });
  });

  it("401 sender aldri leverandørens tekst videre", async () => {
    const r = rig();
    respond = failing(401, { error: { type: "authentication_error", message: `invalid x-api-key ${KEY}` } });
    const reply = await send(r, job());
    expect(reply).toEqual({ kind: "refused", status: 403, reason: "vendor_auth_failed" });
  });

  it("400 bærer en rensket feiltekst (nøkkelen er fjernet)", async () => {
    const r = rig();
    respond = failing(400, { error: { type: "invalid_request_error", message: `prompt is too long ${KEY}` } });
    const reply = await send(r, job());
    expect(reply).toMatchObject({ kind: "refused", status: 400, reason: "vendor_rejected_request", errorType: "invalid_request_error", vendorMessage: "prompt is too long [REDACTED]" });
  });

  /** En port ingen lytter på (port 1 er en «bad port» i fetch og oppfører seg ikke som en nede leverandør). */
  const closedPort = async (): Promise<number> => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  };

  it.each([
    ["ingen lytter på porten", async () => `http://127.0.0.1:${await closedPort()}`],
    ["navnet finnes ikke", async () => "http://nonexistent.invalid"],
    ["TLS-håndtrykket feiler", async () => vendorUrl.replace("http://", "https://")]
  ])("feil FØR noe er sendt: 529 og 0 øre (%s)", async (_name, url) => {
    const r = rig({}, { url: await url() });
    const j = job();
    const reply = await send(r, j);
    expect(refusal(reply)).toEqual({ status: 529, reason: "vendor_unreachable" });
    expect(reply.kind === "refused" && reply.cost_ore).toBeFalsy();
    expect((await rows(j.task_id))[0]).toMatchObject({ amount_ore: 0, success: false });
    expect(seen).toHaveLength(0);
  });

  it("forbindelsen brytes ETTER at forespørselen er mottatt: reservasjonen bokføres og beløpet følger avslaget", async () => {
    const r = rig();
    const j = job({ budget_ore: 20_000 });
    respond = (_req, res) => { res.destroy(); };
    const reply = await send(r, j);
    const booked = (await rows(j.task_id))[0]!;
    expect(booked).toMatchObject({ success: false });
    expect(booked["amount_ore"]).toBeGreaterThan(300);
    expect(reply).toMatchObject({ kind: "refused", status: 529, reason: "vendor_unreachable", cost_ore: booked["amount_ore"] });
    expect(seen).toHaveLength(1);
  });

  it("frist uten svarhoder: avslaget bærer det bokførte beløpet", async () => {
    const r = rig({}, { timings: { headers_ms: 100 } });
    const j = job({ budget_ore: 20_000 });
    respond = () => undefined;
    const reply = await send(r, j);
    expect(reply).toMatchObject({ kind: "refused", status: 504, reason: "vendor_timeout", cost_ore: (await rows(j.task_id))[0]!["amount_ore"] });
  });

  it("en omdirigering følges aldri (nøkkelen går aldri til en annen vert)", async () => {
    const taken: Array<IncomingMessage["headers"]> = [];
    const thief = createServer((req, res) => { taken.push(req.headers); res.end("{}"); });
    await new Promise<void>((resolve) => thief.listen(0, "127.0.0.1", resolve));
    try {
      const r = rig();
      respond = failing(307, "", { location: `http://127.0.0.1:${(thief.address() as AddressInfo).port}/v1/messages` });
      expect(refusal(await send(r, job({ budget_ore: 20_000 })))).toEqual({ status: 529, reason: "vendor_unreachable" });
      expect(seen).toHaveLength(1);
      expect(taken).toEqual([]);
    } finally {
      thief.closeAllConnections();
      await new Promise<void>((resolve) => thief.close(() => resolve()));
    }
  });
});

describe("neverSent: bare feil som beviselig skjedde før en byte gikk ut gir 0 øre", () => {
  it.each([
    ["tilkobling nektet", { cause: { code: "ECONNREFUSED", syscall: "connect" } }, true],
    ["nettet er utilgjengelig", { cause: { code: "ENETUNREACH", syscall: "connect" } }, true],
    ["navneoppslag", { cause: { code: "ENOTFOUND", syscall: "getaddrinfo" } }, true],
    ["tilkoblingsfrist", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }, true],
    ["utløpt sertifikat", { cause: { code: "CERT_HAS_EXPIRED" } }, true],
    ["feil vertsnavn i sertifikatet", { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } }, true],
    ["alle adresser nektet", { cause: { errors: [{ syscall: "connect" }, { syscall: "connect" }] } }, true],
    ["én adresse ble nådd", { cause: { errors: [{ syscall: "connect" }, { code: "UND_ERR_SOCKET" }] } }, false],
    ["motparten lukket", { cause: { code: "UND_ERR_SOCKET" } }, false],
    ["nullstilt under lesing", { cause: { code: "ECONNRESET", syscall: "read" } }, false],
    ["omdirigering nektet", { cause: { message: "unexpected redirect" } }, false],
    ["tom samlefeil", { cause: { errors: [] } }, false],
    ["uten årsak", new Error("x"), false],
    ["ingenting", null, false]
  ])("%s", (_name, err, expected) => {
    expect(neverSent(err)).toBe(expected);
  });
});

describe("call: forbruket leses og bokføres aldri samtidig", () => {
  it("en lesing fra før bokføringen kan aldri møte en reservasjon som alt er frigitt", async () => {
    const r = rig();
    const j = job({ budget_ore: 350 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    respond = async (_req, res) => {
      await held;
      sseOk()(_req, res);
    };
    const first = send(r, j);
    await waitFor(() => seen.length === 1);
    // Det andre kallet leser tellerne nå, men får svaret først når det første er bokført (eller etter 300 ms, når bokføringen må vente på oss).
    const core = r.gateway["jobRelay"]!;
    const counters = core["counters"].bind(core);
    let read = false;
    let booked!: () => void;
    const bookedSignal = new Promise<void>((resolve) => { booked = resolve; });
    core["counters"] = async (entry: JobRelayJob) => {
      const result = await counters(entry);
      read = true;
      await Promise.race([bookedSignal, new Promise((resolve) => setTimeout(resolve, 300))]);
      return result;
    };
    const second = send(r, j);
    await waitFor(() => read);
    release();
    await drain(await first);
    booked();
    expect(refusal(await second)).toEqual({ status: 403, reason: "job_budget_exhausted" });
    expect(seen).toHaveLength(1);
  });
});

describe("Claude-kreditten: hver billett frigis, bokført beløp meldes, og modellen byttes kun i planen", () => {
  function pacing(ticket: { constraint?: "open" | "cheaper_model" | "closed"; downgrade_model?: string } = {}) {
    const events: string[] = [];
    const claudeBudget = {
      begin: async () => {
        events.push("begin");
        return { constraint: ticket.constraint ?? "open", downgrade_model: ticket.downgrade_model, noteBooked: (ore: number) => { events.push(`booked:${ore}`); }, release: () => { events.push("release"); } };
      }
    } as unknown as ClaudeBudgetEnforcer;
    return { events, r: rig({ claudeBudget }) };
  }

  it("et kall som går gjennom: det bokførte beløpet meldes, så frigis billetten", async () => {
    const { events, r } = pacing();
    await drain(await send(r, job()));
    expect(events).toEqual(["begin", "booked:5", "release"]);
  });

  it.each([
    ["stengt kreditt", { constraint: "closed" as const }, {}, "claude_budget_closed"],
    ["jobbens tak", {}, { budget_ore: 5 }, "job_budget_exhausted"]
  ])("et avslag (%s): billetten frigis uten bokføring", async (_name, ticket, over, reason) => {
    const { events, r } = pacing(ticket);
    expect(refusal(await send(r, job(over)))).toEqual({ status: 403, reason });
    expect(events).toEqual(["begin", "release"]);
  });

  it("jobbens forbruk kan ikke leses: nektet, ingenting sendes, billetten frigis", async () => {
    const { events, r } = pacing();
    await drain(await send(r, job()));
    events.length = 0;
    r.gateway["jobRelay"]!["counters"] = async () => { throw new Error("db"); };
    expect(refusal(await send(r, job()))).toEqual({ status: 403, reason: "spend_unreadable" });
    expect(await r.gateway.planJobModel(job(), "claude-sonnet-5-5", r.guards)).toEqual({ ok: false, reason: "spend_unreadable" });
    expect(events).toEqual(["begin", "release", "begin", "release"]);
    expect(seen).toHaveLength(1);
  });

  it("mislykket bokføring: billetten frigis, men beløpet meldes ikke som bokført", async () => {
    const { events, r } = pacing();
    r.gateway["recordCost"] = async () => { throw new Error("db"); };
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await drain(await send(r, job()));
    } finally {
      log.mockRestore();
    }
    expect(events).toEqual(["begin", "release"]);
  });

  it.each([
    ["priset", "claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001"],
    ["uten prisrad", "claude-unknown-9", "claude-sonnet-5-5"]
  ])("planen: en billigere modell som er %s", async (_name, downgrade, model) => {
    const { events, r } = pacing({ constraint: "cheaper_model", downgrade_model: downgrade });
    expect(await r.gateway.planJobModel(job(), "claude-sonnet-5-5", r.guards)).toEqual({ ok: true, model });
    expect(events).toEqual(["begin", "release"]);
  });

  it("midt i jobben byttes aldri modell: kallet sendes med billettens modell", async () => {
    const { r } = pacing({ constraint: "cheaper_model", downgrade_model: "claude-haiku-4-5-20251001" });
    await drain(await send(r, job()));
    expect(seen[0]!.body["model"]).toBe("claude-sonnet-5-5");
  });
});

describe("call: jobben går før videresending, og mislykket bokføring", () => {
  it("borte FØR videresending: ingenting sendes eller bokføres, og reservasjonen frigis", async () => {
    const r = rig();
    const j = job({ budget_ore: 400, max_calls: 1 });
    const client = new AbortController();
    const brakeActive = r.guards.brakeActive.bind(r.guards);
    r.guards.brakeActive = async () => { client.abort(); return brakeActive(); };
    expect(refusal(await send(r, j, {}, client.signal))).toEqual({ status: 403, reason: "client_gone" });
    expect(seen).toHaveLength(0);
    expect(await rows(j.task_id)).toEqual([]);
    r.guards.brakeActive = brakeActive;
    // Kalltaket er 1 og budsjettet rommer bare ett kall: hadde reservasjonen ligget igjen, ville dette blitt nektet.
    await drain(await send(r, j));
    expect(seen).toHaveLength(1);
  });

  it("mislykket bokføring: loggen får beløp, modell og tokentall, og reservasjonen beholdes", async () => {
    const r = rig();
    // Reservasjonen for ett kall er ca. 337 øre: blir den liggende, er det ikke rom til et neste.
    const j = job({ budget_ore: 350 });
    r.gateway["recordCost"] = async () => { throw new Error("db"); };
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => { logged.push(String(line)); });
    try {
      respond = sseOk(1_000, 200);
      await drain(await send(r, j));
    } finally {
      spy.mockRestore();
    }
    expect(logged.map((line) => JSON.parse(line))).toEqual([{ msg: "job_model_relay_booking_failed", task_id: j.task_id, model: "claude-sonnet-5-5", amount_ore: 5, input_tokens: 1_000, output_tokens: 200 }]);
    expect(await rows(j.task_id)).toEqual([]);
    expect(refusal(await send(r, j))).toEqual({ status: 403, reason: "job_budget_exhausted" });
  });
});
