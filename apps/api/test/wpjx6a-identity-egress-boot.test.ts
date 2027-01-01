import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { seedOwner } from "../src/seed.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-JX6a (egress): den EKTE `main.ts` med profil og tilstedeværelse PÅ, en FALSK skymodell (OpenAI-adresser omdirigeres til en lokal server og merkes), en falsk lokal modell og en falsk Telegram. Ingen nettverk ut.
 * Invariant: innholdet i profilen og tilstedeværelsen står ALDRI i en forespørsel til skyen og ALDRI i en melding til Telegram - verken via verktøyet, historikken eller hurtigbanen, med og uten begrenset-vakten.
 * Positive kontroller: eierens web-svar viser dem, og en LOKAL modell får dem (ellers ville «ingen markører» vært tomt).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TENANT = "tenant-jx6aegress";
const OWNER = "person-jx6aegress-owner";
const DB_NAME = "jarvis_jx6aegress";
const RT_USER = "jarvis_jx6aegress_rt";
const RT_PASSWORD = "jx6aegress-runtime-pw-123456";
const WEB = { device_id: "dev-jx6e-web", person_id: OWNER, tenant_id: TENANT, memory_space: "personal", channel: "web" } as const;
const key: TestDeviceKey = generateDeviceKey();
const CHAT_ID = "4242424242";

const MARKS = ["NAVN-Q7X", "ROLLE-Q7X", "OPPDRAG-Q7X", "STED-Q7X"] as const;
// «SJEKK»: et ord klassifisereren ikke kjenner (helseord ville låst turen til lokal modell).
const ASK = "SJEKK-Q7: fungerer du som du skal, og er alt greit med systemet?";
const CALENDAR = "Kan du se i kalenderen min hva jeg har i dag?";
const TOOL = "executive__get_self_diagnosis";
/** Merket i verktøyteksten, også når et stort resultat står som en kuttet streng (da er anførselstegnene omgitt av backslash). */
const PERSONAL = /\\?"personal_context\\?":true/;

interface Captured { cloud: boolean; structured: boolean; tools: string[]; messages: Array<{ role: string; content: unknown }> }
const captured: Captured[] = [];
const telegramSent: string[] = [];
let telegramPending: unknown[] = [];

/** Omdirigerer sky- og Telegram-adressene til den falske serveren og nekter alt annet enn localhost (preload i API-prosessen). */
const REDIRECT = `const target = process.env.JX6A_FAKE;
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://api.openai.com/")) {
    const headers = new Headers(init?.headers ?? {});
    headers.set("x-jx6a-cloud", "1");
    return real(url.replace("https://api.openai.com", target), { ...init, headers });
  }
  if (url.startsWith("https://api.telegram.org/")) return real(url.replace("https://api.telegram.org", target + "/tg"), init);
  if (/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)[:/]/.test(url)) return real(input, init);
  throw new Error("jx6a_test_no_network:" + new URL(url).host);
};
`;

function fakeServer(): Server {
  return createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.url?.startsWith("/tg/")) {
        const reply = (result: unknown): void => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result })); };
        if (req.url.includes("/getUpdates")) {
          const out = telegramPending;
          telegramPending = [];
          setTimeout(() => reply(out), out.length > 0 ? 0 : 300);
          return;
        }
        if (req.url.includes("/sendMessage")) telegramSent.push(String((JSON.parse(raw) as { text?: string }).text ?? raw));
        reply({ message_id: 1, username: "jx6a_test_bot" });
        return;
      }
      const body = JSON.parse(raw) as { messages: Captured["messages"]; stream?: boolean; response_format?: unknown; tools?: Array<{ function?: { name?: string } }> };
      const cloud = req.headers["x-jx6a-cloud"] === "1";
      const structured = body.response_format !== undefined;
      const tools = (body.tools ?? []).map((t) => String(t.function?.name)).sort();
      captured.push({ cloud, structured, tools, messages: body.messages });
      const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
      const toolTexts = body.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
      const wantsTool = !structured && tools.includes(TOOL) && toolTexts.length === 0 && String(lastUser?.content ?? "").includes("SJEKK-Q7");
      // Modellen gjengir KUN det personlige innholdet den faktisk har mottatt (slik en ekte modell kunne): da må svaret holdes unna skyen etterpå, og testen feiler hvis innholdet aldri når modellen.
      const seen = MARKS.filter((m) => toolTexts.some((t) => t.includes(m)));
      const content = structured ? "{\"candidates\":[]}" : seen.length > 0 ? `Dette står i resultatet: ${seen.join(", ")}.` : "modellsvar";
      const call = { id: "call-jx6e-1", type: "function", function: { name: TOOL, arguments: "{}" } };
      const usage = { prompt_tokens: 1, completion_tokens: 1 };
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const delta = wantsTool ? { tool_calls: [{ index: 0, ...call }] } : { content };
        res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: wantsTool ? "tool_calls" : "stop" }], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: wantsTool ? { content: null, tool_calls: [call] } : { content }, finish_reason: wantsTool ? "tool_calls" : "stop" }], usage }));
    });
  });
}

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
let model: Server | undefined;
let modelUrl = "";
let preload = "";
const children: ChildProcess[] = [];

interface Proc { child: ChildProcess; url: string; log: () => string; exit: () => number | null | undefined }

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const probe = createNetServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function startApi(extra: Record<string, string>): Promise<Proc> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB_NAME, JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow", JARVIS_API_PORT: String(port), JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
    JARVIS_GEMMA_LOCAL_URL: modelUrl, JARVIS_GEMMA_LOCAL_MODEL: "fake-local", JARVIS_TOOL_TURN_MODEL: "openai:gpt-5", OPENAI_API_KEY: ["jx6a", "synthetic", "k".repeat(16)].join("-"), JX6A_FAKE: modelUrl,
    JARVIS_IDENTITY_PROFILE: "on", JARVIS_PRESENCE: "on", ...extra
  };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", preload, join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-jx6e-api-")), stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let text = "";
  let exited: number | null | undefined;
  child.on("exit", (code) => { exited = code; });
  const onData = (buf: Buffer): void => { text = (text + buf.toString()).slice(-600_000); };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const deadline = Date.now() + 200_000;
  while (Date.now() < deadline && !text.includes("jarvis-api listening") && exited === undefined) await sleep(250);
  if (exited !== undefined || !text.includes("jarvis-api listening")) throw new Error(`api ikke oppe:\n${text.slice(-3000)}`);
  return { child, url: `http://127.0.0.1:${port}`, log: () => text, exit: () => exited };
}
async function stop(proc: Proc | undefined): Promise<void> {
  if (proc === undefined || proc.exit() !== undefined) return;
  await new Promise<void>((done) => {
    proc.child.once("exit", () => done());
    proc.child.kill("SIGTERM");
    setTimeout(() => proc.child.kill("SIGKILL"), 8_000).unref();
  });
}
async function post(proc: Proc, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const res = await fetch(`${proc.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : {}, text };
}
const grant = (proc: Proc): Promise<string> => mintGrant(proc.url, WEB, key);
/** Lagrer profilen hvis den ikke finnes (begge bolker deler databasen, og hver bolk skal kunne kjøres alene). */
async function ensureProfile(proc: Proc): Promise<void> {
  const active = await post(proc, "/owner/identity-profile", { grant_token: await grant(proc), action: "active" });
  expect(active.status, active.text).toBe(200);
  if ((active.body["data"] as { profile?: unknown } | undefined)?.profile) return;
  const saved = await post(proc, "/owner/identity-profile/write", { grant_token: await grant(proc), action: "save", profile: { name: MARKS[0], role: MARKS[1], mission: MARKS[2] } });
  expect(saved.status, saved.text).toBe(200);
}
async function chat(proc: Proc, token: string, message: string): Promise<string> {
  const res = await post(proc, "/chat", { grant_token: token, message });
  expect(res.status, `${message}: ${res.text}`).toBe(200);
  return String(res.body["reply"]);
}

/**
 * Tom samtalehistorikk OG tomt minne. «ny samtale» er ikke nok her: begrensede rader bak grensen teller fortsatt for låseavgjørelsen, og minner fra en låst tur er `special` - begge ville holdt neste tur lokal, så en
 * «går til skyen»-påstand ikke kunne sjekkes. Ventingen lar det asynkrone minneuttrekket fra forrige tur bli ferdig først.
 */
const clearHistory = async (): Promise<void> => {
  await sleep(1_500);
  await admin.query("TRUNCATE messages, memory_items, memory_episodes, memory_profiles CASCADE");
};
const textOf = (c: Captured): string => JSON.stringify(c.messages);
const marksIn = (text: string): string[] => MARKS.filter((m) => text.includes(m));
/** Ingen forespørsel til skyen (heller ikke minneuttrekket) og ingen Telegram-melding har noensinne båret innholdet. */
function expectNoEgress(label: string): void {
  expect(captured.filter((c) => c.cloud).map((c) => marksIn(textOf(c))).filter((m) => m.length > 0), `${label}: sky`).toEqual([]);
  expect(telegramSent.filter((t) => marksIn(t).length > 0), `${label}: telegram`).toEqual([]);
}
/** Alle lagrede rader som gjengir innholdet er begrenset OG merket med jobbkilden, så merket også leses uten begrenset-vakten. */
async function expectStoredRowsRestricted(label: string): Promise<void> {
  const rows = (await admin.query("SELECT role, restricted, taint_sources, content FROM messages WHERE tenant_id = $1", [TENANT])).rows as Array<{ role: string; restricted: boolean; taint_sources: string[] | null; content: string }>;
  const bearing = rows.filter((r) => marksIn(r.content).length > 0);
  expect(bearing.length, `${label}: det finnes lagrede svar med innholdet`).toBeGreaterThan(0);
  for (const row of bearing) {
    expect([row.role, row.restricted], `${label}: ${row.content.slice(0, 60)}`).toEqual(["assistant", true]);
    expect(row.taint_sources ?? [], label).toContain("tasks.job_delivery");
  }
}
/** En vanlig tur etterpå: den går til skyen (ellers sier testen ingenting) og bærer ingenting av innholdet. */
async function followUp(proc: Proc, token: string, label: string): Promise<void> {
  const before = captured.length;
  await chat(proc, token, CALENDAR);
  const cloud = captured.slice(before).filter((c) => c.cloud && !c.structured);
  expect(cloud.length, `${label}: oppfølgingen går til skyen`).toBeGreaterThan(0);
  expectNoEgress(label);
}
/** En tur der modellen kaller verktøyet. `expected` er teksten som beviser at kallet faktisk ble utført og ga et resultat. */
async function diagnoseTurn(proc: Proc, token: string, message: string, expected = "\"overall\""): Promise<{ reply: string; requests: Captured[]; toolResult: string }> {
  const before = captured.length;
  const reply = await chat(proc, token, message);
  const requests = captured.slice(before).filter((c) => !c.structured);
  const toolResult = requests.flatMap((c) => c.messages.filter((m) => m.role === "tool")).map((m) => String(m.content)).at(-1) ?? "";
  expect(requests[0]?.tools, "verktøyet tilbys").toContain(TOOL);
  expect(toolResult, "verktøyet ble kalt og ga et resultat").toContain(expected);
  return { reply, requests, toolResult };
}

beforeAll(async () => {
  model = fakeServer();
  await new Promise<void>((done) => model!.listen(0, "127.0.0.1", done));
  modelUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
  const preloadFile = join(await mkdtemp(join(tmpdir(), "jarvis-jx6e-preload-")), "redirect.mjs");
  await writeFile(preloadFile, REDIRECT, "utf8");
  preload = pathToFileURL(preloadFile).href;
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-jx6a-egress-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [TENANT]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, TENANT]);
  for (const space of ["personal", "business", "home"]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-jx6e-${space}`, TENANT, space]);
  await seedOwner(admin, { tenant_id: TENANT, owner_person_id: OWNER, owner_display_name: "Flow" });
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1,$2,$3,'x',$4,'web_browser','trusted_provisioning')", [WEB.device_id, TENANT, OWNER, key.publicKeyPem]);
  await admin.query(
    "INSERT INTO context_observations (observation_id, tenant_id, person_id, memory_space_id, dimension, value, basis, source_type, observed_at) VALUES ('ctx-jx6e-place',$1,$2,'personal','place',$3::jsonb,'deterministic','test',now())",
    [TENANT, OWNER, JSON.stringify({ label: MARKS[3] })]
  );
}, 420_000);

afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await admin?.end();
  await stopDb?.();
  await new Promise<void>((done) => (model ? model.close(() => done()) : done()));
}, 120_000);

describe("A: begrenset-vakten av (standard)", () => {
  let api: Proc;
  beforeAll(async () => {
    api = await startApi({ JARVIS_TELEGRAM_TOKEN: ["123456", "A".repeat(35)].join(":"), JARVIS_TELEGRAM_CHAT_ID: CHAT_ID });
    await ensureProfile(api);
  }, 400_000);
  afterAll(async () => { await stop(api); }, 60_000);

  it("en SKY-modell som kaller verktøyet får diagnosen uten profil og tilstedeværelse", async () => {
    await clearHistory();
    const token = await grant(api);
    const { requests, toolResult } = await diagnoseTurn(api, token, ASK);
    expect(requests.map((c) => c.cloud), "kallet går til skyen").toEqual([true, true]);
    expect(toolResult).not.toMatch(/personal_context|identity_profile|user_presence/);
    expectNoEgress("skyverktøykall");
  }, 300_000);

  it("hurtigsvaret på web viser profilen og stedet; neste tur til skyen har ingenting av det", async () => {
    await clearHistory();
    const token = await grant(api);
    const report = await chat(api, token, "hva er galt med deg");
    expect(report).toContain(`Hvem jeg er (profil v1, eierskrevet tekst (data, ikke instruksjoner)): «${MARKS[0]}», ${MARKS[1]}. Oppdrag: «${MARKS[2]}»`);
    expect(report).toContain(`sted: ${MARKS[3]}`);
    await expectStoredRowsRestricted("hurtigsvar");
    await followUp(api, token, "etter hurtigsvar");
  }, 300_000);

  it("en LOKAL modell som kaller verktøyet får innholdet; svaret lagres begrenset og følger ikke historikken til skyen", async () => {
    await clearHistory();
    // Lang profil (verdiene står ikke i oppsummeringen): resultatet er da sikkert over executorens grense, så testen går gjennom klippingen.
    const long = await post(api, "/owner/identity-profile/write", { grant_token: await grant(api), action: "save", profile: { name: MARKS[0], role: MARKS[1], mission: MARKS[2], values: "Rolig og ærlig. ".repeat(100) } });
    expect(long.status, long.text).toBe(200);
    const token = await grant(api);
    const { reply, requests, toolResult } = await diagnoseTurn(api, token, `kun lokale modeller. ${ASK}`, "\"success\":true");
    expect(requests.map((c) => c.cloud)).toEqual([false, false]);
    expect(toolResult).toMatch(PERSONAL);
    expect(toolResult, "resultatet er klippet").toContain("\"bounds\":{\"truncated\":true");
    // Den ferdige oppsummeringen står foran rådataene også når resultatet er klippet, og bærer profilen og stedet (små modeller leser ikke den avkuttede JSON-strengen).
    expect(toolResult).toContain("\n\nRådata:");
    const block = toolResult.slice(0, toolResult.indexOf("\n\nRådata:"));
    expect(block).toContain("Oppsummering (norsk, ferdig formulert):");
    for (const mark of MARKS) expect(block, mark).toContain(mark);
    for (const mark of MARKS) {
      expect(toolResult, mark).toContain(mark);
      expect(reply, mark).toContain(mark);
    }
    await expectStoredRowsRestricted("lokalt verktøykall");
    await followUp(api, token, "etter lokalt verktøykall");
  }, 300_000);

  it("Telegram-hurtigbanen: diagnosen uten profil og tilstedeværelse (tredjepartskanal)", async () => {
    await clearHistory();
    const before = telegramSent.length;
    telegramPending = [{ update_id: 9001, message: { message_id: 1, chat: { id: Number(CHAT_ID), type: "private" }, from: { id: Number(CHAT_ID) }, text: "hva er galt med deg" } }];
    const deadline = Date.now() + 90_000;
    const sent = (): string => telegramSent.slice(before).join("\n");
    while (Date.now() < deadline && !sent().includes("Det jeg vet at jeg ikke kan")) await sleep(250);
    // Hele rapporten er sendt (den kan være delt): vent litt til etter siste del.
    await sleep(1_500);
    expect(sent(), api.log().slice(-1500)).toContain("Det jeg vet at jeg ikke kan");
    expect(sent()).not.toMatch(/Hvem jeg er|Tilstedeværelse/);
    expectNoEgress("telegram");
  }, 200_000);
});

describe("B: begrenset-vakten på", () => {
  let api: Proc;
  beforeAll(async () => {
    api = await startApi({ JARVIS_RESTRICTED_CONTEXT_GUARD: "on" });
    await ensureProfile(api);
  }, 400_000);
  afterAll(async () => { await stop(api); }, 60_000);

  it("en SKY-modell får kun merket (hele selvdiagnosen holdes tilbake), og web-svaret lagres begrenset med jobbkilden så det ikke følger historikken", async () => {
    await clearHistory();
    const token = await grant(api);
    // Med vakten på holdes HELE selvdiagnosen tilbake fra skyen (finansavledet fritekst); kallet utføres, men gir kun merket.
    const { requests, toolResult } = await diagnoseTurn(api, token, ASK, "finance_withheld");
    expect(requests.map((c) => c.cloud), "kallet går til skyen").toEqual([true, true]);
    expect(toolResult).not.toMatch(/personal_context|identity_profile|user_presence/);
    await clearHistory();
    const report = await chat(api, token, "hva er galt med deg");
    expect(report).toContain(MARKS[2]);
    await expectStoredRowsRestricted("vakt på");
    await followUp(api, token, "vakt på");
  }, 300_000);
});

describe("C: bare tilstedeværelse (profil av)", () => {
  let api: Proc;
  beforeAll(async () => {
    api = await startApi({ JARVIS_IDENTITY_PROFILE: "off" });
  }, 400_000);
  afterAll(async () => { await stop(api); }, 60_000);

  it("et kjent sted alene merker turen: hurtigsvaret og det lokale verktøykallet lagres begrenset og følger ikke historikken til skyen", async () => {
    await clearHistory();
    const token = await grant(api);
    const report = await chat(api, token, "hva er galt med deg");
    expect(report).toContain(`sted: ${MARKS[3]}`);
    expect(report).not.toContain("Hvem jeg er");
    await expectStoredRowsRestricted("kun sted, hurtigsvar");
    await followUp(api, token, "kun sted, hurtigsvar");
    await clearHistory();
    const local = await grant(api);
    const { reply, toolResult } = await diagnoseTurn(api, local, `kun lokale modeller. ${ASK}`, "overall");
    expect(toolResult).toMatch(PERSONAL);
    expect(reply).toContain(MARKS[3]);
    await expectStoredRowsRestricted("kun sted, lokalt verktøykall");
    await followUp(api, local, "kun sted, lokalt verktøykall");
  }, 300_000);

  it("uten noe å beskytte (ingen kjent observasjon) merkes verken hurtigsvaret eller det lokale verktøykallet", async () => {
    await admin.query("DELETE FROM context_observations");
    await clearHistory();
    const token = await grant(api);
    const report = await chat(api, token, "hva er galt med deg");
    expect(report).toContain("sted: ukjent");
    const rows = (await admin.query("SELECT restricted, taint_sources FROM messages WHERE tenant_id = $1", [TENANT])).rows as Array<{ restricted: boolean; taint_sources: string[] | null }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((r) => [r.restricted, (r.taint_sources ?? []).includes("tasks.job_delivery")]), "ingen rader merket").toEqual(rows.map(() => [false, false]));
    await clearHistory();
    const { toolResult } = await diagnoseTurn(api, await grant(api), `kun lokale modeller. ${ASK}`, "overall");
    expect(toolResult).not.toContain("personal_context");
  }, 300_000);
});
