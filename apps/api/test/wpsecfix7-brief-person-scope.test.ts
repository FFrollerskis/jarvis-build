import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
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
 * Daglig brief gjennom den EKTE `main.ts`: hver person ser bare sine EGNE jobber (RLS skiller tenanter, ikke personer),
 * og linjen om Claude-kreditten er eierens.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_briefscope_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-briefscope";
const P_OWNER = "person-briefscope-owner";
const P_MEMBER = "person-briefscope-member";
const OWNER_GOAL = `eiermal-${randomBytes(4).toString("hex")}`;
const MEMBER_GOAL = `medlemsmal-${randomBytes(4).toString("hex")}`;

let stopPg: (() => Promise<void>) | undefined;
let child: ChildProcess | undefined;
let admin: pg.Pool;
let baseUrl = "";
let logText = "";

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const newKeys = (): KeyPair => generateKeyPairSync("ed25519");
const pemOf = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();

async function freePort(): Promise<string> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const chosen = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(String(chosen)));
    });
  });
}

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const owner = { person: P_OWNER, device: "dev-briefscope-owner", keys: newKeys(), token: "" };
const member = { person: P_MEMBER, device: "dev-briefscope-member", keys: newKeys(), token: "" };

async function authorizeWeb(p: typeof owner): Promise<void> {
  const issued = await post("/devices/challenge", { device_id: p.device, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(p.keys.privateKey, { purpose: "session", challenge });
  const r = await post("/session/authorize", { channel: "web", person_id: p.person, tenant_id: TENANT, device_id: p.device, memory_space: "personal", device_proof: { challenge, signature } });
  p.token = (r.body["grant"] as { grant_token: string }).grant_token;
}

/** Oppretter jobben via den ekte ruten (worker eier køen som standard, så API-et kjører den ikke) og setter den så som feilet med en privat feiltekst. */
async function failedJob(p: typeof owner, goal: string, errorText: string): Promise<string> {
  const taskId = `task-briefscope-${randomBytes(4).toString("hex")}`;
  const submit = await post("/tasks/submit", {
    grant_token: p.token,
    contract: {
      task_id: taskId, owner_person_id: p.person, tenant_id: TENANT, goal, acceptance_criteria: ["ok"],
      input: { data: { prompt: "hei" }, trust_level: "internal", provenance: "test" }, allowed_tools: [], allowed_memory_spaces: ["personal"],
      allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 100, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 2
    }
  });
  expect(submit.status, JSON.stringify(submit.body)).toBe(200);
  const updated = await admin.query("UPDATE tasks SET status = 'failed', last_error = $2, finished_at = now() WHERE task_id = $1", [taskId, errorText]);
  expect(updated.rowCount).toBe(1);
  return taskId;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-briefscope-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  const pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();

  const db = "jarvis_briefscope";
  await leased.postgres.createDatabase(db);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: db, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Main','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}','Owner'), ('${P_MEMBER}','Member') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P_OWNER}','${TENANT}','owner'), ('${P_MEMBER}','${TENANT}','member') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-briefscope','${TENANT}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: TENANT, owner_person_id: P_OWNER, owner_display_name: "Owner" });
  for (const p of [owner, member]) {
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
      [p.device, TENANT, p.person, pemOf(p.keys.publicKey)]
    );
  }
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(pgPort),
    JARVIS_DB_NAME: db,
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT,
    JARVIS_OWNER_PERSON_ID: P_OWNER,
    JARVIS_OWNER_NAME: "Owner",
    JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
    JARVIS_CLAUDE_BUDGET_USD: "100",
    JARVIS_API_PORT: port
  };
  child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-briefscope-")), stdio: ["ignore", "pipe", "pipe"] });
  const onData = (buf: Buffer): void => {
    logText += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const started = Date.now();
  while (!logText.includes("jarvis-api listening") && child.exitCode === null && Date.now() - started < 200_000) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!logText.includes("jarvis-api listening")) throw new Error(`api startet ikke:\n${logText.slice(-2500)}`);
  baseUrl = `http://127.0.0.1:${port}`;
  await authorizeWeb(owner);
  await authorizeWeb(member);
}, 420_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((done) => {
      child!.once("exit", () => done());
      child!.kill("SIGTERM");
      setTimeout(() => child!.kill("SIGKILL"), 5_000).unref();
    });
  }
  await admin?.end();
  await stopPg?.();
}, 120_000);

describe("daglig brief gjennom den ekte main.ts", () => {
  it("medlemmet ser egne jobber og aldri eierens mål, id eller feiltekst; eieren ser egne og kreditt-linjen; ingen ser hverandres", async () => {
    const ownerTask = await failedJob(owner, OWNER_GOAL, `eierfeil-${OWNER_GOAL}`);
    const memberTask = await failedJob(member, MEMBER_GOAL, `medlemsfeil-${MEMBER_GOAL}`);

    const asMember = await post("/brief", { grant_token: member.token });
    expect(asMember.status, JSON.stringify(asMember.body)).toBe(200);
    const memberJson = JSON.stringify(asMember.body);
    expect(memberJson).toContain(MEMBER_GOAL);
    expect(memberJson).not.toContain(OWNER_GOAL);
    expect(memberJson).not.toContain(ownerTask);
    expect(memberJson).not.toContain("claude-budget");

    const asOwner = await post("/brief", { grant_token: owner.token });
    expect(asOwner.status, JSON.stringify(asOwner.body)).toBe(200);
    const ownerJson = JSON.stringify(asOwner.body);
    expect(ownerJson).toContain(OWNER_GOAL);
    expect(ownerJson).not.toContain(MEMBER_GOAL);
    expect(ownerJson).not.toContain(memberTask);
    expect(ownerJson).toContain("claude-budget");
  }, 180_000);
});
