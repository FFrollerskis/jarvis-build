import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { POLICY_JOURNAL_FLAG } from "../src/control-center/policy-journal.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-WIRE1a FLYTTEST: journalen når ALDRI en modell. `main.ts` startes mot ekte Postgres med sluk `db`, journalflagget PÅ og begrenset-vakten AV (standard). Kun leverandøren er falsk (Anthropic-stedfortreder bak en
 * `--import`-forhåndslasting). Verktøyresultatet modellen får fra `executive.get_control_center` skal ha INGEN journalseksjon; eierens signerte HTTP-rute skal ha den, og der står avslag fra authority v2 med de grove,
 * klientsikre kodene (samme grense som Policy Gateway), aldri med de interne detaljkodene. Syntetiske data.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TENANT = "tenant-w1a-model";
const OWNER = "person-w1a-mowner";
const RT_USER = "jarvis_w1a_mrt";
const DB = "jarvis_w1a_model";
// Bygges ved kjøring (aldri bokstavelige verdier i kilden): passordet til testrollen og en syntetisk leverandørnøkkel.
const RT_PASSWORD = randomBytes(18).toString("hex");
const MODEL_KEY = ["sk", "ant", "test", "w1a", "model"].join("-");
const SUBJECT = { device_id: "dev-w1a-model", person_id: OWNER, tenant_id: TENANT, memory_space: "personal" } as const;
const key: TestDeviceKey = generateDeviceKey();

/** Detaljkoder slik sluket lagrer dem (`policy_decisions.reason` beholder den fulle interne koden); de skal aldri vises noe sted utenfor databasen. */
const INTERNAL_CODES = ["class_d_v2_approver_membership_expired", "class_d_v2_approver_limit_exceeded", "authority_v2_viewer_auditor_read_only"] as const;
const JOURNAL_MARKS = ["policy_journal", "Policy-journalen", "journal_totals", "journal_group_", "journal_deny_"] as const;
/** Finansdomenet: et finansavslag i journalen og finans-nødbryteren (PÅ). Ingen modellvei skal se noe av det (nødbryterens handlingsnavn i den faste unntakslisten for step-up er ikke tilstand). */
const FINANCE_MARKS = ["finance_spend", "create_payment", "finance_kill_switch_active", "Finans-nødbryter", "finance_kill_switch (tenant-RLS)"] as const;

interface Reply { readonly blocks: Array<Record<string, unknown>>; readonly stop: "end_turn" | "tool_use" }

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
let vendor: Server | undefined;
let url = "";
let log = "";
const children: ChildProcess[] = [];
/** Neste svar fra skymodellen, kun for forespørsler med verktøy. */
let script: Reply[] = [];
const offered: string[][] = [];
const toolResults: string[] = [];
let calls = 0;

const call = (input: Record<string, unknown>): Reply => ({ blocks: [{ type: "tool_use", id: `toolu_${(calls += 1)}`, name: "executive__get_control_center", input }], stop: "tool_use" });
const say = (value: string): Reply => ({ blocks: [{ type: "text", text: value }], stop: "end_turn" });

const readBody = (req: IncomingMessage): Promise<string> => new Promise((done) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
});

/** Anthropic Messages (JSON og SSE): forespørsler med verktøy tar neste steg i manuset, alle andre får en tom kandidatliste. */
function anthropic(raw: string, res: ServerResponse): void {
  const body = JSON.parse(raw) as { tools?: Array<{ name: string }>; messages: Array<{ content: unknown }>; stream?: boolean; model: string };
  for (const m of body.messages) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as Array<{ type: string; content?: unknown }>) if (block.type === "tool_result") toolResults.push(String(block.content));
  }
  let reply = say("[]");
  if ((body.tools ?? []).length > 0) {
    offered.push((body.tools ?? []).map((t) => t.name));
    reply = script.shift() ?? say("uventet modellkall");
  }
  const usage = { input_tokens: 1, output_tokens: 1 };
  if (body.stream !== true) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_test", type: "message", role: "assistant", model: body.model, content: reply.blocks, stop_reason: reply.stop, usage }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (event: Record<string, unknown>): void => void res.write(`event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`);
  send({ type: "message_start", message: { usage } });
  reply.blocks.forEach((block, index) => {
    const isTool = block["type"] === "tool_use";
    send({ type: "content_block_start", index, content_block: isTool ? { type: "tool_use", id: block["id"], name: block["name"] } : { type: "text" } });
    send({ type: "content_block_delta", index, delta: isTool ? { type: "input_json_delta", partial_json: JSON.stringify(block["input"]) } : { type: "text_delta", text: block["text"] } });
    send({ type: "content_block_stop", index });
  });
  send({ type: "message_delta", delta: { stop_reason: reply.stop }, usage: { output_tokens: 1 } });
  send({ type: "message_stop" });
  res.end();
}

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const probe = createNetServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});

/** Testens egen `--import`: leverandørkall går til stedfortrederen, alt annet utgående `fetch` utenfor loopback avvises. */
const preload = (target: string): string => `const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://api.anthropic.com/")) return real(${JSON.stringify(target)} + url.slice("https://api.anthropic.com".length), init);
  if (url.startsWith("http://127.0.0.1:")) return real(input, init);
  throw new Error("blocked_in_test:" + new URL(url).host);
};
`;

async function boot(vendorUrl: string): Promise<string> {
  const port = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-w1a-model-"));
  const preloadFile = join(cwd, "preload.mjs");
  await writeFile(preloadFile, preload(vendorUrl), "utf8");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(), JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB, JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Eier", JARVIS_API_PORT: String(port), ANTHROPIC_API_KEY: MODEL_KEY,
    JARVIS_POLICY_AUDIT_SINK: "db", [POLICY_JOURNAL_FLAG]: "on"
  };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", pathToFileURL(preloadFile).href, join(API_DIR, "src", "main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  return new Promise<string>((ok, fail) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`api: timeout:\n${log.slice(-2500)}`)); }, 150_000);
    let ready = false;
    const onData = (buf: Buffer): void => {
      log = (log + buf.toString()).slice(-200_000);
      if (!ready && log.includes("jarvis-api listening")) { ready = true; clearTimeout(timer); ok(`http://127.0.0.1:${port}`); }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => { if (!ready) { clearTimeout(timer); fail(new Error(`api avsluttet (${code}):\n${log.slice(-2500)}`)); } });
  });
}

const grant = (): Promise<string> => mintGrant(url, { ...SUBJECT, channel: "web" }, key);

/* eslint-disable @typescript-eslint/no-explicit-any */
async function post(path: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: await grant(), ...body }) });
  return { status: res.status, body: (await res.json()) as any };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Én tur gjennom `/chat` der skymodellen kaller kontrollsenter-verktøyet og svarer; returnerer verktøyresultatet modellen fikk. */
async function modelAsksFor(message: string, input: Record<string, unknown>): Promise<string> {
  const from = toolResults.length;
  script = [call(input), say("ferdig")];
  offered.length = 0;
  const res = await post("/chat", { message });
  expect(res.status, `${JSON.stringify(res.body)}\n${log.slice(-2000)}`).toBe(200);
  expect(script, `ubrukte steg\n${log.slice(-2000)}`).toEqual([]);
  expect(offered[0], `verktøyet var ikke tilbudt\n${log.slice(-2000)}`).toContain("executive__get_control_center");
  const results = toolResults.slice(from);
  expect(results.length).toBeGreaterThan(0);
  return results.join("\n");
}

beforeAll(async () => {
  vendor = createHttpServer((req, res) => { void readBody(req).then((raw) => anthropic(raw, res)); });
  await new Promise<void>((done) => vendor!.listen(0, "127.0.0.1", done));
  const vendorUrl = `http://127.0.0.1:${(vendor.address() as { port: number }).port}`;

  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-w1a-model-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [TENANT]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, TENANT]);
  for (const space of ["personal", "business", "project", "home", "guest", "shared", "health"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-w1a-model-${space}`, TENANT, space]);
  }
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [SUBJECT.device_id, TENANT, OWNER, key.publicKeyPem]);
  for (const [i, reason] of INTERNAL_CODES.entries()) {
    await admin.query(
      `INSERT INTO policy_decisions (tenant_id, decision_id, decided_at, decision, reason, person_id, actor_kind, session_id, tool_id, action, capability_class, process)
       VALUES ($1, $2, now() - make_interval(secs => $3), 'DENY', $4, 'person-annen', 'person', 'sess-annen', 'finance', 'create_payment_intent', 'D', 'api')`,
      [TENANT, `decision-w1a-model-${i}`, i + 1, reason]
    );
  }
  await admin.query(
    `INSERT INTO policy_decisions (tenant_id, decision_id, decided_at, decision, reason, person_id, actor_kind, session_id, tool_id, action, capability_class, process)
     VALUES ($1, 'decision-w1a-model-fin', now(), 'DENY', 'finance_kill_switch_active', 'person-annen', 'person', 'sess-annen', 'finance_spend', 'create_payment', 'D', 'api')`,
    [TENANT]
  );
  await admin.query("INSERT INTO finance_kill_switch (tenant_id, enabled, enabled_by_person_id, enabled_at, reason) VALUES ($1, true, $2, now(), 'syntetisk')", [TENANT, OWNER]);
  url = await boot(vendorUrl);
}, 600_000);

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await new Promise<void>((done) => (vendor ? vendor.close(() => done()) : done()));
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("journalen går aldri inn i et modellsvar", () => {
  it("skymodellen (vakten AV) får Autoritet-senteret uten journalseksjon og uten detaljkoder", async () => {
    const result = await modelAsksFor("Vis meg kontrollsentrene, særlig Autoritet-senteret.", { center: "authority" });
    expect(result).toContain("\"found\":true");
    expect(result).toContain("Autoritet");
    for (const mark of [...JOURNAL_MARKS, ...INTERNAL_CODES, ...FINANCE_MARKS]) expect(result, mark).not.toContain(mark);
  }, 120_000);

  it("oversikten over sentrene (vakten AV) har ingen journalseksjon og ingen finanstilstand for skymodellen", async () => {
    const result = await modelAsksFor("Gi meg oversikten over alle kontrollsentrene.", {});
    expect(result).toContain("Autoritet");
    for (const mark of [...JOURNAL_MARKS, ...INTERNAL_CODES, ...FINANCE_MARKS]) expect(result, mark).not.toContain(mark);
  }, 120_000);

  it("eierens signerte HTTP-rute har journalen, med grove koder og aldri de interne detaljkodene", async () => {
    const single = await post("/control/center", { center: "authority" });
    expect(single.status).toBe(200);
    const section = (single.body.data.report.sections as Array<{ id: string; items: Array<{ id: string; facts?: Record<string, unknown> }> }>).find((s) => s.id === "policy_journal");
    expect(section).toBeDefined();
    const reasons = section!.items.filter((i) => i.id.startsWith("journal_deny_")).map((i) => i.facts?.["reason"]);
    expect(reasons).toEqual(expect.arrayContaining(["approval_not_authorized", "action_not_permitted"]));
    for (const code of INTERNAL_CODES) expect(JSON.stringify(single.body), code).not.toContain(code);
    // Eieren ser også finansdelen: avslaget i journalen og nødbryteren.
    expect(JSON.stringify(single.body)).toContain("Avslag: finance_spend.create_payment");
    expect(JSON.stringify(single.body)).toContain("Finans-nødbryter");
    const overview = await post("/control/centers", {});
    expect(overview.status).toBe(200);
    expect(JSON.stringify(overview.body)).toContain("policy_journal");
    for (const code of INTERNAL_CODES) expect(JSON.stringify(overview.body), code).not.toContain(code);
  }, 120_000);
});
