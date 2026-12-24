import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { PgTaskQueue } from "@jarvis/tasks";
// @ts-expect-error - .mjs uten typer (ops/job-runner)
import { createHarness, gitSync } from "../../../ops/job-runner/test/support/harness.mjs";
// @ts-expect-error - .mjs uten typer (ops/job-runner)
import { EgressProxy } from "../../../ops/job-runner/egress-proxy.mjs";

/**
 * WP-SECFIX7: HELE flyten hermetisk med bryteren på. EKTE `worker-main.ts` som egen prosess (komposisjonsroten), ekte Postgres, ekte vertstjeneste for jobber (over Unix-socket, fake docker, ekte git mot lokalt bare-repo),
 * ekte `EgressProxy` og en falsk modelleverandør. Jobbens «claude» er et lite skript som snakker med reléet slik CLI-en gjør (ANTHROPIC_BASE_URL + HTTP_PROXY). Worker-prosessens `fetch` til leverandøren sendes til den
 * falske leverandøren av en `--import`-fil som finnes KUN i testen (ingen produksjonsbryter for leverandøradressen); alt annet utgående nettverk fra worker avvises.
 * IKKE dekket her (NOT VERIFIED): ekte leverandør, ekte Claude Code-CLI, ekte Docker-container og ekte jobbnettverk (NAS).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_flyt_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-flyt";
const PERSON = "person-flyt";
const REPO = "owner/repo";
/** Modellnøkkelen workeren får: skal aldri nå jobb-containeren. Bygges ved kjøring, har ingen leverandørform. */
const MODEL_KEY = ["vendor", "value", randomBytes(12).toString("hex")].join("-");

interface VendorCall { url: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> }
interface ProxyEvent { event: string; reason?: string; host?: string; port?: number }

let stopPostgres: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let rtPool: pg.Pool;
let dbPort = 0;
let vendor: Server;
let vendorUrl = "";
let dummy: import("node:net").Server;
let dummyPort = 0;
let relayPort = 0;
let proxyPort = 0;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let harness: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let proxy: any;
let queue: PgTaskQueue;
let worker: ChildProcess;
let workerLog = "";
let workDir = "";
let brakeMarker = "";
const vendorCalls: VendorCall[] = [];
const proxyEvents: ProxyEvent[] = [];
let afterVendorCall: (() => Promise<void>) | undefined;
let vendorHang = false;

const frame = (event: Record<string, unknown> & { type: string }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const REPLY = [
  frame({ type: "message_start", message: { id: "msg_flyt", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 1_000, output_tokens: 1 } } }),
  frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ferdig" } }),
  frame({ type: "content_block_stop", index: 0 }),
  frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 200 } }),
  frame({ type: "message_stop" })
].join("");

/** «claude» i jobb-containeren: ett (med «brems» i målet: to) modellkall gjennom proxyen til reléet, så en endring i arbeidskopien. */
function claudeScript(marker: string): string {
  return `#!${process.execPath}
import http from "node:http";
import { appendFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const goal = args[args.indexOf("-p") + 1];
const change = () => { appendFileSync("CHANGES.md", "- agentens endring\\n"); process.stdout.write(JSON.stringify({ result: "la til CHANGES.md" })); };
// Bryteren av: ingen ANTHROPIC_BASE_URL (CLI-en ville gått rett til leverandøren med nøkkelen) - stedfortrederen gjør kun endringen.
if (!process.env.ANTHROPIC_BASE_URL) { change(); process.exit(0); }
const base = new URL(process.env.ANTHROPIC_BASE_URL);
const proxy = new URL(process.env.HTTP_PROXY);
const call = () => new Promise((done) => {
  const body = JSON.stringify({ model, max_tokens: 1024, stream: true, messages: [{ role: "user", content: goal }] });
  const headers = { host: base.host, "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", accept: "application/json" };
  const req = http.request({ host: proxy.hostname, port: proxy.port, method: "POST", path: base.origin + "/v1/messages?beta=true", agent: false, headers }, (res) => {
    let text = "";
    res.on("data", (c) => (text += c));
    res.on("end", () => done({ status: res.statusCode, text }));
    res.on("error", () => done({ status: 0, text }));
  });
  req.on("error", (e) => done({ status: 0, text: String(e) }));
  req.end(body);
});
const fail = (r) => { process.stderr.write("status=" + r.status + " " + r.text.slice(0, 200)); process.exit(1); };
const first = await call();
if (first.status !== 200 || !first.text.includes("message_stop")) fail(first);
if (goal.includes("brems")) {
  while (!existsSync(${JSON.stringify(marker)})) await new Promise((r) => setTimeout(r, 50));
  fail(await call());
}
change();
`;
}

/** Testens egen `--import` i worker-prosessen: leverandørkall går til den falske leverandøren, alt annet utgående `fetch` utenfor loopback avvises. */
function preloadScript(target: string): string {
  return `const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://api.anthropic.com/")) return real(${JSON.stringify(target)} + url.slice("https://api.anthropic.com".length), init);
  if (url.startsWith("http://127.0.0.1:")) return real(input, init);
  throw new Error("blocked_in_test:" + new URL(url).host);
};
`;
}

const listenOn = (server: import("node:net").Server): Promise<number> => new Promise((done) => server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)));
const freePort = async (): Promise<number> => {
  const server = createTcpServer();
  const port = await listenOn(server);
  await new Promise<void>((done) => server.close(() => done()));
  return port;
};

async function startProxy(withRelay: boolean): Promise<void> {
  proxy = new EgressProxy({
    allow: ["api.anthropic.com:443"], allowedClientCidrs: [{ network: "127.0.0.0", prefix: 8 }],
    resolve: async () => ["93.184.216.34"],
    // Ingen ekte nettverk: en tunnel som slippes gjennom ender i en lokal stedfortreder.
    connect: () => connect({ host: "127.0.0.1", port: dummyPort }),
    ...(withRelay ? { modelRelay: harness.config.modelRelay } : {}),
    onEvent: (e: ProxyEvent) => proxyEvents.push(e)
  });
  await proxy.start(proxyPort, "127.0.0.1");
}

async function waitForLog(phrase: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!workerLog.includes(phrase)) {
    if (worker.exitCode !== null) throw new Error(`worker avsluttet (${String(worker.exitCode)}) før «${phrase}»:\n${workerLog.slice(-2_500)}`);
    if (Date.now() - started > timeoutMs) throw new Error(`timeout ventet på «${phrase}»:\n${workerLog.slice(-2_500)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

function job(goal: string, budgetOre: number): JobContract {
  return {
    task_id: `task-flyt-${randomBytes(4).toString("hex")}`, owner_person_id: PERSON, tenant_id: TENANT, goal, acceptance_criteria: ["fullforer"],
    input: { data: { repo_url: `https://github.com/${REPO}` }, trust_level: "internal", provenance: "test" }, allowed_tools: [], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "coding", model_budget_ore: budgetOre, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
}

async function run(contract: JobContract): Promise<{ status: string; error: string; result: Record<string, unknown> }> {
  await queue.enqueue(TENANT, contract);
  const started = Date.now();
  for (;;) {
    const view = await queue.get(TENANT, contract.task_id);
    if (view !== null && ["failed", "completed", "cancelled"].includes(view.status)) {
      const row = (await admin.query("SELECT result FROM tasks WHERE task_id = $1", [contract.task_id])).rows[0] as { result: Record<string, unknown> | null } | undefined;
      return { status: view.status, error: view.last_error ?? "", result: row?.result ?? {} };
    }
    if (Date.now() - started > 120_000) {
      // Uten dette sporet sier en hengende jobb ingenting om hvor den stoppet: runnerens hendelser, om workeren lever, og loggen (aldri env-verdier).
      const runner = (harness.logLines as string[]).slice(-6).join("\n").slice(-1_500);
      throw new Error(`timeout: jobben ble ikke ferdig (${view?.status ?? "mangler"}); worker exit=${String(worker.exitCode)} signal=${String(worker.signalCode)}\n${runner}\n${workerLog.slice(-2_000)}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

const dockerCalls = (): Array<{ args: string[]; env: Record<string, string> }> => harness.fake.calls;
const createCalls = (): Array<{ args: string[]; env: Record<string, string> }> => dockerCalls().filter((c) => c.args[0] === "create");
const audit = async (task: string) => (await admin.query("SELECT payload, person_id, tenant_id, task_id FROM audit_events WHERE task_id = $1 AND type = 'coding.model_relay'", [task])).rows as Array<{ payload: Record<string, unknown>; person_id: string; tenant_id: string }>;

/** Kall til reléet utenfra (som en jobb gjennom proxyen): status og kropp. */
function relayHealth(ticket: string): Promise<{ status: number; text: string }> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port: proxyPort, method: "POST", path: "http://jarvis-model-relay.internal/relay/health", agent: false, headers: { host: "jarvis-model-relay.internal", "x-api-key": ticket, "content-length": "0" } }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c.toString()));
      res.on("end", () => done({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", fail);
    req.end();
  });
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "jarvis-secfix7-flyt-"));
  brakeMarker = join(workDir, "brems-satt");
  const claudeBin = join(workDir, "claude.mjs");
  await writeFile(claudeBin, claudeScript(brakeMarker));
  await chmod(claudeBin, 0o755);

  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix7-flyt-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopPostgres = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase("jarvis_flyt");
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: "jarvis_flyt", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Flyt','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','Flyt') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}','${TENANT}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-flyt','${TENANT}','personal') ON CONFLICT DO NOTHING;
  `);
  rtPool = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: "jarvis_flyt", user: RT_USER, password: RT_PW });
  rtPool.on("error", () => undefined);
  queue = new PgTaskQueue(rtPool);

  vendor = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      vendorCalls.push({ url: req.url ?? "", headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_flyt" });
      // «Heng»: kun starten av strømmen sendes, og forbindelsen holdes åpen til noen bryter den.
      if (vendorHang) return void res.write(REPLY.slice(0, REPLY.indexOf("\n\n") + 2));
      res.end(REPLY, () => void afterVendorCall?.());
    });
  });
  vendorUrl = `http://127.0.0.1:${await listenOn(vendor)}`;
  dummy = createTcpServer((socket: Socket) => socket.on("error", () => undefined));
  dummyPort = await listenOn(dummy);
  relayPort = await freePort();
  proxyPort = await freePort();
  harness = await createHarness({
    slugs: [REPO],
    modelRelay: { upstream_port: relayPort, max_body_bytes: 8_388_608 },
    // Produksjonens standard: kun modellnøkkelnavnet er tillatt som env per kall.
    runner: { egress_proxy_url: `http://127.0.0.1:${proxyPort}`, env_allow: ["ANTHROPIC_API_KEY"] }
  });
  await startProxy(true);

  await writeFile(join(workDir, "preload.mjs"), preloadScript(vendorUrl));
  await startWorker({ JARVIS_JOB_MODEL_RELAY: "enforce", JARVIS_JOB_MODEL_RELAY_PORT: String(relayPort) });
}, 420_000);

/** Den ekte `worker-main.ts` mot gjeldende `harness`; `relayEnv` er bryterens miljø (tomt = AV). */
async function startWorker(relayEnv: NodeJS.ProcessEnv): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: workDir, JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: "jarvis_flyt", JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PW, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: PERSON, JARVIS_OWNER_NAME: "Flyt",
    ANTHROPIC_API_KEY: MODEL_KEY, JARVIS_GIT_ALLOWED_REPOS: REPO, JARVIS_CLAUDE_BIN: join(workDir, "claude.mjs"),
    JARVIS_JOB_RUNNER: "host", JARVIS_JOB_RUNNER_SOCKET: harness.socketPath, JARVIS_JOB_RUNNER_TOKEN_FILE: harness.tokenFile,
    ...relayEnv
  };
  workerLog = "";
  worker = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", pathToFileURL(join(workDir, "preload.mjs")).href, join(API_DIR, "src", "worker-main.ts")], { env, cwd: workDir, stdio: ["ignore", "pipe", "pipe"] });
  const collect = (buf: Buffer): void => {
    workerLog += buf.toString();
  };
  worker.stdout?.on("data", collect);
  worker.stderr?.on("data", collect);
  await waitForLog("jarvis-worker started", 240_000);
}

async function stopWorker(): Promise<void> {
  // Holdt i en lokal konstant: `worker` byttes ut av siste test, og en sen SIGKILL må aldri treffe den NYE prosessen.
  const proc = worker;
  if (proc === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((done) => {
    const hard = setTimeout(() => proc.kill("SIGKILL"), 5_000);
    proc.once("exit", () => {
      clearTimeout(hard);
      done();
    });
    proc.kill("SIGTERM");
  });
}

afterAll(async () => {
  await stopWorker();
  await proxy?.stop();
  await harness?.close();
  vendor?.closeAllConnections();
  vendor?.close();
  dummy?.close();
  await rtPool?.end();
  await admin?.end();
  await stopPostgres?.();
  if (workDir !== "") await rm(workDir, { recursive: true, force: true });
}, 120_000);

describe("WP-SECFIX7 hele flyten: worker-main.ts med reléet på, ekte egress-proxy og vertstjeneste, falsk leverandør", () => {
  let firstTicket = "";

  it("en kodejobb fullføres: nøkkelen går kun fra worker til leverandøren, sandboxen ser kun billetten, forbruket bokføres på jobben", async () => {
    const contract = job("legg til CHANGES.md", 1_000);
    const done = await run(contract);
    expect(done.error).toBe("");
    expect(done.status).toBe("completed");
    expect(workerLog).toContain("job_model_relay_listening");

    // Leverandøren: ETT kall, med den ekte nøkkelen satt av worker, planmodellen og uten noe av billetten.
    expect(vendorCalls).toHaveLength(1);
    expect(vendorCalls[0]?.url).toBe("/v1/messages");
    expect(vendorCalls[0]?.headers["x-api-key"]).toBe(MODEL_KEY);
    expect(vendorCalls[0]?.body["model"]).toBe("claude-sonnet-5-5");
    expect(JSON.stringify(vendorCalls[0])).not.toContain("jrt_");

    // Sandkassen: modellnøkkelen står i ingen docker-argv eller docker-env; containeren peker på reléet; billetten ligger kun i env på enkeltkall.
    expect(JSON.stringify(dockerCalls())).not.toContain(MODEL_KEY);
    expect(createCalls()).toHaveLength(1);
    expect(createCalls()[0]?.args).toContain("ANTHROPIC_BASE_URL=http://jarvis-model-relay.internal");
    expect(JSON.stringify(createCalls())).not.toContain("jrt_");
    const agentCall = dockerCalls().find((c) => c.args[0] === "exec" && c.args.includes("--model"));
    firstTicket = agentCall?.env["ANTHROPIC_API_KEY"] ?? "";
    expect(firstTicket).toMatch(/^jrt_[A-Za-z0-9_-]{43}$/);

    // Proxyen: helsesjekk + modellkall videresendt, direkte tunnel til leverandøren nektet, ingen tunnel åpnet.
    expect(proxyEvents.filter((e) => e.event === "relay_forwarded")).toHaveLength(2);
    expect(proxyEvents.some((e) => e.event === "connect_denied" && e.host === "api.anthropic.com" && e.port === 443)).toBe(true);
    expect(proxyEvents.some((e) => e.event === "connect_allowed")).toBe(false);

    // Billetten er død når jobben er ferdig.
    const stale = await relayHealth(firstTicket);
    expect(stale.status).toBe(401);
    expect(stale.text).toContain("ticket_invalid");

    // Bokføring og revisjon på jobben (tenant, person, oppgave).
    const costs = (await admin.query("SELECT amount_ore, tenant_id, success FROM cost_events WHERE task_id = $1", [contract.task_id])).rows as Array<{ amount_ore: number; tenant_id: string; success: boolean }>;
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({ tenant_id: TENANT, success: true });
    expect(Number(costs[0]?.amount_ore)).toBeGreaterThan(0);
    const rows = await audit(contract.task_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenant_id: TENANT, person_id: PERSON, payload: { model: "claude-sonnet-5-5", budget_ore: 1_000, calls: 1 } });
    // Egne påstander: et tomt objekt i toMatchObject ville godtatt hva som helst.
    const settled = rows[0]?.payload as { refused: object; aborted: object };
    expect([settled.refused, settled.aborted]).toEqual([{}, {}]);

    // Grenen er publisert av vertstjenesten med agentens endring.
    const origin = harness.origins[REPO].dir as string;
    const branch = String(done.result["branch"]);
    expect(gitSync(origin, ["show", `${branch}:CHANGES.md`])).toContain("agentens endring");
  }, 200_000);

  it("uten modellbudsjett nektes jobben før sandkassen; ingen modellkall", async () => {
    const creates = createCalls().length;
    const done = await run(job("uten budsjett", 0));
    expect(done.status).toBe("failed");
    expect(done.error).toContain("coding_job_model_budget_zero");
    expect(createCalls()).toHaveLength(creates);
    expect(vendorCalls).toHaveLength(1);
  }, 200_000);

  it("nødbremsen stopper jobbens neste modellkall (komposisjonen har koblet bremsen til reléet)", async () => {
    afterVendorCall = async () => {
      afterVendorCall = undefined;
      await admin.query("INSERT INTO owner_control_state (control_kind, control_target, reason, changed_at) VALUES ('kill_switch', 'GLOBAL', 'flyttest', now()) ON CONFLICT DO NOTHING");
      await writeFile(brakeMarker, "1");
    };
    const contract = job("brems etter første kall", 1_000);
    try {
      const done = await run(contract);
      expect(done.status).toBe("failed");
      expect(done.error).toContain("jarvis_relay:kill_switch_active");
      expect(vendorCalls).toHaveLength(2);
      const rows = await audit(contract.task_id);
      expect(rows[0]?.payload).toMatchObject({ calls: 2, refused: { kill_switch_active: 1 } });
    } finally {
      await admin.query("DELETE FROM owner_control_state WHERE control_kind = 'kill_switch'");
    }
  }, 200_000);

  it("en egress-proxy uten relé (tunnelen til leverandøren står åpen) stopper jobben i preflight: agenten kjøres aldri", async () => {
    await proxy.stop();
    await startProxy(false);
    try {
      const vendorBefore = vendorCalls.length;
      const agentRuns = dockerCalls().filter((c) => c.args.includes("--model")).length;
      const done = await run(job("feil oppsatt proxy", 1_000));
      expect(done.status).toBe("failed");
      expect(done.error).toContain("job_model_relay_unavailable health=405");
      // Tunnelen var virkelig åpen: proxyen svarte 200 på CONNECT (preflighten sender ingen ClientHello, så den rives etterpå) - preflighten er det eneste som stoppet agenten.
      expect(proxyEvents.some((e) => e.event === "connect_denied" && e.reason === "client_hello_incomplete" && e.host === "api.anthropic.com")).toBe(true);
      expect(dockerCalls().filter((c) => c.args.includes("--model"))).toHaveLength(agentRuns);
      expect(vendorCalls).toHaveLength(vendorBefore);
    } finally {
      await proxy.stop();
      await startProxy(true);
    }
  }, 200_000);

  it("verken modellnøkkelen eller en billett står i worker-loggen", () => {
    expect(workerLog).not.toContain(MODEL_KEY);
    expect(workerLog).not.toContain(firstTicket);
    expect(workerLog).not.toMatch(/jrt_[A-Za-z0-9_-]{43}/);
    expect(worker.exitCode).toBeNull();
  });

  // Stopper worker-prosessen: må komme etter alle testene som bruker den.
  it("SIGTERM (docker stop) mens et modellkall pågår: kallet avbrytes, reservasjonen bokføres, revisjonsraden skrives, og prosessen er ute innen dockers frist", async () => {
    const contract = job("heng til SIGTERM", 1_000);
    const before = vendorCalls.length;
    vendorHang = true;
    try {
      await queue.enqueue(TENANT, contract);
      for (let i = 0; i < 1_200 && vendorCalls.length === before; i += 1) await new Promise((r) => setTimeout(r, 100));
      expect(vendorCalls).toHaveLength(before + 1);
      // Ingenting er bokført mens kallet pågår: alt under må komme av nedstengingen.
      expect((await admin.query("SELECT 1 FROM cost_events WHERE task_id = $1", [contract.task_id])).rows).toEqual([]);
      const proc = worker;
      const started = Date.now();
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => proc.once("exit", (code, signal) => done({ code, signal })));
      const hard = setTimeout(() => proc.kill("SIGKILL"), 20_000);
      proc.kill("SIGTERM");
      const ended = await exit;
      clearTimeout(hard);
      // Signalet sendes på nytt når alt er skrevet (standard avslutning), godt under dockers stopp-frist på 10 s.
      expect(ended.signal === "SIGTERM" || ended.code === 143).toBe(true);
      expect(Date.now() - started).toBeLessThan(9_000);
    } finally {
      vendorHang = false;
      // Oppgaven står ellers som «running» og kan hentes på nytt av neste worker.
      await admin.query("UPDATE tasks SET status = 'cancelled' WHERE task_id = $1", [contract.task_id]);
    }
    const costs = (await admin.query("SELECT amount_ore, success, output_tokens FROM cost_events WHERE task_id = $1", [contract.task_id])).rows as Array<{ amount_ore: number; success: boolean }>;
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({ success: false });
    expect(costs[0]!.amount_ore).toBeGreaterThanOrEqual(10);
    const rows = await audit(contract.task_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ calls: 1, cost_ore: costs[0]!.amount_ore });
    // Kom signalet før reléet hadde fått svarhodene, står avbruddet som avslag i stedet for brutt strøm. Bokført og revidert er det uansett - nøyaktig ett sted.
    const { aborted, refused } = rows[0]?.payload as { aborted: object; refused: object };
    expect([aborted, refused].filter((counts) => Object.keys(counts).length > 0)).toEqual([{ client_gone: 1 }]);
  }, 200_000);

  // SIST i filen: den bytter ut worker, vertstjeneste og proxy.
  it("bryteren AV med samme komposisjon: ingen lytter, ingen billett, ingen relé-bokføring - nøkkelen går i jobb-env som før", async () => {
    await stopWorker();
    await proxy.stop();
    await harness.close();
    harness = await createHarness({ slugs: [REPO], runner: { egress_proxy_url: `http://127.0.0.1:${proxyPort}`, env_allow: ["ANTHROPIC_API_KEY"] } });
    await startProxy(false);
    await startWorker({});
    const vendorBefore = vendorCalls.length;
    const contract = job("som før", 0);
    const done = await run(contract);
    expect(done.error).toBe("");
    expect(done.status).toBe("completed");
    // Dagens (uendrede) oppførsel: verdien ligger i containerens miljø, ingen base-URL, ingen billett, og modellbudsjett 0 stopper ingenting.
    expect(createCalls().at(-1)?.env["ANTHROPIC_API_KEY"]).toBe(MODEL_KEY);
    expect(JSON.stringify(dockerCalls())).not.toMatch(/ANTHROPIC_BASE_URL|jrt_/);
    expect(workerLog).not.toContain("job_model_relay");
    await expect(new Promise((ok, fail) => connect({ host: "127.0.0.1", port: relayPort }).once("connect", ok).once("error", fail))).rejects.toThrow("ECONNREFUSED");
    expect(await audit(contract.task_id)).toEqual([]);
    expect((await admin.query("SELECT 1 FROM cost_events WHERE task_id = $1", [contract.task_id])).rows).toEqual([]);
    expect(vendorCalls).toHaveLength(vendorBefore);
  }, 420_000);
});
