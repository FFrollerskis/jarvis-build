import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { PgApprovalStore, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { OpenLoopService } from "@jarvis/business";
import { DeploymentService, IncidentService } from "@jarvis/incidents";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { DomainPauseRegistry, SituationEngine, assertSituationSweepHealthy, runSituationSweepForAllTenants } from "@jarvis/situations";
import { EnvSecretProvider, ToolGateway, firstWaveTools, type ToolTransport } from "@jarvis/tool-gateway";
import { parseIncidentProducerConfig, startApiIncidentProducers, type IncidentProducerLoop } from "../src/incident-producers.ts";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-WIRE1a (FLYT): hendelsesprodusentene startes faktisk (før pakken kalte ingen test `startApiIncidentProducers`).
 *  A  den ekte oppstartsfunksjonen med ekte `DeploymentService`, `IncidentService`, produsentene og situasjonsmotoren mot ekte Postgres (app-rolle uten RLS-omgåelse): start -> `stop()` -> `tick()` ->
 *     hendelser i databasen -> situasjonssveipet plukker dem opp og varsler eieren gjennom den ekte Tool/Policy Gateway og `telegram.notify`. Kun helse-/SLO-kilden og varseltransporten er falske.
 *  B  den EKTE `main.ts` som egen prosess: flagget `JARVIS_INCIDENT_PRODUCERS_ENABLED=true` starter produsentene (første runde etter 30 s), uten flagget startes de ikke.
 * (A) bruker en virksomhets-tenant: situasjonssveipet leser kun `kind='business'` (docs/runbooks/INCIDENT_LIFECYCLE.md), mens standard seed gir eieren en `person`-tenant.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DB_NAME = "jarvis_wire1a";
const RT_USER = "jarvis_wire1a_rt";
const RT_PASSWORD = ["wire1a", "runtime", "pw", "123456"].join("-");
const T = "tenant-wire1a-biz";
const T_OTHER = "tenant-wire1a-other";
const T_ON = "tenant-wire1a-on";
const T_OFF = "tenant-wire1a-off";
const OWNER = "person-wire1a-owner";

let stopDb: (() => Promise<void>) | undefined;
let dbPort = 0;
let admin: pg.Pool;
let app: pg.Pool;
const children: ChildProcess[] = [];

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-wire1a-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  app = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: RT_USER, password: RT_PASSWORD });
  app.on("error", () => undefined);
  await admin.query("INSERT INTO tenants (tenant_id,name,kind) VALUES ($1,'Virksomhet A','business'),($2,'Virksomhet B','business')", [T, T_OTHER]);
  await admin.query("INSERT INTO people (person_id,display_name) VALUES ($1,'Eier')", [OWNER]);
  await admin.query("INSERT INTO person_tenants (person_id,tenant_id) VALUES ($1,$2),($1,$3)", [OWNER, T, T_OTHER]);
}, 240_000);

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await app?.end();
  await admin?.end();
  await stopDb?.();
}, 60_000);

const failedDeployment = (tenantId: string): Promise<unknown> =>
  new DeploymentService(app).recordDeployment(tenantId, {
    source: "github_actions", repo: "eier/eksempel", commit_sha: "a".repeat(40), ref: "main", workflow_run_id: "4242", status: "failure", deployed_at: new Date().toISOString()
  });

/** Tre feilede jobber nå: tjenestemålet «Jobber: fullføres» (minst tre målinger, mål 0,9) er brutt - ren databasetilstand, slik SLO-rapporten leser den. */
const failedJobs = (tenantId: string): Promise<unknown> =>
  admin.query(
    `INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract, finished_at, delivered_at)
     SELECT 'task-' || $1 || '-' || n, $1, $2, 'syntetisk jobb', 'failed', '{}'::jsonb, now(), now() FROM generate_series(1, 3) AS n`,
    [tenantId, OWNER]
  );

/**
 * Forhåndslasting KUN i barneprosessen: gatewayens egen helserad får en syk tilkobling (det ekte kallet ville gått ut av testmiljøet). Dermed beviser runden at `main.ts` gir DEN gatewayen til tilkoblingsprodusenten.
 */
const SICK_CONNECTION_PRELOAD = `import { ToolGateway } from ${JSON.stringify(pathToFileURL(resolve(API_DIR, "..", "..", "modules", "tool-gateway", "src", "gateway.ts")).href)};
const register = ToolGateway.prototype.register;
ToolGateway.prototype.register = function (...args) {
  if (!this.health.has("cloudflare")) this.health.set("cloudflare", { state: "unavailable", at: new Date().toISOString(), detail: "syntetisk_503" });
  return register.apply(this, args);
};
`;

describe("A: ekte oppstartsfunksjon, produsenter, hendelsestjeneste, situasjonsmotor og gateway", () => {
  it("start -> stop() -> tick() -> hendelser i databasen -> sveipet varsler eieren én gang per hendelse; en annen virksomhet får ingenting", async () => {
    const saved = { token: process.env["JARVIS_TELEGRAM_TOKEN"], sentry: process.env["JARVIS_SENTRY_API_TOKEN"] };
    process.env["JARVIS_TELEGRAM_TOKEN"] = ["wire1a", "syntetisk", "0".repeat(8)].join("-");
    delete process.env["JARVIS_SENTRY_API_TOKEN"];
    try {
      const sent: Array<{ action: string; message: string }> = [];
      const fakeTelegram: ToolTransport = {
        async invoke(action, parameters) {
          sent.push({ action, message: String(parameters["message"]) });
          return { external_id: `tg-${sent.length}` };
        }
      };
      const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(app), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T] } });
      const gateway = new ToolGateway(app, policy, new EnvSecretProvider());
      for (const tool of firstWaveTools({ telegram: fakeTelegram }).filter((t) => t.tool_id === "telegram" && t.action === "notify")) gateway.register(tool);
      // Falsk helsekilde: en tilkobling som er registrert som utilgjengelig i gatewayens helse.
      gateway.health.set("cloudflare", { state: "unavailable", at: new Date().toISOString(), detail: "syntetisk_503" });
      await failedDeployment(T);
      const incidents = new IncidentService(app);
      const ownerIdentity: IdentityContext = { person_id: OWNER, tenant_id: T, memory_space_id: "business", session_id: "sess-wire1a", device_id: "jarvis-core", channel: "api", auth_strength: "active" };
      const deps = {
        pool: app, gateway, identity: ownerIdentity, deployments: new DeploymentService(app), incidents, tenantId: T,
        config: parseIncidentProducerConfig({ JARVIS_INCIDENT_PRODUCERS_ENABLED: "true" }),
        // Falsk SLO-kilde: ett brudd.
        sloReport: async () => ({ as_of: new Date().toISOString(), slos: [{ id: "wire1a_svartid", label: "Svartid chat", status: "BREACH" as const, value: 9000, target: 4000, samples: 40, detail: "p95 9000 ms" }] })
      };

      let loop: IncidentProducerLoop;
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      try {
        loop = startApiIncidentProducers(deps);
        expect(vi.getTimerCount()).toBe(2); // første runde etter 30 s og intervallet
        loop.stop();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }

      const summaries = await loop.tick();
      expect(Object.fromEntries((summaries ?? []).map((s) => [s.producer, [s.status, s.opened]]))).toEqual({
        scheduler: ["ok", 0], deployment: ["ok", 1], slo: ["ok", 1], provider: ["ok", 1], infra_execution: ["ok", 0], sentry: ["skipped", 0]
      });

      const opened = await incidents.listIncidents(T, "business", "all");
      expect(opened.map((i) => i.title).sort()).toEqual(["Tilkobling svikter: Cloudflare", "Tjenestemål brutt: Svartid chat", "Utrulling feilet: eier/eksempel (main)"]);
      expect(opened.every((i) => i.status === "open")).toBe(true);
      const runs = await admin.query("SELECT producer, last_status FROM incident_producer_runs WHERE tenant_id = $1", [T]);
      expect(runs.rows.filter((r: { last_status: string }) => r.last_status === "failed")).toEqual([]);
      expect(runs.rows).toHaveLength(6);

      const engine = new SituationEngine(app, new DomainPauseRegistry(app, { owner_person_id: OWNER }), { owner_person_id: OWNER }, { definitionLookup: (toolId, action) => gateway.get(toolId, action) });
      const sweep = () => runSituationSweepForAllTenants(app, {
        openLoops: new OpenLoopService(app), incidents, engine, gateway, ownerTenants: [T],
        identityFor: (tenantId, memorySpace) => ({ ...ownerIdentity, tenant_id: tenantId, memory_space_id: memorySpace, session_id: "sess-wire1a-sweep" })
      });
      const results = await sweep();
      assertSituationSweepHealthy(results);
      expect(results[T]?.ingested).toBe(3);
      expect(results[T]?.delivery.delivered).toBe(3);
      expect(results[T_OTHER]?.ingested).toBe(0);
      expect(results[T_OTHER]?.delivery.delivered).toBe(0);
      expect(await incidents.listIncidents(T_OTHER, "business", "all")).toEqual([]);
      expect(sent).toHaveLength(3);
      for (const title of ["Tilkobling svikter: Cloudflare", "Tjenestemål brutt: Svartid chat", "Utrulling feilet: eier/eksempel (main)"]) {
        expect(sent.filter((m) => m.message.includes(title)), title).toHaveLength(1);
      }
      const situations = await admin.query("SELECT domain, detection_key, inform_delivered_at FROM situations WHERE tenant_id = $1", [T]);
      expect(situations.rows.map((r: { detection_key: string }) => r.detection_key).sort()).toEqual(opened.map((i) => `infra_incident:${i.incident_id}`).sort());
      expect(situations.rows.every((r: { domain: string; inform_delivered_at: Date | null }) => r.domain === "infra" && r.inform_delivered_at !== null)).toBe(true);

      // En ny runde og et nytt sveip sender ingenting på nytt.
      await loop.tick();
      await sweep();
      expect(await incidents.listIncidents(T, "business", "all")).toHaveLength(3);
      expect(sent).toHaveLength(3);
    } finally {
      if (saved.token === undefined) delete process.env["JARVIS_TELEGRAM_TOKEN"]; else process.env["JARVIS_TELEGRAM_TOKEN"] = saved.token;
      if (saved.sentry !== undefined) process.env["JARVIS_SENTRY_API_TOKEN"] = saved.sentry;
    }
  }, 120_000);
});

interface Proc { child: ChildProcess; log: () => string; exit: () => number | null | undefined }

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const probe = createNetServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until(what: string, probe: () => boolean, timeoutMs: number, proc: Proc): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (probe()) return;
    if (proc.exit() !== undefined) break;
    await sleep(250);
  }
  throw new Error(`timeout: ${what} (exit ${String(proc.exit())})\n${proc.log().slice(-2500)}`);
}

/** Den ekte `main.ts` som egen prosess (som i docker-compose), app-rolle uten RLS-omgåelse. Ingen modell eller leverandør nås. */
async function startApi(tenantId: string, extra: Record<string, string>): Promise<Proc> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB_NAME, JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: tenantId, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow", JARVIS_API_PORT: String(port), JARVIS_GEMMA_LOCAL_URL: "http://127.0.0.1:9", JARVIS_GEMMA_LOCAL_MODEL: "fake-local",
    JARVIS_TOOL_TURN_MODEL: "off", ...extra
  };
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-wire1a-api-"));
  const preloadFile = join(cwd, "preload.mjs");
  await writeFile(preloadFile, SICK_CONNECTION_PRELOAD, "utf8");
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", pathToFileURL(preloadFile).href, join(API_DIR, "src", "main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let text = "";
  let exited: number | null | undefined;
  child.on("exit", (code) => { exited = code; });
  const onData = (buf: Buffer): void => { text = (text + buf.toString()).slice(-600_000); };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const proc: Proc = { child, log: () => text, exit: () => exited };
  await until("jarvis-api listening", () => proc.log().includes("jarvis-api listening"), 200_000, proc);
  return proc;
}

async function stopProc(proc: Proc | undefined): Promise<void> {
  if (proc === undefined || proc.exit() !== undefined) return;
  await new Promise<void>((done) => {
    proc.child.once("exit", () => done());
    proc.child.kill("SIGTERM");
    setTimeout(() => proc.child.kill("SIGKILL"), 8_000).unref();
  });
}

const producerRuns = async (tenantId: string): Promise<number> =>
  Number((await admin.query("SELECT count(*)::int AS n FROM incident_producer_runs WHERE tenant_id = $1", [tenantId])).rows[0].n);

describe("B: den ekte main.ts - flagget PÅ starter produsentene, AV starter dem ikke", () => {
  it("PÅ: første runde kjører alle produsentene og åpner hendelser for feilet utrulling, brutt tjenestemål og syk tilkobling; AV: ingen runde og ingen hendelse, også etter at PÅ-prosessen har kjørt sin", async () => {
    for (const tenantId of [T_ON, T_OFF]) {
      await seedOwner(admin, { tenant_id: tenantId, owner_person_id: OWNER, owner_display_name: "Flow" });
      await failedDeployment(tenantId);
      await failedJobs(tenantId);
    }
    let off: Proc | undefined;
    let on: Proc | undefined;
    try {
      // AV startes FØRST: den har da kjørt lenger enn 30 s når PÅ-prosessen melder sin første runde.
      off = await startApi(T_OFF, {});
      on = await startApi(T_ON, { JARVIS_INCIDENT_PRODUCERS_ENABLED: "true" });
      const runLine = (): string | undefined => (on as Proc).log().split("\n").slice(0, -1).find((line) => line.includes("\"msg\":\"incident_producers_run\""));
      await until("incident_producers_run", () => runLine() !== undefined, 120_000, on);
      const run = JSON.parse(runLine() as string) as { producers: Array<{ p: string; status: string; opened: number }> };
      // Alle seks produsentene i samme runde (en som faller bort eller feiler, sees her).
      expect(Object.fromEntries(run.producers.map((p) => [p.p, [p.status, p.opened]]))).toEqual({
        scheduler: ["ok", 0], deployment: ["ok", 1], slo: ["ok", 1], provider: ["ok", 1], infra_execution: ["ok", 0], sentry: ["skipped", 0]
      });
      expect(on.log()).not.toContain("incident_producers_disabled");
      const titles = (await admin.query("SELECT title FROM incidents WHERE tenant_id = $1", [T_ON])).rows.map((r: { title: string }) => r.title);
      expect(titles.sort()).toEqual(["Tilkobling svikter: Cloudflare", "Tjenestemål brutt: Jobber: fullføres", "Utrulling feilet: eier/eksempel (main)"]);
      expect(await producerRuns(T_ON)).toBe(6);

      expect(off.log()).toContain("\"msg\":\"incident_producers_disabled\"");
      expect(off.log()).not.toContain("incident_producers_run");
      expect(await producerRuns(T_OFF)).toBe(0);
      expect((await admin.query("SELECT count(*)::int AS n FROM incidents WHERE tenant_id = $1", [T_OFF])).rows[0].n).toBe(0);
    } finally {
      await stopProc(on);
      await stopProc(off);
    }
  }, 420_000);
});
