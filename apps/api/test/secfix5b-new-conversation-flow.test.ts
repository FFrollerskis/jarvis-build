import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-SECFIX5b FLYTTEST: eierens «ny samtale» i den EKTE sammensetningen. `main.ts` startes som egen prosess (samme kommando som i docker-compose) mot ekte Postgres med en NOSUPERUSER-runtimerolle. Kun den ene EKSTERNE
 * grensen er falsk: en lokal, OpenAI-kompatibel modellserver (`JARVIS_GEMMA_LOCAL_URL`) som fanger forespørslene og svarer med en fast tekst. Alt annet er ekte: grant, motoren, MessageStore under RLS,
 * eierprediktatet, minneskriving (episoder) og -henting, leveringssveipet og revisjon. Syntetiske data.
 *
 * Flyt: eierens melding + en levert jobb (merket) -> modelltur (svaret merkes, «klistrende») -> «ny samtale» -> neste modelltur får verken gamle meldinger eller gammel episode og svaret er umerket ->
 * talt tekst og en ikke-eier nektes -> en ny levering etter grensen merker igjen. Ingen rader slettes. `Testet hermetisk` er ikke `VERIFIED i drift`.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TENANT = "tenant-sfx5b-flow";
const OWNER = "person-sfx5b-owner";
const SECOND = "person-sfx5b-second";
const DB_NAME = "jarvis_sfx5bflow";
const RT_USER = "jarvis_sfx5b_rt";
const RT_PASSWORD = "sfx5b-runtime-pw-123456";
const WEB = { device_id: "dev-sfx5b-web", person_id: OWNER, tenant_id: TENANT, memory_space: "home" } as const;
const GUEST = { device_id: "dev-sfx5b-second", person_id: SECOND, tenant_id: TENANT, memory_space: "home" } as const;
type Subject = typeof WEB | typeof GUEST;
const keys: Record<string, TestDeviceKey> = { [WEB.device_id]: generateDeviceKey(), [GUEST.device_id]: generateDeviceKey() };

const STARTED = "Ny samtale startet. Tidligere meldinger er ikke lenger i konteksten; de er ikke slettet.";
const REFUSED = "Ny samtale kan bare startes ved at eieren skriver «ny samtale» i chatten. Ingenting er endret.";
const FIRST = "Skogheim-avtalen må signeres torsdag";
const FOLLOWUP = "hva tenker du om det?";
const AFTER = "hva vet du om Skogheim-avtalen?";
const RESULT_1 = "FØRSTE-LEVERING-FRA-JOBBEN";
const RESULT_2 = "ANDRE-LEVERING-FRA-JOBBEN";
const REPLY = "modellsvar";

interface Captured { messages: Array<{ role: string; content: unknown }>; structured: boolean }
const captured: Captured[] = [];

function fakeModelServer(): Server {
  return createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Captured["messages"]; stream?: boolean; response_format?: unknown };
      const structured = body.response_format !== undefined;
      captured.push({ messages: body.messages, structured });
      const content = structured ? "{\"candidates\":[]}" : REPLY;
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
}

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
let model: Server | undefined;
let modelUrl = "";
let proc: Proc | undefined;
let sessionId = "";

class Proc {
  log = "";
  constructor(readonly child: ChildProcess, readonly url: string) {}
  get exited(): boolean { return this.child.exitCode !== null || this.child.signalCode !== null; }
  async stop(): Promise<void> {
    if (this.exited) return;
    await new Promise<void>((done) => {
      this.child.once("exit", () => done());
      this.child.kill("SIGKILL");
      setTimeout(done, 8_000).unref();
    });
  }
}

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const probe = createNetServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});

async function startApi(): Promise<Proc> {
  const apiPort = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-sfx5b-api-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB_NAME,
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow", JARVIS_API_PORT: String(apiPort),
    JARVIS_GEMMA_LOCAL_URL: modelUrl, JARVIS_GEMMA_LOCAL_MODEL: "fake-local", JARVIS_TOOL_TURN_MODEL: "off"
  };
  const ready = "jarvis-api listening";
  return new Promise<Proc>((ok, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    const started = new Proc(child, `http://127.0.0.1:${apiPort}`);
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`api: timeout uten «${ready}»:\n${started.log.slice(-2500)}`)); }, 150_000);
    let isReady = false;
    const onData = (buf: Buffer): void => {
      started.log = (started.log + buf.toString()).slice(-600_000);
      if (!isReady && started.log.includes(ready)) { isReady = true; clearTimeout(timer); ok(started); }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => { if (!isReady) { clearTimeout(timer); fail(new Error(`api avsluttet (exit ${code}) før «${ready}»:\n${started.log.slice(-2500)}`)); } });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until<T>(what: string, probe: () => Promise<T | undefined | false>, timeoutMs = 90_000, everyMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    await sleep(everyMs);
  }
  throw new Error(`timeout: ${what}`);
}

const grants = new Map<string, string>();
async function chat(message: string, channel: "web" | "voice", who: Subject = WEB): Promise<string> {
  const cacheKey = `${who.device_id}|${channel}`;
  let token = grants.get(cacheKey);
  if (token === undefined) {
    token = await mintGrant((proc as Proc).url, { ...who, channel }, keys[who.device_id] as TestDeviceKey);
    grants.set(cacheKey, token);
  }
  const res = await fetch(`${(proc as Proc).url}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, message }) });
  const body = (await res.json()) as { reply?: string };
  expect(res.status, `${message}: ${JSON.stringify(body)}`).toBe(200);
  return String(body.reply);
}

/** Den siste modellforespørselen som gjaldt nettopp denne meldingen (uttrekket, som ber om strukturert svar, telles ikke). */
const chatRequestFor = (text: string): Captured => {
  const found = [...captured].reverse().find((c) => !c.structured && c.messages.at(-1)?.role === "user" && c.messages.at(-1)?.content === text);
  if (!found) throw new Error(`ingen modellforespørsel for «${text}»`);
  return found;
};
const textOf = (request: Captured): string => JSON.stringify(request.messages);

interface Row { role: string; content: string; tainted: boolean; taint_sources: string[]; context_reset: boolean }
const rows = async (session: string = sessionId): Promise<Row[]> => (await admin.query("SELECT role, content, tainted, taint_sources, context_reset FROM messages WHERE session_id = $1 ORDER BY created_at, message_id", [session])).rows as Row[];
const lastAssistant = async (session: string = sessionId): Promise<Row> => (await rows(session)).filter((r) => r.role === "assistant").at(-1)!;

const finishedJob = (taskId: string, resultText: string): Promise<unknown> => admin.query(
  `INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, contract, status, result, finished_at)
   VALUES ($1, $2, $3, $4, $5::jsonb, 'completed', $6::jsonb, now())`,
  [taskId, TENANT, OWNER, "Eierens jobb", JSON.stringify({
    task_id: taskId, owner_person_id: OWNER, tenant_id: TENANT, goal: "Eierens jobb", acceptance_criteria: ["svar"],
    input: { data: { prompt: "gjør noe", delegated_from_chat: true }, trust_level: "internal", provenance: `chat:${sessionId}` },
    allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive",
    model_budget_ore: 300, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 6
  }), JSON.stringify({ text: resultText })]
);
const delivered = (needle: string): Promise<Row> => until(`levering av ${needle}`, async () => (await rows()).find((r) => r.role === "assistant" && r.content.includes(needle)), 90_000, 1_000);

beforeAll(async () => {
  model = fakeModelServer();
  await new Promise<void>((done) => model!.listen(0, "127.0.0.1", done));
  modelUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sfx5b-flow-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [TENANT]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1), ($2, $2)", [OWNER, SECOND]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, TENANT]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [SECOND, TENANT]);
  for (const space of ["personal", "business", "home"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-sfx5b-${space}`, TENANT, space]);
  }
  for (const d of [WEB, GUEST]) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [d.device_id, TENANT, d.person_id, keys[d.device_id]?.publicKeyPem]);
  }
  proc = await startApi();
  grants.set(`${WEB.device_id}|web`, await mintGrant(proc.url, { ...WEB, channel: "web" }, keys[WEB.device_id] as TestDeviceKey));
  sessionId = (await admin.query("SELECT session_id FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [TENANT, OWNER])).rows[0].session_id as string;
}, 420_000);

afterAll(async () => {
  await proc?.stop();
  await new Promise<void>((done) => (model ? model.close(() => done()) : done()));
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("«ny samtale» i den ekte sammensetningen", () => {
  it("merket historikk gjør modellsvaret klistrende merket; etter grensen når verken gamle meldinger eller gammel episode modellen, og svaret er umerket", async () => {
    await chat(FIRST, "web");
    await until("episoden fra den første meldingen", async () => ((await admin.query("SELECT 1 FROM memory_episodes WHERE session_id = $1 AND content = $2", [sessionId, FIRST])).rowCount ?? 0) > 0);
    await finishedJob("task-sfx5b-0001", RESULT_1);
    expect(await delivered(RESULT_1)).toMatchObject({ tainted: true, taint_sources: ["tasks.job_delivery"] });

    await chat(FOLLOWUP, "web");
    expect(textOf(chatRequestFor(FOLLOWUP))).toContain(RESULT_1);
    expect(await lastAssistant()).toMatchObject({ content: REPLY, tainted: true });
    const before = await chat("hva vet du om Skogheim?", "web");
    expect(before).toBe(REPLY);
    expect((await lastAssistant()).tainted, "klistrende: hver tur i vinduet merkes").toBe(true);
    expect(String(chatRequestFor("hva vet du om Skogheim?").messages.find((m) => m.role === "system")?.content), "kontroll: uten grense ligger episoden i minneblokken").toContain("signeres torsdag");

    const count = (await rows()).length;
    expect(await chat("ny samtale", "web")).toBe(STARTED);
    const afterReset = await rows();
    expect(afterReset).toHaveLength(count + 2);
    expect(afterReset.at(-2)).toMatchObject({ role: "user", content: "ny samtale", context_reset: true, tainted: false });
    expect(afterReset.at(-1)).toMatchObject({ role: "assistant", content: STARTED, tainted: false });
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'conversation.context_reset' AND session_id = $1", [sessionId])).rows[0]).toEqual({ n: 1 });

    await chat(AFTER, "web");
    const request = chatRequestFor(AFTER);
    expect(request.messages.filter((m) => m.role !== "system")).toEqual([{ role: "assistant", content: STARTED }, { role: "user", content: AFTER }]);
    const everything = textOf(request); // systemprompten med minneblokken er med
    expect(everything).not.toContain(RESULT_1);
    expect(everything).not.toContain("signeres torsdag");
    expect(await lastAssistant()).toMatchObject({ content: REPLY, tainted: false, taint_sources: [] });
    // ingenting er slettet: radene og episoden ligger der fortsatt
    expect((await rows()).filter((r) => r.content === FIRST || r.content.includes(RESULT_1)).length).toBe(2);
    expect((await admin.query("SELECT count(*)::int AS n FROM memory_episodes WHERE session_id = $1 AND content = $2 AND status = 'active'", [sessionId, FIRST])).rows[0]).toEqual({ n: 1 });
  }, 300_000);

  it("talt tekst og en annen persons skrevne tekst nektes og setter ingen grense", async () => {
    expect(await chat("ny samtale", "voice")).toBe(REFUSED);
    expect((await rows()).filter((r) => r.context_reset)).toHaveLength(1);
    expect(await chat("ny samtale", "web", GUEST)).toBe(REFUSED);
    const guestSession = (await admin.query("SELECT session_id FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [TENANT, SECOND])).rows[0].session_id as string;
    expect((await rows(guestSession)).filter((r) => r.context_reset)).toHaveLength(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'conversation.context_reset'")).rows[0]).toEqual({ n: 1 });
  }, 120_000);

  it("en ny jobblevering etter grensen merker igjen: neste modellsvar er merket", async () => {
    await finishedJob("task-sfx5b-0002", RESULT_2);
    expect(await delivered(RESULT_2)).toMatchObject({ tainted: true, taint_sources: ["tasks.job_delivery"] });
    await chat("hva sto i leveringen?", "web");
    expect(textOf(chatRequestFor("hva sto i leveringen?"))).toContain(RESULT_2);
    expect(await lastAssistant()).toMatchObject({ content: REPLY, tainted: true });
    expect(proc?.log).not.toContain("chat_job_sweep_error");
  }, 200_000);
});
