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
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding, MemoryRetriever } from "@jarvis/memory";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-WIRE1b FLYTTEST (funn 2): den EKTE sammensetningen. `main.ts` startes som egen prosess mot ekte Postgres (NOSUPERUSER-runtimerolle), med `JARVIS_MEMORY_LINKS=on` for én tenant og uten flagget for en annen.
 * Kun modelltransporten er falsk (lokal, OpenAI-kompatibel server): den svarer uttrekket med et manus og samtalen med en fast tekst. Eierens melding -> uttrekk -> minne -> lenker/relasjon -> neste melding
 * får det koblede faktumet inn i modellens minneblokk, og det ekte søket merker det `link`. Syntetiske data; `testet hermetisk` er ikke `VERIFIED i drift`.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "person-wire1b-owner";
const TENANT_ON = "tenant-wire1b-on";
const TENANT_OFF = "tenant-wire1b-off";
const DB_NAME = "jarvis_wire1bflow";
const RT_USER = "jarvis_wire1b_rt";
const RT_PASSWORD = "wire1b-runtime-pw-123456";

const HOUSE = "Jeg planlegger å male hytta og skal kjøpe ny stige";
const WORK = "Kari jobber hos Fjordtech og liker lunsjen der hos Fjordtech";
const QUESTION = "hva vet du om hytta?";
const kari = { kind: "person", name: "Kari" };
const fjordtech = { kind: "organisasjon", name: "Fjordtech" };
const fact = (subject: string, content: string, entities: Array<{ kind: string; name: string }> = []): Record<string, unknown> => ({
  type: "semantic", subject, content, confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities
});
const SCRIPT: Record<string, Array<Record<string, unknown>>> = {
  [HOUSE]: [fact("maling", "Eieren planlegger å male hytta"), fact("stige", "Eieren skal kjøpe ny stige")],
  [WORK]: [fact("jobb", "Kari jobber hos Fjordtech", [kari, fjordtech]), fact("lunsj", "Kari liker lunsjen hos Fjordtech", [fjordtech, kari])]
};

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
      const last = String(body.messages.at(-1)?.content ?? "");
      const content = structured ? JSON.stringify({ candidates: SCRIPT[last] ?? [] }) : "modellsvar";
      const usage = { prompt_tokens: 1, completion_tokens: 1 };
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage }));
    });
  });
}

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let dbPort = 0;
let model: Server | undefined;
let modelUrl = "";
const procs: Proc[] = [];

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

async function startApi(tenant: string, extra: Record<string, string>): Promise<Proc> {
  const apiPort = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-wire1b-api-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB_NAME,
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: tenant, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow", JARVIS_API_PORT: String(apiPort),
    JARVIS_GEMMA_LOCAL_URL: modelUrl, JARVIS_GEMMA_LOCAL_MODEL: "fake-local", JARVIS_TOOL_TURN_MODEL: "off", ...extra
  };
  const ready = "jarvis-api listening";
  return new Promise<Proc>((ok, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    const started = new Proc(child, `http://127.0.0.1:${apiPort}`);
    procs.push(started);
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
async function until(what: string, probe: () => Promise<boolean>, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await sleep(300);
  }
  throw new Error(`timeout: ${what}`);
}

const count = async (sql: string, tenant: string): Promise<number> => (await admin.query(sql, [tenant])).rows[0].n as number;
const items = (tenant: string): Promise<number> => count("SELECT count(*)::int AS n FROM memory_items WHERE tenant_id = $1 AND status = 'active'", tenant);
const linkRows = (tenant: string): Promise<number> => count("SELECT count(*)::int AS n FROM memory_links WHERE tenant_id = $1", tenant);
const relationRows = (tenant: string): Promise<number> => count("SELECT count(*)::int AS n FROM relations WHERE tenant_id = $1", tenant);

/** Én kjøring av hele samtalen mot én tenant; returnerer modellforespørselen for spørsmålet. */
async function run(tenant: string, extra: Record<string, string>): Promise<Captured> {
  const key: TestDeviceKey = generateDeviceKey();
  const device = `dev-${tenant}`;
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'api', $4)", [device, tenant, OWNER, key.publicKeyPem]);
  const proc = await startApi(tenant, extra);
  const token = await mintGrant(proc.url, { device_id: device, person_id: OWNER, tenant_id: tenant, memory_space: "personal", channel: "web" }, key);
  const chat = async (message: string): Promise<void> => {
    const res = await fetch(`${proc.url}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, message }) });
    expect(res.status, `${message}: ${await res.clone().text()}`).toBe(200);
  };
  await chat(HOUSE);
  await until("fakta fra første melding", async () => (await items(tenant)) === 2);
  await chat(WORK);
  await until("fakta fra andre melding", async () => (await items(tenant)) === 4);
  await chat(QUESTION);
  await proc.stop();
  const request = [...captured].reverse().find((c) => !c.structured && c.messages.at(-1)?.content === QUESTION);
  if (!request) throw new Error("ingen modellforespørsel for spørsmålet");
  return request;
}

const identity = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "personal", session_id: "s-search", device_id: `dev-${tenant}`, channel: "web", auth_strength: "active" });
const via = async (tenant: string, query: string): Promise<Record<string, string | undefined>> =>
  Object.fromEntries((await new MemoryRetriever(app, new LocalHashEmbedding()).search(identity(tenant), { spaces: ["personal"], query, kinds: ["item"] })).map((r) => [r.content, r.via]));

beforeAll(async () => {
  model = fakeModelServer();
  await new Promise<void>((done) => model!.listen(0, "127.0.0.1", done));
  modelUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wire1b-flow-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  for (const tenant of [TENANT_ON, TENANT_OFF]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, tenant]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`msp-${tenant}`, tenant]);
  }
  app = createPool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: RT_USER, password: RT_PASSWORD });
}, 420_000);

afterAll(async () => {
  for (const proc of procs) await proc.stop();
  await new Promise<void>((done) => (model ? model.close(() => done()) : done()));
  await app?.end();
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("minnegrafen i den ekte sammensetningen", () => {
  it("flagg PÅ: eierens to ytringer gir related og co_mentioned, og spørsmålet får det koblede faktumet; flagg AV: null rader og faktumet følger ikke med", { timeout: 400_000 }, async () => {
    const on = await run(TENANT_ON, { JARVIS_MEMORY_LINKS: "on" });
    await until("lenkene", async () => (await linkRows(TENANT_ON)) === 2 && (await relationRows(TENANT_ON)) === 1, 10_000);
    expect(JSON.stringify(on.messages), "det koblede faktumet står i modellens minneblokk").toContain("Eieren skal kjøpe ny stige");
    const found = await via(TENANT_ON, "hytta");
    expect(found["Eieren planlegger å male hytta"]).toBe("search");
    expect(found["Eieren skal kjøpe ny stige"]).toBe("link");
    const work = await via(TENANT_ON, "lunsjen");
    expect(work["Kari liker lunsjen hos Fjordtech"]).toBe("search");
    expect(["link", "relation"]).toContain(work["Kari jobber hos Fjordtech"]);

    const off = await run(TENANT_OFF, {});
    expect(await linkRows(TENANT_OFF)).toBe(0);
    expect(await relationRows(TENANT_OFF)).toBe(0);
    expect(JSON.stringify(off.messages)).toContain("Eieren planlegger å male hytta");
    expect(JSON.stringify(off.messages)).not.toContain("Eieren skal kjøpe ny stige");
    expect(Object.keys(await via(TENANT_OFF, "hytta"))).toEqual(["Eieren planlegger å male hytta"]);
    // En annen tenant har aldri sett den førstes rader.
    expect(await linkRows(TENANT_ON)).toBe(2);
  });

  it("feilstavede flaggverdier slår ingenting på", { timeout: 200_000 }, async () => {
    const tenant = "tenant-wire1b-odd";
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, tenant]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`msp-${tenant}`, tenant]);
    await run(tenant, { JARVIS_MEMORY_LINKS: "true" });
    expect(await linkRows(tenant)).toBe(0);
    expect(await relationRows(tenant)).toBe(0);
  });
});
