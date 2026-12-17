import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { withTenantTransaction, writeAudit } from "@jarvis/core";
import { LocalHashEmbedding, MemoryRetriever } from "@jarvis/memory";
import { JsonlTraceSink, LangfuseTraceSink, MemoryTraceSink, ModelGateway, type TraceSpan } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelResult } from "@jarvis/provider-adapters";
import { MemorySearchTransport, ToolGateway, memoryToolDefinitions, type SecretProvider, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";
import { seedTenant, startVisionDb, type VisionDb } from "../../../modules/vision/test/support/harness.ts";
import { captureConsole, type LogCapture } from "../../../modules/core/test/support/mc8b-log-capture.ts";
import { tok } from "../../../modules/core/test/support/secret-fixtures.ts";

/**
 * WP-MC8b DA5: LOGG- OG SPORBEVIS over representative flyter med EKTE tjenester mot embedded Postgres, med en fanget `console` (se `support/mc8b-log-capture.ts`) som fake sink.
 *
 * Org A kjører flyter med en syntetisk hemmelighetsform (bygget sammensatt ved kjøring) og en syntetisk personopplysning (e-post på `example.test`) i forespørselen, i feilteksten fra en transport og fra en
 * modell-leverandør. Beviset er IKKE bare at resultatet er rent, men at ingenting av det havner NOEN STEDER det ikke skal:
 *  - ORG-MERKING: hver audit-rad flytene skriver har tenant A, og B ser ingen av dem (RLS) - `audit_events` er org-eid.
 *  - HEMMELIGHETER: etter hver flyt skannes HVER tabell i databasen (`row::text`) etter hemmelighetsverdien; ingen tabell skal ha den. Konsollen, resultatet, sporene (minne, JSONL, Langfuse-kroppen) skal heller ikke ha den.
 *  - MINIMERING: sporene bærer kun kontrollerte felt (tenant, kode, tall); verken prompt, svartekst, søketekst eller personopplysning. Langfuse-kroppens nøkkelsett er pinnet.
 *  - PERSONOPPLYSNING: den skal ikke i konsollen, og der den lagres (revisjon/ledger) kun i rader merket med org A.
 * Kontrolltester viser at fangsten og tabellskanningen faktisk ser en plantet verdi (ellers er «ingenting funnet» tomt). FUNN: se «ÆRLIGE FUNN» nederst (det som ikke kan lukkes her er fryst som DEFERRED i `config/security/log-sink-baseline.json`).
 */
const A = "mc8b-log-a";
const B = "mc8b-log-b";
const PII_EMAIL = "syntetia.testesen@example.test";
const secrets: SecretProvider = { name: "test", async get() { return "secret"; } };
const embedding = new LocalHashEmbedding();

let db: VisionDb;
let gateway: ToolGateway;
let failingGateway: ToolGateway;
let logs: LogCapture;
let startedAt = "";

const ownerOf = (tenant: string): string => `${tenant}-owner`;
function identity(tenant: string): IdentityContext {
  return { person_id: ownerOf(tenant), tenant_id: tenant, memory_space_id: "personal", session_id: `sess-${tenant}`, device_id: `dev-${tenant}`, channel: "web", auth_strength: "active" };
}
const record = (shape: z.ZodRawShape) => z.object(shape).strict() as unknown as z.ZodType<Record<string, JsonValue>>;

/** Hver tabell (superuser, RLS omgått) hvor en rad inneholder `needle` som tekst. Tom liste = verdien er ikke lagret noe sted. */
async function tablesHolding(needle: string): Promise<string[]> {
  const tables = ((await db.admin.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`)).rows as Array<{ table_name: string }>).map((r) => r.table_name);
  const found: string[] = [];
  for (const table of tables) {
    const res = await db.admin.query(`SELECT count(*)::int AS n FROM public."${table}" AS r WHERE r::text LIKE $1`, [`%${needle}%`]);
    if ((res.rows[0] as { n: number }).n > 0) found.push(table);
  }
  return found;
}

/** Rader som inneholder `needle` OG tilhører en annen tenant enn `tenant` (kun tabeller med `tenant_id`). */
async function foreignRowsHolding(needle: string, tenant: string): Promise<string[]> {
  const tables = ((await db.admin.query(`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id' ORDER BY 1`)).rows as Array<{ table_name: string }>).map((r) => r.table_name);
  const found: string[] = [];
  for (const table of tables) {
    const res = await db.admin.query(`SELECT count(*)::int AS n FROM public."${table}" AS r WHERE r::text LIKE $1 AND r.tenant_id <> $2`, [`%${needle}%`, tenant]);
    if ((res.rows[0] as { n: number }).n > 0) found.push(table);
  }
  return found;
}

/** En ModelGateway med ekte klasse og en fake pool (kostnadsrader fanges), og en leverandør som lykkes eller kaster en feil med hemmelighet i teksten. */
function modelStack(adapter: ModelProviderAdapter): { gateway: ModelGateway; trace: MemoryTraceSink; costRows: unknown[][] } {
  const costRows: unknown[][] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      if (typeof sql === "string" && sql.includes("FROM cost_events")) return { rows: [{ spent: 0 }] };
      if (typeof sql === "string" && sql.includes("INSERT INTO cost_events") && params) costRows.push(params);
      return { rows: [] };
    },
    release: () => undefined
  };
  const pool = { connect: async () => client, query: client.query } as unknown as pg.Pool;
  const trace = new MemoryTraceSink();
  return { gateway: new ModelGateway({ pool, trace, providers: [adapter] }), trace, costRows };
}
const okAdapter = (text: string): ModelProviderAdapter => ({
  name: "kimi", model: "kimi-k3", available: () => true,
  complete: async (): Promise<ModelResult> => ({ text, usage: { input_tokens: 12, output_tokens: 5 }, provider: "kimi", model: "kimi-k3", finish_reason: "stop" })
});
const failingAdapter = (message: string): ModelProviderAdapter => ({
  name: "kimi", model: "kimi-k3", available: () => true,
  complete: async (): Promise<ModelResult> => { throw new Error(message); }
});

beforeAll(async () => {
  startedAt = new Date().toISOString();
  db = await startVisionDb("mc8blog");
  await seedTenant(db, A);
  await seedTenant(db, B);
  const policy = (): PolicyGateway => new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  gateway = new ToolGateway(db.app, policy(), secrets);
  for (const tool of memoryToolDefinitions(new MemorySearchTransport(new MemoryRetriever(db.app, embedding)))) gateway.register(tool);
  // En ÅRLIG verktøydefinisjon (samme felt som memory.search) hvis transport feiler med hemmelighet og personopplysning i feilteksten.
  const throwing: ToolTransport = {
    invoke: async () => {
      throw new Error(`upstream rejected credential ${tok.stripe()} for ${PII_EMAIL}`);
    }
  };
  const probe: ToolDefinition = {
    tool_id: "memory", action: "search", description: "Feilende transport (test)", input_schema: record({ query: z.string().min(1), limit: z.number().min(1).max(20).optional() }),
    capability_class: "A", scopes: ["memory.read"], reversible: true, rollback_procedure: "ingen (lesing)", idempotent_external: true, credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN",
    output_trust: "internal", transport: throwing, timeout_ms: 5_000, rate_limit_per_minute: 30
  };
  failingGateway = new ToolGateway(db.app, policy(), secrets);
  failingGateway.register(probe);
}, 240_000);

afterAll(async () => {
  logs?.stop();
  await db?.stop();
});

afterEach(() => {
  logs?.stop();
});

describe("kontroll: fangsten og tabellskanningen er ikke tomme", () => {
  it("en plantet verdi finnes i konsollfangsten, og en plantet rad finnes i tabellskanningen (ellers beviser «ingenting funnet» ingenting)", async () => {
    logs = captureConsole();
    const planted = tok.github(31);
    console.error(JSON.stringify({ msg: "planted", value: planted }));
    console.warn(new Error(`planted error ${planted}`));
    expect(logs.leaks([planted]).length).toBe(2);
    expect(logs.events().some((e) => e["msg"] === "planted")).toBe(true);
    logs.stop();

    await db.admin.query(`INSERT INTO audit_events (tenant_id, person_id, type, decision, reason, payload) VALUES ($1, $2, 'mc8b_log_plant', 'ALLOW', $3, '{}'::jsonb)`, [A, ownerOf(A), `planted ${planted}`]);
    expect(await tablesHolding(planted)).toEqual(["audit_events"]);
    expect(await foreignRowsHolding(planted, B)).toEqual(["audit_events"]); // en rad merket A er «fremmed» sett fra B
    expect(await foreignRowsHolding(planted, A)).toEqual([]);
    await db.admin.query(`DELETE FROM audit_events WHERE type = 'mc8b_log_plant'`).catch(() => undefined); // append-only trigger kan avvise; raden er uansett merket A
  });
});

describe("L1: audit-skriveren (én skriver for audit_events) merker org og redigerer hemmeligheter", () => {
  it("hemmelighet i reason og i nyttelasten (også under et hemmelig nøkkelnavn) lagres aldri; raden er merket A, og B ser den ikke", async () => {
    logs = captureConsole();
    const reasonSecret = tok.github(11);
    const payloadSecret = tok.anthropic();
    const nestedSecret = tok.stripe();
    await withTenantTransaction(db.app, A, (client) =>
      writeAudit(client, { tenant_id: A, person_id: ownerOf(A) }, {
        type: "mc8b_log_probe", decision: "ALLOW", reason: `fikk ${reasonSecret} for ${PII_EMAIL}`,
        payload: { note: `Authorization: Bearer ${payloadSecret}`, nested: { api_key: nestedSecret }, count: 3 }
      })
    );
    const rows = (await db.admin.query(`SELECT tenant_id, person_id, reason, payload::text AS payload FROM audit_events WHERE type = 'mc8b_log_probe'`)).rows as Array<{ tenant_id: string; person_id: string; reason: string; payload: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tenant_id).toBe(A);
    expect(rows[0]?.person_id).toBe(ownerOf(A));
    for (const secret of [reasonSecret, payloadSecret, nestedSecret]) {
      expect(rows[0]?.reason, "reason").not.toContain(secret);
      expect(rows[0]?.payload, "payload").not.toContain(secret);
      expect(await tablesHolding(secret), "ingen tabell har verdien").toEqual([]);
    }
    expect(JSON.parse(rows[0]?.payload ?? "{}") as Record<string, unknown>).toHaveProperty("secret_redacted");
    expect(JSON.parse(rows[0]?.payload ?? "{}") as { count: number }).toMatchObject({ count: 3 }); // ikke-hemmelige felt er uendret (ingen overredigering)
    // org-merking: A ser raden, B ser ingen
    const count = async (tenant: string): Promise<number> => withTenantTransaction(db.app, tenant, async (c) => Number(((await c.query(`SELECT count(*) AS n FROM audit_events WHERE type = 'mc8b_log_probe'`)).rows[0] as { n: string }).n));
    expect(await count(A)).toBe(1);
    expect(await count(B)).toBe(0);
    expect(logs.leaks([reasonSecret, payloadSecret, nestedSecret])).toEqual([]);
  });

  it("en nyttelast med en getter som kaster (med hemmelighet i feilteksten) gir en ren rad merket A og ingen lekkasje til konsollen", async () => {
    logs = captureConsole();
    const getterSecret = tok.openai();
    const payload: Record<string, unknown> = { count: 2 };
    Object.defineProperty(payload, "boom", { enumerable: true, get(): never { throw new Error(`getter feilet med ${getterSecret} for ${PII_EMAIL}`); } });
    await withTenantTransaction(db.app, A, (client) => writeAudit(client, { tenant_id: A, person_id: ownerOf(A) }, { type: "mc8b_log_probe_getter", decision: "DENY", reason: "getter", payload }));
    const rows = (await db.admin.query(`SELECT tenant_id, payload::text AS payload FROM audit_events WHERE type = 'mc8b_log_probe_getter'`)).rows as Array<{ tenant_id: string; payload: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tenant_id).toBe(A);
    expect(rows[0]?.payload).not.toContain(getterSecret);
    expect(await tablesHolding(getterSecret)).toEqual([]);
    expect(logs.leaks([getterSecret, PII_EMAIL])).toEqual([]);
  });

  it("når redigeringen selv svikter (en `reason` hvis toString kaster): fail-closed rad uten verdien, og loggen har kun type og feilklasse (aldri meldingen)", async () => {
    logs = captureConsole();
    const throwSecret = tok.anthropic();
    const hostile = { toString(): never { throw new Error(`toString feilet med ${throwSecret} for ${PII_EMAIL}`); } } as unknown as string;
    await withTenantTransaction(db.app, A, (client) => writeAudit(client, { tenant_id: A, person_id: ownerOf(A) }, { type: "mc8b_log_probe_fail", decision: "DENY", reason: hostile, payload: { count: 2, note: `x ${throwSecret}` } }));
    const rows = (await db.admin.query(`SELECT tenant_id, reason, payload::text AS payload FROM audit_events WHERE type = 'mc8b_log_probe_fail'`)).rows as Array<{ tenant_id: string; reason: string | null; payload: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tenant_id).toBe(A);
    expect(rows[0]?.payload).not.toContain(throwSecret);
    expect(rows[0]?.reason ?? "").not.toContain(throwSecret);
    expect(await tablesHolding(throwSecret)).toEqual([]);
    expect(logs.leaks([throwSecret, PII_EMAIL])).toEqual([]);
    const failed = logs.events().filter((e) => e["msg"] === "audit_redaction_failed");
    expect(failed.length).toBeGreaterThanOrEqual(1);
    for (const event of failed) expect(Object.keys(event).sort()).toEqual(["error", "msg", "type"]); // kun type og feilklasse
  });
});

describe("L2: verktøykall gjennom EKTE ToolGateway (policy, ledger, revisjon) med hemmelighet og personopplysning i forespørselen", () => {
  it("suksess: søketekst med hemmelighet og e-post lagres ikke uredigert noe sted, og ligger ikke i konsollen", async () => {
    logs = captureConsole();
    const querySecret = tok.openai();
    const result = await gateway.execute({ identity: identity(A), tool_id: "memory", action: "search", parameters: { query: `${querySecret} ${PII_EMAIL}` }, idempotency_key: `log-${randomUUID()}` });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(querySecret);
    expect(await tablesHolding(querySecret), "ingen tabell har hemmelighetsverdien").toEqual([]);
    expect(await foreignRowsHolding(PII_EMAIL, A), "personopplysningen ligger kun i rader merket A").toEqual([]);
    expect(logs.leaks([querySecret, PII_EMAIL])).toEqual([]);
  });

  it("transportfeil med hemmelighet og e-post i feilteksten: resultat, ledger, revisjon og konsoll er fri for hemmeligheten, og alle rader er merket A", async () => {
    logs = captureConsole();
    const before = new Date().toISOString();
    const result = await failingGateway.execute({ identity: identity(A), tool_id: "memory", action: "search", parameters: { query: "kaffe" }, idempotency_key: `log-${randomUUID()}` });
    expect(result.ok).toBe(false);
    // hemmelighetsverdien bygges i transporten ved hvert kall; finn den fra feilteksten som ev. slapp gjennom ved å lete etter selve formen
    const shape = tok.stripe();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(shape);
    expect(await tablesHolding(shape), "ingen tabell har hemmelighetsverdien").toEqual([]);
    expect(logs.leaks([shape])).toEqual([]);
    // org-merking: ALLE audit-rader skrevet av flytene til nå er merket A (B har ikke gjort noe)
    const tenants = ((await db.admin.query(`SELECT DISTINCT tenant_id FROM audit_events WHERE at >= $1`, [startedAt])).rows as Array<{ tenant_id: string }>).map((r) => r.tenant_id);
    expect(tenants).toEqual([A]);
    // personopplysningen i feilteksten: hvis den lagres, så kun merket A (revisjonsrader er org-eide), og ALDRI i konsollen
    expect(await foreignRowsHolding(PII_EMAIL, A)).toEqual([]);
    expect(logs.leaks([PII_EMAIL])).toEqual([]);
    expect(before <= new Date().toISOString()).toBe(true);
  });

  it("B sine kall merkes B, og A sine rader er usynlige for B (RLS) også i ledger og revisjon", async () => {
    logs = captureConsole();
    const ok = await gateway.execute({ identity: identity(B), tool_id: "memory", action: "search", parameters: { query: "kaffe" }, idempotency_key: `log-${randomUUID()}` });
    expect(ok.ok).toBe(true);
    const tenants = ((await db.admin.query(`SELECT DISTINCT tenant_id FROM audit_events WHERE at >= $1 ORDER BY 1`, [startedAt])).rows as Array<{ tenant_id: string }>).map((r) => r.tenant_id);
    expect(tenants).toEqual([A, B]);
    const seenByB = await withTenantTransaction(db.app, B, async (c) => ((await c.query(`SELECT DISTINCT tenant_id FROM audit_events`)).rows as Array<{ tenant_id: string }>).map((r) => r.tenant_id));
    expect(seenByB).toEqual([B]);
    const execsSeenByB = await withTenantTransaction(db.app, B, async (c) => ((await c.query(`SELECT DISTINCT tenant_id FROM tool_executions`)).rows as Array<{ tenant_id: string }>).map((r) => r.tenant_id));
    expect(execsSeenByB.every((t) => t === B)).toBe(true);
  });
});

describe("L3: modellkall (ModelGateway) - spor og logger bærer kun kontrollerte felt og org A", () => {
  it("suksess: prompten (hemmelighet + e-post) og svarteksten finnes verken i spor, kostrader eller konsoll; sporene er merket A", async () => {
    logs = captureConsole();
    const promptSecret = tok.github(23);
    const { gateway: models, trace, costRows } = modelStack(okAdapter(`svar med ${PII_EMAIL}`));
    await models.complete({ tenant_id: A, session_id: `sess-${A}`, purpose: "CHAT", sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", provider: "kimi", request: { messages: [{ role: "user", content: `hjelp meg med ${promptSecret} og ${PII_EMAIL}` }] } });
    expect(trace.spans.length).toBeGreaterThan(0);
    for (const span of trace.spans) expect(span.tenant_id).toBe(A);
    const exported = JSON.stringify(trace.spans);
    for (const needle of [promptSecret, PII_EMAIL, "hjelp meg med", "svar med"]) expect(exported, needle).not.toContain(needle);
    expect(costRows.length).toBeGreaterThan(0);
    for (const params of costRows) expect(JSON.stringify(params)).not.toContain(promptSecret);
    expect(logs.leaks([promptSecret, PII_EMAIL])).toEqual([]);
  });

  it("leverandørfeil med hemmelighet i teksten: sporene og konsollen er rene (feilen går kun til kalleren)", async () => {
    logs = captureConsole();
    const adapterSecret = tok.jwt();
    const { gateway: models, trace } = modelStack(failingAdapter(`upstream sa: ${adapterSecret} for ${PII_EMAIL}`));
    await models.complete({ tenant_id: A, session_id: `sess-${A}`, purpose: "CHAT", sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", provider: "kimi", request: { messages: [{ role: "user", content: "hei" }] } }).catch(() => undefined);
    for (const span of trace.spans) expect(span.tenant_id).toBe(A);
    expect(JSON.stringify(trace.spans)).not.toContain(adapterSecret);
    // ÆRLIG GRENSE: modellgatewayen logger feilteksten fra en leverandør (`.message` kuttet til 120-200 tegn) på enkelte stier (rå console-kall i baselinen); hemmeligheten skal likevel ikke nå konsollen via de stiene dette kallet tar.
    expect(logs.leaks([adapterSecret])).toEqual([]);
  });
});

describe("L4: eksportsinkene (JSONL og Langfuse) sender kun kontrollerte felt og org-merkingen", () => {
  const span = (tenant: string): TraceSpan => ({
    trace_id: `trace-${randomUUID()}`, kind: "model_call", name: "kimi:kimi-k3", tenant_id: tenant, session_id: `sess-${tenant}`, task_id: "task-1", at: new Date().toISOString(), duration_ms: 42, cost_ore: 7,
    metadata: { usage: { input_tokens: 12, output_tokens: 5 }, router_mode: "single", outcome: "ok" }
  });

  it("JSONL-sporet: hver linje er merket med tenant, og en modellkall-flyt for A gir kun A-linjer uten innhold", async () => {
    const promptSecret = tok.github(41);
    const { gateway: models, trace } = modelStack(okAdapter("ok"));
    await models.complete({ tenant_id: A, purpose: "CHAT", sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", provider: "kimi", request: { messages: [{ role: "user", content: `prompt ${promptSecret} ${PII_EMAIL}` }] } });
    const dir = await mkdtemp(join(tmpdir(), "mc8b-trace-"));
    const file = join(dir, "traces.jsonl");
    const sink = new JsonlTraceSink(file);
    for (const s of trace.spans) await sink.record(s);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines.length).toBe(trace.spans.length);
    for (const line of lines) {
      const parsed = JSON.parse(line) as TraceSpan;
      expect(parsed.tenant_id).toBe(A);
      expect(line).not.toContain(promptSecret);
      expect(line).not.toContain(PII_EMAIL);
      expect(line).not.toContain("prompt ");
    }
  });

  it("Langfuse-kroppen har et pinnet nøkkelsett (ingen input/output), er merket med tenant, og bærer ikke metadata utover det som er sendt inn", async () => {
    const bodies: Array<{ batch: Array<{ type: string; body: Record<string, unknown> }> }> = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as (typeof bodies)[number]);
      return { ok: true, status: 200 };
    });
    try {
      await new LangfuseTraceSink("http://langfuse.example.test", "pk-test", "sk-test").record(span(A));
    } finally {
      vi.unstubAllGlobals();
    }
    expect(bodies).toHaveLength(1);
    const [traceCreate, spanCreate] = bodies[0]?.batch ?? [];
    expect(traceCreate?.type).toBe("trace-create");
    expect(spanCreate?.type).toBe("span-create");
    expect(Object.keys(traceCreate?.body ?? {}).sort()).toEqual(["id", "metadata", "name", "sessionId", "userId"]);
    expect(Object.keys(spanCreate?.body ?? {}).sort()).toEqual(["endTime", "id", "metadata", "name", "startTime", "traceId"]);
    expect(traceCreate?.body["userId"]).toBe(A);
    expect((traceCreate?.body["metadata"] as Record<string, unknown>)["tenant_id"]).toBe(A);
    expect(Object.keys(traceCreate?.body["metadata"] as Record<string, unknown>).sort()).toEqual(["cost_ore", "task_id", "tenant_id"]);
    expect((spanCreate?.body["metadata"] as Record<string, unknown>)["tenant_id"]).toBe(A);
    const wire = JSON.stringify(bodies);
    expect(wire).not.toMatch(/"(input|output|prompt|messages|content|text)"/);
  });
});

/**
 * ÆRLIGE FUNN (det som beviset IKKE dekker, og som er frosset i stedet for å bli påstått lukket):
 *  1. 84 `console.*`-kall i 39 produksjonsfiler skriver ut feiltekst uten redigerer (`config/security/log-sink-baseline.json`, DEFERRED, tall kun ned). Denne testen viser at de representative stiene ovenfor er rene; den kan ikke
 *     vise det for hver sti. Et pg-feilobjekt kan inneholde radverdier (`detail`), så `err.message` i en logg er en reell, ikke bare formell, risiko. Oppfølging: DX2.
 *  2. Personopplysninger i FEILTEKST fra en transport fanges av SEC2 bare når de ligner en hemmelighet; en e-postadresse er ingen hemmelighet. Testen over låser at de ikke havner i konsollen og kun i rader merket med org A.
 *  3. Sikkerhetshendelsesplanen (MC13a) er DORMANT; en violation-sink-hook dit er PARTIAL (se retrieval-registeret). Ekte Langfuse-mottak er ikke verifisert (krever Docker/NAS): kun kroppen vi sender er bevist.
 */
