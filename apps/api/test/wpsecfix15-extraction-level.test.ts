import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IdentityContext } from "@jarvis/contracts";
import { ConfirmationStore, ContextBuilder, MessageStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway, type CompleteInput } from "@jarvis/model-gateway";
import { LlmExtractionAdapter, LocalHashEmbedding, MemoryRetriever, MemoryWriter } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ModelResult, ToolCallRequest } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import {
  MemorySearchTransport, MeshToolExecutor, ToolGateway, buildToolManifest, curatedReadOnlyMeshTools, memoryToolDefinitions, selectSurfaceTools,
  type MeshToolMapping, type ToolDefinition, type TurnContext
} from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { createMemoryIngest, type MemoryIngestOptions } from "../src/memory-ingest.ts";

/**
 * WP-SECFIX15 (3): minneuttrekket klassifiseres aldri lavere enn turens faktiske nivå, og det som læres i en SECRET_RESTRICTED tur lagres som `special` (samme regel som `memory.propose` i turen, WP-SECFIX13).
 * Ekte ConversationEngine, ModelGateway, MemoryWriter/LlmExtractionAdapter, ToolGateway og MeshToolExecutor mot embedded Postgres; bare leverandørene er skriptet.
 */
const TENANT = "tenant-secfix15-uttrekk";
const OWNER = "person-eier";
const identityFor = (session: string): IdentityContext => ({ person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: session, device_id: "dev-uttrekk", channel: "web", auth_strength: "active" });
const ROUTE = { provider: "anthropic", model: "claude-sonnet-5-5" };
const SECRET = "SECRET_RESTRICTED";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let embeddings: LocalHashEmbedding;
let retriever: MemoryRetriever;
let confirmations: ConfirmationStore;
let policy: PolicyGateway;
/** Minnet pluss ett vanlig verktøy (uten det bygger motoren ingen skyvariant: bare minnereserven). */
const surface = curatedReadOnlyMeshTools().filter((m) => m.tool_id === "memory" || (m.tool_id === "executive" && m.action === "get_capability_status"));
const searchName = surface.find((m) => m.action === "search")!.def.name;
const STATUS_TOOL: ToolDefinition = {
  tool_id: "executive", action: "get_capability_status", description: "status", input_schema: z.object({}).passthrough() as unknown as ToolDefinition["input_schema"],
  capability_class: "A", scopes: [], reversible: true, rollback_procedure: "ingen", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "DEMO_TOKEN", output_trust: "internal",
  transport: { invoke: async () => ({ external_id: "status", data: { ok: true } }) }
};
const financeMapping: MeshToolMapping = {
  def: { name: "finance_stripe__list_refunds", description: "Liste over refusjoner", input_schema: { type: "object", properties: {} } },
  tool_id: "finance_stripe", action: "list_refunds"
} as unknown as MeshToolMapping;
const LIMITS = { max_tools_per_round: 30, max_schema_tokens: 100_000, max_rounds: 6, max_calls_per_round: 8, max_total_calls: 30 };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix15uttrekk-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix15_uttrekk LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix15_uttrekk;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX15','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix15_uttrekk", password: "pw2" });
  embeddings = new LocalHashEmbedding();
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  retriever = new MemoryRetriever(app, embeddings);
  confirmations = new ConfirmationStore(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

type Adapter = ModelProviderAdapter & { requests: ModelRequest[] };
type Step = { tool: string; args: Record<string, unknown> };

/** Chat: gjør kallene i `script` og svarer så med tekst. Uttrekk (`structured_schema`): ett faktum lik eierens melding, så det spores til eierens ord. */
function adapter(name: string, model: string, script: () => Step[], up: () => boolean, facts = true): Adapter {
  const requests: ModelRequest[] = [];
  const next = (req: ModelRequest): ModelResult => {
    requests.push(JSON.parse(JSON.stringify(req)) as ModelRequest);
    const usage = { input_tokens: 1, output_tokens: 1 };
    if (req.structured_schema !== undefined) {
      const said = String(req.messages[0]?.content ?? "");
      const candidates = facts ? [{ type: "preference", subject: `eieren.${name}.${requests.length}`, content: said, confidence: 0.95 }] : [];
      return { text: "", structured_output: { candidates }, provider: name, model, usage, latency_ms: 1 } as unknown as ModelResult;
    }
    const step = req.tools === undefined ? undefined : script()[req.tool_exchanges?.length ?? 0];
    if (step) {
      const call: ToolCallRequest = { tool_call_id: `c-${requests.length}`, tool_name: step.tool, arguments: step.args, provider: name, model };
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

const session = async (id: string): Promise<IdentityContext> => {
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','dev-uttrekk')", [id, TENANT, OWNER]);
  return identityFor(id);
};

interface TurnOptions {
  guard?: boolean;
  route?: boolean;
  localUp?: boolean;
  cloudUp?: boolean;
  script?: Step[];
  /** Minneblokken retrieveren ville gitt turen. */
  meta?: { text: string; spaces: string[]; sensitivities: string[] };
  /** Verktøyutvalget: `finance` = den ekte `selectSurfaceTools` over et finansverktøy og minnesøket; ellers minnesøket alene. */
  select?: "finance";
  /** `unconfigured`: forslagsutvalget finnes, men rådet gjør det ikke. */
  council?: boolean | "unconfigured";
  contextThrows?: boolean;
  /** Uttrekket gir ingen fakta (bare episoden lagres). */
  noFacts?: boolean;
}

interface Turn {
  cloud: Adapter;
  local: Adapter;
  /** Nivået hvert uttrekk-kall ble rutet med (`CompleteInput.sensitivity`). */
  levels: Array<string | undefined>;
  ingests: Array<MemoryIngestOptions | undefined>;
  councilLevels: Array<string | undefined>;
  logged: string[];
  failed: boolean;
}

/** ÉN tur gjennom den ekte samtalemotoren, og uttrekket den starter (ventet på). */
async function runTurn(identity: IdentityContext, text: string, options: TurnOptions = {}): Promise<Turn> {
  const logged: string[] = [];
  const spies = [vi.spyOn(console, "log").mockImplementation((line: unknown) => { logged.push(String(line)); }), vi.spyOn(console, "error").mockImplementation(() => undefined), vi.spyOn(console, "warn").mockImplementation(() => undefined)];
  try {
    const script = options.script ?? [];
    const cloud = adapter("anthropic", ROUTE.model, () => script, () => options.cloudUp ?? true, !options.noFacts);
    const local = adapter("gemma_local", "llama3.1:8b", () => script, () => options.localUp ?? true, !options.noFacts);
    const gateway = new ModelGateway({ pool: fakeCostPool(), trace: new MemoryTraceSink(), providers: [cloud, local] });
    const levels: Array<string | undefined> = [];
    const writer = new MemoryWriter(app, embeddings, new LlmExtractionAdapter({ complete: async (input: CompleteInput) => { levels.push(input.sensitivity); return gateway.complete(input); } }), policy);
    const real = createMemoryIngest(writer);
    const ingests: Array<MemoryIngestOptions | undefined> = [];
    const pending: Array<Promise<unknown>> = [];
    const toolGateway = new ToolGateway(app, policy, { name: "test", async get(ref: string) { return `value-for-${ref}`; } });
    for (const tool of [...memoryToolDefinitions(new MemorySearchTransport(retriever, writer)), STATUS_TOOL]) toolGateway.register(tool);
    const manifest = buildToolManifest(toolGateway.list());
    const councilLevels: Array<string | undefined> = [];
    const messages = new MessageStore(app);
    const contextBuilder = new ContextBuilder(app);
    const meta = options.meta ?? { text: "", spaces: [], sensitivities: [] };
    const engine = new ConversationEngine({
      messages, gateway,
      context: options.contextThrows ? { build: async () => { throw new Error("kontekst-feil"); } } as unknown as ContextBuilder : contextBuilder,
      tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
      memory: {
        contextFor: async () => meta.text,
        contextWithMeta: async () => meta,
        ingest: (who: IdentityContext, said: string, opts?: MemoryIngestOptions) => {
          ingests.push(opts);
          const done = real(who, said, opts);
          pending.push(done.catch(() => undefined));
          return done;
        }
      } as never,
      ...(options.guard ? { restrictedContextGuard: true } : {}),
      ...(options.route ? { toolTurnRoute: ROUTE } : {}),
      ...(options.council === true ? {
        council: {
          run: async (input: { sensitivity?: string }) => {
            councilLevels.push(input.sensitivity);
            return { council_id: "council-15", decision: "Rådets vurdering", consensus_status: "CONSENSUS", supporting_models: ["gemma_local"], dissenting_models: [], key_evidence: [], key_disagreements: [], risk_summary: "", confidence: 80, recommended_action: "", provenance: { council_id: "council-15" } };
          }
        } as never
      } : {}),
      ...(options.council ? { councilProposals: { actionsFor: () => ({ actions: [], min_sensitivity: SECRET }), submit: async () => ({ ok: false, reason: "confirmation_unavailable" }) } as never } : {}),
      tools: {
        definitions: surface.map((m) => m.def),
        executorFor: (who: IdentityContext, turn?: TurnContext) => new MeshToolExecutor(toolGateway, who, 20_000, surface, turn, { manifest, confirmations }),
        select: options.select === "finance"
          ? ({ surface: sf, text: said, recent_owner_messages }: { surface: Parameters<typeof selectSurfaceTools>[0]; text: string; recent_owner_messages?: ReadonlyArray<string> }) => {
              const s = selectSurfaceTools(sf, said, [financeMapping, ...surface], { recent_owner_messages: recent_owner_messages ?? [] });
              return { definitions: s.selected.map((m) => m.def), tool_ids: s.selected.map((m) => m.tool_id), limits: s.limits, ...(s.min_sensitivity ? { min_sensitivity: s.min_sensitivity } : {}) };
            }
          : () => ({ definitions: surface.map((m) => m.def), tool_ids: surface.map((m) => m.tool_id), limits: LIMITS })
      }
    });
    let failed = false;
    try {
      await engine.handle(identity, text);
    } catch {
      failed = true;
    }
    await vi.waitFor(() => expect(ingests.length).toBe(1), { timeout: 10_000, interval: 20 });
    await Promise.all(pending);
    return { cloud, local, levels, ingests, councilLevels, logged, failed };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const stored = async (needle: string): Promise<{ items: string[]; episodes: string[] }> => ({
  items: (await admin.query("SELECT sensitivity FROM memory_items WHERE tenant_id = $1 AND position($2 in content) > 0 ORDER BY created_at", [TENANT, needle])).rows.map((r) => (r as { sensitivity: string }).sensitivity),
  episodes: (await admin.query("SELECT sensitivity FROM memory_episodes WHERE tenant_id = $1 AND position($2 in content) > 0", [TENANT, needle])).rows.map((r) => (r as { sensitivity: string }).sensitivity)
});
const extractionsIn = (a: Adapter): ModelRequest[] => a.requests.filter((r) => r.structured_schema !== undefined);
/** En levert jobb med begrenset innhold, lagret slik leveringen lagrer den (innholdet har ingen ord klassifisereren kjenner). */
const deliverRestrictedJob = async (identity: IdentityContext): Promise<void> => {
  await new MessageStore(app).save(identity, "assistant", "Bakgrunnsjobben «Ukerapport» er ferdig: alt gikk bra.", { restricted: true, taint: { sources: ["tasks.job_delivery"] } });
};
const chatter = async (identity: IdentityContext, pairs: number): Promise<void> => {
  const messages = new MessageStore(app);
  for (let i = 0; i < pairs; i++) {
    await messages.save(identity, "user", `Hva skjedde i dag, runde ${i}?`);
    await messages.save(identity, "assistant", `Ingenting spesielt, runde ${i}.`);
  }
};

const FINANCE = (marker: string): string => `Husk at refusjonene i Stripe følges opp på fredag, ${marker}.`;

describe("turens nivå følger med til minneuttrekket (standardoppsett, vakten av)", () => {
  it("finansverktøy valgt for turen: uttrekket går aldri til en skymodell selv når den lokale er nede", async () => {
    const identity = await session("s15-finans-nede");
    const turn = await runTurn(identity, FINANCE("merke-nede"), { select: "finance", localUp: false });
    expect(extractionsIn(turn.cloud)).toEqual([]);
    expect(turn.levels).toEqual([SECRET]);
  });

  it("finansverktøy valgt for turen: faktumet og episoden lagres som special", async () => {
    const identity = await session("s15-finans");
    const turn = await runTurn(identity, FINANCE("merke-finans"), { select: "finance" });
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.local)).toHaveLength(1);
    expect(await stored("merke-finans")).toEqual({ items: ["special"], episodes: ["special"] });
  });

  it("et særlig sensitivt minne i konteksten", async () => {
    const identity = await session("s15-minne");
    const turn = await runTurn(identity, "Husk at møtet er flyttet til fredag, merke-minne.", { meta: { text: "- (minne) en privat ting", spaces: ["personal"], sensitivities: ["special"] } });
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.cloud)).toEqual([]);
    expect(await stored("merke-minne")).toEqual({ items: ["special"], episodes: ["special"] });
  });

  it("innlimt tekst når historikken gjør turen SECRET_RESTRICTED (de siste turene følger ikke med, men nivået gjør det)", async () => {
    const identity = await session("s15-limt");
    const messages = new MessageStore(app);
    await messages.save(identity, "user", "Jeg fikk diagnosen migrene i går.");
    await messages.save(identity, "assistant", "Det var leit å høre.");
    const turn = await runTurn(identity, "Fra: noen\nEmne: møte\nMøtet er flyttet til fredag, merke-limt.");
    expect(turn.ingests[0]).toMatchObject({ pasted: true, recent_turns: [] });
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.cloud)).toEqual([]);
  });

  it("et særlig sensitivt verktøytreff en lokal modell har lest i turen", async () => {
    const identity = await session("s15-treff");
    const writer = new MemoryWriter(app, embeddings, new LlmExtractionAdapter({ complete: async () => ({ text: "", structured_output: { candidates: [] } }) }), policy);
    await writer.propose(identity, { subject: "eieren.kveld", content: "Eieren drikker kamille om kvelden", owner_stated: true, sensitivity_floor: "special" });
    const turn = await runTurn(identity, "Husk at jeg legger meg tidlig om kvelden, merke-treff.", { script: [{ tool: searchName, args: { query: "kamille kveld" } }] });
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.cloud)).toEqual([]);
    expect(await stored("merke-treff")).toMatchObject({ items: ["special"] });
  });

  it("rådet låst til lokale modeller av forslagsutvalget", async () => {
    const identity = await session("s15-raad");
    const turn = await runTurn(identity, "Bruk AI-rådet: husk at vi flytter møtet til fredag, merke-raad.", { council: true });
    expect(turn.councilLevels).toEqual([SECRET]);
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.cloud)).toEqual([]);
    expect(await stored("merke-raad")).toMatchObject({ items: ["special"] });
  });

  it("forslagsutvalget krever lokale modeller, men rådet er ikke konfigurert: uttrekket holder seg lokalt likevel", async () => {
    const identity = await session("s15-uten-raad");
    const turn = await runTurn(identity, "Bruk AI-rådet: husk at vi flytter møtet til fredag, merke-uten-raad.", { council: "unconfigured" });
    expect(turn.councilLevels).toEqual([]);
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.cloud)).toEqual([]);
    expect(await stored("merke-uten-raad")).toMatchObject({ items: ["special"] });
  });

  it("uttrekket gir ingen fakta: episoden fra en begrenset tur lagres likevel som special", async () => {
    const identity = await session("s15-bare-episode");
    await runTurn(identity, "Møtet er flyttet til fredag, merke-bare.", { meta: { text: "- (minne) en privat ting", spaces: ["personal"], sensitivities: ["special"] }, noFacts: true });
    expect(await stored("merke-bare")).toEqual({ items: [], episodes: ["special"] });
    const audit = await admin.query("SELECT payload->>'sensitivity' AS level FROM audit_events WHERE tenant_id = $1 AND session_id = $2 AND type = 'memory.episode'", [TENANT, identity.session_id]);
    expect(audit.rows).toEqual([{ level: "special" }]);
  });

  it("samme ytring først i en vanlig og så i en begrenset tur: den eksisterende episoden heves", async () => {
    const identity = await session("s15-igjen");
    const text = "Møtet er flyttet til fredag, merke-igjen.";
    await runTurn(identity, text, { noFacts: true });
    expect(await stored("merke-igjen")).toEqual({ items: [], episodes: ["normal"] });
    await runTurn(identity, text, { meta: { text: "- (minne) en privat ting", spaces: ["personal"], sensitivities: ["special"] }, noFacts: true });
    expect(await stored("merke-igjen")).toEqual({ items: [], episodes: ["special"] });
  });

  it("finansverktøy arvet fra en eldre melding låser turen, skyvarianten svarer: uttrekket holder turens nivå", async () => {
    const identity = await session("s15-arvet");
    const messages = new MessageStore(app);
    for (const [said, answer] of [["Hvor mye gjeld har jeg i Stripe?", "Her er oversikten."], ["hva kan du gjøre akkurat nå?", "Litt av hvert."], ["takk skal du ha", "Bare hyggelig."]]) {
      await messages.save(identity, "user", said!);
      await messages.save(identity, "assistant", answer!);
    }
    const turn = await runTurn(identity, "og hva tenker du, merke-arvet?", { select: "finance", route: true });
    expect(turn.logged.join("\n")).toContain("q51_cloud_variant_without_sensitive_messages");
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.cloud)).toEqual([]);
  });

  it("turen feilet før nivået var avgjort: strengest", async () => {
    const identity = await session("s15-feil");
    const turn = await runTurn(identity, "Husk at møtet er flyttet til fredag, merke-feil.", { contextThrows: true });
    expect(turn.failed).toBe(true);
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.cloud)).toEqual([]);
  });

  it("vakten på: faktumet fra en låst tur lagres også som special", async () => {
    const identity = await session("s15-vakt");
    const turn = await runTurn(identity, FINANCE("merke-vakt"), { select: "finance", guard: true });
    expect(turn.levels).toEqual([SECRET]);
    expect(await stored("merke-vakt")).toEqual({ items: ["special"], episodes: ["special"] });
  });

  it("vakten på: en tur som feilet etter at nivået var avgjort regnes som SECRET_RESTRICTED (turen kan ha rukket å lese noe den ikke fikk merket)", async () => {
    const identity = await session("s15-vakt-feil");
    const turn = await runTurn(identity, "Husk at møtet er flyttet til fredag, merke-vakt-feil.", { guard: true, localUp: false, cloudUp: false });
    expect(turn.failed).toBe(true);
    expect(turn.ingests[0]).toMatchObject({ min_sensitivity: SECRET });
    expect(turn.ingests[0]).not.toHaveProperty("sensitivity_floor");
    expect(turn.levels).toEqual([SECRET]);
  });

  /** En merket rad blant de siste, uten ord klassifisereren kjenner: skyvarianten utelater den, og uttrekket (som får de siste turene) må holde seg lokalt. */
  const markedRows = async (identity: IdentityContext): Promise<void> => {
    const messages = new MessageStore(app);
    await messages.save(identity, "user", "Den fra i går, merke-forrige.", { restricted: true });
    await messages.save(identity, "assistant", "Notert.", { restricted: true });
  };

  it("merkede rader i historikken og skyvarianten svarer: uttrekket går aldri til en skymodell", async () => {
    const identity = await session("s15-merket");
    await markedRows(identity);
    const turn = await runTurn(identity, "Husk at møtet er flyttet til fredag, merke-merket.", { guard: true, route: true, localUp: false });
    expect(turn.logged.join("\n")).toContain("q51_cloud_variant_without_sensitive_messages");
    expect(turn.levels).toEqual([SECRET]);
    expect(extractionsIn(turn.cloud)).toEqual([]);
    expect(JSON.stringify(turn.cloud.requests)).not.toContain("merke-forrige");
  });

  it("samme tur med lokal modell oppe: turen selv er ikke begrenset, så faktumet lagres som før (samme regel som `memory.propose`)", async () => {
    const identity = await session("s15-merket-lokal");
    await markedRows(identity);
    const turn = await runTurn(identity, "Husk at møtet er flyttet til fredag, merke-sky.", { guard: true, route: true });
    expect(turn.levels).toEqual([SECRET]);
    expect(turn.ingests[0]).not.toHaveProperty("sensitivity_floor");
    expect(await stored("merke-sky")).toEqual({ items: ["normal"], episodes: ["normal"] });
  });
});

describe("vanlige turer er uendret", () => {
  it("en ufarlig tur: samme valg til uttrekket som før, og faktumet lagres som før", async () => {
    const identity = await session("s15-ufarlig");
    const turn = await runTurn(identity, "Husk at møtet er flyttet til fredag, merke-vanlig.");
    expect(Object.keys(turn.ingests[0] ?? {}).sort()).toEqual(["pasted", "recent_turns"]);
    expect(turn.levels).toEqual(["PRIVATE"]);
    expect(await stored("merke-vanlig")).toEqual({ items: ["normal"], episodes: ["normal"] });
  });

  it("en begrenset levering turen ikke tar med (eldre enn D-384-vinduet) endrer ingenting", async () => {
    const identity = await session("s15-eldre");
    await deliverRestrictedJob(identity);
    await chatter(identity, 3);
    const turn = await runTurn(identity, "Husk at rapporten skal gås gjennom på fredag, merke-eldre.");
    expect(Object.keys(turn.ingests[0] ?? {}).sort()).toEqual(["pasted", "recent_turns"]);
    expect(turn.levels).toEqual(["PRIVATE"]);
    expect(await stored("merke-eldre")).toEqual({ items: ["normal"], episodes: ["normal"] });
  });

  it("en tur som feiler ETTER at nivået var avgjort beholder sitt nivå", async () => {
    const identity = await session("s15-modellfeil");
    const turn = await runTurn(identity, "Husk at møtet er flyttet til fredag, merke-modellfeil.", { localUp: false, cloudUp: false });
    expect(turn.failed).toBe(true);
    expect(turn.ingests[0]).not.toHaveProperty("sensitivity_floor");
    expect(turn.ingests[0]).not.toHaveProperty("min_sensitivity");
  });
});
