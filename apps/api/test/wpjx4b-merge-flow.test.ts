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
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-JX4b FLYTTEST: reversibel sammenslåing i den EKTE sammensetningen. `main.ts` startes som egen prosess (samme kommando som i docker-compose) mot ekte Postgres med en NOSUPERUSER-runtimerolle og
 * `JARVIS_CRM_IMPORT=on`. Kun den ene EKSTERNE grensen er falsk: en lokal, OpenAI-kompatibel modellserver (`JARVIS_GEMMA_LOCAL_URL`) som ber om verktøyene etter faste meldinger. Alt annet er ekte: grant,
 * verktøyutvalg, `MeshToolExecutor`, den bundne eierbekreftelsen, `/confirmations` (step-up), Policy Gateway, `BusinessTransport` og RLS. Syntetiske data.
 *
 * Flyt: kandidater -> «slå sammen» (ingenting skjer før bekreftelse) -> godkjent -> alt flyttet -> «del opp» -> godkjent -> utgangspunktet. Negativt: tale får aldri verktøyene, avvist kort og en ikke-eier
 * endrer ingenting. En egen prosess UTEN flagget tilbyr ingen av verktøyene og kan ikke utføre et oppdiktet kall. `Testet hermetisk` er ikke `VERIFIED i drift`.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TENANT = "tenant-jx4b-flow";
const OWNER = "person-jx4b-owner";
const MEMBER = "person-jx4b-member";
const DB_NAME = "jarvis_jx4bflow";
const RT_USER = "jarvis_jx4b_rt";
const RT_PASSWORD = "jx4b-runtime-pw-123456";
const WEB = { device_id: "dev-jx4b-web", person_id: OWNER, tenant_id: TENANT, memory_space: "business" } as const;
const OTHER = { device_id: "dev-jx4b-member", person_id: MEMBER, tenant_id: TENANT, memory_space: "business" } as const;
type Subject = typeof WEB | typeof OTHER;
const keys: Record<string, TestDeviceKey> = { [WEB.device_id]: generateDeviceKey(), [OTHER.device_id]: generateDeviceKey() };

const TARGET = { id: "biz-co-jx4b-target", name: "Syntetisk Nord AS" } as const;
const SOURCE = { id: "biz-co-jx4b-source", name: "Syntetisk Nord" } as const;
// Et navn med en retningsoverstyring (U+202E, satt sammen ved kjøring): kortet kan ikke vise det trygt, så det lages ikke noe kort.
const HIDDEN = { id: "biz-co-jx4b-hidden", name: `Syntetisk ${String.fromCharCode(0x202e)}mar` } as const;
const CONTACT = "biz-ct-jx4b-1";
const FOLLOWUP = "biz-fu-jx4b-1";
const CONTACT_TARGET = { id: "biz-ct-jx4b-target", name: "Syntetisk Person En" } as const;
const CONTACT_SOURCE = { id: "biz-ct-jx4b-source", name: "Syntetisk Person To" } as const;

const ASK_LIST = "Finnes det duplikater blant selskapene?";
const ASK_MERGE = "Slå sammen de to selskapene i duplikatlista";
const ASK_SPLIT = "Del opp sammenslåingen av selskapene igjen";
const ASK_HIDDEN = "Slå sammen det merkelige selskapet";
const ASK_CONTACT_MERGE = "Slå sammen de to kontaktene";
const ASK_CONTACT_SPLIT = "Del opp sammenslåingen av kontaktene igjen";
const CRM_TOOLS = ["business__list_duplicate_candidates", "business__merge_records", "business__split_merge"];

interface Msg { role: string; content: unknown; tool_calls?: unknown }
interface Captured { messages: Msg[]; tools: string[]; structured: boolean }
const captured: Captured[] = [];

/** Hva modellen «velger» for en melding, gitt verktøyresultatene som allerede er kommet i samme tur. */
function decide(userText: string, toolResults: string[]): { name: string; arguments: Record<string, unknown> } | null {
  if (userText === ASK_LIST && toolResults.length === 0) return { name: "business__list_duplicate_candidates", arguments: {} };
  if (userText === ASK_MERGE && toolResults.length === 0) {
    return { name: "business__merge_records", arguments: { entity_type: "company", source_id: SOURCE.id, target_id: TARGET.id, source_name: SOURCE.name, target_name: TARGET.name } };
  }
  if (userText === ASK_HIDDEN && toolResults.length === 0) {
    return { name: "business__merge_records", arguments: { entity_type: "company", source_id: HIDDEN.id, target_id: TARGET.id, source_name: HIDDEN.name, target_name: TARGET.name } };
  }
  if (userText === ASK_CONTACT_MERGE && toolResults.length === 0) {
    return { name: "business__merge_records", arguments: { entity_type: "contact", source_id: CONTACT_SOURCE.id, target_id: CONTACT_TARGET.id, source_name: CONTACT_SOURCE.name, target_name: CONTACT_TARGET.name } };
  }
  if ((userText === ASK_SPLIT || userText === ASK_CONTACT_SPLIT) && toolResults.length === 0) return { name: "business__list_duplicate_candidates", arguments: {} };
  if ((userText === ASK_SPLIT || userText === ASK_CONTACT_SPLIT) && toolResults.length === 1) {
    const mergeId = /biz-mg-[0-9a-f-]{36}/.exec(toolResults[0] as string)?.[0];
    const [source, target] = userText === ASK_SPLIT ? [SOURCE, TARGET] : [CONTACT_SOURCE, CONTACT_TARGET];
    if (mergeId !== undefined) return { name: "business__split_merge", arguments: { merge_id: mergeId, source_name: source.name, target_name: target.name } };
  }
  return null;
}

function fakeModelServer(): Server {
  return createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Msg[]; stream?: boolean; response_format?: unknown; tools?: Array<{ function?: { name?: string } }> };
      const structured = body.response_format !== undefined;
      const tools = (body.tools ?? []).map((t) => t.function?.name ?? "");
      captured.push({ messages: body.messages, tools, structured });
      const lastUser = body.messages.map((m) => m.role).lastIndexOf("user");
      const userText = String(body.messages[lastUser]?.content ?? "");
      const results = body.messages.slice(lastUser + 1).filter((m) => m.role === "tool").map((m) => String(m.content));
      const call = structured || tools.length === 0 ? null : decide(userText, results);
      const toolCalls = call === null ? undefined : [{ index: 0, id: `call_${captured.length}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }];
      const content = structured ? "{\"candidates\":[]}" : toolCalls ? "" : "Greit.";
      const finish = toolCalls ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 1, completion_tokens: 1 };
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { ...(content ? { content } : {}), ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage }));
    });
  });
}

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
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

async function startApi(flags: Record<string, string>): Promise<Proc> {
  const apiPort = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-jx4b-api-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB_NAME,
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow", JARVIS_API_PORT: String(apiPort),
    JARVIS_GEMMA_LOCAL_URL: modelUrl, JARVIS_GEMMA_LOCAL_MODEL: "fake-local", JARVIS_TOOL_TURN_MODEL: "off",
    ...flags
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

/* eslint-disable @typescript-eslint/no-explicit-any */
const grants = new Map<string, string>();
async function grantOf(proc: Proc, who: Subject, channel: string): Promise<string> {
  const cacheKey = `${proc.url}|${who.device_id}|${channel}`;
  let token = grants.get(cacheKey);
  if (token === undefined) {
    token = await mintGrant(proc.url, { ...who, channel }, keys[who.device_id] as TestDeviceKey);
    grants.set(cacheKey, token);
  }
  return token;
}
async function post(proc: Proc, path: string, body: Record<string, unknown>, who: Subject = WEB, channel = "web"): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${proc.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: await grantOf(proc, who, channel), ...body }) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** Sender en chatmelding og gir tilbake hva modellen ble tilbudt og hva den fikk tilbake i samme tur. */
async function chat(proc: Proc, message: string, who: Subject = WEB, channel = "web"): Promise<{ offered: string[]; toolResults: string[]; cardDetails: string[] }> {
  const from = captured.length;
  const res = await post(proc, "/chat", { message }, who, channel);
  expect(res.status, `${message}: ${JSON.stringify(res.body)}`).toBe(200);
  const turn = captured.slice(from).filter((c) => !c.structured && c.messages.some((m) => m.role === "user" && m.content === message));
  expect(turn.length, `ingen modellforespørsel for «${message}»`).toBeGreaterThan(0);
  const last = turn.at(-1) as Captured;
  const lastUser = last.messages.map((m) => m.role).lastIndexOf("user");
  return {
    offered: (turn[0] as Captured).tools,
    toolResults: last.messages.slice(lastUser + 1).filter((m) => m.role === "tool").map((m) => String(m.content)),
    cardDetails: ((res.body["confirmations"] ?? []) as Array<{ detail?: string }>).map((c) => c.detail ?? "")
  };
}

/** Kortet eieren ser: `summary` er det bundne kallet, fremstilt for mennesker. */
interface Card { confirmation_id: string; tool_id: string; action: string; summary: unknown }
async function cards(proc: Proc, who: Subject = WEB): Promise<Card[]> {
  const res = await post(proc, "/confirmations", { action: "list", parameters: {} }, who);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body["data"] as Card[]).filter((c) => c.tool_id === "business");
}
const decide_ = (proc: Proc, card: Card, decision: "approve" | "reject", who: Subject = WEB): Promise<{ status: number; body: Record<string, any> }> =>
  post(proc, "/confirmations", { action: "decide", parameters: { confirmation_id: card.confirmation_id, decision } }, who);
/* eslint-enable @typescript-eslint/no-explicit-any */

const one = async (sql: string, params: unknown[] = []): Promise<Record<string, unknown>> => (await admin.query(sql, params)).rows[0] as Record<string, unknown>;
const state = async (): Promise<unknown> => ({
  source: (await one("SELECT merged_into_id FROM business_companies WHERE company_id = $1", [SOURCE.id]))["merged_into_id"],
  contact: (await one("SELECT company_id FROM business_contacts WHERE contact_id = $1", [CONTACT]))["company_id"],
  followup: (await one("SELECT company_id FROM business_followups WHERE followup_id = $1", [FOLLOWUP]))["company_id"],
  ledger: (await admin.query("SELECT action FROM business_merge_ledger WHERE tenant_id = $1 ORDER BY created_at", [TENANT])).rows.map((r) => (r as { action: string }).action)
});
const BEFORE = { source: null, contact: SOURCE.id, followup: SOURCE.id, ledger: [] };

beforeAll(async () => {
  model = fakeModelServer();
  await new Promise<void>((done) => model!.listen(0, "127.0.0.1", done));
  modelUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-jx4b-flow-"));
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
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1), ($2, $2)", [OWNER, MEMBER]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, TENANT]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [MEMBER, TENANT]);
  for (const space of ["personal", "business", "home"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-jx4b-${space}`, TENANT, space]);
  }
  for (const d of [WEB, OTHER]) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [d.device_id, TENANT, d.person_id, keys[d.device_id]?.publicKeyPem]);
  }
  const insert = (sql: string, params: unknown[]): Promise<unknown> => admin.query(sql, params);
  await insert("INSERT INTO business_companies (company_id, tenant_id, memory_space_id, name, domain, created_at) VALUES ($1,$2,'business',$3,'syntetisk-nord.example', now() - interval '2 days')", [TARGET.id, TENANT, TARGET.name]);
  await insert("INSERT INTO business_companies (company_id, tenant_id, memory_space_id, name, domain, created_at) VALUES ($1,$2,'business',$3,'www.syntetisk-nord.example', now() - interval '1 day')", [SOURCE.id, TENANT, SOURCE.name]);
  await insert("INSERT INTO business_companies (company_id, tenant_id, memory_space_id, name) VALUES ($1,$2,'business',$3)", [HIDDEN.id, TENANT, HIDDEN.name]);
  await insert("INSERT INTO business_contacts (contact_id, tenant_id, memory_space_id, company_id, name) VALUES ($1,$2,'business',$3,'Syntetisk Kontakt')", [CONTACT, TENANT, SOURCE.id]);
  await insert("INSERT INTO business_followups (followup_id, tenant_id, memory_space_id, company_id, title, due_at) VALUES ($1,$2,'business',$3,'Syntetisk oppfølging', now() + interval '1 day')", [FOLLOWUP, TENANT, SOURCE.id]);
}, 420_000);

afterAll(async () => {
  for (const p of procs) await p.stop();
  await new Promise<void>((done) => (model ? model.close(() => done()) : done()));
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("JARVIS_CRM_IMPORT=on i den ekte sammensetningen", () => {
  let on: Proc;

  it("kandidater -> sammenslåing bak bekreftelse -> oppdeling bak bekreftelse; utgangspunktet kommer tilbake", async () => {
    on = await startApi({ JARVIS_CRM_IMPORT: "on" });

    const listed = await chat(on, ASK_LIST);
    expect(listed.offered).toContain("business__list_duplicate_candidates");
    expect(listed.toolResults).toHaveLength(1);
    expect(listed.toolResults[0]).toContain(SOURCE.id);
    expect(listed.toolResults[0]).toContain(TARGET.id);
    expect(listed.toolResults[0]).toContain("company_domain");
    expect(await state()).toEqual(BEFORE);

    const asked = await chat(on, ASK_MERGE);
    expect(asked.offered).toContain("business__merge_records");
    // En sammenslåingsforespørsel tilbyr også oppslagene.
    expect(asked.offered).toContain("business__find_companies");
    // Kortet (chat og lagret) viser begge sider med opprettet-dato og antall koblede rader; modellen får ikke se det.
    const side = (label: string, linked: number) => new RegExp(`⟦${label}: opprettet \\d{4}-\\d{2}-\\d{2} · ${linked} koblede rader⟧`);
    for (const text of [asked.cardDetails.join("\n")]) {
      expect(text).toMatch(side("Kilde", 2));
      expect(text).toMatch(side("Mål", 0));
    }
    expect(asked.toolResults.join(" ")).not.toContain("koblede rader");
    // Ingenting er utført: kallet ble et bekreftelseskort bundet til eieren, id-ene og navnene.
    expect(await state()).toEqual(BEFORE);
    const [card, ...more] = await cards(on);
    expect(more).toHaveLength(0);
    expect(card).toMatchObject({ tool_id: "business", action: "merge_records" });
    // Kortet viser begge id-ene og begge navnene eieren godkjenner; det lagrede kallet er bundet til eierens tenant og minnerom.
    for (const shown of [SOURCE.id, TARGET.id, SOURCE.name, TARGET.name, "company"]) expect(JSON.stringify(card?.summary), shown).toContain(shown);
    const display = (card?.summary as { display?: string }).display ?? "";
    expect(display).toMatch(side("Kilde", 2));
    expect(display).toMatch(side("Mål", 0));
    expect((await one("SELECT parameters FROM action_confirmations WHERE confirmation_id = $1", [card?.confirmation_id]))["parameters"]).toEqual(
      { tenant_id: TENANT, memory_space: "business", entity_type: "company", source_id: SOURCE.id, target_id: TARGET.id, source_name: SOURCE.name, target_name: TARGET.name }
    );
    // Et annet medlem ser ikke eierens kort og kan ikke avgjøre det.
    expect(await cards(on, OTHER)).toHaveLength(0);
    expect((await decide_(on, card as Card, "approve", OTHER)).status).toBe(404);
    expect(await state()).toEqual(BEFORE);

    const approved = await decide_(on, card as Card, "approve");
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body["data"]).toMatchObject({ executed: true, tool: "business.merge_records", result: { ok: true } });
    expect(await state()).toEqual({ source: TARGET.id, contact: TARGET.id, followup: TARGET.id, ledger: ["merge"] });
    const audit = await one("SELECT decision, payload FROM audit_events WHERE tenant_id = $1 AND type = 'business.records_merged'", [TENANT]);
    expect(audit["decision"]).toBe("ALLOW");
    expect(JSON.stringify(audit["payload"])).not.toContain(SOURCE.name);
    expect(await one("SELECT count(*)::int AS n FROM business_change_log WHERE tenant_id = $1 AND action = 'merge' AND actor_person_id = $2", [TENANT, OWNER])).toEqual({ n: 1 });

    const split = await chat(on, ASK_SPLIT);
    expect(split.offered).toContain("business__split_merge");
    expect((await state() as { ledger: string[] }).ledger).toEqual(["merge"]);
    const splitCard = (await cards(on)).find((c) => c.action === "split_merge");
    expect(JSON.stringify(splitCard?.summary)).toContain(SOURCE.name);
    const splitApproved = await decide_(on, splitCard as Card, "approve");
    expect(splitApproved.status, JSON.stringify(splitApproved.body)).toBe(200);
    expect(await state()).toEqual({ ...BEFORE, ledger: ["merge", "split"] });

    // Samme forespørsel etter oppdelingen slår sammen på ordentlig (aldri en kvittering for den oppdelte sammenslåingen).
    await chat(on, ASK_MERGE);
    const againCard = (await cards(on)).find((c) => c.action === "merge_records");
    const again = await decide_(on, againCard as Card, "approve");
    expect(again.body["data"], JSON.stringify(again.body)).toMatchObject({ executed: true, result: { ok: true } });
    expect(await state()).toEqual({ source: TARGET.id, contact: TARGET.id, followup: TARGET.id, ledger: ["merge", "split", "merge"] });

    await chat(on, ASK_SPLIT);
    const undoCard = (await cards(on)).find((c) => c.action === "split_merge");
    expect((await decide_(on, undoCard as Card, "approve")).status).toBe(200);
    expect(await state()).toEqual({ ...BEFORE, ledger: ["merge", "split", "merge", "split"] });
  }, 420_000);

  it("et avvist kort endrer ingenting; talte meldinger får aldri verktøyene; et annet medlem kan aldri slå sammen", async () => {
    const before = await state();
    await chat(on, ASK_MERGE);
    const [card] = await cards(on);
    expect(card?.action).toBe("merge_records");
    expect((await decide_(on, card as Card, "reject")).status).toBe(200);
    expect((await decide_(on, card as Card, "approve")).status).toBe(404);
    expect(await state()).toEqual(before);

    const spoken = await chat(on, ASK_MERGE, WEB, "voice");
    for (const tool of CRM_TOOLS) expect(spoken.offered, tool).not.toContain(tool);
    expect(await cards(on)).toHaveLength(0);
    expect(await state()).toEqual(before);

    // Et medlem uten eierrolle: forespørselen blir et kort til medlemmet selv, men gatewayen nekter utførelsen (owner_only) - aldri en sammenslåing.
    await chat(on, ASK_MERGE, OTHER);
    const [own] = await cards(on, OTHER);
    expect(own?.action).toBe("merge_records");
    const refused = await decide_(on, own as Card, "approve", OTHER);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body["data"]).toMatchObject({ executed: true, result: { ok: false, reason: "owner_only" } });
    expect(await state()).toEqual(before);

    // Et skjult tegn i et navn: eieren kunne ikke lest hva som godkjennes, så det lages ikke noe kort i det hele tatt (lukket kode til modellen).
    const hidden = await chat(on, ASK_HIDDEN);
    expect(hidden.offered).toContain("business__merge_records");
    expect(hidden.toolResults.join(" ")).toContain("CONFIRMATION_HIDDEN_CHARACTERS");
    expect(await cards(on)).toHaveLength(0);
    expect(await state()).toEqual(before);
    expect((await one("SELECT merged_into_id FROM business_companies WHERE company_id = $1", [HIDDEN.id]))["merged_into_id"]).toBeNull();
  }, 300_000);

  it("kontakter: sammenslåing og oppdeling via chat og kort skriver den videreførte restriksjonen gjennom samtykkeporten i sammensetningen", async () => {
    const decided = (id: string, contact: string, decision: "granted" | "withdrawn"): Promise<unknown> => admin.query(
      "INSERT INTO consent_decisions (decision_id, tenant_id, memory_space_id, contact_id, purpose, state, legal_basis, evidence, policy_version, actor_person_id) VALUES ($1,$2,'business',$3,'tracking',$4,'consent','{}','v1',$5)",
      [id, TENANT, contact, decision, OWNER]
    );
    await admin.query("INSERT INTO business_contacts (contact_id, tenant_id, memory_space_id, name) VALUES ($1,$2,'business',$3), ($4,$2,'business',$5)", [CONTACT_TARGET.id, TENANT, CONTACT_TARGET.name, CONTACT_SOURCE.id, CONTACT_SOURCE.name]);
    await decided("cst-dec-jx4b-flow-1", CONTACT_SOURCE.id, "granted");

    const asked = await chat(on, ASK_CONTACT_MERGE);
    expect(asked.offered).toContain("business__find_contacts");
    expect(asked.cardDetails.join("\n")).toContain("Samtykke vurderes samlet");
    const mergeCard = (await cards(on)).find((c) => c.action === "merge_records");
    expect((await decide_(on, mergeCard as Card, "approve")).status).toBe(200);
    await decided("cst-dec-jx4b-flow-2", CONTACT_TARGET.id, "withdrawn");

    await chat(on, ASK_CONTACT_SPLIT);
    const splitCard = (await cards(on)).find((c) => c.action === "split_merge");
    expect((await decide_(on, splitCard as Card, "approve")).status).toBe(200);
    // Den ekte porten skriver restriksjonen på den oppdelte kontakten, med eieren som utførte oppdelingen.
    const copies = await admin.query("SELECT contact_id, state, actor_person_id, evidence->>'from_contact_id' AS from_id FROM consent_decisions WHERE tenant_id = $1 AND evidence->>'origin' = 'crm_merge_split'", [TENANT]);
    expect(copies.rows).toEqual([{ contact_id: CONTACT_SOURCE.id, state: "withdrawn", actor_person_id: OWNER, from_id: CONTACT_TARGET.id }]);
  }, 300_000);

  it("uten flagget tilbys ingen av verktøyene, og et oppdiktet kall utføres ikke", async () => {
    await on.stop();
    const off = await startApi({});
    const before = await state();
    for (const message of [ASK_LIST, ASK_MERGE, ASK_SPLIT]) {
      const turn = await chat(off, message);
      for (const tool of CRM_TOOLS) expect(turn.offered, `${message}: ${tool}`).not.toContain(tool);
    }
    expect(await cards(off)).toHaveLength(0);
    expect(await state()).toEqual(before);
    expect(off.log).not.toContain("ToolManifestViolationError");
  }, 420_000);
});
