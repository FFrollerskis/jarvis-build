import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue, OwnerConfig } from "@jarvis/contracts";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { PgApprovalStore, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { SpendService, SpendTransport } from "@jarvis/finance";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { MeshToolExecutor, ToolGateway, allMeshTools, schedulerSource, type ToolResult, type ToolTransport } from "@jarvis/tool-gateway";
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

/** Gatewayen med eier-binding akkurat som `main.ts`, de reelle produksjonsdefinisjonene og EKTE `run_rate`-/`finance_spend`-transporter mot databasen (telles for å se at et avslag aldri når dem). */
function rig(): { gateway: ToolGateway; invoked: string[] } {
  const invoked: string[] = [];
  const counted = (tool: string, inner: ToolTransport): ToolTransport => ({
    invoke: (action, parameters, credential, context, signal) => {
      invoked.push(`${tool}.${action}`);
      return inner.invoke(action, parameters, credential, context, signal);
    }
  });
  const real: Record<string, ToolTransport> = {
    run_rate: counted("run_rate", new RunRateTransport(new RunRateService(appPool))),
    finance_spend: counted("finance_spend", new SpendTransport(new SpendService(appPool)))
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

  it("eier-merket gis kun til de fire utgiftshandlingene som leser det (konteksten er ellers uendret)", () => {
    expect(productionDefinitions().filter((d) => d.owner_aware === true).map((d) => `${d.tool_id}.${d.action}`).sort()).toEqual([
      "finance_spend.get_spend_record", "finance_spend.list_spend_records", "finance_spend.list_unresolved_spend_anomalies", "finance_spend.sync_internal_spend"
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

  it("synken: eieren får AI-kosttallene i svaret, andre får bare markedsføringstallene", async () => {
    const forOwner = await spend(owner, "sync_internal_spend");
    expect(Object.keys(forOwner.data as object).sort()).toEqual(["marketing", "model_cost"]);
    const forMember = await spend(member, "sync_internal_spend");
    expect(Object.keys(forMember.data as object)).toEqual(["marketing"]);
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
