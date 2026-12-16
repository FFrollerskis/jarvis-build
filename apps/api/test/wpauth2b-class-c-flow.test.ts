import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { AgreementsService, AgreementsTransport } from "@jarvis/agreements";
import { BusinessInternalSecretProvider, BusinessPipelineService, BusinessService, BusinessTransport, OpenLoopService, ScoringService } from "@jarvis/business";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { OperationsService, OperationsTransport } from "@jarvis/operations";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ProductService, ProductTransport } from "@jarvis/product";
import {
  CLASS_C_COVERAGE, FallbackSecretProvider, ToolGateway, assessClassCCoverage, firstWaveTools,
  type ToolDefinition, type ToolInvocationContext, type ToolResult, type ToolTransport
} from "@jarvis/tool-gateway";
import { createClassCWiring } from "../src/class-c-wiring.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";

/**
 * WP-AUTH2b FLYT OG KOBLING (BUILDER_COMMON §7): nye klasse C-adaptere gjennom HELE flyten `ToolGateway.execute()` mot embedded Postgres (RLS som app-rolle), med de EKTE radene fra `apps/api/src/class-c-wiring.ts`
 * (`createClassCWiring`, ikke en testkopi) i modus AV, `observe` og `enforce`: ledger-rader, audit-rader (`class_c`-blokken), readback mot de ekte domenetjenestene, mismatch (leverandøren sier ok uten effekt), unverified
 * (readback feiler etter skrivingen), preflight-blokk FØR noe skrives, replay med samme idempotency-nøkkel, tenant-isolasjon og at en rollback-plan er ferdige kall som faktisk kan utføres.
 * Dekker: business.close_lead / delete_lead / close_opportunity / resolve_open_loop, operations.set_status / escalate_task, product.set_status og contract.set_status (alle fem domenetjenestene er ekte).
 */
const TENANT = "tenant-auth2b-flow";
const OTHER = "tenant-auth2b-other";
const OWNER = "person-auth2b-owner";
const base = { person_id: OWNER, memory_space_id: "business", session_id: "sess-auth2b", device_id: "dev-auth2b", channel: "api", auth_strength: "active" } as const;
const identity: IdentityContext = { ...base, tenant_id: TENANT };
const otherIdentity: IdentityContext = { ...base, tenant_id: OTHER };
const SECRETISH = "FRITEKST-som-aldri-skal-i-bevis";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let pipeline: BusinessPipelineService;
let ops: OperationsService;
let products: ProductService;
let agreements: AgreementsService;
let bizTransport: BusinessTransport;
let opsTransport: OperationsTransport;
let productTransport: ProductTransport;
let contractTransport: AgreementsTransport;
let counter = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-auth2b-flow-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_auth2b_flow LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_auth2b_flow");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'Flyt', 'business'), ('${OTHER}', 'Annen', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${TENANT}'), ('${OWNER}', '${OTHER}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-auth2b-flow', '${TENANT}', 'business'), ('ms-auth2b-other', '${OTHER}', 'business');
  `);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_auth2b_flow", password: "pw2" });
  pipeline = new BusinessPipelineService(app);
  ops = new OperationsService(app);
  products = new ProductService(app);
  agreements = new AgreementsService(app);
  // forretningstransporten trenger en gateway kun for nøstede kall (ikke i disse handlingene); en separat, tom gateway holder konstruktøren fornøyd
  const inner = new ToolGateway(app, new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() }), new FallbackSecretProvider({ name: "none", get: async () => null }, new BusinessInternalSecretProvider()));
  bizTransport = new BusinessTransport(new BusinessService(app), new OpenLoopService(app), app, inner, new ScoringService(app));
  opsTransport = new OperationsTransport(ops);
  productTransport = new ProductTransport(products);
  contractTransport = new AgreementsTransport(agreements);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

/** Leverandør som sier «ok» uten effekt (`ack_only`), eller der lesingen feiler etter at skrivingen er gjort (`read_fails_after_write`). Alt annet delegeres uendret til den ekte transporten. */
class Wrapper implements ToolTransport {
  mode: "pass" | "ack_only" | "read_fails_after_write" = "pass";
  private wrote = false;
  constructor(private readonly inner: ToolTransport, private readonly writes: readonly string[], private readonly reads: readonly string[]) {}
  async invoke(action: string, parameters: Record<string, JsonValue>, credential: string, context: ToolInvocationContext, signal?: AbortSignal): Promise<{ external_id?: string; data?: JsonValue }> {
    if (this.writes.includes(action)) {
      this.wrote = true;
      if (this.mode === "ack_only") return { external_id: String(parameters["task_id"] ?? parameters["lead_id"] ?? ""), data: null };
    }
    if (this.reads.includes(action) && this.mode === "read_fails_after_write" && this.wrote) throw new Error("tool_timeout");
    return this.inner.invoke(action, parameters, credential, context, signal);
  }
}

type Mode = "off" | "observe" | "enforce";
interface Rig { gw: ToolGateway; run(tool: string, action: string, parameters: Record<string, JsonValue>, key?: string, who?: IdentityContext): Promise<ToolResult> }

function rig(mode: Mode, transports: Partial<Record<string, ToolTransport>> = {}, extra: readonly ToolDefinition[] = []): Rig {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [TENANT, OTHER] } });
  // DE EKTE RADENE: samme fabrikk som api og worker bruker (`apps/api/src/class-c-wiring.ts`); modus AV gir ingen option (som i produksjon med flagget AV).
  const wiring = createClassCWiring(mode === "off" ? {} : { JARVIS_CLASS_C_PIPELINE: mode });
  const gw = new ToolGateway(app, policy, new FallbackSecretProvider({ name: "none", get: async () => null }, new BusinessInternalSecretProvider()), undefined, undefined, {
    classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [TENANT, OTHER], internalRefs: new Set(["JARVIS_BUSINESS_INTERNAL_TOKEN"]) },
    ...wiring.options
  });
  for (const tool of firstWaveTools({ business: bizTransport, operations: opsTransport, product: productTransport, contract: contractTransport, ...transports }, { additionalTools: extra })) gw.register(tool);
  return {
    gw,
    run: (tool, action, parameters, key = `auth2b-flow-${(counter += 1)}`, who = identity) => gw.execute({ identity: who, tool_id: tool, action, parameters: { tenant_id: who.tenant_id, ...parameters }, idempotency_key: key })
  };
}

const mark = async (): Promise<number> => Number((await admin.query("SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit_events")).rows[0].m);
type AuditRow = { type: string; reason: string | null; payload: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
const auditSince = async (watermark: number, tenant = TENANT): Promise<AuditRow[]> => (await admin.query("SELECT type, reason, payload FROM audit_events WHERE audit_id > $1 AND tenant_id = $2 ORDER BY audit_id", [watermark, tenant])).rows as AuditRow[];
const lastBlock = async (w: number, tenant = TENANT): Promise<Record<string, any>> => (((await auditSince(w, tenant)).filter((a) => a.payload["class_c"] !== undefined).at(-1))?.payload["class_c"] ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ledger = async (key: string): Promise<{ status: string; postcondition_reason: string | null } | undefined> => (await admin.query("SELECT status, postcondition_reason FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as never;

const newLead = async (tenant = TENANT): Promise<string> => ((await pipeline.createLead(tenant, "business", { title: `Lead ${(counter += 1)} ${SECRETISH}` }, { actor_person_id: OWNER })).entity as unknown as { lead_id: string }).lead_id;
const newOpportunity = async (): Promise<string> => ((await pipeline.createOpportunity(TENANT, "business", { title: `Mulighet ${(counter += 1)} ${SECRETISH}`, value_ore: 1000, stage: "proposal" }, { actor_person_id: OWNER })).entity as unknown as { opportunity_id: string }).opportunity_id;
const newOpportunityWithoutValue = async (): Promise<string> => ((await pipeline.createOpportunity(TENANT, "business", { title: `Mulighet uten verdi ${(counter += 1)} ${SECRETISH}`, stage: "proposal" }, { actor_person_id: OWNER })).entity as unknown as { opportunity_id: string }).opportunity_id;
const newTask = async (): Promise<string> => (await ops.createTask(TENANT, "business", { title: `Oppgave ${(counter += 1)} ${SECRETISH}` })).task_id;
const newItem = async (): Promise<string> => (await products.createItem(TENANT, "business", { title: `Punkt ${(counter += 1)} ${SECRETISH}` })).item_id;
const newContract = async (): Promise<string> => (await agreements.createContract(TENANT, "business", { title: `Kontrakt ${(counter += 1)} ${SECRETISH}` })).contract_id;
const newLoop = async (status = "open"): Promise<string> => {
  const id = `loop-auth2b-${(counter += 1)}`;
  await admin.query(`INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, status) VALUES ($1, $2, 'business', 'stalled_opportunity', $3, 'test', $4)`, [id, TENANT, `key-${id}`, status]);
  return id;
};
const row = async (sql: string, id: string): Promise<Record<string, any>> => (await admin.query(sql, [id])).rows[0] as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("A: flagg AV og observe (modus ændrer aldri utfallet)", () => {
  it("AV (ingen option): handlingen går som på main, ingen class_c-blokk i audit, ledger-raden er `succeeded`", async () => {
    const r = rig("off");
    expect(r.gw.classCMode()).toBe("off");
    const id = await newLead();
    const w = await mark();
    const key = "auth2b-off-close";
    expect(await r.run("business", "close_lead", { lead_id: id, outcome: "converted" }, key)).toMatchObject({ ok: true });
    expect((await row("SELECT status, closed_at FROM business_leads WHERE lead_id = $1", id))["status"]).toBe("converted");
    expect((await auditSince(w)).every((a) => a.payload["class_c"] === undefined)).toBe(true);
    expect(await ledger(key)).toMatchObject({ status: "succeeded", postcondition_reason: null });
  });

  it("observe: samme resultat, men `class_c` med verdikt `verified` og ingen would_block; en handling som ville blitt blokkert utføres likevel (kun notert)", async () => {
    const r = rig("observe");
    expect(r.gw.classCMode()).toBe("observe");
    const id = await newLead();
    const w = await mark();
    expect(await r.run("business", "close_lead", { lead_id: id, outcome: "disqualified", reason: SECRETISH })).toMatchObject({ ok: true });
    expect(await lastBlock(w)).toMatchObject({ mode: "observe", adapter: "business.close_lead", verdict: "verified", would_block: [] });
    const w2 = await mark();
    // oppgaven finnes ikke: i enforce ville preflight blokkert; i observe går kallet videre til tjenesten (som gir et ikke-funnet-svar), og pipelinen noterer kun would_block
    const res = await r.run("operations", "set_status", { task_id: "task-finnes-ikke", status: "done" });
    expect(JSON.stringify(res)).not.toContain("class_c_");
    expect((await lastBlock(w2))["would_block"]).toContain("preflight:preflight_invalid:task_not_found");
  });
});

describe("B: enforce, forretning (business.close_lead / delete_lead / close_opportunity / resolve_open_loop)", () => {
  it("close_lead: endres i databasen, readback bekrefter, audit har før/etter/diff/rollback uten fritekst; replay med samme nøkkel gir deduplicated uten nye lesinger", async () => {
    const r = rig("enforce");
    const id = await newLead();
    const w = await mark();
    const key = "auth2b-enf-close-lead";
    expect(await r.run("business", "close_lead", { lead_id: id, outcome: "converted", reason: SECRETISH }, key)).toMatchObject({ ok: true });
    expect((await row("SELECT status, closed_at FROM business_leads WHERE lead_id = $1", id))["closed_at"]).not.toBeNull();
    const block = await lastBlock(w);
    expect(block).toMatchObject({
      mode: "enforce", adapter: "business.close_lead", verdict: "verified", violations: [],
      before: { state: { status: "new", closed: false, has_close_reason: false } },
      after: { state: { status: "converted", closed: true, has_close_reason: true } },
      rollback: { kind: "compensating_action", complete: true, registered: [true], steps: [{ tool_id: "business", action: "update_lead_status", parameters: { tenant_id: TENANT, lead_id: id, status: "new" } }] }
    });
    expect(JSON.stringify(block)).not.toContain(SECRETISH);
    expect(await ledger(key)).toMatchObject({ status: "succeeded" });
    const w2 = await mark();
    expect(await r.run("business", "close_lead", { lead_id: id, outcome: "converted", reason: SECRETISH }, key)).toMatchObject({ ok: true, deduplicated: true });
    expect((await auditSince(w2)).map((a) => a.type)).toEqual(["tool.deduplicated"]);
  });

  it("rollback-planen er et FERDIG kall som kan utføres gjennom samme gateway og gjenåpner leaden", async () => {
    const r = rig("enforce");
    const id = await newLead();
    const w = await mark();
    await r.run("business", "close_lead", { lead_id: id, outcome: "converted" });
    const plan = (await lastBlock(w))["rollback"].steps[0] as { tool_id: string; action: string; parameters: Record<string, JsonValue> };
    expect((await r.run(plan.tool_id, plan.action, plan.parameters)).ok).toBe(true);
    expect(await row("SELECT status, closed_at FROM business_leads WHERE lead_id = $1", id)).toMatchObject({ status: "new", closed_at: null });
  });

  it("delete_lead: «borte» bekreftes uten grensesnittendring (etter-snapshot har roten null), raden er slettet; en NY sletting av samme lead blokkeres FØR noe skrives (ingen ledger-rad)", async () => {
    const r = rig("enforce");
    const id = await newLead();
    const w = await mark();
    expect(await r.run("business", "delete_lead", { lead_id: id })).toMatchObject({ ok: true });
    expect(await row("SELECT count(*)::int AS n FROM business_leads WHERE lead_id = $1", id)).toMatchObject({ n: 0 });
    expect(await lastBlock(w)).toMatchObject({
      adapter: "business.delete_lead", verdict: "verified", violations: [],
      before: { state: { lead: { status: "new", closed: false } } },
      after: { state: { lead: null, delete_acknowledged: true } },
      rollback: { kind: "manual", steps: [] }
    });
    const key = "auth2b-enf-delete-again";
    expect(await r.run("business", "delete_lead", { lead_id: id }, key)).toEqual({ ok: false, reason: "class_c_preflight_invalid:lead_not_found" });
    expect(await ledger(key)).toBeUndefined();
  });

  it("close_opportunity med endelig verdi: stadium, lukket og verdi (øre) bekreftes; rollback gjenoppretter forrige stadium og verdi", async () => {
    const r = rig("enforce");
    const id = await newOpportunity();
    const w = await mark();
    expect(await r.run("business", "close_opportunity", { opportunity_id: id, outcome: "won", final_value_ore: 2500 })).toMatchObject({ ok: true });
    expect(await lastBlock(w)).toMatchObject({
      verdict: "verified", before: { state: { stage: "proposal", closed: false, value_ore: 1000 } }, after: { state: { stage: "won", closed: true, value_ore: 2500 } },
      rollback: { kind: "compensating_action", steps: [{ action: "update_opportunity_stage", parameters: { tenant_id: TENANT, opportunity_id: id, stage: "proposal", value_ore: 1000 } }] }
    });
  });

  it("F-2: close_opportunity på en mulighet UTEN verdi: rollback-planen har to trinn og begge er registrerte verktøy i det ekte registeret; utført gjennom samme gateway er både stadiet og «ingen verdi» gjenopprettet", async () => {
    const r = rig("enforce");
    const id = await newOpportunityWithoutValue();
    const w = await mark();
    expect(await r.run("business", "close_opportunity", { opportunity_id: id, outcome: "won", final_value_ore: 2500 })).toMatchObject({ ok: true });
    const block = await lastBlock(w);
    expect(block).toMatchObject({
      verdict: "verified", before: { state: { stage: "proposal", closed: false, value_ore: null } }, after: { state: { stage: "won", closed: true, value_ore: 2500 } },
      rollback: { kind: "compensating_action", complete: true, registered: [true, true] }
    });
    const steps = block["rollback"].steps as Array<{ tool_id: string; action: string; parameters: Record<string, JsonValue> }>;
    expect(steps.map((s) => `${s.tool_id}.${s.action}`)).toEqual(["business.update_opportunity_stage", "business.update_opportunity"]);
    for (const step of steps) expect((await r.run(step.tool_id, step.action, step.parameters)).ok, step.action).toBe(true);
    expect(await row("SELECT stage, value_ore, closed_at FROM business_opportunities WHERE opportunity_id = $1", id)).toMatchObject({ stage: "proposal", value_ore: null, closed_at: null });
  });

  it("resolve_open_loop: bekreftet; en allerede løst løkke blokkeres (tjenesten ville gitt et stille null); løkken er en ekte rad som `read_open_loop` leser", async () => {
    const r = rig("enforce");
    const id = await newLoop();
    const w = await mark();
    expect(await r.run("business", "resolve_open_loop", { open_loop_id: id, resolution_reason: SECRETISH, outcome: "acted" })).toMatchObject({ ok: true });
    expect(await lastBlock(w)).toMatchObject({ adapter: "business.resolve_open_loop", verdict: "verified", after: { state: { status: "resolved", resolution_outcome: "acted", has_resolution_reason: true } } });
    expect(JSON.stringify(await lastBlock(w))).not.toContain(SECRETISH);
    expect(await r.run("business", "resolve_open_loop", { open_loop_id: id, resolution_reason: "igjen" })).toEqual({ ok: false, reason: "class_c_preflight_invalid:open_loop_not_open" });
  });

  it("defer_open_loop: fristen er det oppgitte øyeblikket etterpå (Date fra Postgres normaliseres), og rollback er en ferdig kompenserende handling", async () => {
    const r = rig("enforce");
    const id = await newLoop();
    await admin.query("UPDATE business_open_loops SET due_at = '2030-01-01T00:00:00Z' WHERE open_loop_id = $1", [id]);
    const w = await mark();
    expect(await r.run("business", "defer_open_loop", { open_loop_id: id, due_at: "2030-06-01T12:00:00+02:00" })).toMatchObject({ ok: true });
    const block = await lastBlock(w);
    expect(block).toMatchObject({ verdict: "verified", before: { state: { status: "open", due_at: "2030-01-01T00:00:00.000Z" } }, after: { state: { status: "open", due_at: "2030-06-01T10:00:00.000Z" } } });
    expect(block["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ action: "defer_open_loop", parameters: { tenant_id: TENANT, open_loop_id: id, due_at: "2030-01-01T00:00:00.000Z" } }] });
  });

  it("tenant-isolasjon: en annen tenants identitet ser aldri leaden (RLS) og får `lead_not_found` uten å røre noe; leaden er uendret", async () => {
    const r = rig("enforce");
    const id = await newLead();
    expect(await r.run("business", "close_lead", { lead_id: id, outcome: "converted" }, undefined, otherIdentity)).toEqual({ ok: false, reason: "class_c_preflight_invalid:lead_not_found" });
    expect(await r.run("business", "delete_lead", { lead_id: id }, undefined, otherIdentity)).toEqual({ ok: false, reason: "class_c_preflight_invalid:lead_not_found" });
    expect((await row("SELECT status FROM business_leads WHERE lead_id = $1", id))["status"]).toBe("new");
  });
});

describe("C: enforce, drift/produkt/kontrakt (de felles tilstandsmaskinene mot de ekte tjenestene)", () => {
  it("operations.set_status: lovlig overgang bekreftes (closed_at fra Postgres er en Date), ulovlig overgang blokkeres FØR skriving, rollback = forrige status og kan utføres", async () => {
    const r = rig("enforce");
    const id = await newTask();
    const w = await mark();
    expect(await r.run("operations", "set_status", { task_id: id, status: "done" })).toMatchObject({ ok: true, external_id: id });
    expect(await row("SELECT status, closed_at FROM operations_tasks WHERE task_id = $1", id)).toMatchObject({ status: "done" });
    const block = await lastBlock(w);
    expect(block).toMatchObject({ verdict: "verified", before: { state: { status: "open", closed: false } }, after: { state: { status: "done", closed: true } } });
    expect(JSON.stringify(block)).not.toContain(SECRETISH);
    expect(await r.run("operations", "set_status", { task_id: id, status: "blocked" })).toEqual({ ok: false, reason: "class_c_preflight_invalid:invalid_transition:done_to_blocked" });
    expect((await row("SELECT status FROM operations_tasks WHERE task_id = $1", id))["status"]).toBe("done");
    const plan = block["rollback"].steps[0] as { tool_id: string; action: string; parameters: Record<string, JsonValue> };
    expect((await r.run(plan.tool_id, plan.action, plan.parameters)).ok).toBe(true);
    expect(await row("SELECT status, closed_at FROM operations_tasks WHERE task_id = $1", id)).toMatchObject({ status: "open", closed_at: null });
  });

  it("operations.escalate_task: nivået øker med nøyaktig én per kall (1, så 2), hvert kall er bekreftet, og rollback er manuell (ikke reverserbar)", async () => {
    const r = rig("enforce");
    const id = await newTask();
    for (const level of [1, 2]) {
      const w = await mark();
      expect(await r.run("operations", "escalate_task", { task_id: id })).toMatchObject({ ok: true });
      const block = await lastBlock(w);
      expect(block).toMatchObject({ adapter: "operations.escalate_task", verdict: "verified", before: { state: { escalation_level: level - 1 } }, after: { state: { escalation_level: level, escalated: true } }, rollback: { kind: "manual" } });
    }
    expect((await row("SELECT escalation_level FROM operations_tasks WHERE task_id = $1", id))["escalation_level"]).toBe(2);
  });

  it("product.set_status og contract.set_status: bekreftet, ulovlig overgang blokkert, og kontraktens rollback-kall virker", async () => {
    const r = rig("enforce");
    const item = await newItem();
    expect(await r.run("product", "set_status", { item_id: item, status: "triaged" })).toMatchObject({ ok: true });
    expect(await r.run("product", "set_status", { item_id: item, status: "shipped" })).toEqual({ ok: false, reason: "class_c_preflight_invalid:invalid_transition:triaged_to_shipped" });
    const contract = await newContract();
    const w = await mark();
    expect(await r.run("contract", "set_status", { contract_id: contract, status: "review" })).toMatchObject({ ok: true });
    const block = await lastBlock(w);
    expect(block).toMatchObject({ adapter: "contract.set_status", verdict: "verified", before: { state: { status: "draft" } }, after: { state: { status: "review" } } });
    expect(await r.run("contract", "set_status", { contract_id: contract, status: "active" })).toEqual({ ok: false, reason: "class_c_preflight_invalid:invalid_transition:review_to_active" });
    const plan = block["rollback"].steps[0] as { tool_id: string; action: string; parameters: Record<string, JsonValue> };
    expect((await r.run(plan.tool_id, plan.action, plan.parameters)).ok).toBe(true);
    expect((await row("SELECT status FROM contracts WHERE contract_id = $1", contract))["status"]).toBe("draft");
  });
});

describe("D: mismatch og unverified (leverandøren sier ok uten effekt; readback feiler etter skrivingen)", () => {
  it("enforce: ack uten effekt = `postcondition_mismatch` (ledger `unverified`, audit `mismatch` med bruddet); observe: samme verdikt registrert, men utfallet er OK (ingen endring av status)", async () => {
    const wrapper = new Wrapper(opsTransport, ["set_status"], ["get_task"]);
    wrapper.mode = "ack_only";
    const id = await newTask();
    const key = "auth2b-mismatch-enf";
    const w = await mark();
    expect(await rig("enforce", { operations: wrapper }).run("operations", "set_status", { task_id: id, status: "in_progress" }, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(key)).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_mismatch" });
    expect(await lastBlock(w)).toMatchObject({ verdict: "mismatch", violations: [{ path: "status", rule: "expected_equals", expected: "in_progress", actual: "open" }] });
    expect((await row("SELECT status FROM operations_tasks WHERE task_id = $1", id))["status"]).toBe("open");
    const w2 = await mark();
    const keyObs = "auth2b-mismatch-obs";
    expect(await rig("observe", { operations: wrapper }).run("operations", "set_status", { task_id: id, status: "in_progress" }, keyObs)).toMatchObject({ ok: true });
    expect(await ledger(keyObs)).toMatchObject({ status: "succeeded" });
    expect(await lastBlock(w2)).toMatchObject({ mode: "observe", verdict: "mismatch", would_block: ["verify:postcondition_mismatch"] });
  });

  it("enforce: readback som feiler etter skrivingen = `postcondition_unverified:readback_failed` (aldri en stille suksess); skrivingen er utført og beviset sier det", async () => {
    const wrapper = new Wrapper(opsTransport, ["set_status"], ["get_task"]);
    wrapper.mode = "read_fails_after_write";
    const id = await newTask();
    const key = "auth2b-unverified-enf";
    const w = await mark();
    expect(await rig("enforce", { operations: wrapper }).run("operations", "set_status", { task_id: id, status: "in_progress" }, key)).toEqual({ ok: false, reason: "postcondition_unverified:readback_failed" });
    expect(await ledger(key)).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_unverified:readback_failed" });
    expect(await lastBlock(w)).toMatchObject({ verdict: "unverified", rollback: { kind: "compensating_action", complete: true } });
    expect((await row("SELECT status FROM operations_tasks WHERE task_id = $1", id))["status"]).toBe("in_progress"); // skrivingen skjedde faktisk
  });

  it("enforce: sletting der leverandøren sier ok uten effekt (raden finnes fortsatt) = mismatch, og raden er IKKE slettet", async () => {
    const wrapper = new Wrapper(bizTransport, ["delete_lead"], ["inspect_lead"]);
    wrapper.mode = "ack_only";
    const id = await newLead();
    const w = await mark();
    expect(await rig("enforce", { business: wrapper }).run("business", "delete_lead", { lead_id: id })).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await lastBlock(w)).toMatchObject({ verdict: "mismatch" });
    expect(await row("SELECT count(*)::int AS n FROM business_leads WHERE lead_id = $1", id)).toMatchObject({ n: 1 });
  });
});

describe("E: nye klasse C-handlinger uten stilling og uten adapter", () => {
  const NEW_TOOL: ToolDefinition = {
    tool_id: "zz_ny", action: "gjor_noe", description: "Syntetisk ny klasse C-handling", input_schema: z.object({ tenant_id: z.string() }).passthrough() as unknown as z.ZodType<Record<string, JsonValue>>, capability_class: "C", scopes: ["zz.write"],
    reversible: true, rollback_procedure: "ingen", idempotent_external: true, timeout_ms: 5000, rate_limit_per_minute: 30, credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN", output_trust: "internal",
    transport: { invoke: async () => ({ external_id: "zz-1", data: { ok: true } }) }
  };

  it("dekningsvakten feller en NY klasse C-handling uten stilling (mot de ekte adapterne), og hver av de 28 registrerte adapternøklene er `covered`", () => {
    const defs = productionClassCUniverse();
    const adapterKeys = createClassCWiring({ JARVIS_CLASS_C_PIPELINE: "enforce" }).options.classCPipeline!.adapterKeys();
    expect(assessClassCCoverage(defs, adapterKeys)).toEqual([]);
    const violations = assessClassCCoverage([...defs, NEW_TOOL], adapterKeys);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("zz_ny.gjor_noe: ny klasse C-handling uten dekningsstilling");
    for (const key of adapterKeys) expect(CLASS_C_COVERAGE[key]?.status, key).toBe("covered");
    expect(adapterKeys).toHaveLength(28);
  });

  it("en klasse C-handling uten adapter berøres ikke av pipelinen i observe/enforce (ingen class_c-blokk, utfallet som før)", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const r = rig(mode, {}, [NEW_TOOL]);
      const w = await mark();
      expect(await r.run("zz_ny", "gjor_noe", {})).toMatchObject({ ok: true, external_id: "zz-1" });
      expect((await auditSince(w)).every((a) => a.payload["class_c"] === undefined), mode).toBe(true);
    }
  });
});
