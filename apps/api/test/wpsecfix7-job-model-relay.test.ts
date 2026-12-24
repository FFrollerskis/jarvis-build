import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations, type SignalDrainProc } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { DEFAULT_PRICING, MemoryTraceSink, ModelGateway, type GatewayOptions, type JobRelayJob } from "@jarvis/model-gateway";
import { AnthropicAdapter } from "@jarvis/provider-adapters";
import { JOB_MODEL_RELAY_SHUTDOWN_DEADLINE_MS, JobModelRelay, createJobModelRelayFromEnv, installJobModelRelayDrain, jobModelRelayConfigFromEnv, type JobModelRelayConfig, type JobModelRelayDeps } from "../src/job-model-relay.ts";

/**
 * WP-SECFIX7 (M1-M4): reléets HTTP-lytter med ekte ModelGateway, ekte Postgres og en falsk leverandør på loopback. Ingen ekte nøkkel: verdien settes sammen ved kjøring og sjekkes kun mot den falske leverandøren.
 */
const KEY = ["fake", "vendor", "key", "for", "relay", "test"].join("-");
const TENANT = "tenant-relay";
let stopPostgres: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let vendor: Server;
let vendorUrl = "";
interface Seen { headers: IncomingMessage["headers"]; body: Record<string, unknown> }
let seen: Seen[] = [];
let respond: (res: ServerResponse) => void;

const frame = (event: Record<string, unknown> & { type: string }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const START = frame({ type: "message_start", message: { usage: { input_tokens: 1_000, output_tokens: 1 } } });
const DELTA = frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 200 } });
const STOP = frame({ type: "message_stop" });
const sse = (res: ServerResponse): void => {
  res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_1" });
  res.end(START + DELTA + STOP);
};
const hanging = (res: ServerResponse): void => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(START);
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-secfix7-relay-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopPostgres = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_test LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_test");
  await adminPool.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Tenant','person')`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_test", password: "pw2" });
  vendor = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
      respond(res);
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

const relays: JobModelRelay[] = [];
beforeEach(async () => {
  seen = [];
  respond = sse;
  await adminPool.query("DELETE FROM cost_events");
});
afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.shutdown();
});

const CONFIG: JobModelRelayConfig = { model: "claude-sonnet-5-5", port: 0, bind: "127.0.0.1", maxCalls: 40, dailyCapOre: 0 };
const identity = { person_id: "person-owner", tenant_id: TENANT, memory_space_id: "personal", session_id: "worker-coding", device_id: "jarvis-core", channel: "api", auth_strength: "active" } as unknown as IdentityContext;

interface Rig { relay: JobModelRelay; port: number; brake: { on: boolean; isActiveDurable(): Promise<boolean> }; clock: { now: number }; gateway: ModelGateway }
async function rig(over: Partial<JobModelRelayDeps> = {}, gatewayOver: Partial<GatewayOptions> = {}): Promise<Rig> {
  const gateway = new ModelGateway({
    pool: appPool, trace: new MemoryTraceSink(), providers: [new AnthropicAdapter(KEY, "claude-sonnet-5-5", vendorUrl)],
    jobRelayTimings: { watch_ms: 20, headers_ms: 60_000, idle_ms: 60_000, total_ms: 60_000 }, ...gatewayOver
  });
  const brake = { on: false, isActiveDurable: async () => brake.on };
  const clock = { now: 1_000_000 };
  const relay = new JobModelRelay({ gateway, brake, pool: appPool, config: CONFIG, owner: { tenant_id: TENANT, person_id: "person-owner" }, now: () => clock.now, ...over });
  relays.push(relay);
  const port = await relay.listen();
  return { relay, port, brake, clock, gateway };
}
const openTicket = (r: Rig, budget = 1_000, task = `task-${Math.random().toString(36).slice(2, 10)}`) => r.relay.open({ task_id: task, identity, budget_ore: budget }).then((s) => ({ ...s, task }));

interface Answer { status: number; headers: IncomingMessage["headers"]; text: string; aborted: boolean }
function call(port: number, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer; signal?: AbortSignal; onResponse?: () => void }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: options.method ?? "POST", path: options.path ?? "/v1/messages?beta=true", headers: options.headers ?? {}, agent: false, ...(options.signal ? { signal: options.signal } : {}) }, (res) => {
      // Svarhodene er mottatt: reléet strømmer (en lukking eller brems fra nå av bryter en strøm, ikke et kall uten svar).
      options.onResponse?.();
      const chunks: Buffer[] = [];
      let aborted = false;
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("aborted", () => { aborted = true; });
      res.on("error", () => { aborted = true; });
      res.on("close", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8"), aborted: aborted || !res.complete }));
    });
    req.on("error", reject);
    req.end(options.body);
  });
}
const messages = (ticket: string, over: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
  const body = JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 128_000, stream: true, messages: [{ role: "user", content: "hei" }], metadata: { user_id: "u" }, ...over });
  return { headers: { "content-type": "application/json", "x-api-key": ticket, "content-length": String(Buffer.byteLength(body)), "anthropic-version": "2023-06-01", ...headers }, body };
};
const errorOf = (a: Answer) => (JSON.parse(a.text) as { error: { type: string; message: string } }).error;
const costRows = async (task: string) => (await adminPool.query("SELECT amount_ore, purpose, success, task_id, session_id, tenant_id FROM cost_events WHERE task_id = $1", [task])).rows;
const audits = async (task: string) => (await adminPool.query("SELECT type, person_id, tenant_id, session_id, task_id, payload FROM audit_events WHERE task_id = $1 AND type = 'coding.model_relay'", [task])).rows;

describe("konfigurasjon", () => {
  it("tom/usatt/off = av; enforce = standardverdiene", () => {
    for (const value of [undefined, "", "  ", "off"]) expect(jobModelRelayConfigFromEnv({ JARVIS_JOB_MODEL_RELAY: value }, DEFAULT_PRICING)).toBeNull();
    expect(jobModelRelayConfigFromEnv({ JARVIS_JOB_MODEL_RELAY: "enforce" }, DEFAULT_PRICING)).toEqual({ model: "claude-sonnet-5-5", port: 8790, bind: "127.0.0.1", maxCalls: 40, dailyCapOre: 3_000 });
  });

  it.each([
    [{ JARVIS_JOB_MODEL_RELAY: "on" }, "job_model_relay_mode_invalid"],
    [{ JARVIS_JOB_MODEL_RELAY: "true" }, "job_model_relay_mode_invalid"],
    [{ JARVIS_JOB_MODEL_RELAY: "Enforce" }, "job_model_relay_mode_invalid"],
    [{ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_MODEL: "claude-unknown-9" }, "job_model_relay_model_unpriced"],
    [{ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_MODEL: "claude sonnet" }, "job_model_relay_model_unpriced"],
    [{ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_PORT: "0" }, "job_model_relay_port_invalid"],
    [{ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_PORT: "70000" }, "job_model_relay_port_invalid"],
    [{ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_BIND: "192.168.1.2" }, "job_model_relay_bind_invalid"],
    [{ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_MAX_CALLS: "0" }, "job_model_relay_max_calls_invalid"],
    [{ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_MAX_CALLS: "501" }, "job_model_relay_max_calls_invalid"]
  ])("%o stopper oppstarten", (env, code) => {
    expect(() => jobModelRelayConfigFromEnv(env, DEFAULT_PRICING)).toThrow(code);
  });

  it("av: ingenting startes; opptatt port: oppstarten stopper med kode", async () => {
    const r = await rig();
    const deps = { gateway: r.gateway, brake: r.brake, pool: appPool, owner: { tenant_id: TENANT, person_id: "p" }, pricing: DEFAULT_PRICING };
    expect(await createJobModelRelayFromEnv({}, deps)).toBeUndefined();
    await expect(createJobModelRelayFromEnv({ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_PORT: String(r.port) }, deps)).rejects.toThrow("job_model_relay_listen_failed:EADDRINUSE");
  });
});

describe("billetten", () => {
  it("utstedes i riktig form og er jobb-bundet; en port stengt ved utstedelsen kaster en fast kode", async () => {
    const r = await rig();
    const a = await openTicket(r);
    const b = await openTicket(r);
    for (const t of [a, b]) expect(t.ticket).toMatch(/^jrt_[A-Za-z0-9_-]{43}$/);
    expect(a.ticket).not.toBe(b.ticket);
    expect(a.model).toBe("claude-sonnet-5-5");
    r.brake.on = true;
    await expect(openTicket(r)).rejects.toThrow("job_model_relay_refused:kill_switch_active");
    r.brake.on = false;
    await expect(openTicket(r, 1)).rejects.toThrow("job_model_relay_refused:job_budget_exhausted");
  });

  it("helse: kun med en gyldig billett (204); feil, gammel, tilbakekalt og utløpt gir 401; `authorization` teller aldri", async () => {
    const r = await rig();
    const t = await openTicket(r);
    const health = (headers: Record<string, string>) => call(r.port, { path: "/relay/health", headers: { "content-length": "0", ...headers } });
    expect((await health({ "x-api-key": t.ticket })).status).toBe(204);
    for (const headers of [{}, { authorization: `Bearer ${t.ticket}` }, { "x-api-key": `jrt_${"a".repeat(43)}` }, { "x-api-key": KEY }] as Array<Record<string, string>>) {
      expect((await health(headers)).status).toBe(401);
    }
    r.clock.now += 30 * 60_000;
    expect((await health({ "x-api-key": t.ticket })).status).toBe(401);
    r.clock.now -= 30 * 60_000;
    await t.close();
    await t.close();
    expect((await health({ "x-api-key": t.ticket })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });
  it("uleselig nødbremse feiler lukket: ingen billett, og et kall på en eksisterende billett nektes uten å nå leverandøren", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    r.brake.isActiveDurable = async () => { throw new Error("db"); };
    await expect(openTicket(r)).rejects.toThrow("job_model_relay_refused:kill_switch_unreadable");
    const answer = await call(r.port, messages(t.ticket));
    expect([answer.status, errorOf(answer).message]).toEqual([403, "jarvis_relay:kill_switch_unreadable"]);
    expect(seen).toHaveLength(0);
  });

  it("billetten lagres kun hashet: verken nøklene eller innholdet i tabellen inneholder billetten", async () => {
    const r = await rig();
    const t = await openTicket(r);
    const grants = (r.relay as unknown as { grants: Map<string, unknown> }).grants;
    expect([...grants.keys()]).toEqual([createHash("sha256").update(t.ticket).digest("hex")]);
    expect(JSON.stringify([...grants.values()])).not.toContain(t.ticket);
  });

  /** Uten gateway og database: kun utstedelsen (hvilken jobb reléet bygger, og taket på antall billetter). */
  const bareRelay = () => {
    const jobs: JobRelayJob[] = [];
    const gateway = {
      planJobModel: async (job: JobRelayJob) => { jobs.push(job); return { ok: true as const, model: "claude-sonnet-5-5" }; },
      relayJobCall: async () => { throw new Error("uventet"); }
    } as unknown as JobModelRelayDeps["gateway"];
    const relay = new JobModelRelay({ gateway, brake: { isActiveDurable: async () => false }, pool: appPool, config: CONFIG, owner: { tenant_id: TENANT, person_id: "person-owner" } });
    return { relay, jobs };
  };
  const open = (relay: JobModelRelay, who: Partial<IdentityContext> = {}) => relay.open({ task_id: "task-bare", identity: { ...identity, ...who } as IdentityContext, budget_ore: 1_000 });

  it("kun eierens egen jobb (tenant OG person, uten delegering) bokføres som owner_task i Claude-kreditten", async () => {
    const { relay, jobs } = bareRelay();
    await open(relay);
    await open(relay, { person_id: "person-other" });
    await open(relay, { tenant_id: "tenant-other" });
    // En delegat som handler på eierens vegne er ikke eieren (WP-SECFIX6 (C)): bakgrunnsbudsjett, ikke owner_task.
    await open(relay, { delegation_id: "delegation-1" });
    expect(jobs.map((j) => j.budget_origin)).toEqual(["owner_task", undefined, undefined, undefined]);
  });

  it("høyst 64 billetter samtidig; en lukket billett frigjør plassen", async () => {
    const { relay } = bareRelay();
    const sessions = [];
    for (let i = 0; i < 64; i += 1) sessions.push(await open(relay));
    await expect(open(relay)).rejects.toThrow("job_model_relay_refused:ticket_capacity");
    await sessions[0]!.close();
    await expect(open(relay)).resolves.toMatchObject({ model: "claude-sonnet-5-5" });
  });
});

describe("POST /v1/messages", () => {
  it("leverandøren får EKTE nøkkelen (aldri billetten eller klientens authorization), strømmen går tilbake, og forbruket bokføres på jobben", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    const answer = await call(r.port, messages(t.ticket, {}, { authorization: "Bearer klient-verdi", "anthropic-beta": "context-management-2025-06-27" }));
    expect(answer.status).toBe(200);
    expect(answer.headers["content-type"]).toBe("text/event-stream");
    expect(answer.text).toBe(START + DELTA + STOP);
    expect(answer.aborted).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers["x-api-key"]).toBe(KEY);
    expect(seen[0]!.headers["authorization"]).toBeUndefined();
    expect(seen[0]!.headers["anthropic-beta"]).toBe("context-management-2025-06-27");
    expect(JSON.stringify(seen[0]!.headers) + JSON.stringify(seen[0]!.body)).not.toContain(t.ticket);
    expect(seen[0]!.body["metadata"]).toBeUndefined();
    expect(seen[0]!.body["max_tokens"]).toBe(32_000);
    expect(await costRows(t.task)).toEqual([{ amount_ore: 5, purpose: "CODE", success: true, task_id: t.task, session_id: "worker-coding", tenant_id: TENANT }]);
    await t.close();
    expect(await audits(t.task)).toEqual([{
      type: "coding.model_relay", person_id: "person-owner", tenant_id: TENANT, session_id: "worker-coding", task_id: t.task,
      payload: { model: "claude-sonnet-5-5", budget_ore: 20_000, calls: 1, cost_ore: 5, refused: {}, aborted: {}, betas_dropped: 0 }
    }]);
  });

  it("en lest PDF (formen CLI-en sender) går aldri til leverandøren, verken fra meldingsinnholdet eller et verktøyresultat", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: `JVBERi0x${"A".repeat(7_000)}` } };
    const content = [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "PDF file read" }, pdf], cache_control: { type: "ephemeral" } }, pdf];
    const answer = await call(r.port, messages(t.ticket, { messages: [{ role: "user", content }] }));
    expect(answer.status).toBe(200);
    expect(seen).toHaveLength(1);
    const sent = JSON.stringify(seen[0]!.body);
    expect(sent).not.toContain("JVBERi0");
    expect(sent.match(/PDF utelatt/g)).toHaveLength(2);
  });

  it("ukjente anthropic-beta-navn droppes stille og telles i revisjonen (kun antallet, aldri navnene)", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    const answer = await call(r.port, messages(t.ticket, {}, { "anthropic-beta": "context-1m-2025-08-07,context-management-2025-06-27,fast-mode-2026-02-01" }));
    expect(answer.status).toBe(200);
    expect(seen[0]!.headers["anthropic-beta"]).toBe("context-management-2025-06-27");
    await call(r.port, messages(t.ticket, {}, { "anthropic-beta": "server-side-fallback-2026-07-01" }));
    expect(seen[1]!.headers["anthropic-beta"]).toBeUndefined();
    await t.close();
    const payload = (await audits(t.task))[0].payload;
    expect(payload).toMatchObject({ calls: 2, betas_dropped: 3 });
    expect(JSON.stringify(payload)).not.toContain("context-1m");
    expect(JSON.stringify(payload)).not.toContain("fallback");
  });

  it("billetten avgjør jobben: kall fra to jobber bokføres hver for seg", async () => {
    const r = await rig();
    const a = await openTicket(r);
    const b = await openTicket(r);
    await call(r.port, messages(a.ticket));
    await call(r.port, messages(b.ticket));
    await call(r.port, messages(b.ticket));
    expect((await costRows(a.task)).length).toBe(1);
    expect((await costRows(b.task)).length).toBe(2);
  });

  const refusals: Array<[string, (ticket: string) => Parameters<typeof call>[1], number, string]> = [
    ["GET", () => ({ method: "GET" }), 405, "method_not_allowed"],
    ["annen sti", (ticket) => ({ ...messages(ticket), path: "/v1/messages/count_tokens" }), 404, "path_not_allowed"],
    ["sti med annen spørring", (ticket) => ({ ...messages(ticket), path: "/v1/messages?beta=false" }), 404, "path_not_allowed"],
    ["chunked", (ticket) => ({ headers: { "content-type": "application/json", "x-api-key": ticket, "transfer-encoding": "chunked" }, body: "{}" }), 400, "transfer_encoding_refused"],
    ["feil innholdstype", (ticket) => ({ headers: { "content-type": "text/plain", "x-api-key": ticket, "content-length": "2" }, body: "{}" }), 415, "content_type_refused"],
    ["ugyldig JSON", (ticket) => ({ headers: { "content-type": "application/json", "x-api-key": ticket, "content-length": "4" }, body: "{ikk" }), 400, "body_invalid_json"],
    ["leverandørverktøy", (ticket) => messages(ticket, { tools: [{ type: "web_search_20250305", name: "web_search" }] }), 400, "body_tool_type_not_allowed"],
    ["fjernkilde", (ticket) => messages(ticket, { messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.invalid/x" } }] }] }), 400, "body_source_not_allowed"],
    ["MCP-servere", (ticket) => messages(ticket, { mcp_servers: [] }), 400, "body_key_not_allowed"],
    ["annen modell", (ticket) => messages(ticket, { model: "claude-haiku-4-5-20251001" }), 400, "model_not_allowed"]
  ];
  it.each(refusals)("%s nektes uten kontakt med leverandøren", async (_name, make, status, reason) => {
    const r = await rig();
    const t = await openTicket(r);
    const answer = await call(r.port, make(t.ticket));
    expect(answer.status).toBe(status);
    expect(errorOf(answer).message).toBe(`jarvis_relay:${reason}`);
    expect(seen).toHaveLength(0);
  });

  it("en for stor kropp nektes på erklæringen (413) uten å leses inn", async () => {
    const r = await rig();
    const t = await openTicket(r);
    const answer = await new Promise<string>((resolve) => {
      const socket = connect(r.port, "127.0.0.1", () => socket.write(`POST /v1/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nx-api-key: ${t.ticket}\r\nContent-Length: ${8 * 1024 * 1024 + 1}\r\n\r\n{`));
      let text = "";
      socket.on("data", (c) => { text += c.toString("utf8"); });
      socket.on("close", () => resolve(text));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(answer).toContain("jarvis_relay:body_too_large");
    // Nøyaktig taket er lov: kroppen leses inn og avgjøres av budsjettet (inputen er langt større enn jobben har råd til).
    const sized = (content: string) => JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 1, stream: true, messages: [{ role: "user", content }] });
    const body = sized("a".repeat(8 * 1024 * 1024 - sized("").length));
    expect(Buffer.byteLength(body)).toBe(8 * 1024 * 1024);
    const exact = await call(r.port, { headers: { "content-type": "application/json", "x-api-key": t.ticket, "content-length": String(body.length) }, body });
    expect([exact.status, errorOf(exact).message]).toEqual([403, "jarvis_relay:job_budget_exhausted"]);
  });

  it("jobben lukker billetten i det kroppen er lest: kallet verken telles eller sendes", async () => {
    const r = await rig();
    const t = await openTicket(r);
    // Lytteren kommer etter reléets egen, så `close()` kjører mellom «kroppen er lest» og fortsettelsen i reléet.
    r.relay.server.once("request", (req: IncomingMessage) => { req.once("end", () => void t.close()); });
    await call(r.port, messages(t.ticket)).catch(() => undefined);
    await t.close();
    expect(seen).toHaveLength(0);
    const payload = (await audits(t.task))[0].payload as { calls: number; refused: object };
    expect(payload.calls).toBe(0);
    expect(payload.refused).toEqual({});
  });

  it("dagstaket fra JARVIS_TOOL_TURN_DAILY_CAP_ORE gjelder jobbens billett", async () => {
    const config = jobModelRelayConfigFromEnv({ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_TOOL_TURN_DAILY_CAP_ORE: "50" }, DEFAULT_PRICING)!;
    expect(config.dailyCapOre).toBe(50);
    const r = await rig({ config: { ...config, port: 0 } });
    await adminPool.query("INSERT INTO cost_events (tenant_id, kind, amount_ore) VALUES ($1, 'model:test', 40)", [TENANT]);
    await expect(openTicket(r)).rejects.toThrow("job_model_relay_refused:daily_cap_reached");
  });

  it("brems og pause gir en feil i leverandørens form (403), så CLI-en gir opp i stedet for å vente", async () => {
    const r = await rig();
    const t = await openTicket(r);
    r.brake.on = true;
    const answer = await call(r.port, messages(t.ticket));
    expect(answer.status).toBe(403);
    expect(errorOf(answer)).toEqual({ type: "permission_error", message: "jarvis_relay:kill_switch_active" });
    await t.close();
    expect((await audits(t.task))[0].payload.refused).toEqual({ kill_switch_active: 1 });
  });

  it("leverandørens 429 beholder status og retry-after; 400 bærer den rensede teksten", async () => {
    const r = await rig();
    const t = await openTicket(r);
    respond = (res) => { res.writeHead(429, { "content-type": "application/json", "retry-after": "9" }); res.end(JSON.stringify({ error: { type: "rate_limit_error", message: "x" } })); };
    const limited = await call(r.port, messages(t.ticket));
    expect([limited.status, limited.headers["retry-after"], errorOf(limited).type]).toEqual([429, "9", "rate_limit_error"]);
    respond = (res) => { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { type: "invalid_request_error", message: `prompt is too long ${KEY}` } })); };
    const rejected = await call(r.port, messages(t.ticket));
    expect(errorOf(rejected)).toEqual({ type: "invalid_request_error", message: "jarvis_relay:vendor_rejected_request prompt is too long [REDACTED]" });
  });

  it("strømmen bryter før slutten: svaret ser aldri ferdig ut, og reservasjonen bokføres", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    respond = (res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(START); };
    const answer = await call(r.port, messages(t.ticket));
    expect(answer.status).toBe(200);
    expect(answer.aborted).toBe(true);
    const [row] = await costRows(t.task);
    expect(row.success).toBe(false);
    expect(row.amount_ore).toBeGreaterThan(300);
  });

  it("forbindelsen til leverandøren brytes etter mottak: CLI-en får 529, og revisjonsraden tar med det som ble bokført", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    respond = (res) => { res.destroy(); };
    const answer = await call(r.port, messages(t.ticket));
    expect([answer.status, errorOf(answer).message]).toEqual([529, "jarvis_relay:vendor_unreachable"]);
    const [row] = await costRows(t.task);
    expect(row.amount_ore).toBeGreaterThan(300);
    await t.close();
    expect((await audits(t.task))[0].payload).toMatchObject({ calls: 1, cost_ore: row.amount_ore, refused: { vendor_unreachable: 1 } });
  });

  it("nødbremsen midt i strømmen kutter svaret", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    respond = hanging;
    const answer = await call(r.port, { ...messages(t.ticket), onResponse: () => { r.brake.on = true; } });
    expect(answer.aborted).toBe(true);
    await t.close();
    expect((await audits(t.task))[0].payload.aborted).toEqual({ kill_switch_active: 1 });
  });

  it("close() avbryter pågående kall og reviderer først når det er bokført", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    respond = hanging;
    let streaming = false;
    const pending = call(r.port, { ...messages(t.ticket), onResponse: () => { streaming = true; } });
    await waitFor(() => streaming);
    await t.close();
    expect((await pending).aborted).toBe(true);
    expect((await costRows(t.task)).length).toBe(1);
    expect((await audits(t.task))[0].payload).toMatchObject({ calls: 1, aborted: { client_gone: 1 } });
  });

  it("close() før leverandøren har svart: avbruddet telles én gang som avslag, og beløpet er det bokførte", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    respond = () => undefined;
    const pending = call(r.port, messages(t.ticket)).catch(() => undefined);
    await waitFor(() => seen.length === 1);
    await t.close();
    await pending;
    const booked = (await costRows(t.task)).map((row) => Number(row["amount_ore"]));
    expect(booked).toHaveLength(1);
    const payload = (await audits(t.task))[0].payload as { calls: number; cost_ore: number; refused: object; aborted: object };
    expect([payload.calls, payload.cost_ore]).toEqual([1, booked[0]]);
    expect([payload.refused, payload.aborted]).toEqual([{ client_gone: 1 }, {}]);
  });

  it("klienten går: leverandørkallet avbrytes", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    let vendorClosed = false;
    respond = (res) => { hanging(res); res.on("close", () => { vendorClosed = true; }); };
    const controller = new AbortController();
    const pending = call(r.port, { ...messages(t.ticket), signal: controller.signal }).catch(() => undefined);
    await waitFor(() => seen.length === 1);
    controller.abort();
    await pending;
    await waitFor(() => vendorClosed);
    await t.close();
    expect((await costRows(t.task)).length).toBe(1);
  });

  it("høyst 4 samtidige kall per billett", async () => {
    const r = await rig();
    const t = await openTicket(r, 20_000);
    respond = hanging;
    const pending = [0, 1, 2, 3].map(() => call(r.port, messages(t.ticket)));
    await waitFor(() => seen.length === 4);
    const fifth = await call(r.port, messages(t.ticket));
    expect([fifth.status, errorOf(fifth).message]).toEqual([429, "jarvis_relay:too_many_in_flight"]);
    await t.close();
    await Promise.all(pending);
  });
});

describe("nedstenging (SIGTERM)", () => {
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const running = (r: Rig): number => [...r.relay["grants"].values()].reduce((sum, grant) => sum + grant.running.size, 0);
  const settledWithin = (work: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([work.then(() => true), pause(ms).then(() => false)]);
  /** Holder den FØRSTE bokføringen igjen til `release()` kalles. */
  function holdFirstBooking(r: Rig): { holding: () => boolean; release: () => void } {
    const original = r.gateway["recordCost"].bind(r.gateway);
    let held = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    r.gateway["recordCost"] = async (...args: Parameters<typeof original>) => {
      if (!held) {
        held = true;
        await gate;
      }
      return original(...args);
    };
    return { holding: () => held, release };
  }

  it("alle kall avbrytes samtidig, en opplasting som henger ventes ikke på, ingen ny billett, og alt er bokført og revidert når shutdown() er ferdig", async () => {
    let closed = 0;
    respond = (res) => { hanging(res); res.on("close", () => { closed += 1; }); };
    const r = await rig();
    const a = await openTicket(r);
    const b = await openTicket(r);
    let streaming = 0;
    const answers = [a, b].map((t) => call(r.port, { ...messages(t.ticket), onResponse: () => { streaming += 1; } }).catch(() => undefined));
    await waitFor(() => streaming === 2);
    // En jobb som erklærer en kropp den aldri sender ferdig.
    const stuck = connect(r.port, "127.0.0.1", () => stuck.write(`POST /v1/messages HTTP/1.1\r\nhost: x\r\nx-api-key: ${a.ticket}\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n{"model"`));
    stuck.on("error", () => undefined);
    await waitFor(() => running(r) === 3);
    const booking = holdFirstBooking(r);
    const started = Date.now();
    const shutdown = r.relay.shutdown();
    // Begge leverandørkallene stenges med en gang, også mens den ene bokføringen henger.
    await waitFor(() => closed === 2);
    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(openTicket(r)).rejects.toThrow("job_model_relay_refused:shutting_down");
    expect(await settledWithin(shutdown, 100)).toBe(false);
    booking.release();
    expect(await settledWithin(shutdown, 2_000)).toBe(true);
    for (const t of [a, b]) {
      expect(await costRows(t.task)).toMatchObject([{ success: false }]);
      expect((await audits(t.task))[0].payload).toMatchObject({ calls: 1, aborted: { client_gone: 1 } });
    }
    stuck.destroy();
    await Promise.all(answers);
  });

  it("jobbens egen close() og nedstengingen deler lukkingen: shutdown() venter til kallet er bokført, og det skrives én revisjonsrad", async () => {
    respond = hanging;
    const r = await rig();
    const t = await openTicket(r);
    const pending = call(r.port, messages(t.ticket)).catch(() => undefined);
    await waitFor(() => seen.length === 1);
    const booking = holdFirstBooking(r);
    const closing = t.close();
    await waitFor(booking.holding);
    // Billetten er død så snart lukkingen har begynt, også mens den venter på bokføringen.
    expect((await call(r.port, { path: "/relay/health", headers: { "x-api-key": t.ticket } })).status).toBe(401);
    const shutdown = r.relay.shutdown();
    expect(await settledWithin(shutdown, 200)).toBe(false);
    booking.release();
    await Promise.all([closing, shutdown, pending]);
    expect((await audits(t.task)).map((row) => row.payload.calls)).toEqual([1]);
    expect((await costRows(t.task)).length).toBe(1);
  });

  it("en bokføring som henger holder ikke nedstengingen til fristen: revisjonen skrives, og shutdown() er ferdig før", async () => {
    respond = hanging;
    const r = await rig();
    const t = await openTicket(r);
    const pending = call(r.port, messages(t.ticket)).catch(() => undefined);
    await waitFor(() => seen.length === 1);
    const booking = holdFirstBooking(r);
    try {
      // Ventetiden på pågående kall må være kortere enn fristen i koordinatoren, ellers skrives revisjonsraden aldri før prosessen drepes.
      expect(await settledWithin(r.relay.shutdown(), JOB_MODEL_RELAY_SHUTDOWN_DEADLINE_MS)).toBe(true);
      expect((await audits(t.task)).map((row) => row.payload.calls)).toEqual([1]);
    } finally {
      booking.release();
    }
    await pending;
    for (let i = 0; i < 100 && (await costRows(t.task)).length === 0; i += 1) await pause(20);
    expect((await costRows(t.task)).length).toBe(1);
  }, 30_000);

  it("en tilkobling som har sendt halve hodet holder ikke nedstengingen igjen", async () => {
    const r = await rig();
    const socket = connect(r.port, "127.0.0.1");
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write("POST /v1/messages HTTP/1.1\r\n");
    await pause(50);
    try {
      expect(await settledWithin(r.relay.shutdown(), 2_000)).toBe(true);
    } finally {
      socket.destroy();
    }
  });

  it("en billett som holdt på å bli utstedt da nedstengingen begynte utstedes aldri", async () => {
    const r = await rig();
    const original = r.gateway.planJobModel.bind(r.gateway);
    let planning = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    r.gateway.planJobModel = async (...args) => {
      planning = true;
      await gate;
      return original(...args);
    };
    const opening = openTicket(r).then(() => "utstedt", (err: Error) => err.message);
    await waitFor(() => planning);
    await r.relay.shutdown();
    release();
    expect(await opening).toBe("job_model_relay_refused:shutting_down");
    expect(r.relay["grants"].size).toBe(0);
  });

  function fakeProcess(order: string[]): SignalDrainProc & EventEmitter {
    const proc = new EventEmitter() as SignalDrainProc & EventEmitter;
    Object.assign(proc, { pid: 4242, kill: (_pid: number, signal: string) => { order.push(`kill:${signal}`); return true; }, exit: () => undefined });
    return proc;
  }

  it("SIGTERM: jobbkøen stoppes først, reléet lukkes, og først så sendes signalet videre", async () => {
    const order: string[] = [];
    const proc = fakeProcess(order);
    let release!: () => void;
    const closing = new Promise<void>((resolve) => { release = resolve; });
    installJobModelRelayDrain({ shutdown: async () => { order.push("shutdown"); await closing; order.push("closed"); } }, { stopClaiming: () => { order.push("stopClaiming"); } }, { proc });
    proc.emit("SIGTERM");
    await pause(50);
    expect(order).toEqual(["stopClaiming", "shutdown"]);
    release();
    await waitFor(() => order.length === 4);
    expect(order).toEqual(["stopClaiming", "shutdown", "closed", "kill:SIGTERM"]);
  });

  it("en nedstenging som henger holder ikke prosessen fanget: signalet sendes videre ved fristen, som er godt innenfor dockers stopp-frist", async () => {
    // Fristen pluss koordinatorens reserve (1,5 s) må være under de 10 sekundene docker venter.
    expect(JOB_MODEL_RELAY_SHUTDOWN_DEADLINE_MS + 1_500).toBeLessThan(10_000);
    const order: string[] = [];
    const proc = fakeProcess(order);
    installJobModelRelayDrain({ shutdown: () => new Promise<void>(() => undefined) }, { stopClaiming: () => undefined }, { proc, deadlineMs: 50 });
    proc.emit("SIGTERM");
    await waitFor(() => order.length === 1);
    expect(order).toEqual(["kill:SIGTERM"]);
  });
});

const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 500 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(condition()).toBe(true);
};
