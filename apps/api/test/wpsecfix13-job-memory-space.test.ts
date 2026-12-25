import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IdentityContext, JobContract, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding, MemoryRetriever, MemoryWriter, RuleBasedExtractor, type SourceRef } from "@jarvis/memory";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ModelResult, ToolCallRequest } from "@jarvis/provider-adapters";
import type { ClaimedTask, JobContext } from "@jarvis/tasks";
import {
  MemorySearchTransport, MeshToolExecutor, ToolGateway, allMeshTools, buildToolManifest, createTurnContext, filterMeshToolsForJob, jobIdentityFor,
  memoryToolDefinitions, resolveModelToolSurface, type ToolDefinition, type ToolTransport
} from "@jarvis/tool-gateway";
import { executiveHandler } from "../src/executive.ts";

/**
 * WP-SECFIX13 (1): en jobb leser bare minnerom den har fått. En jobb uten noe tillatt rom har ingen minnelesing (verken som verktøy den får se, eller ved utførelse) og faller aldri tilbake til et annet rom.
 * Ekte ToolGateway/PolicyGateway/minnesøk (embedded Postgres), ekte MeshToolExecutor og executive-handler; bare modellen er skriptet.
 */
const TENANT = "tenant-secfix13-rom";
const OWNER = "person-eier";
const TRUSTED: SourceRef = { kind: "manual", ref: "seed", trust: "internal" };

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let toolGateway: ToolGateway;

const identity: IdentityContext = {
  person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal" satisfies MemorySpace, session_id: "sess-seed", device_id: "dev-worker", channel: "api", auth_strength: "active"
};

const calendar: ToolTransport = { invoke: async () => ({ external_id: "cal", data: { events: ["standup 09:00"] } }) };
const calendarDef: ToolDefinition = {
  tool_id: "calendar", action: "read_events", description: "Les kalender",
  input_schema: z.object({}).strict() as unknown as ToolDefinition["input_schema"],
  capability_class: "A", scopes: [], reversible: true, rollback_procedure: "ingen", idempotent_external: true,
  timeout_ms: 5_000, rate_limit_per_minute: 60, credential_ref: "DEMO_TOKEN", output_trust: "internal", transport: calendar
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix13rom-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix13_rom LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix13_rom;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX13','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES
      ('ms13-project','${TENANT}','project'), ('ms13-guest','${TENANT}','guest'), ('ms13-business','${TENANT}','business');
  `);
  app = createPool({ ...base, user: "jarvis_secfix13_rom", password: "pw2" });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  const embeddings = new LocalHashEmbedding();
  const writer = new MemoryWriter(app, embeddings, new RuleBasedExtractor(), policy);
  toolGateway = new ToolGateway(app, policy, { name: "t", get: async () => "cred" });
  for (const def of memoryToolDefinitions(new MemorySearchTransport(new MemoryRetriever(app, embeddings), writer))) toolGateway.register(def);
  toolGateway.register(calendarDef);
  // Ett minne per rom, med hvert sitt unike merke (syntetisk).
  for (const [space, marker] of [["project", "merke-prosjekt-7731"], ["guest", "merke-gjest-5520"], ["business", "merke-firma-9912"]] as const) {
    const added = await writer.apply(identity, TRUSTED, { space, type: "semantic", subject: `eier.${space}`, content: `Notat ${marker} om planen.`, confidence: 0.9 });
    expect(added.op, space).toBe("ADD");
  }
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

/** Ber om ett minnesøk (hvis verktøyet er tilbudt) og svarer så med tekst; alt modellen mottar beholdes. */
function scripted(query: string): ModelProviderAdapter & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const next = (req: ModelRequest): ModelResult => {
    requests.push(JSON.parse(JSON.stringify(req)) as ModelRequest);
    const usage = { input_tokens: 1, output_tokens: 1 };
    const memoryTool = req.tools?.find((t) => /memory/i.test(t.name));
    if (memoryTool && req.tool_exchanges === undefined) {
      const call: ToolCallRequest = { tool_call_id: "c1", tool_name: memoryTool.name, arguments: { query }, provider: "gemma_local", model: "llama3.1:8b" };
      return { text: "", provider: "gemma_local", model: "llama3.1:8b", tool_calls: [call], usage, latency_ms: 1 } as unknown as ModelResult;
    }
    return { text: "Ferdig.", provider: "gemma_local", model: "llama3.1:8b", usage, latency_ms: 1 } as unknown as ModelResult;
  };
  return { name: "gemma_local", model: "llama3.1:8b", requests, available: () => true, complete: async (r: ModelRequest) => next(r), stream: async (r: ModelRequest) => next(r) } as unknown as ModelProviderAdapter & { requests: ModelRequest[] };
}

const contract = (spaces: string[], tools: string[]): JobContract => ({
  task_id: `task-rom-${spaces.join("-") || "uten"}-${tools.length}`, owner_person_id: OWNER, tenant_id: TENANT, goal: "Rapport", acceptance_criteria: ["svar"],
  input: { data: { prompt: "Lag en kort oversikt over planen.", tools: true, purpose: "REASON" }, trust_level: "internal", provenance: "api" },
  allowed_tools: tools, allowed_memory_spaces: spaces, allowed_network_targets: [], agent_profile: "executive",
  model_budget_ore: 100, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 4
});

const ctx: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };

/** Samme kobling som produksjonen (`worker-main.ts`/`main.ts`): jobbidentitet fra kontrakten, bakgrunnsflate, manifest og kontrakt i gatewayen. */
async function run(job: JobContract, query: string) {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const model = scripted(query);
    const gateway = new ModelGateway({ pool: fakeCostPool(), trace: new MemoryTraceSink(), providers: [model] });
    const manifest = buildToolManifest(toolGateway.list());
    const handler = executiveHandler({
      gateway,
      tools: {
        all: resolveModelToolSurface(toolGateway, { onlyRegistered: true }),
        executorFor: (task, allowed) => new MeshToolExecutor(
          toolGateway, jobIdentityFor(identity, task.contract), 20_000, [...allowed], createTurnContext("background", String((task.contract.input.data as { prompt?: unknown }).prompt ?? "")),
          { manifest, jobContract: task.contract }
        )
      }
    });
    const task: ClaimedTask = { task_id: job.task_id, tenant_id: TENANT, attempts: 1, checkpoint: null, contract: job };
    const result = await handler(task, ctx).then((value) => ({ value }), (error: unknown) => ({ error: error as Error }));
    return { ...result, seen: JSON.stringify(model.requests), requests: model.requests };
  } finally {
    logSpy.mockRestore();
  }
}

function fakeCostPool(): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}

describe("jobben leser bare minnerom den har fått", () => {
  it("uten noe tillatt rom: ingen minnelesing - kun-minne-jobben avvises, og ingenting fra et annet rom når modellen", async () => {
    const out = await run(contract([], ["memory"]), "merke plan");
    expect(out.seen).not.toContain("merke-prosjekt-7731");
    expect(out.seen).not.toContain("merke-gjest-5520");
    expect((out as { error?: Error }).error?.message).toBe("job_tools_none_permitted");
    expect(out.requests).toEqual([]);
  });

  it("ukjente romnavn gir samme resultat som ingen rom", async () => {
    const out = await run(contract(["bogus"], ["memory"]), "merke plan");
    expect(out.seen).not.toContain("merke-prosjekt-7731");
    expect((out as { error?: Error }).error?.message).toBe("job_tools_none_permitted");
  });

  it("uten tillatt rom, med andre verktøy: jobben kjører, men minnet tilbys ikke", async () => {
    const out = await run(contract([], ["memory", "calendar"]), "merke plan");
    expect((out as { value?: Record<string, unknown> }).value?.["text"]).toBe("Ferdig.");
    expect(out.requests[0]!.tools!.map((t) => t.name).filter((n) => /memory/i.test(n))).toEqual([]);
    expect(out.requests[0]!.tools!.length).toBeGreaterThan(0);
    expect(out.seen).not.toContain("merke-");
  });

  it("gatewayen håndhever det samme ved utførelse, selv om verktøyet ikke var filtrert bort", async () => {
    const job = contract([], ["memory"]);
    const jobIdentity = jobIdentityFor(identity, job);
    const denied = await toolGateway.execute({ identity: jobIdentity, tool_id: "memory", action: "search", parameters: { query: "merke plan" }, jobContract: job });
    expect(denied).toEqual({ ok: false, reason: "job_memory_space_not_allowed" });
    const unfiltered = new MeshToolExecutor(toolGateway, jobIdentity, 20_000, allMeshTools(toolGateway), createTurnContext("background", "x"), { manifest: buildToolManifest(toolGateway.list()), jobContract: job });
    const viaExecutor = await unfiltered.execute({ tool_call_id: "c9", tool_name: "memory__search", arguments: { query: "merke plan" }, provider: "gemma_local", model: "llama3.1:8b" }, { tenant_id: TENANT, idempotency_key: "k9" });
    expect(viaExecutor.success).toBe(false);
    expect(JSON.stringify(viaExecutor.output)).not.toContain("merke-");
    // en identitet med et rom kontrakten ikke gir, avvises også
    const other = await toolGateway.execute({ identity: { ...jobIdentity, memory_space_id: "project" }, tool_id: "memory", action: "search", parameters: { query: "merke plan" }, jobContract: contract(["business"], ["memory"]) });
    expect(other).toEqual({ ok: false, reason: "job_memory_space_not_allowed" });
  });

  it("kontroll: med tillatt rom leses akkurat det rommet, som før", async () => {
    const project = await run(contract(["project"], ["memory"]), "merke plan");
    expect(project.seen).toContain("merke-prosjekt-7731");
    expect(project.seen).not.toContain("merke-firma-9912");
    expect((project as { value?: Record<string, unknown> }).value?.["text"]).toBe("Ferdig.");
    const business = await run(contract(["business", "project"], ["memory"]), "merke plan");
    expect(business.seen).toContain("merke-firma-9912");
    expect(business.seen).not.toContain("merke-prosjekt-7731");
  });

  it("filteret for jobbverktøy krever et tillatt rom for minneverktøy, og bare for dem", () => {
    const surface = resolveModelToolSurface(toolGateway, { onlyRegistered: true });
    const names = (spaces: string[]) => filterMeshToolsForJob(surface, { allowed_tools: ["memory", "calendar"], allowed_memory_spaces: spaces }).map((m) => `${m.tool_id}.${m.action}`).sort();
    expect(names([])).toEqual(["calendar.read_events"]);
    expect(names(["bogus"])).toEqual(["calendar.read_events"]);
    expect(names(["personal"])).toEqual(["calendar.read_events", "memory.search"]);
  });
});
