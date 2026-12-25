import { generateKeyPairSync, randomBytes, randomInt, type KeyObject } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-SECFIX15 (1): dagsbriefen gjennom den EKTE `main.ts`. En jobb med begrenset innhold får nøytral tittel og ingen feiltekst i alt som forlater maskinen (Telegram-kommandoen `/brief`, morgenbriefen, tale), mens eierens lokale
 * flate (`POST /brief` med web-grant) viser alt som før. Telegram er byttet ut med en forhåndslastet `fetch`, så ingen ting forlater testen.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_secfix15_brief_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-secfix15-brief";
const OWNER = "person-secfix15-brief";
const DEVICE = "dev-secfix15-brief";
const WATCH = "dev-secfix15-watch";
type Channel = "web" | "voice" | "watch";
const NEUTRAL = "Bakgrunnsjobb (begrenset)";
const HEALTH = "Jeg fikk diagnosen migrene i går.";
const mark = (kind: string): string => `${kind}-${randomBytes(4).toString("hex")}`;

/** Jobbene: fire med begrenset innhold, hver av sin grunn, én raden ikke kan klassifiseres for (holdes tilbake, uten å velte briefen) og én vanlig. `goal`/`error` er unike merker. */
const JOBS = {
  origin: { goal: mark("mala"), error: mark("feila"), prompt: "hei", data: { restricted_origin: true }, result: null as null | Record<string, unknown> },
  contract: { goal: mark("malb"), error: mark("feilb"), prompt: HEALTH, data: {}, result: null },
  lastError: { goal: mark("malc"), error: `${HEALTH} ${mark("feilc")}`, prompt: "hei", data: {}, result: null },
  marked: { goal: mark("mald"), error: mark("feild"), prompt: "hei", data: {}, result: { restricted: true } as Record<string, unknown> },
  unreadable: { goal: mark("malf"), error: mark("feilf"), prompt: "hei", data: {}, result: null },
  ordinary: { goal: mark("male"), error: mark("feile"), prompt: "hei", data: {}, result: null }
};
const RESTRICTED = [JOBS.origin, JOBS.contract, JOBS.lastError, JOBS.marked, JOBS.unreadable];

let stopPg: (() => Promise<void>) | undefined;
let child: ChildProcess | undefined;
let admin: pg.Pool;
let baseUrl = "";
let logText = "";
let outbox = "";
let trigger = "";
const keys: { publicKey: KeyObject; privateKey: KeyObject } = generateKeyPairSync("ed25519");
const grants: Record<string, string> = {};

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

async function authorize(channel: Channel, device = DEVICE): Promise<void> {
  const issued = await post("/devices/challenge", { device_id: device, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(keys.privateKey, { purpose: "session", challenge });
  const r = await post("/session/authorize", { channel, person_id: OWNER, tenant_id: TENANT, device_id: device, memory_space: "personal", device_proof: { challenge, signature } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  grants[channel] = (r.body["grant"] as { grant_token: string }).grant_token;
}

/** Oppretter jobben via den ekte ruten (workeren eier køen, så API-et kjører den ikke) og setter den så som feilet. */
async function failedJob(job: (typeof JOBS)[keyof typeof JOBS]): Promise<void> {
  const taskId = `task-secfix15-${randomBytes(4).toString("hex")}`;
  const submit = await post("/tasks/submit", {
    grant_token: grants["web"],
    contract: {
      task_id: taskId, owner_person_id: OWNER, tenant_id: TENANT, goal: job.goal, acceptance_criteria: ["ok"],
      input: { data: { prompt: job.prompt, ...job.data }, trust_level: "internal", provenance: "test" }, allowed_tools: [], allowed_memory_spaces: ["personal"],
      allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 100, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 2
    }
  });
  expect(submit.status, JSON.stringify(submit.body)).toBe(200);
  const updated = await admin.query("UPDATE tasks SET status = 'failed', last_error = $2, result = $3, finished_at = now() WHERE task_id = $1", [taskId, job.error, job.result === null ? null : JSON.stringify(job.result)]);
  expect(updated.rowCount).toBe(1);
  // Et minnerom som ikke kan leses: klassifiseringen av kontrakten kaster.
  if (job === JOBS.unreadable) await admin.query("UPDATE tasks SET contract = jsonb_set(contract, '{allowed_memory_spaces}', '{}'::jsonb) WHERE task_id = $1", [taskId]);
}

/** Erstatter `fetch` mot Telegram i API-prosessen: ett `/brief` fra eieren når utløserfilen finnes, og alt som sendes skrives til utboksen. */
const FAKE_TELEGRAM = `
import { appendFileSync, existsSync } from "node:fs";
const real = globalThis.fetch;
const chat = Number(process.env.JARVIS_TELEGRAM_CHAT_ID);
let served = false;
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith("https://api.telegram.org/")) return real(input, init);
  if (url.includes("/getUpdates")) {
    if (served || !existsSync(process.env.SECFIX15_TRIGGER)) return json({ ok: true, result: [] });
    served = true;
    return json({ ok: true, result: [{ update_id: 1, message: { message_id: 1, chat: { id: chat, type: "private" }, from: { id: chat }, text: "/brief" } }] });
  }
  if (url.includes("/sendMessage")) appendFileSync(process.env.SECFIX15_OUTBOX, JSON.stringify(JSON.parse(String(init?.body ?? "{}"))) + "\\n");
  return json({ ok: true, result: { message_id: 2 } });
};
`;

const sent = async (): Promise<string[]> => (await readFile(outbox, "utf8").catch(() => "")).split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { text: string }).text);

/** Venter til `count` dagsbriefer med den vanlige jobben er sendt, og gir all sendt tekst. */
async function briefsSent(count: number, timeoutMs: number): Promise<string> {
  const started = Date.now();
  for (;;) {
    const messages = await sent();
    if (messages.filter((text) => text.startsWith("JARVIS DAILY BRIEF") && text.includes(JOBS.ordinary.goal)).length >= count) return messages.join("\n");
    if (Date.now() - started > timeoutMs) throw new Error(`fant ${count} brief(er) ikke; sendt:\n${messages.join("\n---\n").slice(0, 3000)}\nlogg:\n${logText.slice(-2500)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Ingen av merkene fra de begrensede jobbene (tittel eller feil) står i teksten, mens den vanlige jobben vises som før og de begrensede har nøytral tittel. */
function expectNeutral(text: string): void {
  for (const job of RESTRICTED) {
    expect(text).not.toContain(job.goal);
    expect(text).not.toContain(job.error.split(" ").at(-1)!);
  }
  expect(text).not.toContain("migrene");
  expect(text).toContain(JOBS.ordinary.goal);
  expect(text).toContain(`FEILET: ${NEUTRAL}`);
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix15brief-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  const pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();

  const db = "jarvis_secfix15_brief";
  await leased.postgres.createDatabase(db);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: db, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Main','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${OWNER}','${TENANT}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-secfix15','${TENANT}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: TENANT, owner_person_id: OWNER, owner_display_name: "Owner" });
  for (const [device, kind] of [[DEVICE, "web_browser"], [WATCH, "watch"]]) {
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, $5, 'trusted_provisioning')",
      [device, TENANT, OWNER, keys.publicKey.export({ type: "spki", format: "pem" }).toString(), kind]
    );
  }

  const work = await mkdtemp(join(tmpdir(), "jarvis-secfix15brief-"));
  outbox = join(work, "sendt.jsonl");
  trigger = join(work, "utloser");
  const preload = join(work, "fake-telegram.mjs");
  await writeFile(preload, FAKE_TELEGRAM);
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
    JARVIS_OWNER_PERSON_ID: OWNER,
    JARVIS_OWNER_NAME: "Owner",
    JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
    JARVIS_API_PORT: port,
    JARVIS_TELEGRAM_TOKEN: `${randomInt(100_000_000, 999_999_999)}:${randomBytes(24).toString("base64url")}`,
    JARVIS_TELEGRAM_CHAT_ID: String(randomInt(100_000_000, 999_999_999)),
    JARVIS_BRIEF_HOUR: "0",
    SECFIX15_OUTBOX: outbox,
    SECFIX15_TRIGGER: trigger
  };
  child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", pathToFileURL(preload).href, join(API_DIR, "src", "main.ts")], { env, cwd: work, stdio: ["ignore", "pipe", "pipe"] });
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
  await authorize("web");
  await authorize("voice");
  await authorize("watch", WATCH);
  for (const job of Object.values(JOBS)) await failedJob(job);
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

const httpBrief = async (channel: Channel): Promise<{ raw: string; rendered: string }> => {
  const res = await post("/brief", { grant_token: grants[channel] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { raw: JSON.stringify(res.body), rendered: String(res.body["rendered"]) };
};

describe("dagsbriefen og jobber med begrenset innhold (ekte main.ts)", () => {
  it("eierens lokale flate (POST /brief med web-grant): alt vises som før, også feiltekstene", async () => {
    const { raw, rendered } = await httpBrief("web");
    for (const job of Object.values(JOBS)) {
      expect(rendered).toContain(job.goal);
      expect(raw).toContain(job.error.split(" ").at(-1)!);
    }
    expect(raw).not.toContain(NEUTRAL);
  }, 60_000);

  it("POST /brief med tale-grant (kan leses høyt): nøytral tittel og ingen feiltekst for begrensede jobber", async () => {
    const { raw } = await httpBrief("voice");
    expectNeutral(raw);
    expect(raw).toContain(JOBS.ordinary.error);
  }, 60_000);

  it("POST /brief med klokke-grant (ikke en eierkanal): det samme", async () => {
    const { raw } = await httpBrief("watch");
    expectNeutral(raw);
    expect(raw).toContain(JOBS.ordinary.error);
  }, 60_000);

  it("Telegram-kommandoen /brief: nøytral tittel for begrensede jobber", async () => {
    await writeFile(trigger, "1");
    expectNeutral(await briefsSent(1, 45_000));
  }, 60_000);

  it("morgenbriefen over Telegram: det samme", async () => {
    const all = await briefsSent(2, 150_000);
    expectNeutral(all);
  }, 180_000);
});
