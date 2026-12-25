import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JobContract } from "@jarvis/contracts";
import { clipUtf16Safe, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import type { ModelProviderAdapter, ModelRequest, ModelResult } from "@jarvis/provider-adapters";
import { PgTaskQueue, type JobContext } from "@jarvis/tasks";
import { ChatJobs } from "../src/chat-jobs.ts";
import { executiveHandler } from "../src/executive.ts";

/**
 * WP-SECFIX13 (5): Telegram er en ekstern kanal. En delegert jobb med begrenset innhold (D-378: opphav, resultatmerke, kontrakt eller tekst) varsles uten innhold - verken tittel, resultat eller feil - også ved feil og avbrudd.
 * Leveringen i chatten lagres begrenset for en begrenset jobb. Ekte kø og `ChatJobs` mot embedded Postgres (RLS som jarvis_app); den ene testen går også gjennom den ekte executive-handleren. Syntetiske data.
 */
const TENANT = "tenant-secfix13-varsel";
const OWNER = "person-eier";
const READY = "En bakgrunnsjobb er ferdig. Se jobbstatus i Jarvis.";
const FAILED = "En bakgrunnsjobb feilet. Se jobbstatus i Jarvis.";
const CANCELLED = "En bakgrunnsjobb ble avbrutt. Se jobbstatus i Jarvis.";
const HEALTH_RESULT = "Avtalen om diagnosen merke-resultat er flyttet.";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let queue: PgTaskQueue;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix13varsel-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix13_varsel LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix13_varsel;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX13','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix13_varsel", password: "pw2" });
  queue = new PgTaskQueue(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const base: IdentityContext = { tenant_id: TENANT, person_id: OWNER, memory_space_id: "personal", device_id: "dev", session_id: "brief", channel: "system" } as never;

interface JobSpec { title?: string; data?: Record<string, unknown>; spaces?: string[]; provenance?: string }
const contract = ({ title = "Rapport merke-tittel", data = {}, spaces = ["personal"], provenance = "chat:s-varsel" }: JobSpec): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: OWNER, tenant_id: TENANT, goal: title,
  acceptance_criteria: ["svar"],
  input: { data: { prompt: "gjør noe", delegated_from_chat: true, ...data }, trust_level: "internal", provenance },
  allowed_tools: [], allowed_memory_spaces: spaces, allowed_network_targets: [], agent_profile: "executive",
  model_budget_ore: 300, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 6
});

type Outcome = { ok: Record<string, unknown> } | { fail: string } | "cancel";
async function finish(job: JobContract, outcome: Outcome): Promise<void> {
  await queue.enqueue(TENANT, job);
  if (outcome === "cancel") {
    expect(await queue.requestCancel(TENANT, job.task_id)).toBe("cancelled");
    return;
  }
  const claimed = await queue.claimNext("w-1", 30, ["executive"]);
  expect(claimed?.task_id).toBe(job.task_id);
  if ("ok" in outcome) await queue.complete(TENANT, job.task_id, "w-1", outcome.ok as never);
  else await queue.fail(TENANT, job.task_id, "w-1", outcome.fail);
}

/** Sveiper og gir det som ville gått til Telegram, og det som ble lagret i chatten (med merket). */
async function sweep(): Promise<{ notified: string[]; saved: Array<{ text: string; restricted: boolean }> }> {
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ('s-varsel',$1,$2,'closed','web','d') ON CONFLICT DO NOTHING", [TENANT, OWNER]);
  const notified: string[] = [];
  const saved: Array<{ text: string; restricted: boolean }> = [];
  const jobs = new ChatJobs(app, { saveMessage: async (_id, _role, text, opts) => { saved.push({ text, restricted: opts?.restricted === true }); }, notify: async (text) => { notified.push(text); } });
  expect(await jobs.sweepDeliveries(base)).toBe(1);
  return { notified, saved };
}

describe("begrenset jobb: Telegram får et kort varsel uten innhold, chatten får resultatet", () => {
  // Alle er begrensede: leveringen lagres begrenset etter samme regel som varselet (opphav, resultatmerke, kontrakt eller ord i resultat/feil). Klassifiseringen av historikken alene ville verken sett ord
  // etter forhåndsvisningen eller merket svar bygd på leveringen.
  it.each<[string, JobSpec, Outcome, string]>([
    ["startet fra en låst tur", { data: { restricted_origin: true } }, { ok: { text: "Svaret merke-resultat er klart." } }, READY],
    ["resultatet er merket begrenset", {}, { ok: { text: "Svaret merke-resultat er klart.", restricted: true } }, READY],
    ["helse i resultatet uten merke", {}, { ok: { text: HEALTH_RESULT } }, READY],
    ["helse i tittelen", { title: "Diagnosen min merke-tittel" }, { ok: { text: "Svaret merke-resultat er klart." } }, READY],
    ["feilet, startet fra en låst tur", { data: { restricted_origin: true } }, { fail: "modellen svarte ikke merke-feil" }, FAILED],
    ["avbrutt, startet fra en låst tur", { data: { restricted_origin: true } }, "cancel", CANCELLED],
    ["feilet, helse bare i prompten", { data: { prompt: "Jeg har diabetes og trenger en plan merke-prompt." } }, { fail: "modellen svarte ikke merke-feil" }, FAILED],
    ["avbrutt, minnerommet er helse", { spaces: ["health"] }, "cancel", CANCELLED],
    ["feilet, oppgitt SECRET_RESTRICTED", { data: { sensitivity: "SECRET_RESTRICTED" } }, { fail: "modellen svarte ikke merke-feil" }, FAILED],
    ["feilet, helseord bare i feilteksten", {}, { fail: "fant ikke diagnosen merke-feil" }, FAILED],
    ["uten chatteøkt", { data: { restricted_origin: true }, provenance: "api:ukjent" }, { ok: { text: "Svaret merke-resultat er klart." } }, READY]
  ])("%s", async (name, spec, outcome, notice) => {
    await finish(contract(spec), outcome);
    const { notified, saved } = await sweep();
    expect(notified, name).toEqual([notice]);
    expect(notified.join("\n")).not.toContain("merke-");
    // Leveringen i chatten har innholdet; uten økt lagres ingen melding.
    if (spec.provenance === undefined) {
      expect(saved.map((s) => s.restricted), name).toEqual([true]);
      expect(saved[0]!.text).toContain("merke-");
    } else expect(saved).toEqual([]);
  });

  it("gjennom den ekte executive-handleren: en jobb med helse i prompten varsles uten innhold", async () => {
    const quiet = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined)];
    try {
      const local: ModelProviderAdapter = {
        name: "gemma_local", model: "llama3.1:8b", available: () => true,
        complete: async (_req: ModelRequest) => ({ text: "Planen merke-resultat er klar.", provider: "gemma_local", model: "llama3.1:8b", usage: { input_tokens: 1, output_tokens: 1 }, latency_ms: 1 }) as unknown as ModelResult
      } as unknown as ModelProviderAdapter;
      const pool = { connect: async () => ({ query: async (sql: string) => (sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined }) } as unknown as pg.Pool;
      const handler = executiveHandler({ gateway: new ModelGateway({ pool, trace: new MemoryTraceSink(), providers: [local] }) });
      const job = contract({ data: { prompt: "Jeg har diabetes og trenger en oppfølgingsplan." } });
      const ctx: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };
      await queue.enqueue(TENANT, job);
      const claimed = await queue.claimNext("w-1", 30, ["executive"]);
      expect(claimed?.task_id).toBe(job.task_id);
      await queue.complete(TENANT, job.task_id, "w-1", await handler(claimed!, ctx) as never);
      const { notified, saved } = await sweep();
      expect(notified).toEqual([READY]);
      expect(saved.map((s) => [s.text.includes("merke-resultat"), s.restricted])).toEqual([[true, true]]);
    } finally {
      for (const spy of quiet) spy.mockRestore();
    }
  });
});

describe("en jobb der klassifiseringen kaster", () => {
  it("frigis uten melding og varsel, og neste jobb leveres", async () => {
    const broken = contract({ title: "Rapport merke-uleselig" });
    await finish(broken, { ok: { text: "Svaret merke-uleselig." } });
    // minnerom som ikke kan leses: klassifiseringen av kontrakten kaster, visningen gjør det ikke
    await admin.query("UPDATE tasks SET contract = jsonb_set(contract, '{allowed_memory_spaces}', '{}'::jsonb) WHERE task_id = $1", [broken.task_id]);
    await finish(contract({ title: "Rapport om hytta" }), { ok: { text: "Uka har tre møter." } });
    try {
      const { notified, saved } = await sweep();
      expect(saved.map((s) => [s.text.includes("Uka har tre møter."), s.restricted])).toEqual([[true, false]]);
      expect(notified).toEqual([clipUtf16Safe(saved[0]!.text, 900)]);
      expect(JSON.stringify([notified, saved])).not.toContain("merke-uleselig");
      expect((await admin.query("SELECT delivered_at FROM tasks WHERE task_id = $1", [broken.task_id])).rows).toEqual([{ delivered_at: null }]);
    } finally {
      await admin.query("UPDATE tasks SET delivered_at = now() WHERE task_id = $1", [broken.task_id]); // senere sveip skal ikke møte den
    }
  });
});

describe("ufarlige jobber: varselet er uendret", () => {
  it("leveringsteksten (avkortet) går til Telegram som før", async () => {
    await finish(contract({ title: "Rapport om hytta" }), { ok: { text: "Uka har tre møter." } });
    const { notified, saved } = await sweep();
    expect(notified).toEqual([clipUtf16Safe(saved[0]!.text, 900)]);
    expect(saved[0]!.restricted).toBe(false);
    expect(notified[0]).toContain("Rapport om hytta");
    expect(notified[0]).toContain("Uka har tre møter.");
  });

  it("en feilet ufarlig jobb varsles med feilteksten som før", async () => {
    await finish(contract({ title: "Rapport om hytta" }), { fail: "lokal modell nede" });
    const { notified, saved } = await sweep();
    expect(notified).toEqual(["Bakgrunnsjobben «Rapport om hytta» feilet: lokal modell nede. Ingenting er endret utad."]);
    expect(saved.map((s) => s.restricted)).toEqual([false]);
  });
});
