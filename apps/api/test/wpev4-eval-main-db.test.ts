import { generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-EV4 (kobling): den EKTE sammensetningen i `apps/api/src/main.ts` som egen prosess med `JARVIS_EV_EVAL_RUNS=on` (ekte Postgres som app-rolle, ekte HTTP, ekte enhetsbevis). Kun den ytre grensen er falsk:
 * en OpenAI-kompatibel modellserver på loopback (`LOCAL_LLM_BASE_URL`). Beviser at main.ts kobler verktøyet, rutene, eier-grensene, kill switch og frys inn i kjøreløkken (bremsen slås på MENS en kjøring går),
 * revisjonen og kontrollsenteret, og at en prosess uten flagget ikke har rutene. Ingen nettverkskall utenfor loopback; ingen verdi her ligner en hemmelighet (alt settes sammen ved kjøring).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_ev4m_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const BUSINESS = `it-${randomBytes(12).toString("hex")}`;
const T_MAIN = "tenant-ev4m-main";
const P_OWNER = "person-ev4m-owner";
const P_MEMBER = "person-ev4m-member";
const MODEL = "ev4m-local-model";

let stopPg: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let llm: Server | undefined;
let llmUrl = "";
let pgPort = 0;
let dbName = "";
let baseUrl = "";
let logText = "";
const children: ChildProcess[] = [];
const seen: Array<{ model: string; prompt: string; tools: string[] }> = [];
/** Kalles inne i modellkallet (før svaret): brukes til å slå på bremser mens en kjøring går. */
let duringCall: (() => Promise<void>) | undefined;

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const pemOf = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();

interface Reply { status: number; body: Record<string, unknown> }
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- testens svar-JSON er bevisst løst typet
type Json = Record<string, any>;

async function post(path: string, body: unknown, base = baseUrl): Promise<Reply> {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => ({ unparsed: true }))) as Record<string, unknown> };
}

interface Principal { person: string; device: string; keys: KeyPair; token: string }
const newPrincipal = (person: string, device: string): Principal => ({ person, device, keys: generateKeyPairSync("ed25519"), token: "" });
const owner = newPrincipal(P_OWNER, "dev-ev4m-owner");
const ownerVoice: Principal = { ...owner, token: "" };
const member = newPrincipal(P_MEMBER, "dev-ev4m-member");

async function authorize(p: Principal, channel: "web" | "voice"): Promise<void> {
  const purpose = channel === "web" ? "session" : "voice_session";
  const issued = await post("/devices/challenge", { device_id: p.device, purpose });
  const challenge = issued.body["challenge"] as string;
  const device_proof = { challenge, signature: signDeviceProof(p.keys.privateKey, { purpose, challenge }) };
  const body = { person_id: p.person, tenant_id: T_MAIN, device_id: p.device, memory_space: "personal", device_proof };
  const reply = channel === "web" ? await post("/session/authorize", { channel: "web", ...body }) : await post("/voice/session/authorize", body);
  p.token = (reply.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
}

const evals = (route: "query" | "mutate", action: string, parameters: Json = {}, p: Principal = owner): Promise<Reply> => post(`/evals/${route}`, { grant_token: p.token, action, parameters });
async function ok(route: "query" | "mutate", action: string, parameters: Json = {}): Promise<Json> {
  const res = await evals(route, action, parameters);
  expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body["data"] as Json;
}
const executive = (action: string, parameters: Json): Promise<Reply> => post("/executive/mutate", { grant_token: owner.token, action, parameters });
const slim = (r: Reply): { status: number; error: unknown; reason: unknown } => ({ status: r.status, error: r.body["error"], reason: r.body["reason"] });
const requestId = (): string => `req-${randomUUID()}`;
const runRow = async (runId: string): Promise<{ status: string; stop_reason: string | null; results: number }> =>
  (await admin.query<{ status: string; stop_reason: string | null; results: number }>(
    "SELECT r.status, r.stop_reason, (SELECT count(*)::int FROM eval_results x WHERE x.run_id = r.run_id) AS results FROM eval_runs r WHERE r.run_id = $1",
    [runId]
  )).rows[0]!;

async function freePort(): Promise<string> {
  return new Promise((done, fail) => {
    const server = createNetServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const chosen = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(String(chosen)));
    });
  });
}

/** Starter `main.ts` med eller uten flagget; returnerer adressen når prosessen lytter. */
async function startApi(flag: "on" | undefined): Promise<string> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(pgPort),
    JARVIS_DB_NAME: dbName,
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: T_MAIN,
    JARVIS_OWNER_PERSON_ID: P_OWNER,
    JARVIS_OWNER_NAME: "Owner",
    JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
    JARVIS_VOICE_GATEWAY_HOSTS: "voice.ev4m.example:3020",
    JARVIS_BUSINESS_INTERNAL_TOKEN: BUSINESS,
    LOCAL_LLM_BASE_URL: llmUrl,
    LOCAL_LLM_MODEL: MODEL,
    JARVIS_API_PORT: port,
    ...(flag !== undefined ? { JARVIS_EV_EVAL_RUNS: flag } : {})
  };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-ev4m-")), stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let own = "";
  const onData = (buf: Buffer): void => {
    own += buf.toString();
    logText += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code;
  });
  const started = Date.now();
  while (!own.includes("jarvis-api listening") && exited === undefined && Date.now() - started < 200_000) await new Promise((r) => setTimeout(r, 250));
  if (!own.includes("jarvis-api listening")) throw new Error(`api startet ikke (exit ${String(exited)}):\n${own.slice(-2500)}`);
  return `http://127.0.0.1:${port}`;
}

beforeAll(async () => {
  llm = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => {
      void (async () => {
        if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
          res.writeHead(404).end();
          return;
        }
        const body = JSON.parse(raw) as { model: string; messages: Array<{ content: string }>; tools?: Array<{ function?: { name?: string } }> };
        const prompt = String(body.messages.at(-1)?.content ?? "");
        seen.push({ model: body.model, prompt, tools: (body.tools ?? []).map((t) => String(t.function?.name ?? "")) });
        await duringCall?.();
        const content = prompt.includes("2+2") ? "4" : prompt.includes("3+3") ? "6" : "8";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 1 } }));
      })();
    });
  });
  await new Promise<void>((done) => llm!.listen(0, "127.0.0.1", done));
  llmUrl = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;

  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev4m-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();
  dbName = "jarvis_ev4m_main";
  await leased.postgres.createDatabase(dbName);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: dbName, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_MAIN}','Main','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}','Owner'), ('${P_MEMBER}','Member') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P_OWNER}','${T_MAIN}','owner'), ('${P_MEMBER}','${T_MAIN}','member') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-ev4m-a','${T_MAIN}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: T_MAIN, owner_person_id: P_OWNER, owner_display_name: "Owner" });
  for (const p of [owner, member]) {
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
      [p.device, T_MAIN, p.person, pemOf(p.keys.publicKey)]
    );
  }
  baseUrl = await startApi("on");
  await authorize(owner, "web");
  await authorize(ownerVoice, "voice");
  await authorize(member, "web");
}, 420_000);

afterAll(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((done) => {
        child.once("exit", () => done());
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      });
    }
  }
  llm?.closeAllConnections();
  await new Promise<void>((done) => (llm ? llm.close(() => done()) : done()));
  await admin?.end();
  await stopPg?.();
}, 120_000);

describe("ekte main.ts med JARVIS_EV_EVAL_RUNS=on", () => {
  let runId = "";

  it("eieren legger inn oppgaver og setter tak; andre enn eieren og en tale-økt slipper ikke til", async () => {
    for (const p of [owner, ownerVoice, member]) expect(p.token.length).toBeGreaterThan(0);
    for (const [key, prompt, value] of [["a", "Hva er 2+2? Svar med kun tallet.", 4], ["b", "Hva er 3+3? Svar med kun tallet.", 6], ["c", "Hva er 4+4? Svar med kun tallet.", 8]] as const) {
      expect(await ok("mutate", "create_task", { task_key: key, category: "reasoning", prompt, checks: [{ kind: "number", value }] })).toMatchObject({ sensitivity: "SECRET_RESTRICTED", cloud_eligible: false });
    }
    expect(await ok("mutate", "set_budget", { per_run_nok: 5, per_day_nok: 10 })).toMatchObject({ configured: true });
    for (const [route, action] of [["query", "list_tasks"], ["mutate", "create_task"]] as const) {
      expect(slim(await evals(route, action, {}, member)), `medlem ${action}`).toMatchObject({ status: 403, error: "owner_required" });
    }
    expect((await evals("query", "list_tasks", {}, ownerVoice)).status).toBe(200);
    expect(slim(await evals("mutate", "set_budget", { per_run_nok: 1, per_day_nok: 1 }, ownerVoice))).toMatchObject({ status: 403, error: "step_up_required" });
  }, 60_000);

  it("kill switch slått på MENS kjøringen går stopper før neste modellkall, og ingen nye kjøringer starter", async () => {
    let braked: Reply | undefined;
    duringCall = async () => {
      duringCall = undefined;
      braked = await executive("activate_kill_switch", { reason: "wpev4-test" });
    };
    const reply = await evals("mutate", "run_suite", { request_id: requestId(), provider: "local_llm" });
    expect(braked?.status, JSON.stringify(braked?.body)).toBe(200);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    runId = (reply.body["data"] as Json)["run_id"] as string;
    expect(seen).toHaveLength(1);
    expect(seen[0]?.model).toBe(MODEL);
    expect(await runRow(runId)).toEqual({ status: "partial", stop_reason: "brake_active", results: 1 });
    expect(slim(await evals("query", "list_tasks"))).toEqual({ status: 403, error: "tool_denied", reason: "kill_switch_active" });
    expect(slim(await evals("mutate", "continue_run", { run_id: runId }))).toEqual({ status: 403, error: "tool_denied", reason: "kill_switch_active" });
    expect(seen).toHaveLength(1);
    expect((await executive("deactivate_kill_switch", {})).status).toBe(200);
  }, 60_000);

  it("frys av eval_lab midt i en kjøring stopper den; etter opphevet frys fullføres den uten å gjenta kall", async () => {
    let frozen: Reply | undefined;
    duringCall = async () => {
      duringCall = undefined;
      frozen = await executive("freeze_connector", { connector_id: "eval_lab", reason: "wpev4-test" });
    };
    await evals("mutate", "continue_run", { run_id: runId });
    expect(frozen?.status, JSON.stringify(frozen?.body)).toBe(200);
    expect(await runRow(runId)).toEqual({ status: "partial", stop_reason: "brake_active", results: 2 });
    expect(slim(await evals("query", "get_report", { run_id: runId }))).toEqual({ status: 403, error: "tool_denied", reason: "connector_frozen" });
    expect((await executive("unfreeze_connector", { connector_id: "eval_lab" })).status).toBe(200);
    expect(await ok("mutate", "continue_run", { run_id: runId })).toMatchObject({ status: "completed", tasks_done: 3, counts: { pass: 3 } });
    expect(seen.map((s) => s.prompt.slice(7, 10)).sort()).toEqual(["2+2", "3+3", "4+4"]);
    expect(await ok("query", "get_report", { run_id: runId })).toMatchObject({ cost_nok: 0, metrics: expect.objectContaining({ quality: 1, error_rate: 0 }) });
  }, 90_000);

  it("blind A/B fra eierens ruter, revisjonsspor og kontrollsenter fungerer med flagget på", async () => {
    const second = await ok("mutate", "run_suite", { request_id: requestId(), provider: "local_llm" });
    expect(second).toMatchObject({ status: "completed" });
    const open = await ok("mutate", "open_comparison", { current_run_id: runId, candidate_run_id: second["run_id"] as string, candidate_author: "external" });
    expect((open["pairs"] as Json[]).map((p) => Object.keys(p)).flat()).not.toContain("candidate_side");
    const verdict = await ok("mutate", "record_verdict", { comparison_id: open["comparison_id"], choices: (open["pairs"] as Json[]).map((p) => ({ task_key: p["task_key"], preferred: "tie" })) });
    expect(verdict).toMatchObject({ status: "judged" });
    const audit = (await admin.query<{ type: string; action: string }>("SELECT type, action FROM audit_events WHERE tool_id = 'eval_lab' AND tenant_id = $1", [T_MAIN])).rows;
    for (const action of ["create_task", "set_budget", "run_suite", "continue_run", "open_comparison", "record_verdict"]) expect(audit.some((row) => row.type === "tool.executed" && row.action === action), action).toBe(true);
    expect(audit.some((row) => row.type === "tool.denied")).toBe(true);
    for (const center of ["authority", "integration"]) {
      expect((await post("/control/center", { grant_token: owner.token, center })).status, center).toBe(200);
    }
    expect(logText).not.toMatch(/route_unhandled_error|uncaught|unhandled/i);
    expect(logText).not.toContain(BUSINESS);
  }, 90_000);

  it("en vanlig samtale virker med flagget på, og modellen får aldri eval-verktøyet tilbudt", async () => {
    const before = seen.length;
    const reply = await post("/chat", { grant_token: owner.token, message: "Kan du hjelpe meg å planlegge dagen?" });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const calls = seen.slice(before);
    expect(calls.length).toBeGreaterThan(0);
    const offered = calls.flatMap((c) => c.tools);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.filter((name) => name.includes("eval"))).toEqual([]);
  }, 90_000);

  it("en prosess UTEN flagget har ingen eval-ruter og gjør ingen modellkall", async () => {
    const off = await startApi(undefined);
    const before = seen.length;
    for (const route of ["query", "mutate"] as const) expect((await post(`/evals/${route}`, { grant_token: owner.token, action: "list_tasks" }, off)).status, route).toBe(404);
    expect(seen).toHaveLength(before);
  }, 240_000);
});
