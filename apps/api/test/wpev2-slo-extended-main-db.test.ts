import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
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
import { seedOutcomeObservation } from "../../../modules/outcome-ledger/test/support/raw.ts";
import { seedOwner } from "../src/seed.ts";
import { BUCKET, insertBeatBucket, insertCost, insertEvalRun, insertMemory, insertSync, insertTool } from "./support/wpev2-seed.ts";

/**
 * WP-EV2 (kobling): den EKTE sammensetningen i `apps/api/src/main.ts` som egen prosess (ekte Postgres som app-rolle, ekte HTTP, ekte enhetsbevis), spurt i samtalen («tjenestemål» = hurtigbanen -> `executive.get_slo_report`).
 * Med `JARVIS_EV_SLO_EXTENDED=on` bruker rapporten hjerteslag- og utfallslesingen main.ts kobler inn (når DE flaggene er på); en prosess uten flagget svarer som før. Radene seedes relativt til nå (ingen injisert klokke i main.ts,
 * og aldri faste datoer). Ingen modellkall; ingen nettverkskall utenfor loopback; ingen verdi ligner en hemmelighet (alt settes sammen ved kjøring).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_ev2m_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const T_MAIN = "tenant-ev2m-main";
const P_OWNER = "person-ev2m-owner";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let stopPg: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let llm: Server | undefined;
let llmUrl = "";
let pgPort = 0;
let modelCalls = 0;
const DB_NAME = "jarvis_ev2m_main";
const children: ChildProcess[] = [];
const owner = { person: P_OWNER, device: "dev-ev2m-owner", keys: generateKeyPairSync("ed25519") };

const pemOf = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();

async function post(base: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => ({ unparsed: true }))) as Record<string, unknown> };
}

/** Eierens økt mot akkurat DENNE prosessen, deretter spørsmålet i samtalen. */
async function ask(base: string, message: string): Promise<{ reply: string; routed: unknown }> {
  const issued = await post(base, "/devices/challenge", { device_id: owner.device, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const session = await post(base, "/session/authorize", {
    channel: "web", person_id: owner.person, tenant_id: T_MAIN, device_id: owner.device, memory_space: "personal",
    device_proof: { challenge, signature: signDeviceProof(owner.keys.privateKey, { purpose: "session", challenge }) }
  });
  const grant_token = (session.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
  const res = await post(base, "/chat", { grant_token, message });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { reply: String(res.body["reply"] ?? ""), routed: res.body["routed"] };
}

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

/** Starter `main.ts` med eller uten `JARVIS_EV_SLO_EXTENDED`; hjerteslag- og utfallsflaggene er på i begge. */
async function startApi(extended: string | undefined): Promise<string> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(pgPort),
    JARVIS_DB_NAME: DB_NAME,
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: T_MAIN,
    JARVIS_OWNER_PERSON_ID: P_OWNER,
    JARVIS_OWNER_NAME: "Owner",
    LOCAL_LLM_BASE_URL: llmUrl,
    LOCAL_LLM_MODEL: "ev2m-local-model",
    JARVIS_API_PORT: port,
    JARVIS_WORKER_REGISTRY: "on",
    JARVIS_EV_OUTCOME_LEDGER: "on",
    ...(extended !== undefined ? { JARVIS_EV_SLO_EXTENDED: extended } : {})
  };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-ev2m-")), stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let own = "";
  const onData = (buf: Buffer): void => {
    own += buf.toString();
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

/** Rader i hver kilde, relativt til nå. */
async function seedSources(): Promise<void> {
  const now = Date.now();
  const ago = (ms: number): string => new Date(now - ms).toISOString();
  const client = await admin.connect();
  try {
    await client.query("SET session_replication_role = 'replica'");
    for (let i = 0; i < 12; i++) await insertCost(client, { tenant: T_MAIN, at: ago((i + 1) * HOUR), purpose: "EXTRACT", success: i < 9 });
    for (let i = 0; i < 6; i++) await insertTool(client, { tenant: T_MAIN, tool_id: "github", status: i < 3 ? "succeeded" : "failed", at: ago(2 * DAY + i * HOUR), key: `m-${i}` });
    const current = Math.floor(now / BUCKET) * BUCKET;
    for (const role of ["api", "worker"]) await insertBeatBucket(client, T_MAIN, role, current - 2 * DAY);
    for (let i = 1; i <= 288; i++) {
      await insertBeatBucket(client, T_MAIN, "api", current - i * BUCKET);
      if (i > 40) await insertBeatBucket(client, T_MAIN, "worker", current - i * BUCKET);
    }
    await insertMemory(client, { id: "m-empty", tenant: T_MAIN, content: "" });
    await insertSync(client, { tenant: T_MAIN, instance: "m-stale", watermark: ago(500 * HOUR), full: ago(500 * HOUR) });
    const scores = (v: number, n: number): number[] => Array.from({ length: n }, () => v);
    await insertEvalRun(client, { n: 101, tenant: T_MAIN, suite: "chat-basics", finished: ago(15 * DAY), scores: scores(0.9, 25) });
    await insertEvalRun(client, { n: 102, tenant: T_MAIN, suite: "chat-basics", finished: ago(2 * DAY), scores: scores(0.6, 12) });
    for (const [prefix, count, age, cost] of [["base", 12, 20 * DAY, 1000], ["recent", 6, 2 * DAY, 3000]] as const) {
      for (let i = 0; i < count; i++) {
        const task_id = `m-${prefix}-${i}`;
        await seedOutcomeObservation(client, { tenant: T_MAIN, space: "business", task_id, recorded_at: ago(age + i * HOUR) });
        await insertCost(client, { tenant: T_MAIN, at: ago(40 * DAY), purpose: "PLAN", task_id, amount_ore: cost });
      }
    }
  } finally {
    await client.query("SET session_replication_role = 'origin'");
    client.release();
  }
}

beforeAll(async () => {
  llm = createHttpServer((_req, res) => {
    modelCalls += 1;
    res.writeHead(500).end();
  });
  await new Promise<void>((done) => llm!.listen(0, "127.0.0.1", done));
  llmUrl = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;

  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev2m-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false, initdbFlags: ["--encoding=UTF8", "--locale=C"] }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: DB_NAME, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_MAIN}','Main','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}','Owner') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P_OWNER}','${T_MAIN}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-ev2m-a','${T_MAIN}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: T_MAIN, owner_person_id: P_OWNER, owner_display_name: "Owner" });
  await admin.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
    [owner.device, T_MAIN, owner.person, pemOf(owner.keys.publicKey)]
  );
  await seedSources();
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

const EXTENDED_ONLY = ["Integrasjoner: skrivehandlinger lykkes", "Minne: modellkall til uttrekk lykkes", "Prosesser: hjerteslag", "foreldede integrasjonsdata", "vellykket utfall", "eval:score", "Brukerkorrigeringsrate"];

describe("ekte main.ts og samtalen", () => {
  it("med JARVIS_EV_SLO_EXTENDED=on svarer «tjenestemål» med de nye målene, baselines og tellingene (hjerteslag og utfall kobles av main.ts)", async () => {
    const base = await startApi("on");
    const { reply, routed } = await ask(base, "tjenestemål");
    expect(routed).toBe("fast");
    for (const part of EXTENDED_ONLY) expect(reply, part).toContain(part);
    expect(reply).toMatch(/github: 50 %/);
    expect(reply).toContain("lesekall (klasse A) er ikke målt");
    expect(reply).toMatch(/worker: 8\d[.,]\d %/);
    expect(reply).toContain("korrupte data: 1");
    expect(reply).toContain("foreldede integrasjonsdata: 1");
    expect(reply).toContain("Kostnad per vellykket utfall (business) økte fra 1000 til 3000 øre");
    expect(reply).toContain("score falt fra 90 % til 60 %");
    expect(modelCalls).toBe(0);
  }, 240_000);

  it.each([undefined, "true"])("uten flagget (verdi %s; kun eksakt «on» slår på) svarer den som før", async (value) => {
    const base = await startApi(value);
    const { reply, routed } = await ask(base, "tjenestemål");
    expect(routed).toBe("fast");
    expect(reply).toContain("tjenestemål");
    for (const part of EXTENDED_ONLY) expect(reply, part).not.toContain(part);
    expect(reply).not.toContain("korrupte data: 1");
    expect(modelCalls).toBe(0);
  }, 240_000);
});
