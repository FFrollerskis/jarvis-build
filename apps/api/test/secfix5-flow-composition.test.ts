import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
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
 * WP-SECFIX5 FLYTTEST (BUILDER_COMMON §7): den EKTE sammensetningen. `main.ts` startes som egen prosess (samme `node --experimental-transform-types`-kommando som i docker-compose) mot ekte Postgres med en NOSUPERUSER-runtimerolle.
 * Kun de EKSTERNE grensene er utenfor (ingen modell, ingen leverandørnøkler, ingen enhet): alt annet er ekte - grant (enhetsutfordring + signatur), samtalemotoren, MessageStore under RLS, leveringssveipet (`chat-jobs.ts`, 15 s-tikket),
 * jobbtjenesten og revisjon. Uten modell kan ingen LLM-uttrekk eller modellsvar observeres her (PARTIAL, se runbooken): flyttesten bruker derfor veiene som ikke trenger en modell, og de er nok til å vise at kontrollene ER koblet i `main.ts`.
 *
 * Flytene (data er syntetiske):
 *  F1  P1 + P9: to ferdige delegerte jobber ligger klare, eierens og en annen persons (den siste med eierens sesjon i proveniensen: verste tilfelle). Det EKTE sveipet leverer KUN eierens, som en assistentmelding MERKET
 *      (`tainted`, kilde `tasks.job_delivery`); den andre personens jobb beholder `delivered_at = NULL` og havner aldri i samtalen.
 *  F2  P10: en melding på talekanalen får `spoken = true` på raden (utledet fra den autentiserte kanalen, ikke fra forespørselen), og svaret lagres merket `input:voice`; samme tekst på nettkanalen gir `spoken = false`.
 *  F3  P1 (hurtigbanen): `jobbstatus <id>` for en ferdig jobb gjengir resultatet; svaret lagres MERKET med `tasks.get_task_status` (uten modell).
 *  F4  kontroll og grensen for P2: en ren økt (en annen person) lagrer det samme umerket; og hurtigbanen (aldri en modell, aldri historikken) lagrer et deterministisk svar umerket også i eierens økt med merkede rader. Taint-fastholdelsen
 *      for MODELLTURER (historikken sendes til en modell) kan ikke observeres uten en modell her og er bevist med den ekte motoren i `secfix5-provenance-flow.test.ts` (PARTIAL for hele main-sammensetningen).
 *  F5  P10: en TALT bakgrunnsbestilling gir en lokal jobb (aldri sky-flagget) med kort merknad; samme skrevne bestilling får sky-flagget (kontroll).
 *  F6  P9 + P1 (hurtigbanen): en annen persons jobb er «ikke funnet» for `jobbstatus <id>`, og svaret på `status` lagres merket med selvdiagnosen.
 * `Testet hermetisk` er ikke `VERIFIED i drift`: ekte modell, enhet og NAS-kjøring gjenstår (se runbooken).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TENANT = "tenant-sfx5-flow";
const OWNER = "person-sfx5-owner";
const OTHER = "person-sfx5-other";
const SECOND = "person-sfx5-second";
const DB_NAME = "jarvis_sfx5flow";
const RT_USER = "jarvis_sfx5_rt";
const RT_PASSWORD = "sfx5-runtime-pw-123456";
const WEB = { device_id: "dev-sfx5-web", person_id: OWNER, tenant_id: TENANT, memory_space: "home" } as const;
const CLEAN = { device_id: "dev-sfx5-second", person_id: SECOND, tenant_id: TENANT, memory_space: "home" } as const;
type Subject = typeof WEB | typeof CLEAN;
const keys: Record<string, TestDeviceKey> = { [WEB.device_id]: generateDeviceKey(), [CLEAN.device_id]: generateDeviceKey() };

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
let proc: Proc | undefined;
let sessionId = "";
let cleanSessionId = "";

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
  const probe = createServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});

async function startApi(): Promise<Proc> {
  const apiPort = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-sfx5-api-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB_NAME,
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow", JARVIS_API_PORT: String(apiPort)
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
async function until<T>(what: string, probe: () => Promise<T | undefined | false>, timeoutMs = 60_000, everyMs = 1_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
    } catch (err) { last = err; }
    await sleep(everyMs);
  }
  throw new Error(`timeout: ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}

const grants = new Map<string, string>();
async function chat(message: string, channel: "web" | "voice", who: Subject = WEB): Promise<{ status: number; body: Record<string, unknown> }> {
  const cacheKey = `${who.device_id}|${channel}`;
  let token = grants.get(cacheKey);
  if (token === undefined) {
    token = await mintGrant((proc as Proc).url, { ...who, channel }, keys[who.device_id] as TestDeviceKey);
    grants.set(cacheKey, token);
  }
  const res = await fetch(`${(proc as Proc).url}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, message }) });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { body = { __raw: text }; }
  return { status: res.status, body };
}

async function activeSessionOf(person: string): Promise<string> {
  const row = (await admin.query("SELECT session_id FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active'", [TENANT, person])).rows[0] as { session_id?: string } | undefined;
  if (typeof row?.session_id !== "string") throw new Error(`ingen aktiv sesjon for ${person}`);
  return row.session_id;
}

interface MessageRow { role: string; content: string; tainted: boolean; taint_sources: string[]; spoken: boolean }
const rowsOf = async (role: string, session: string = sessionId): Promise<MessageRow[]> =>
  (await admin.query("SELECT role, content, tainted, taint_sources, spoken FROM messages WHERE session_id = $1 AND role = $2 ORDER BY created_at, message_id", [session, role])).rows as MessageRow[];

const finishedJob = (taskId: string, owner: string, goal: string, resultText: string): Promise<unknown> => admin.query(
  `INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, contract, status, result, finished_at)
   VALUES ($1, $2, $3, $4, $5::jsonb, 'completed', $6::jsonb, now())`,
  [taskId, TENANT, owner, goal, JSON.stringify({
    task_id: taskId, owner_person_id: owner, tenant_id: TENANT, goal, acceptance_criteria: ["svar"],
    input: { data: { prompt: "gjør noe", delegated_from_chat: true }, trust_level: "internal", provenance: `chat:${sessionId}` },
    allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive",
    model_budget_ore: 300, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 6
  }), JSON.stringify({ text: resultText })]
);

const OWN_TASK = "task-sfx5-own-0001";
const OTHER_TASK = "task-sfx5-other-0001";
const OWN_RESULT = "EIERS-RESULTAT-OK";
const OTHER_RESULT = "ANNENS-RESULTAT-LEKKET";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sfx5-flow-"));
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
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1), ($2, $2), ($3, $3)", [OWNER, OTHER, SECOND]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, TENANT]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2), ($3, $2)", [OTHER, TENANT, SECOND]);
  for (const space of ["personal", "business", "home"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-sfx5-${space}`, TENANT, space]);
  }
  for (const d of [WEB, CLEAN]) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [d.device_id, TENANT, d.person_id, keys[d.device_id]?.publicKeyPem]);
  }
  proc = await startApi();
  // Den første autentiseringen lager eierens aktive sesjon (én sesjon pr person, delt på tvers av kanaler).
  await mintGrant(proc.url, { ...WEB, channel: "web" }, keys[WEB.device_id] as TestDeviceKey).then((token) => grants.set("web", token));
  sessionId = await activeSessionOf(OWNER);
  await mintGrant(proc.url, { ...CLEAN, channel: "web" }, keys[CLEAN.device_id] as TestDeviceKey).then((token) => grants.set(`${CLEAN.device_id}|web`, token));
  cleanSessionId = await activeSessionOf(SECOND);
  expect(cleanSessionId).not.toBe(sessionId);
  await finishedJob(OWN_TASK, OWNER, "Eierens jobb", OWN_RESULT);
  await finishedJob(OTHER_TASK, OTHER, "Annens jobb", OTHER_RESULT);
}, 420_000);

afterAll(async () => {
  await proc?.stop();
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("F1 (P1 + P9): det EKTE leveringssveipet i main.ts", () => {
  it("leverer KUN eierens ferdige jobb, som en MERKET assistentmelding; en annen persons jobb (med eierens sesjon i proveniensen) leveres aldri", async () => {
    const delivered = await until("sveipets levering (15 s-tikk)", async () => {
      const rows = (await rowsOf("assistant")).filter((r) => r.content.includes(OWN_RESULT));
      return rows.length > 0 ? rows : undefined;
    }, 90_000, 1_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ tainted: true, taint_sources: ["tasks.job_delivery"], spoken: false });
    const all = await rowsOf("assistant");
    expect(all.some((r) => r.content.includes(OTHER_RESULT)), "den andre personens resultat står aldri i eierens samtale").toBe(false);
    const own = (await admin.query("SELECT delivered_at FROM tasks WHERE task_id = $1", [OWN_TASK])).rows[0];
    const other = (await admin.query("SELECT delivered_at, status FROM tasks WHERE task_id = $1", [OTHER_TASK])).rows[0];
    expect(own.delivered_at, "eierens jobb er kvittert levert").not.toBeNull();
    expect(other.delivered_at, "den andre personens jobb er IKKE tatt (ingen annen leveringssti finnes ennå: DEFERRED)").toBeNull();
    expect(proc?.log).not.toContain("chat_job_sweep_error");
  }, 120_000);
});

describe("F2 (P10): talt tur får `spoken` på raden, utledet fra den autentiserte kanalen", () => {
  it("talekanalen gir spoken = true og svaret lagres merket input:voice; samme tekst på nettkanalen gir spoken = false", async () => {
    const text = "hjelp";
    const userBefore = (await rowsOf("user")).length;
    const assistantBefore = (await rowsOf("assistant")).length;
    const voice = await chat(text, "voice");
    expect(voice.status, JSON.stringify(voice.body)).toBe(200);
    const users = await until("bruker-raden fra talekanalen", async () => {
      const all = await rowsOf("user");
      return all.length > userBefore ? all : undefined;
    }, 60_000, 500);
    expect(users[users.length - 1]).toMatchObject({ content: text, spoken: true, tainted: false, taint_sources: [] });
    const assistants = await until("assistent-raden fra talekanalen", async () => {
      const all = await rowsOf("assistant");
      return all.length > assistantBefore ? all : undefined;
    }, 60_000, 500);
    const spokenReply = assistants[assistants.length - 1] as MessageRow;
    expect(spokenReply).toMatchObject({ spoken: true, tainted: true });
    expect(spokenReply.taint_sources, "talt input er en kilde på raden").toContain("input:voice");

    const web = await chat(text, "web");
    expect(web.status, JSON.stringify(web.body)).toBe(200);
    const usersAfter = await until("bruker-raden fra nettkanalen", async () => {
      const all = await rowsOf("user");
      return all.length > users.length ? all : undefined;
    }, 60_000, 500);
    expect(usersAfter[usersAfter.length - 1]).toMatchObject({ content: text, spoken: false, tainted: false, taint_sources: [] });
  }, 300_000);
});

describe("F3 (P1, hurtigbanen): et gjengitt jobbresultat lagres MERKET", () => {
  it("`jobbstatus <id>` for en ferdig jobb: svaret bærer resultatet og raden er merket med tasks.get_task_status", async () => {
    const before = (await rowsOf("assistant")).length;
    const reply = await chat(`jobbstatus ${OWN_TASK}`, "web");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(JSON.stringify(reply.body)).toContain(OWN_RESULT);
    const rows = await until("assistent-raden for jobbstatus", async () => {
      const all = await rowsOf("assistant");
      return all.length > before ? all : undefined;
    }, 30_000, 500);
    const last = rows[rows.length - 1] as MessageRow;
    expect(last).toMatchObject({ tainted: true, spoken: false });
    expect(last.taint_sources).toContain("tasks.get_task_status");
    expect(last.content).toContain(OWN_RESULT);
  }, 120_000);
});

describe("F4: kontroll (ren økt) og P2 (taint følger samtalen)", () => {
  it("kontroll: i en ren økt (en annen person) lagres hjelp og en status uten jobbresultat UMERKET", async () => {
    for (const text of ["hjelp", "jobbstatus task-finnes-ikke-0000"]) {
      const before = (await rowsOf("assistant", cleanSessionId)).length;
      const reply = await chat(text, "web", CLEAN);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      const rows = await until(`assistent-raden for «${text}»`, async () => {
        const all = await rowsOf("assistant", cleanSessionId);
        return all.length > before ? all : undefined;
      }, 30_000, 500);
      expect(rows[rows.length - 1], text).toMatchObject({ tainted: false, taint_sources: [], spoken: false });
    }
  }, 120_000);

  it("grensen for P2: hurtigbanen sender aldri historikken til en modell, så et deterministisk svar lagres umerket også i en økt med merkede rader (fastholdelsen gjelder modellturer: bevist med den ekte motoren i secfix5-provenance-flow)", async () => {
    expect((await rowsOf("assistant")).some((r) => r.tainted), "forutsetning: eierens økt har merkede rader i historikken").toBe(true);
    const before = (await rowsOf("assistant")).length;
    const reply = await chat("hjelp", "web");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const rows = await until("assistent-raden etter merkede rader", async () => {
      const all = await rowsOf("assistant");
      return all.length > before ? all : undefined;
    }, 30_000, 500);
    expect(rows[rows.length - 1]).toMatchObject({ tainted: false, taint_sources: [], spoken: false });
  }, 120_000);
});

const jobDataFor = async (prompt: string): Promise<Record<string, unknown>> => until(`jobbraden for «${prompt}»`, async () => {
  const row = (await admin.query("SELECT contract->'input'->'data' AS data FROM tasks WHERE tenant_id = $1 AND contract->'input'->'data'->>'prompt' = $2", [TENANT, prompt])).rows[0] as { data?: Record<string, unknown> } | undefined;
  return row?.data;
}, 60_000, 500);

describe("F5 (P10): talt bakgrunnsbestilling i main.ts får aldri sky-flagget", () => {
  it("talekanalen gir lokal jobb og tale-merknad; samme skrevne bestilling får sky-flagget (kontroll), i en ren økt", async () => {
    const spoken = "undersøk ukeplanen for mandag i bakgrunnen";
    const written = "undersøk ukeplanen for tirsdag i bakgrunnen";
    const voice = await chat(spoken, "voice", CLEAN);
    expect(voice.status, JSON.stringify(voice.body)).toBe(200);
    expect(String(voice.body["reply"])).toContain("Talte bestillinger kjører lokalt");
    const web = await chat(written, "web", CLEAN);
    expect(web.status, JSON.stringify(web.body)).toBe(200);
    expect(String(web.body["reply"])).not.toContain("Talte bestillinger kjører lokalt");
    expect(await jobDataFor(spoken)).not.toHaveProperty("cloud_tool_turns_allowed");
    expect(await jobDataFor(written)).toMatchObject({ cloud_tool_turns_allowed: true });
  }, 300_000);
});

describe("F6 (P9 + P1, hurtigbanen): jobboppslag er personens egne, og selvdiagnosen lagres merket", () => {
  it("`jobbstatus <id>` for en annen persons jobb gir «ikke funnet» uten innhold, begge veier", async () => {
    for (const [who, taskId, hidden] of [[WEB, OTHER_TASK, OTHER_RESULT], [CLEAN, OWN_TASK, OWN_RESULT]] as const) {
      const reply = await chat(`jobbstatus ${taskId}`, "web", who);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      expect(String(reply.body["reply"]), taskId).toContain("Fant ikke jobben");
      expect(JSON.stringify(reply.body)).not.toContain(hidden);
    }
  }, 120_000);

  it("`status` lagres merket med executive.get_self_diagnosis", async () => {
    const reply = await chat("status", "web");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const row = await until("assistent-raden for status", async () => (await rowsOf("assistant")).find((r) => r.content === reply.body["reply"]), 30_000, 500);
    expect(row).toMatchObject({ tainted: true, spoken: false });
    expect(row.taint_sources).toContain("executive.get_self_diagnosis");
  }, 120_000);
});
