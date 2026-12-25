import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue, OwnerConfig } from "@jarvis/contracts";
import { BUSINESS_INTERNAL_CREDENTIAL_REF, BusinessService, BusinessTransport, OpenLoopService, businessOpenLoopsSource, formatMoney, type BusinessOpenLoop } from "@jarvis/business";
import { ContextBuilder, MessageStore, PgApprovalStore, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { SpendService, SpendTransport } from "@jarvis/finance";
import { BudgetExceededError, BudgetGuard, MemoryTraceSink, ModelGateway, type BudgetConfig, type CompleteInput } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { mapOpenLoopToCandidate } from "@jarvis/situations";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { MeshToolExecutor, ToolGateway, allMeshTools, schedulerSource, type ToolInvocationContext, type ToolResult, type ToolTransport } from "@jarvis/tool-gateway";
import { ownerPredicate } from "../src/control-center/register.ts";
import { ConversationEngine } from "../src/conversation.ts";
import { ownerBriefReader } from "../src/owner.ts";
import { RunRateService, RunRateTransport } from "../src/run-rate.ts";
import { productionDefinitions } from "./support/production-registry.ts";
import { SF6_OWNER_PERSON, SF6_OWNER_TENANT, SF6_SUBJECTS, startRig, type Rig } from "./support/secfix6-harness.ts";

/**
 * WP-VIS1: kostnads- og vedlikeholdslesingene er eierens. Den EKTE `ToolGateway` (eier-bindingen som i `main.ts`), de ekte transportene og en ekte Postgres (app-rolle under RLS):
 *  A. `run_rate.get_cost_overview` og `list_connector_maintenance` nekter medlem, delegert identitet og eier-lignende identitet i en annen tenant, uansett inngang (gateway og chat-verktøyene), og eieren får samme rapport som før.
 *  B. `/runrate/query` svarer 403 `owner_only` for de samme, og 200 for eieren.
 *  C. Utgiftspostene (`finance_spend`): AI-leverandørkost (kopiert fra kostnadsledgeren) ses bare av eieren; øvrige utgifter i tenanten er uendret.
 *  D. Driftslinjene i den daglige briefen går kun til eierens egen, ikke-delegerte identitet.
 *  E. Skrivingene i utgiftsregisteret er eierens; et medlem får standardavslaget, også når et chat-kort godkjennes.
 *  F. Forpliktelser og anskaffelser koblet til AI-kost, og avvikene på dem, ses bare av eieren; avledet tekst (åpne sløyfer, situasjoner, briefer) har aldri AI-beløp eller navn.
 *  G. Budsjettstopp viser månedsforbruket kun til eieren (dagstaksmerknaden: `d432-tool-turn-day-cap`, delegerte jobber: `d449-delegated-tool-jobs-cloud`).
 *  H. Gatewayens kontekst til et verktøy uten `owner_aware` er uendret.
 * Ruten, chatten og prosessens sammensetning (`main.ts`) bevises i `secfix6-real-main`.
 */
const MEMBER = "person-sf6-member";
const ELSEWHERE = "tenant-sf6-elsewhere";
const CLOUD_MODEL = "vis1-skymodell";
const LOCAL_MODEL = "vis1-lokalmodell";
const MAINT_REASON = "vis1-vedlikeholdsnotat";
const CLOUD_ORE = 12_345;
const MARKETING_ORE = 5_000;

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let cloudRecordId = "";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-vis1-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const conn = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  adminPool = new pg.Pool({ ...conn, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_vis1 LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_vis1");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${SF6_OWNER_TENANT}','VIS1OWN','person'), ('${ELSEWHERE}','VIS1ELSE','person');
    INSERT INTO people (person_id, display_name) VALUES ('${SF6_OWNER_PERSON}','Eier'), ('${MEMBER}','Medlem');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${SF6_OWNER_PERSON}','${SF6_OWNER_TENANT}'), ('${MEMBER}','${SF6_OWNER_TENANT}'), ('${SF6_OWNER_PERSON}','${ELSEWHERE}');
  `);
  await adminPool.query(
    `INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model, purpose) VALUES
       ($1, 'model:anthropic', $2, 'anthropic', $3, 'CHAT'), ($1, 'model:ollama', 0, 'ollama', $4, 'BACKGROUND')`,
    [SF6_OWNER_TENANT, CLOUD_ORE, CLOUD_MODEL, LOCAL_MODEL]
  );
  await adminPool.query("INSERT INTO connector_maintenance_log (tenant_id, connector_id, event_kind, minutes, reason, recorded_by) VALUES ($1, 'github', 'manual_fix', 17, $2, 'test')", [SF6_OWNER_TENANT, MAINT_REASON]);
  appPool = new pg.Pool({ ...conn, user: "jarvis_vis1", password: "pw2" });
  appPool.on("error", () => undefined);
  // Utgiftspostene: AI-kostnaden kopieres av den EKTE synken (som den daglige sveipen), pluss en markedsføringspost som er eldre.
  await new SpendService(appPool).syncModelCost(SF6_OWNER_TENANT, "business");
  await adminPool.query(
    "INSERT INTO finance_spend_records (spend_record_id, tenant_id, source_family, source_record_id, occurred_at, amount_ore, category) VALUES ('vis1-sr-mkt', $1, 'marketing', 'vis1-mse', now() - interval '1 day', $2, 'marketing_spend')",
    [SF6_OWNER_TENANT, MARKETING_ORE]
  );
  await adminPool.query(`UPDATE finance_spend_records SET anomaly_flags = '["AMOUNT_DEVIATION"]'::jsonb WHERE tenant_id = $1 AND (spend_record_id = 'vis1-sr-mkt' OR source_model_or_service = $2)`, [SF6_OWNER_TENANT, CLOUD_MODEL]);
  cloudRecordId = String((await adminPool.query("SELECT spend_record_id FROM finance_spend_records WHERE source_model_or_service = $1", [CLOUD_MODEL])).rows[0]?.spend_record_id ?? "");
  expect(cloudRecordId).not.toBe("");
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const base: IdentityContext = {
  person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT, memory_space_id: "personal", session_id: "sess-vis1",
  device_id: "jarvis-web", channel: "web", auth_strength: "active"
};
const owner: IdentityContext = base;
const member: IdentityContext = { ...base, person_id: MEMBER };
const delegated: IdentityContext = { ...base, delegation_id: "deleg-vis1" };
const elsewhere: IdentityContext = { ...base, tenant_id: ELSEWHERE };
const NOT_OWNERS: ReadonlyArray<readonly [string, IdentityContext]> = [["medlem", member], ["delegert", delegated], ["annen tenant", elsewhere]];

/** Gatewayen med eier-binding akkurat som `main.ts`, de reelle produksjonsdefinisjonene og EKTE `run_rate`-/`finance_spend`-/`business`-transporter mot databasen (telles for å se at et avslag aldri når dem). */
function rig(overrides: Record<string, ToolTransport> = {}): { gateway: ToolGateway; invoked: string[] } {
  const invoked: string[] = [];
  const counted = (tool: string, inner: ToolTransport): ToolTransport => ({
    invoke: (action, parameters, credential, context, signal) => {
      invoked.push(`${tool}.${action}`);
      return inner.invoke(action, parameters, credential, context, signal);
    }
  });
  const real: Record<string, ToolTransport> = {
    run_rate: counted("run_rate", new RunRateTransport(new RunRateService(appPool))),
    finance_spend: counted("finance_spend", new SpendTransport(new SpendService(appPool))),
    business: counted("business", new BusinessTransport(new BusinessService(appPool), new OpenLoopService(appPool))),
    ...overrides
  };
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(appPool), killSwitch: new KillSwitch(),
    authority: { owner_person_id: SF6_OWNER_PERSON, owner_tenants: [SF6_OWNER_TENANT] }
  });
  const gateway = new ToolGateway(appPool, policy, { name: "test", async get() { return "secret"; } }, undefined, undefined, {
    credentialBinding: { owner_person_id: SF6_OWNER_PERSON, owner_tenants: [SF6_OWNER_TENANT], internalRefs: new Set([BUSINESS_INTERNAL_CREDENTIAL_REF]) }
  });
  for (const def of productionDefinitions()) gateway.register(real[def.tool_id] ? { ...def, transport: real[def.tool_id]! } : def);
  return { gateway, invoked };
}

const run = (gateway: ToolGateway, identity: IdentityContext, tool_id: string, action: string, parameters: Record<string, JsonValue> = {}) =>
  gateway.execute({ identity, tool_id, action, parameters, idempotency_key: `k-${randomUUID()}` });

/** Svaret fra et kall som skal lykkes (et avslag feller testen med årsaken). */
const success = async (result: Promise<ToolResult>): Promise<Extract<ToolResult, { ok: true }>> => {
  const r = await result;
  if (!r.ok) throw new Error(`uventet avslag: ${r.reason}`);
  return r;
};

const RUN_RATE_READS = ["get_cost_overview", "list_connector_maintenance"] as const;
/** Ingen tall, ingen leverandør-/modellnavn og ingen notattekst. */
const expectNoCost = (value: unknown, label: string): void => {
  const text = JSON.stringify(value);
  for (const secret of [CLOUD_MODEL, LOCAL_MODEL, MAINT_REASON, "anthropic", "ollama", String(CLOUD_ORE), "ai_api_cost", "model_cost", "_ore"]) expect(text, `${label}: ${secret}`).not.toContain(secret);
};

describe("A: run_rate-lesingene er eierens", () => {
  it("medlem, delegert identitet og eier-lignende identitet i en annen tenant får `owner_only` for begge lesingene, og ingen transport nås", async () => {
    const { gateway, invoked } = rig();
    for (const [label, who] of NOT_OWNERS) {
      for (const action of RUN_RATE_READS) {
        expect(await run(gateway, who, "run_rate", action), `${action} som ${label}`).toEqual({ ok: false, reason: "owner_only" });
      }
    }
    expect(invoked, "ingen transport er nådd").toEqual([]);
  });

  it("eieren får rapporten og vedlikeholdsloggen som før (samme innhold som tjenesten selv regner)", async () => {
    const { gateway } = rig();
    const direct = await new RunRateService(appPool).report(SF6_OWNER_TENANT);
    expect(direct.totals.last_30d_ore).toBe(CLOUD_ORE);
    const overview = await success(run(gateway, owner, "run_rate", "get_cost_overview"));
    const data = overview.data as unknown as typeof direct;
    expect({ ...data, as_of: "" }).toEqual({ ...direct, as_of: "" });
    expect(data.by_provider.map((p) => p.model)).toContain(CLOUD_MODEL);
    const maintenance = await success(run(gateway, owner, "run_rate", "list_connector_maintenance"));
    expect(maintenance.data).toEqual(direct.maintenance);
    expect(JSON.stringify(maintenance.data)).toContain(MAINT_REASON);
  });

  it("chat-verktøyene (den ekte `MeshToolExecutor`): medlemmet får `owner_only` uten tall eller navn, eieren får svaret", async () => {
    const { gateway } = rig();
    const mesh = allMeshTools(gateway);
    const names = mesh.map((m) => m.def.name).filter((n) => /run_rate__(get_cost_overview|list_connector_maintenance)$/.test(n));
    expect(names).toHaveLength(2);
    const call = (who: IdentityContext, tool_name: string) =>
      new MeshToolExecutor(gateway, who, 20_000, mesh).execute(
        { tool_call_id: `c-${randomUUID()}`, tool_name, arguments: {}, provider: "gemma_local", model: "gemma3:4b" },
        { tenant_id: who.tenant_id, idempotency_key: `k-${randomUUID()}` }
      );
    for (const tool_name of names) {
      const denied = await call(member, tool_name);
      expect(denied.success, tool_name).toBe(false);
      expect(denied.error_category, tool_name).toBe("owner_only");
      expectNoCost(denied.output, tool_name);
      expect((await call(owner, tool_name)).success, tool_name).toBe(true);
    }
  });
});

describe("B: /runrate/query (dashbordpanelet)", () => {
  let route: Rig;
  beforeAll(async () => {
    route = await startRig({ executive: { gateway: rig().gateway } }, {
      ...SF6_SUBJECTS,
      "owner-delegated": { person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT, auth_strength: "signed", channel: "web", delegation_id: "deleg-vis1" }
    });
  });
  afterAll(async () => { await route?.close(); });

  it("medlem, delegert identitet og annen tenant får 403 `tool_denied`/`owner_only` uten data", async () => {
    for (const token of ["member-signed", "member-active", "owner-delegated", "elsewhere-signed"]) {
      for (const action of RUN_RATE_READS) {
        const r = await route.post("/runrate/query", { grant_token: token, action });
        expect(r.status, `${action} ${token}`).toBe(403);
        expect(r.body, `${action} ${token}`).toMatchObject({ error: "tool_denied", reason: "owner_only" });
        expect(r.body, `${action} ${token}`).not.toHaveProperty("data");
        expectNoCost(r.body, `${action} ${token}`);
      }
    }
  });

  it("eieren får svaret (200) på web og tale", async () => {
    for (const token of ["owner-signed", "owner-voice"]) {
      const overview = await route.post("/runrate/query", { grant_token: token });
      expect(overview.status, JSON.stringify(overview.body)).toBe(200);
      expect(JSON.stringify(overview.body)).toContain(CLOUD_MODEL);
      const maintenance = await route.post("/runrate/query", { grant_token: token, action: "list_connector_maintenance" });
      expect(maintenance.status).toBe(200);
      expect(JSON.stringify(maintenance.body)).toContain(MAINT_REASON);
    }
  });
});

describe("C: utgiftspostene (finance_spend) - AI-leverandørkost er eierens, øvrige utgifter er uendret", () => {
  const spend = (identity: IdentityContext, action: string, parameters: Record<string, JsonValue> = {}) =>
    success(run(rig().gateway, identity, "finance_spend", action, { tenant_id: identity.tenant_id, ...parameters }));
  type Row = { source_family: string; source_model_or_service: string | null; spend_record_id: string; amount_ore: string };

  it("eier-merket gis kun til utgiftshandlingene som leser det", () => {
    expect(productionDefinitions().filter((d) => d.owner_aware === true).map((d) => `${d.tool_id}.${d.action}`).sort()).toEqual([
      "finance_spend.get_procurement_item", "finance_spend.get_recurring_commitment", "finance_spend.get_spend_record", "finance_spend.list_procurement_items",
      "finance_spend.list_recurring_commitments", "finance_spend.list_spend_records", "finance_spend.list_unresolved_spend_anomalies", "finance_spend.sync_internal_spend"
    ]);
  });

  it("eieren ser alt: AI-kostpostene med leverandør, modell og beløp, markedsføringsposten og begge avvikene", async () => {
    const list = await spend(owner, "list_spend_records");
    const rows = list.data as unknown as Row[];
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.source_model_or_service === CLOUD_MODEL)?.amount_ore).toBe(String(CLOUD_ORE));
    const single = await spend(owner, "get_spend_record", { spend_record_id: cloudRecordId });
    expect((single.data as unknown as Row).source_model_or_service).toBe(CLOUD_MODEL);
    const anomalies = (await spend(owner, "list_unresolved_spend_anomalies")).data as unknown as { spend_records: Row[] };
    expect(anomalies.spend_records.map((r) => r.source_family).sort()).toEqual(["marketing", "model_cost"]);
  });

  it("medlem og delegert identitet ser markedsføringsposten, aldri AI-kostpostene (liste, filter, enkeltoppslag og avvik)", async () => {
    for (const [label, who] of [["medlem", member], ["delegert", delegated]] as const) {
      const list = await spend(who, "list_spend_records");
      expect((list.data as unknown as Row[]).map((r) => r.source_family), label).toEqual(["marketing"]);
      expect(list.data, label).toHaveLength(1);
      expect((await spend(who, "list_spend_records", { source_family: "model_cost" })).data, label).toEqual([]);
      const single = await spend(who, "get_spend_record", { spend_record_id: cloudRecordId });
      expect(single.data, label).toBeNull();
      expect(single.external_id, label).toBeUndefined();
      expect(((await spend(who, "get_spend_record", { spend_record_id: "vis1-sr-mkt" })).data as unknown as Row).amount_ore, label).toBe(String(MARKETING_ORE));
      const anomalies = await spend(who, "list_unresolved_spend_anomalies");
      expect((anomalies.data as unknown as { spend_records: Row[] }).spend_records.map((r) => r.spend_record_id), label).toEqual(["vis1-sr-mkt"]);
      for (const result of [list, single, anomalies]) {
        const text = JSON.stringify(result);
        for (const secret of [CLOUD_MODEL, LOCAL_MODEL, "anthropic", String(CLOUD_ORE), "ai_api_cost", "model_cost"]) expect(text, `${label}: ${secret}`).not.toContain(secret);
      }
    }
  });

  it("filtreringen skjer før LIMIT: skjulte AI-poster tar aldri plassene til de øvrige", async () => {
    const own = (await spend(owner, "list_spend_records", { limit: 1 })).data as unknown as Row[];
    expect(own.map((r) => r.source_family)).toEqual(["model_cost"]);
    const other = (await spend(member, "list_spend_records", { limit: 1 })).data as unknown as Row[];
    expect(other.map((r) => r.spend_record_id)).toEqual(["vis1-sr-mkt"]);
  });

  it("synken: eieren får AI-kosttallene i svaret, et medlem får standardavslaget, og transporten gir uansett bare markedsføringstallene uten eier-merke", async () => {
    const forOwner = await spend(owner, "sync_internal_spend");
    expect(Object.keys(forOwner.data as object).sort()).toEqual(["marketing", "model_cost"]);
    expect(await run(rig().gateway, member, "finance_spend", "sync_internal_spend", { tenant_id: member.tenant_id })).toEqual({ ok: false, reason: "owner_only" });
    const direct = await new SpendTransport(new SpendService(appPool)).invoke("sync_internal_spend", { tenant_id: SF6_OWNER_TENANT });
    expect(Object.keys(direct.data as object)).toEqual(["marketing"]);
  });
});

describe("D: driftslinjene i den daglige briefen er eierens egne", () => {
  const ownerConfig = { owner_person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT } as OwnerConfig;
  const reader = ownerBriefReader(ownerConfig);
  const gaveUp = { job_name: "vis1-jobb", run_date: "2026-01-02", attempts: 3, completed_at: null, retry_after: null, last_error: "vis1-feil", past_day: true, claim_stale: false };

  it("kun eierens egen, ikke-delegerte identitet i eierens tenant leses for planleggerlinjene; andre får tom liste uten å lese databasen", async () => {
    let queries = 0;
    const source = schedulerSource({ query: async () => { queries += 1; return { rows: [gaveUp] }; } } as never, reader);
    for (const [label, who] of NOT_OWNERS) expect(await source.collect(who), label).toEqual([]);
    expect(queries, "ingen lesing for andre").toBe(0);
    expect((await source.collect(owner)).map((i) => i.ref)).toEqual(["vis1-jobb:2026-01-02"]);
    expect(queries).toBe(1);
  });

  it("`main.ts` gir planleggerkilden OG Claude-kredittlinjen nøyaktig denne leseren", () => {
    const main = readFileSync(resolve(import.meta.dirname, "../src/main.ts"), "utf8");
    expect(main).toContain("const ownerBriefVisibleTo = ownerBriefReader(owner);");
    expect(main).toContain("schedulerSource(pool, ownerBriefVisibleTo),");
    expect(main).toContain("visibleTo: ownerBriefVisibleTo })");
    expect(main.match(/schedulerSource\(/g) ?? []).toHaveLength(1);
  });
});

/** Parametre som består skjemaet for hver skrivehandling (id-ene finnes ikke: avslaget skal komme før transporten). */
const COMMITMENT = { vendor_name: "vis1-eleverandor", description: "vis1-eabonnement", cadence: "monthly", expected_amount_ore: 100, start_date: "2030-01-01" };
const PROCUREMENT = { vendor_name: "vis1-eleverandor", description: "vis1-einnkjop", expected_amount_ore: 101, expected_date: "2030-01-01" };
const SPEND_WRITES: ReadonlyArray<readonly [string, Record<string, JsonValue>]> = [
  ["create_recurring_commitment", COMMITMENT],
  ["update_recurring_commitment", { commitment_id: "vis1-finnes-ikke", description: "vis1-x" }],
  ["pause_recurring_commitment", { commitment_id: "vis1-finnes-ikke" }],
  ["resume_recurring_commitment", { commitment_id: "vis1-finnes-ikke" }],
  ["cancel_recurring_commitment", { commitment_id: "vis1-finnes-ikke" }],
  ["create_procurement_item", PROCUREMENT],
  ["update_procurement_item", { procurement_item_id: "vis1-finnes-ikke", expected_amount_ore: 102 }],
  ["cancel_procurement_item", { procurement_item_id: "vis1-finnes-ikke" }],
  ["sync_internal_spend", {}],
  ["run_spend_reconciliation", {}],
  ["run_spend_anomaly_detection", {}]
];
const registerRows = async (): Promise<unknown> =>
  (await adminPool.query("SELECT (SELECT count(*) FROM finance_recurring_commitments)::int AS c, (SELECT count(*) FROM finance_procurement_items)::int AS p, (SELECT count(*) FROM finance_spend_records)::int AS s")).rows[0];

describe("E: skrivingene i utgiftsregisteret er eierens", () => {
  it("hver skrivehandling er merket eier-kun (en ny skrivehandling uten merket feller testen)", () => {
    const writes = productionDefinitions().filter((d) => d.tool_id === "finance_spend" && d.capability_class !== "A");
    expect(writes.map((d) => d.action).sort()).toEqual(SPEND_WRITES.map(([action]) => action).sort());
    expect(writes.filter((d) => d.owner_only !== true).map((d) => d.action)).toEqual([]);
  });

  it("medlem, delegert identitet og annen tenant får standardavslaget for hver av dem, transporten nås aldri og registeret er uendret", async () => {
    const { gateway, invoked } = rig();
    const before = await registerRows();
    for (const [label, who] of NOT_OWNERS) {
      for (const [action, parameters] of SPEND_WRITES) {
        expect(await run(gateway, who, "finance_spend", action, { tenant_id: who.tenant_id, ...parameters }), `${action} som ${label}`).toEqual({ ok: false, reason: "owner_only" });
      }
    }
    expect(invoked, "ingen transport er nådd").toEqual([]);
    expect(await registerRows()).toEqual(before);
  });

  it("et chat-kort godkjent av et medlem utføres ikke (`/confirmations`: 409 `owner_only`), mens eierens kort utføres", async () => {
    const { gateway, invoked } = rig();
    const card = { confirmation_id: "vis1-kort", tool_id: "finance_spend", action: "create_procurement_item", parameters: { tenant_id: SF6_OWNER_TENANT, ...PROCUREMENT } };
    const confirmations = {
      peekPending: async () => card,
      approveAndTake: async () => card,
      recordResult: async () => undefined,
      listPending: async () => [],
      decide: async () => true
    };
    const route = await startRig({ executive: { gateway }, confirmations });
    const approve = (grant_token: string) => route.post("/confirmations", { grant_token, action: "decide", parameters: { confirmation_id: card.confirmation_id, decision: "approve" } });
    try {
      const denied = await approve("member-signed");
      expect(denied.status).toBe(409);
      expect(denied.body).toMatchObject({ ok: false, data: { result: { ok: false, reason: "owner_only" } } });
      expect(invoked).toEqual([]);
      expect((await approve("owner-signed")).status).toBe(200);
      expect(invoked).toEqual(["finance_spend.create_procurement_item"]);
    } finally {
      await route.close();
    }
  });

  it("eieren har hele registeret som før, og den daglige sveipen (tjenesten direkte) går uendret", async () => {
    const { gateway } = rig();
    const as = (action: string, parameters: Record<string, JsonValue> = {}) => success(run(gateway, owner, "finance_spend", action, { tenant_id: SF6_OWNER_TENANT, ...parameters }));
    const commitment_id = String((await as("create_recurring_commitment", COMMITMENT)).external_id);
    await as("update_recurring_commitment", { commitment_id, description: "vis1-endret" });
    await as("pause_recurring_commitment", { commitment_id });
    await as("resume_recurring_commitment", { commitment_id });
    await as("cancel_recurring_commitment", { commitment_id });
    const procurement_item_id = String((await as("create_procurement_item", PROCUREMENT)).external_id);
    await as("update_procurement_item", { procurement_item_id, expected_amount_ore: 103 });
    await as("cancel_procurement_item", { procurement_item_id });
    for (const action of ["sync_internal_spend", "run_spend_reconciliation", "run_spend_anomaly_detection"]) await as(action);
    await expect(new SpendService(appPool).runFullSweep(SF6_OWNER_TENANT, "business")).resolves.toHaveProperty("model_cost");
  });
});

describe("F: det AI-koblede i registeret er eierens (forpliktelser, anskaffelser, avvik og avledet tekst)", () => {
  const AI_VENDOR = "vis1-aileverandor";
  const LINK_MODEL = "vis1-lenket-modell";
  const BUY_MODEL = "vis1-innkjopsmodell";
  const UNUSED_MODEL = "vis1-ubrukt-modell";
  /** Forventede beløp. `mapped`: forpliktelse med `source_model_or_service` og en koblet post; `mappedOnly`: mapping uten noen post ennå; `linked`: kun koblet via en AI-kostpost; `shared`: uten AI-kobling. */
  const ORE = { mapped: 777_700, mappedOnly: 999_100, linked: 888_800, shared: 666_600, aiBuy: 555_500, openBuy: 444_400, sharedBuy: 333_300, linkCost: 22_222 };
  const ids = { mapped: "", mappedOnly: "", linked: "", shared: "", aiBuy: "", openBuy: "", sharedBuy: "" };
  type Commitment = { commitment_id: string };
  type Item = { procurement_item_id: string };

  beforeAll(async () => {
    const service = new SpendService(appPool);
    await adminPool.query(
      "INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model, purpose) VALUES ($1, 'model:anthropic', $2, 'anthropic', $3, 'CHAT'), ($1, 'model:anthropic', $4, 'anthropic', $5, 'CHAT')",
      [SF6_OWNER_TENANT, ORE.linkCost, LINK_MODEL, ORE.aiBuy, BUY_MODEL]
    );
    await service.syncModelCost(SF6_OWNER_TENANT, "business");
    await adminPool.query(
      "INSERT INTO finance_spend_records (spend_record_id, tenant_id, source_family, source_record_id, occurred_at, amount_ore, category) VALUES ('vis1-sr-mkt2', $1, 'marketing', 'vis1-mse2', now(), $2, 'marketing_spend')",
      [SF6_OWNER_TENANT, ORE.sharedBuy]
    );
    const commit = async (vendor_name: string, expected_amount_ore: number, source_mapping: Record<string, unknown>) =>
      (await service.createCommitment(SF6_OWNER_TENANT, "business", { vendor_name, description: `${vendor_name}-abonnement`, cadence: "monthly", expected_amount_ore, start_date: "2030-01-01", source_mapping })).commitment_id;
    ids.mapped = await commit(`${AI_VENDOR}-a`, ORE.mapped, { source_model_or_service: CLOUD_MODEL });
    ids.mappedOnly = await commit(`${AI_VENDOR}-d`, ORE.mappedOnly, { source_model_or_service: UNUSED_MODEL });
    ids.linked = await commit(`${AI_VENDOR}-b`, ORE.linked, { source_model_or_service: LINK_MODEL });
    ids.shared = await commit("vis1-felles", ORE.shared, {});
    const today = new Date().toISOString().slice(0, 10);
    const buy = async (vendor_name: string, expected_amount_ore: number) =>
      (await service.createProcurementItem(SF6_OWNER_TENANT, "business", { vendor_name, description: `${vendor_name}-innkjop`, expected_amount_ore, expected_date: today, expected_window_days: 1 })).procurement_item_id;
    ids.aiBuy = await buy(`${AI_VENDOR}-c`, ORE.aiBuy);
    ids.openBuy = await buy("vis1-felles-ukoblet", ORE.openBuy);
    ids.sharedBuy = await buy("vis1-felles-oppfylt", ORE.sharedBuy);
    await service.matchAndReconcile(SF6_OWNER_TENANT, "business");
    // `linked` mister mapping-regelen etter avstemmingen: kun koblingen til kostposten står igjen. Markedsføringsposten kobles til den delte forpliktelsen.
    await service.updateCommitment(SF6_OWNER_TENANT, "business", ids.linked, { source_mapping: {} });
    await adminPool.query("UPDATE finance_spend_records SET recurring_commitment_id = $1 WHERE spend_record_id = 'vis1-sr-mkt'", [ids.shared]);
    await adminPool.query(`UPDATE finance_recurring_commitments SET anomaly_flags = '["MISSING_EXPECTED_SPEND","DUPLICATE_RECURRING_CHARGE"]'::jsonb WHERE commitment_id = ANY($1)`, [[ids.mapped, ids.mappedOnly, ids.linked, ids.shared]]);
    await adminPool.query(`UPDATE finance_procurement_items SET anomaly_flags = '["MISSING_EXPECTED_SPEND"]'::jsonb WHERE procurement_item_id = ANY($1)`, [[ids.aiBuy, ids.openBuy, ids.sharedBuy]]);
    await adminPool.query(
      `UPDATE finance_spend_records SET anomaly_flags = '["UNEXPECTED_SPEND","AMOUNT_DEVIATION","SOURCE_CORRECTION_CONFLICT"]'::jsonb WHERE tenant_id = $1 AND (spend_record_id = 'vis1-sr-mkt' OR source_model_or_service = $2)`,
      [SF6_OWNER_TENANT, CLOUD_MODEL]
    );
  });

  const spend = (identity: IdentityContext, action: string, parameters: Record<string, JsonValue> = {}) =>
    success(run(rig().gateway, identity, "finance_spend", action, { tenant_id: identity.tenant_id, ...parameters }));
  const commitments = async (who: IdentityContext, parameters: Record<string, JsonValue> = {}) =>
    ((await spend(who, "list_recurring_commitments", parameters)).data as unknown as Commitment[]).map((c) => c.commitment_id);
  const items = async (who: IdentityContext, parameters: Record<string, JsonValue> = {}) =>
    ((await spend(who, "list_procurement_items", parameters)).data as unknown as Item[]).map((i) => i.procurement_item_id);
  const anomalyIds = async (who: IdentityContext) => {
    const data = (await spend(who, "list_unresolved_spend_anomalies")).data as unknown as { commitments: Commitment[]; procurement_items: Item[] };
    return { commitments: data.commitments.map((c) => c.commitment_id).sort(), items: data.procurement_items.map((i) => i.procurement_item_id).sort() };
  };

  it("forutsetningen: AI-postene er koblet av den ekte avstemmingen, og `linked` har ingen mapping-regel igjen", async () => {
    const links = (await adminPool.query("SELECT source_model_or_service AS model, recurring_commitment_id AS c, procurement_item_id AS p FROM finance_spend_records WHERE source_model_or_service = ANY($1)", [[CLOUD_MODEL, LINK_MODEL, BUY_MODEL]])).rows;
    expect(links.find((r) => r.model === CLOUD_MODEL)?.c).toBe(ids.mapped);
    expect(links.find((r) => r.model === LINK_MODEL)?.c).toBe(ids.linked);
    expect(links.find((r) => r.model === BUY_MODEL)?.p).toBe(ids.aiBuy);
    expect((await adminPool.query("SELECT source_mapping FROM finance_recurring_commitments WHERE commitment_id = $1", [ids.linked])).rows[0]?.source_mapping).toEqual({});
  });

  it("eieren ser alle forpliktelser og anskaffelser som før: lister, oppslag og avvik", async () => {
    expect(await commitments(owner)).toEqual(expect.arrayContaining([ids.mapped, ids.mappedOnly, ids.linked, ids.shared]));
    expect(await items(owner)).toEqual(expect.arrayContaining([ids.aiBuy, ids.openBuy, ids.sharedBuy]));
    for (const commitment_id of [ids.mapped, ids.mappedOnly, ids.linked, ids.shared]) expect((await spend(owner, "get_recurring_commitment", { commitment_id })).data).toMatchObject({ commitment_id });
    expect((await spend(owner, "get_procurement_item", { procurement_item_id: ids.aiBuy })).data).toMatchObject({ procurement_item_id: ids.aiBuy, status: "fulfilled" });
    expect(await anomalyIds(owner)).toEqual({ commitments: [ids.mapped, ids.mappedOnly, ids.linked, ids.shared].sort(), items: [ids.aiBuy, ids.openBuy, ids.sharedBuy].sort() });
  });

  it("medlem og delegert identitet ser aldri det AI-koblede; et skjult id svarer nøyaktig som et ukjent; øvrige poster er uendret", async () => {
    for (const [label, who] of [["medlem", member], ["delegert", delegated]] as const) {
      const listed = await commitments(who);
      expect(listed, label).toContain(ids.shared);
      expect(listed, label).not.toContain(ids.mapped);
      expect(listed, label).not.toContain(ids.mappedOnly);
      expect(listed, label).not.toContain(ids.linked);
      expect(await commitments(who, { state: "active" }), label).toEqual([ids.shared]);
      const bought = await items(who);
      expect(bought, label).toEqual(expect.arrayContaining([ids.openBuy, ids.sharedBuy]));
      expect(bought, label).not.toContain(ids.aiBuy);
      expect(await items(who, { status: "fulfilled" }), label).toEqual([ids.sharedBuy]);
      for (const [action, key, hidden] of [["get_recurring_commitment", "commitment_id", ids.mapped], ["get_recurring_commitment", "commitment_id", ids.mappedOnly], ["get_recurring_commitment", "commitment_id", ids.linked], ["get_procurement_item", "procurement_item_id", ids.aiBuy]] as const) {
        const result = await spend(who, action, { [key]: hidden });
        expect(result, `${label} ${action}`).toEqual(await spend(who, action, { [key]: "vis1-finnes-ikke" }));
        expect(result.data, `${label} ${action}`).toBeNull();
      }
      expect((await spend(who, "get_recurring_commitment", { commitment_id: ids.shared })).data, label).toMatchObject({ commitment_id: ids.shared });
      expect((await spend(who, "get_procurement_item", { procurement_item_id: ids.sharedBuy })).data, label).toMatchObject({ procurement_item_id: ids.sharedBuy });
      expect(await anomalyIds(who), label).toEqual({ commitments: [ids.shared], items: [ids.openBuy, ids.sharedBuy].sort() });
      const everything = JSON.stringify([
        await spend(who, "list_recurring_commitments"), await spend(who, "list_procurement_items"), await spend(who, "list_unresolved_spend_anomalies")
      ]);
      for (const secret of [AI_VENDOR, CLOUD_MODEL, LINK_MODEL, BUY_MODEL, UNUSED_MODEL, "anthropic", String(ORE.mapped), String(ORE.mappedOnly), String(ORE.linked), String(ORE.aiBuy)]) expect(everything, `${label}: ${secret}`).not.toContain(secret);
    }
  });

  describe("avledet tekst (tenant-delte poster): aldri AI-beløp eller navn", () => {
    let loops: BusinessOpenLoop[] = [];
    beforeAll(async () => {
      const service = new OpenLoopService(appPool);
      await service.runSweep(SF6_OWNER_TENANT, "business");
      loops = await service.listOpenLoops(SF6_OWNER_TENANT, "business", "open");
    });
    /** Beløpene slik tekstene skriver dem (`formatMoney`), leverandør-/modellnavnene og kategorien/kildefamilien som sier at det er AI-kost. */
    const aiStrings = () => [formatMoney(CLOUD_ORE), formatMoney(ORE.mapped), formatMoney(ORE.mappedOnly), formatMoney(ORE.linked), formatMoney(ORE.aiBuy), AI_VENDOR, CLOUD_MODEL, LINK_MODEL, BUY_MODEL, UNUSED_MODEL, "anthropic", "ai_api_cost", "model_cost"];
    const expectNoAi = (value: unknown, label: string): void => {
      const text = JSON.stringify(value);
      for (const secret of aiStrings()) expect(text, `${label}: ${secret}`).not.toContain(secret);
    };
    const loopsFor = (column: "finance_spend_record_id" | "finance_recurring_commitment_id" | "finance_procurement_item_id", id: string) => loops.filter((l) => l[column] === id);
    const text = (loop: BusinessOpenLoop) => `${loop.reason} ${loop.next_action ?? ""}`;

    it("AI-postenes sløyfer har peker-id, men verken beløp, navn eller beskrivelse", () => {
      const ai = [
        ...loopsFor("finance_spend_record_id", cloudRecordId), ...loopsFor("finance_recurring_commitment_id", ids.mapped), ...loopsFor("finance_recurring_commitment_id", ids.mappedOnly),
        ...loopsFor("finance_recurring_commitment_id", ids.linked), ...loopsFor("finance_procurement_item_id", ids.aiBuy)
      ];
      expect(ai.map((l) => l.loop_type).sort()).toEqual([
        "finance_procurement_missing", "finance_recurring_charge_duplicate", "finance_recurring_charge_duplicate", "finance_recurring_charge_duplicate", "finance_recurring_charge_missing",
        "finance_recurring_charge_missing", "finance_recurring_charge_missing", "finance_spend_amount_deviation", "finance_spend_correction_conflict", "finance_spend_unexpected"
      ]);
      for (const loop of ai) expectNoAi([loop.reason, loop.next_action], loop.loop_type);
      for (const loop of ai) expect(text(loop), loop.loop_type).toMatch(new RegExp(`${cloudRecordId}|${ids.mapped}|${ids.mappedOnly}|${ids.linked}|${ids.aiBuy}`));
    });

    it("AI-postens avvikstekster er nøytrale: verken beløp, kategori eller annet som sier at det er AI-kost", () => {
      const reasons = loopsFor("finance_spend_record_id", cloudRecordId).map((l) => [l.loop_type, l.reason]).sort();
      expect(reasons).toEqual([
        ["finance_spend_amount_deviation", "En utgift avviker fra tilknyttet forpliktelses forventede beløp utover toleransen"],
        ["finance_spend_correction_conflict", `Kilden korrigerte utgift ${cloudRecordId} ETTER at posten allerede var avstemt - uløst konflikt, IKKE stille overskrevet`],
        ["finance_spend_unexpected", "En utgift skjedde etter at en tilknyttet forpliktelse ble satt på pause/kansellert"]
      ]);
    });

    it("øvrige sløyfer er uendret: beløpet og navnet står som før", () => {
      const amount = formatMoney(MARKETING_ORE, "NOK");
      expect(loopsFor("finance_spend_record_id", "vis1-sr-mkt").map((l) => l.loop_type).sort()).toEqual(["finance_spend_amount_deviation", "finance_spend_correction_conflict", "finance_spend_unexpected"]);
      expect(loopsFor("finance_spend_record_id", "vis1-sr-mkt").find((l) => l.loop_type === "finance_spend_unexpected")?.reason).toBe(`Utgift på ${amount} (marketing_spend) skjedde etter at en tilknyttet forpliktelse ble satt på pause/kansellert`);
      expect(loopsFor("finance_spend_record_id", "vis1-sr-mkt").find((l) => l.loop_type === "finance_spend_amount_deviation")?.reason).toBe(`Utgift på ${amount} (marketing_spend) avviker fra tilknyttet forpliktelses forventede beløp utover toleransen`);
      expect(loopsFor("finance_spend_record_id", "vis1-sr-mkt").find((l) => l.loop_type === "finance_spend_correction_conflict")?.reason).toBe("Kilden korrigerte utgift vis1-sr-mkt (marketing_spend) ETTER at posten allerede var avstemt - uløst konflikt, IKKE stille overskrevet");
      expect(loopsFor("finance_recurring_commitment_id", ids.shared).find((l) => l.loop_type === "finance_recurring_charge_missing")?.reason).toBe(`Forpliktelse "vis1-felles-abonnement" til vis1-felles (${formatMoney(ORE.shared, "NOK")}) har uteblitt lenger enn forventet belastningsvindu`);
      for (const [id, ore, vendor] of [[ids.openBuy, ORE.openBuy, "vis1-felles-ukoblet"], [ids.sharedBuy, ORE.sharedBuy, "vis1-felles-oppfylt"]] as const) {
        const reason = loopsFor("finance_procurement_item_id", id)[0]?.reason ?? "";
        expect(reason).toContain(formatMoney(ore, "NOK"));
        expect(reason).toContain(vendor);
      }
    });

    it("situasjonskandidatene, briefen og medlemmets `list_open_loops` har ingen AI-beløp eller navn", async () => {
      expectNoAi(loops.map((loop) => mapOpenLoopToCandidate(loop)), "situasjoner");
      expectNoAi(await businessOpenLoopsSource(new OpenLoopService(appPool), "business").collect(member), "brief");
      const listed = await success(run(rig().gateway, member, "business", "list_open_loops", { tenant_id: SF6_OWNER_TENANT }));
      expect(JSON.stringify(listed.data)).toContain(formatMoney(MARKETING_ORE));
      expectNoAi(listed.data, "list_open_loops");
    });
  });
});

describe("G: budsjettstopp viser månedsforbruket kun til eieren", () => {
  const fakePool = (): pg.Pool => ({ connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined }) }) as unknown as pg.Pool;
  const HARD: BudgetConfig = { warn_ore: 1, approval_ore: 1, hard_limit_ore: 1, spend_approved: false };
  const APPROVAL: BudgetConfig = { warn_ore: 1, approval_ore: 1, hard_limit_ore: 100_000_000, spend_approved: false };
  const realGateway = (budget: BudgetConfig) => new ModelGateway({ pool: appPool, providers: [], trace: new MemoryTraceSink(), budget });
  const reply = async (budget: BudgetConfig, identity: IdentityContext, isOwnerIdentity?: (who: IdentityContext) => boolean) => {
    const engine = new ConversationEngine({
      messages: new MessageStore(fakePool()), context: new ContextBuilder(fakePool()), gateway: realGateway(budget),
      tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
      ...(isOwnerIdentity ? { isOwnerIdentity } : {})
    });
    return engine.handle(identity, "fortell meg en vits");
  };
  const isOwner = ownerPredicate({ owner_person_id: SF6_OWNER_PERSON, owner_tenants: [SF6_OWNER_TENANT] });
  const spentKr = async () => ((await new BudgetGuard(appPool).monthlySpentOre(SF6_OWNER_TENANT)) / 100).toFixed(0);
  const PREFIX = "Modellkall stoppet av budsjettvakten: ";

  it("eierens svar er uendret (beløpet står); medlem, delegert identitet og en motor uten eier-predikat får samme melding uten beløp", async () => {
    const kr = await spentKr();
    for (const [budget, withAmount, without] of [
      [HARD, `Månedsbudsjettet (hardgrense) er brukt opp (${kr} kr). Nye modellkall nektes til grensen heves med signert overstyring.`,
        "Månedsbudsjettet (hardgrense) er brukt opp. Nye modellkall nektes til grensen heves med signert overstyring."],
      [APPROVAL, `Månedsforbruket (${kr} kr) krever aktiv godkjenning før flere modellkall.`, "Månedsforbruket krever aktiv godkjenning før flere modellkall."]
    ] as const) {
      expect(await reply(budget, owner, isOwner)).toEqual({ reply: PREFIX + withAmount, routed: "blocked" });
      for (const [label, who] of [["medlem", member], ["delegert", delegated]] as const) {
        expect(await reply(budget, who, isOwner), label).toEqual({ reply: PREFIX + without, routed: "blocked" });
      }
      expect(await reply(budget, owner), "uten predikat: aldri beløp").toEqual({ reply: PREFIX + without, routed: "blocked" });
    }
  });

  it("selve feilen (den jobber og briefer viser) har aldri beløpet", async () => {
    for (const budget of [HARD, APPROVAL]) {
      const error = await realGateway(budget).complete({ tenant_id: SF6_OWNER_TENANT, request: { messages: [{ role: "user", content: "x" }] } } as unknown as CompleteInput).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(BudgetExceededError);
      expect((error as BudgetExceededError).message).not.toMatch(/\d/);
    }
  });

  it("`main.ts` og `worker-main.ts` gir chatten og jobbene eier-predikatet (uten koblingen ville eieren mistet beløpet)", () => {
    const code = (file: string): string => readFileSync(resolve(import.meta.dirname, "../src", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
    expect(code("main.ts")).toMatch(/const isCostOwner = ownerPredicate\(ownerAuthority\);/);
    expect(code("main.ts")).toMatch(/isOwnerIdentity:\s*isCostOwner,/);
    expect(code("main.ts")).toMatch(/isOwnerTask:\s*\(task\)\s*=>\s*isCostOwner\(jobIdentityFor\(ownerIdentity, task\.contract\)\)/);
    expect(code("worker-main.ts")).toMatch(/const workerAuthority = \{ owner_person_id: owner\.owner_person_id, owner_tenants: ownerTenants \};/);
    expect(code("worker-main.ts")).toMatch(/isOwnerTask:\s*\(task\)\s*=>\s*ownerPredicate\(workerAuthority\)\(jobIdentityFor\(workerIdentity, task\.contract\)\)/);
  });
});

describe("H: gatewayens kontekst til et verktøy uten `owner_aware` er uendret", () => {
  it("eier-merket gis aldri til en definisjon uten `owner_aware`, heller ikke når kalleren er eieren", async () => {
    const seen: Array<{ call: string; context: ToolInvocationContext | undefined }> = [];
    const probe = (tool: string): ToolTransport => ({
      invoke: async (action, _parameters, _credential, context) => {
        seen.push({ call: `${tool}.${action}`, context });
        return { data: null };
      }
    });
    const { gateway } = rig({ run_rate: probe("run_rate"), finance_spend: probe("finance_spend") });
    const call = (who: IdentityContext, tool: string, action: string, parameters: Record<string, JsonValue> = {}) =>
      success(run(gateway, who, tool, action, { tenant_id: who.tenant_id, ...parameters }));
    await success(run(gateway, owner, "run_rate", "get_cost_overview"));
    await call(owner, "finance_spend", "create_procurement_item", PROCUREMENT);
    await call(owner, "finance_spend", "run_spend_anomaly_detection");
    await call(owner, "finance_spend", "list_spend_records");
    await call(member, "finance_spend", "list_spend_records");
    expect(seen.map((s) => [s.call, s.context !== undefined && "callerIsOwner" in s.context, s.context?.callerIsOwner])).toEqual([
      ["run_rate.get_cost_overview", false, undefined],
      ["finance_spend.create_procurement_item", false, undefined],
      ["finance_spend.run_spend_anomaly_detection", false, undefined],
      ["finance_spend.list_spend_records", true, true],
      ["finance_spend.list_spend_records", false, undefined]
    ]);
  });
});
