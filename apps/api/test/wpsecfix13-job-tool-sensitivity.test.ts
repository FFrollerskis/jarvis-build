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
import { MemoryTraceSink, ModelGateway, NoEligibleProviderError } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ModelResult, ToolCallRequest } from "@jarvis/provider-adapters";
import type { ClaimedTask, JobContext } from "@jarvis/tasks";
import {
  MeshToolExecutor, SURFACE_TOOL_GRANTS, ToolGateway, buildToolManifest, createTurnContext, jobIdentityFor, resolveModelToolSurface, toolDataSensitivity, type ToolDefinition
} from "@jarvis/tool-gateway";
import { executiveHandler } from "../src/executive.ts";

/**
 * WP-SECFIX13 (3): det en verktøyrunde leser hever jobbnivået. Etter at en privat kilde (e-post, kalender, GitHub) er lest, er påfølgende modellkall minst PRIVATE, så en gratis, delt skymodell aldri får
 * innholdet - også når jobben oppga PUBLIC. Ekte ToolGateway/PolicyGateway (embedded Postgres), ekte MeshToolExecutor, ModelGateway og executive-handler; bare modellene og tjenestesvarene er skriptet.
 */
const TENANT = "tenant-secfix13-niva";
const OWNER = "person-eier";
const PUBLIC = "PUBLIC_OR_LOW_SENSITIVITY";

/** Hvert verktøysvar bærer sitt eget syntetiske merke. */
const MARKERS = {
  "email.read_inbox": "merke-epost-4411",
  "calendar.read_events": "merke-kalender-2231",
  "github.read_issues": "merke-sak-6651",
  "github.list_pull_requests": "merke-pr-8813",
  "executive.get_capability_status": "merke-status-1199"
} as const;
type Source = keyof typeof MARKERS;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let toolGateway: ToolGateway;
let sequence = 0;

const identity: IdentityContext = {
  person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal" satisfies MemorySpace, session_id: "sess-seed", device_id: "dev-worker", channel: "api", auth_strength: "active"
};

const definition = (source: Source): ToolDefinition => {
  const [tool_id, action] = source.split(".") as [string, string];
  return {
    tool_id, action, description: source, input_schema: z.object({}).passthrough() as unknown as ToolDefinition["input_schema"],
    capability_class: "A", scopes: [], reversible: true, rollback_procedure: "ingen", idempotent_external: true,
    timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "DEMO_TOKEN", output_trust: "internal",
    transport: { invoke: async () => ({ external_id: source, data: { items: [MARKERS[source]] } }) }
  };
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix13niva-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix13_niva LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix13_niva;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX13','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix13_niva", password: "pw2" });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  toolGateway = new ToolGateway(app, policy, { name: "t", get: async () => "cred" });
  for (const source of Object.keys(MARKERS) as Source[]) toolGateway.register(definition(source));
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

type Adapter = ModelProviderAdapter & { requests: ModelRequest[] };

/** Ber først om ett verktøykall (verktøyet testen velger), så tekst. Alt adapteren mottar beholdes - det er det eneste som forlater maskinen. */
function adapter(name: string, model: string, toolName: () => string, up: () => boolean, callTool = true): Adapter {
  const requests: ModelRequest[] = [];
  const next = (req: ModelRequest): ModelResult => {
    requests.push(JSON.parse(JSON.stringify(req)) as ModelRequest);
    const usage = { input_tokens: 1, output_tokens: 1 };
    if (callTool && req.tools !== undefined && req.tool_exchanges === undefined) {
      const call: ToolCallRequest = { tool_call_id: "c1", tool_name: toolName(), arguments: {}, provider: name, model };
      return { text: "", provider: name, model, tool_calls: [call], usage, latency_ms: 1 } as unknown as ModelResult;
    }
    return { text: "Ferdig.", provider: name, model, usage, latency_ms: 1 } as unknown as ModelResult;
  };
  return { name, model, requests, available: up, complete: async (r: ModelRequest) => next(r), stream: async (r: ModelRequest) => next(r) } as unknown as Adapter;
}

function fakeCostPool(): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}

interface Run {
  source: Source;
  /** `null` = jobben oppgir ikke noe nivå. */
  stated?: string | null;
  data?: Record<string, unknown>;
  localUp?: (hosted: Adapter) => boolean;
  hostedUp?: boolean;
  cloudUp?: boolean;
  route?: { provider: string; model: string } | null;
  /** `false` = modellen ber ikke om noe verktøy (kontrollen). */
  callTool?: boolean;
}

const ctx: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };

/** Samme kobling som produksjonen (`worker-main.ts`/`main.ts`): jobbidentitet fra kontrakten, bakgrunnsflate, manifest og kontrakt i gatewayen. */
async function run({ source, stated = PUBLIC, data = {}, localUp = () => true, hostedUp = true, cloudUp = true, route = null, callTool = true }: Run) {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const surface = resolveModelToolSurface(toolGateway, { onlyRegistered: true, includeChatReadTier: true });
    const toolName = () => surface.find((m) => `${m.tool_id}.${m.action}` === source)!.def.name;
    const hosted = adapter("gemma_hosted", "gemma-4-26b-a4b-it", toolName, () => hostedUp, callTool);
    const local = adapter("gemma_local", "llama3.1:8b", toolName, () => localUp(hosted), callTool);
    const cloud = adapter("anthropic", "claude-sonnet-5-5", toolName, () => cloudUp, callTool);
    const gateway = new ModelGateway({ pool: fakeCostPool(), trace: new MemoryTraceSink(), providers: [cloud, hosted, local] });
    const completeSpy = vi.spyOn(gateway, "complete");
    const manifest = buildToolManifest(toolGateway.list());
    const handler = executiveHandler({
      gateway,
      toolTurnRoute: route,
      tools: {
        all: surface,
        executorFor: (task, allowed) => new MeshToolExecutor(
          toolGateway, jobIdentityFor(identity, task.contract), 20_000, [...allowed], createTurnContext("background", "x"), { manifest, jobContract: task.contract }
        )
      }
    });
    sequence += 1;
    const job: JobContract = {
      task_id: `task-niva-${sequence}`, owner_person_id: OWNER, tenant_id: TENANT, goal: "Rapport", acceptance_criteria: ["svar"],
      input: { data: { prompt: "Skriv to linjer om dagen.", tools: true, purpose: "REASON", ...(stated === null ? {} : { sensitivity: stated }), ...data }, trust_level: "internal", provenance: "api" },
      allowed_tools: [source.split(".")[0]!], allowed_memory_spaces: [], allowed_network_targets: [], agent_profile: "executive",
      model_budget_ore: 100, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 4
    };
    const task: ClaimedTask = { task_id: job.task_id, tenant_id: TENANT, attempts: 1, checkpoint: null, contract: job };
    const outcome = await handler(task, ctx).then(
      (value) => ({ value: value as Record<string, unknown>, error: undefined }),
      (error: unknown) => ({ value: undefined, error: error as Error })
    );
    const seenBy = (a: Adapter) => JSON.stringify(a.requests);
    return { ...outcome, hosted, local, cloud, seenBy, levels: completeSpy.mock.calls.map((c) => c[0].sensitivity) };
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

const PRIVATE_SOURCES: Source[] = ["email.read_inbox", "calendar.read_events", "github.read_issues", "github.list_pull_requests", "executive.get_capability_status"];

describe("det en verktøyrunde leser hever jobbnivået", () => {
  it.each(PRIVATE_SOURCES)("%s: en gratis-modell får aldri innholdet; uten en tillatt modell feiler jobben", async (source) => {
    const out = await run({ source, cloudUp: false, localUp: () => false });
    expect(out.seenBy(out.hosted)).not.toContain(MARKERS[source]);
    expect(out.hosted.requests).toHaveLength(1);
    expect(out.error).toBeInstanceOf(NoEligibleProviderError);
    expect(out.cloud.requests).toEqual([]);
  });

  it.each(PRIVATE_SOURCES)("%s: en lokal modell tar over etter lesingen, og resultatet merkes PRIVATE", async (source) => {
    const out = await run({ source, cloudUp: false, localUp: (hosted) => hosted.requests.length > 0 });
    expect(out.seenBy(out.hosted)).not.toContain(MARKERS[source]);
    expect(out.hosted.requests).toHaveLength(1);
    expect(out.seenBy(out.local)).toContain(MARKERS[source]);
    expect(out.value).toMatchObject({ text: "Ferdig.", provider: "gemma_local", sensitivity: "PRIVATE" });
    expect(out.levels).toEqual([PUBLIC, "PRIVATE"]);
  });

  it("betalt skymodell får fortsatt PRIVATE innhold (uendret policy), med hevet nivå", async () => {
    const out = await run({ source: "calendar.read_events", localUp: () => false, hostedUp: false });
    expect(out.seenBy(out.cloud)).toContain(MARKERS["calendar.read_events"]);
    expect(out.levels).toEqual([PUBLIC, "PRIVATE"]);
    expect(out.value).toMatchObject({ provider: "anthropic", sensitivity: "PRIVATE" });
  });

  it("delegert jobb med skyrute: betalt rute fortsetter med PRIVATE, en gratis rute får ikke innholdet", async () => {
    const data = { delegated_from_chat: true, cloud_tool_turns_allowed: true };
    const paid = await run({ source: "email.read_inbox", data, localUp: () => false, route: { provider: "anthropic", model: "claude-sonnet-5-5" } });
    expect(paid.value).toMatchObject({ route: "cloud", sensitivity: "PRIVATE" });
    expect(paid.levels).toEqual([PUBLIC, "PRIVATE"]);
    const free = await run({ source: "email.read_inbox", data, localUp: () => false, route: { provider: "gemma_hosted", model: "gemma-4-26b-a4b-it" } });
    expect(free.seenBy(free.hosted)).not.toContain(MARKERS["email.read_inbox"]);
    expect(free.hosted.requests).toHaveLength(1);
    expect(free.error).toBeInstanceOf(NoEligibleProviderError);
  });

  it("jobb uten oppgitt nivå: privat kilde merker resultatet PRIVATE", async () => {
    const out = await run({ source: "email.read_inbox", stated: null });
    expect(out.value).toMatchObject({ sensitivity: "PRIVATE" });
    expect(out.levels).toEqual([undefined, "PRIVATE"]);
    expect(out.hosted.requests).toEqual([]);
  });

  it("kontroll: uten verktøykall endres ingenting (samme modell og samme resultatform)", async () => {
    const out = await run({ source: "executive.get_capability_status", cloudUp: false, localUp: () => false, callTool: false });
    expect(out.hosted.requests).toHaveLength(1);
    expect(out.levels).toEqual([PUBLIC]);
    expect(out.value!["text"]).toBe("Ferdig.");
    expect(Object.keys(out.value!)).not.toContain("sensitivity");
  });

  it("ingen verktøy på bakgrunnsflaten er «public»", () => {
    expect(SURFACE_TOOL_GRANTS.background.filter((g) => toolDataSensitivity(g.tool_id, g.action) === "public").map((g) => `${g.tool_id}.${g.action}`)).toEqual([]);
  });

  it("kildens merke følger manifestet: privat, forretning, finans og ufarlig", () => {
    expect(toolDataSensitivity("email", "read_inbox")).toBe("private");
    expect(toolDataSensitivity("memory", "search")).toBe("private");
    expect(toolDataSensitivity("knowledge", "search")).toBe("private");
    expect(toolDataSensitivity("github", "read_issues")).toBe("business");
    expect(toolDataSensitivity("finance_dnb", "read_accounts")).toBe("restricted");
    expect(toolDataSensitivity("executive", "get_finance_center")).toBe("restricted");
    expect(toolDataSensitivity("executive", "get_capability_status")).toBe("private");
    expect(toolDataSensitivity("executive", "get_slo_report")).toBe("public");
  });
});
