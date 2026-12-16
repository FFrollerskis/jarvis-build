import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { BusinessInternalSecretProvider } from "@jarvis/business";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ExperimentRegistryService, GrowthExperimentTransport, GrowthService, GrowthTransport, growthExperimentToolDefinitions } from "@jarvis/growth";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { FallbackSecretProvider, ToolGateway, firstWaveTools, type ToolResult } from "@jarvis/tool-gateway";
import { createClassCWiring } from "../src/class-c-wiring.ts";

/**
 * WP-AUTH2b FLYT OG KOBLING (BUILDER_COMMON §7), vekst: `growth.set_experiment_status` (første-bølgens `GrowthTransport`) og `growth.conclude_experiment` (eksperimentregister v2, `GrowthExperimentTransport`; identiteten
 * kommer fra den autentiserte konteksten, ikke fra parametere) gjennom HELE `ToolGateway.execute()` mot embedded Postgres (RLS som app-rolle), med de EKTE radene fra `apps/api/src/class-c-wiring.ts` og de ekte tjenestene.
 * Beviser blant annet at lesingen `growth.get_experiment_report` (som KASTER uten `ToolInvocationContext`) faktisk får konteksten når gatewayen kjører en klasse C-lesing.
 */
const TENANT = "tenant-auth2b-grw";
const OTHER = "tenant-auth2b-grw-other";
const OWNER = "person-auth2b-grw-owner";
const base = { person_id: OWNER, memory_space_id: "business", session_id: "sess-auth2b-grw", device_id: "dev-auth2b-grw", channel: "api", auth_strength: "active" } as const;
const identity: IdentityContext = { ...base, tenant_id: TENANT };
const otherIdentity: IdentityContext = { ...base, tenant_id: OTHER };
const FRITEKST = "FRITEKST-som-aldri-skal-i-bevis";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let service: GrowthService;
let registry: ExperimentRegistryService;
let counter = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-auth2b-grw-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_auth2b_grw LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_auth2b_grw");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'Vekst', 'business'), ('${OTHER}', 'Annen', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${TENANT}'), ('${OWNER}', '${OTHER}');
  `);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_auth2b_grw", password: "pw2" });
  service = new GrowthService(app);
  registry = new ExperimentRegistryService(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

type Mode = "off" | "observe" | "enforce";
interface Rig { run(tool: string, action: string, parameters: Record<string, JsonValue>, key?: string, who?: IdentityContext): Promise<ToolResult> }

function rig(mode: Mode): Rig {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [TENANT, OTHER] } });
  const wiring = createClassCWiring(mode === "off" ? {} : { JARVIS_CLASS_C_PIPELINE: mode });
  const gw = new ToolGateway(app, policy, new FallbackSecretProvider({ name: "none", get: async () => null }, new BusinessInternalSecretProvider()), undefined, undefined, {
    classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [TENANT, OTHER], internalRefs: new Set(["JARVIS_BUSINESS_INTERNAL_TOKEN"]) },
    ...wiring.options
  });
  // V2-verktøyene (`growth.conclude_experiment`, `growth.get_experiment_report`) registreres som i main.ts med JARVIS_GROWTH_EXPERIMENTS=on.
  for (const tool of firstWaveTools({ growth: new GrowthTransport(service) }, { additionalTools: growthExperimentToolDefinitions(new GrowthExperimentTransport(registry)) })) gw.register(tool);
  return { run: (tool, action, parameters, key = `auth2b-grw-${(counter += 1)}`, who = identity) => gw.execute({ identity: who, tool_id: tool, action, parameters, idempotency_key: key }) };
}

const mark = async (): Promise<number> => Number((await admin.query("SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit_events")).rows[0].m);
type AuditRow = { type: string; reason: string | null; payload: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
const auditSince = async (watermark: number, tenant = TENANT): Promise<AuditRow[]> => (await admin.query("SELECT type, reason, payload FROM audit_events WHERE audit_id > $1 AND tenant_id = $2 ORDER BY audit_id", [watermark, tenant])).rows as AuditRow[];
const lastBlock = async (w: number, tenant = TENANT): Promise<Record<string, any>> => (((await auditSince(w, tenant)).filter((a) => a.payload["class_c"] !== undefined).at(-1))?.payload["class_c"] ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ledger = async (key: string): Promise<{ status: string; postcondition_reason: string | null } | undefined> => (await admin.query("SELECT status, postcondition_reason FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as never;
const statusOf = async (id: string): Promise<string> => String((await admin.query("SELECT status FROM marketing_experiments WHERE experiment_id = $1", [id])).rows[0].status);

const prov = { source: "owner", actor_person_id: OWNER } as const;
const newExperiment = async (tenant = TENANT): Promise<string> => (await service.createExperiment(tenant, "business", { name: `Eksperiment ${(counter += 1)} ${FRITEKST}`, hypothesis: FRITEKST })).experiment_id;
async function newRunningExperiment(withPlan = true): Promise<{ experimentId: string; control: string; challenger: string }> {
  const experimentId = await newExperiment();
  const control = (await registry.addVariant(TENANT, "business", experimentId, { variant_key: "a", label: "A", variant_kind: "creative", is_control: true }, prov)).variant_id;
  const challenger = (await registry.addVariant(TENANT, "business", experimentId, { variant_key: "b", label: "B", variant_kind: "creative" }, prov)).variant_id;
  if (withPlan) await registry.setPlan(TENANT, "business", experimentId, { primary_metric: "ctr", window_start: "2026-01-01", window_end: "2026-01-31" }, prov);
  await service.setExperimentStatus(TENANT, "business", experimentId, "running");
  return { experimentId, control, challenger };
}

describe("growth.set_experiment_status: enforce mot den ekte tjenesten og tilstandsmaskinen", () => {
  it("draft -> running: endres, bekreftes av readback (`get_experiment`), `started_at` står i bevis som ISO-tekst; rollback er MANUELL fordi running -> draft er ulovlig", async () => {
    const r = rig("enforce");
    const id = await newExperiment();
    const w = await mark();
    const key = "auth2b-grw-run";
    expect(await r.run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: id, status: "running" }, key)).toMatchObject({ ok: true });
    expect(await statusOf(id)).toBe("running");
    const block = await lastBlock(w);
    expect(block).toMatchObject({
      mode: "enforce", adapter: "growth.set_experiment_status", verdict: "verified", violations: [],
      before: { state: { status: "draft", has_result_summary: false } },
      after: { state: { status: "running", has_result_summary: false } },
      rollback: { kind: "manual", steps: [] }
    });
    expect(typeof block["after"].context.started_at).toBe("string");
    expect(await ledger(key)).toMatchObject({ status: "succeeded" });
  });

  it("ulovlig overgang (draft -> concluded) blokkeres FØR noe skrives: ingen ledger-rad og uendret status; ukjent eksperiment og annen tenant gir `experiment_not_found`", async () => {
    const r = rig("enforce");
    const id = await newExperiment();
    const key = "auth2b-grw-illegal";
    expect(await r.run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: id, status: "concluded" }, key)).toEqual({ ok: false, reason: "class_c_preflight_invalid:invalid_transition:draft_to_concluded" });
    expect(await ledger(key)).toBeUndefined();
    expect(await statusOf(id)).toBe("draft");
    expect(await r.run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: "grw-ex-finnes-ikke", status: "running" })).toEqual({ ok: false, reason: "class_c_preflight_invalid:experiment_not_found" });
    const foreign = await newExperiment(OTHER);
    expect(await r.run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: foreign, status: "running" })).toEqual({ ok: false, reason: "class_c_preflight_invalid:experiment_not_found" });
  });

  it("abandoned -> draft har en kompenserende rollback (tilbake til abandoned) som er et FERDIG kall og kan utføres gjennom samme gateway; resultatoppsummeringen er aldri i bevis", async () => {
    const r = rig("enforce");
    const id = await newExperiment();
    expect(await r.run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: id, status: "abandoned" })).toMatchObject({ ok: true });
    const w = await mark();
    expect(await r.run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: id, status: "draft", result_summary: FRITEKST })).toMatchObject({ ok: true });
    const block = await lastBlock(w);
    expect(block).toMatchObject({
      verdict: "verified", after: { state: { status: "draft", has_result_summary: true } },
      rollback: { kind: "compensating_action", registered: [true], steps: [{ tool_id: "growth", action: "set_experiment_status", parameters: { experiment_id: id, status: "abandoned" } }] }
    });
    expect(JSON.stringify(block)).not.toContain(FRITEKST);
    const plan = block["rollback"].steps[0] as { tool_id: string; action: string; parameters: Record<string, JsonValue> };
    expect((await r.run(plan.tool_id, plan.action, plan.parameters)).ok).toBe(true);
    expect(await statusOf(id)).toBe("abandoned");
  });

  it("observe: utfallet er som uten pipeline (også for en ulovlig overgang, som tjenesten selv avviser), med `would_block` i beviset; AV gir ingen class_c-blokk", async () => {
    const id = await newExperiment();
    const w = await mark();
    expect(await rig("observe").run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: id, status: "running" })).toMatchObject({ ok: true });
    expect(await lastBlock(w)).toMatchObject({ mode: "observe", verdict: "verified", would_block: [] });
    const w2 = await mark();
    const illegal = await rig("observe").run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: id, status: "draft" });
    expect(illegal.ok).toBe(false); // running -> draft er ulovlig; tjenesten avviser (som på main), pipelinen noterer kun
    expect((await lastBlock(w2))["would_block"]).toContain("preflight:preflight_invalid:invalid_transition:running_to_draft");
    const off = await newExperiment();
    const w3 = await mark();
    expect(await rig("off").run("growth", "set_experiment_status", { tenant_id: TENANT, experiment_id: off, status: "running" })).toMatchObject({ ok: true });
    expect((await auditSince(w3)).every((a) => a.payload["class_c"] === undefined)).toBe(true);
  });
});

describe("growth.conclude_experiment: enforce mot det ekte eksperimentregisteret (identitet fra konteksten, `get_experiment_report` som lesing)", () => {
  it("eier-valgt vinner: utfallsraden finnes, eksperimentet er `concluded`, bevis har ingen fritekst; replay gir deduplicated; nytt kall på det avsluttede eksperimentet blokkeres", async () => {
    const r = rig("enforce");
    const { experimentId, challenger } = await newRunningExperiment();
    const w = await mark();
    const key = "auth2b-grw-conclude";
    const params = { experiment_id: experimentId, decided_by: "owner", verdict: "winner", winner_variant_id: challenger, rationale: FRITEKST } as const;
    const res = await r.run("growth", "conclude_experiment", params, key);
    expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
    expect(await statusOf(experimentId)).toBe("concluded");
    const outcomes = (await admin.query("SELECT outcome_id, verdict, winner_variant_id FROM marketing_experiment_outcomes WHERE experiment_id = $1", [experimentId])).rows;
    expect(outcomes).toHaveLength(1);
    const block = await lastBlock(w);
    expect(block).toMatchObject({
      mode: "enforce", adapter: "growth.conclude_experiment", verdict: "verified", violations: [],
      before: { state: { status: "running", outcome_recorded: false } },
      after: { state: { status: "concluded", outcome_recorded: true, outcome_verdict: "winner", outcome_winner: challenger } },
      rollback: { kind: "manual", steps: [] }
    });
    expect(JSON.stringify(block)).not.toContain(FRITEKST);
    expect(await ledger(key)).toMatchObject({ status: "succeeded" });
    const w2 = await mark();
    expect(await r.run("growth", "conclude_experiment", params, key)).toMatchObject({ ok: true, deduplicated: true });
    expect((await auditSince(w2)).map((a) => a.type)).toEqual(["tool.deduplicated"]);
    const again = "auth2b-grw-conclude-again";
    expect(await r.run("growth", "conclude_experiment", params, again)).toEqual({ ok: false, reason: "class_c_preflight_invalid:experiment_closed:concluded" });
    expect(await ledger(again)).toBeUndefined();
  });

  it("inconclusive lar statusen stå (running), og en NY nøkkel med samme dom gir tjenestens replay (samme utfallsrad) som likevel bekreftes", async () => {
    const r = rig("enforce");
    const { experimentId } = await newRunningExperiment();
    const w = await mark();
    expect(await r.run("growth", "conclude_experiment", { experiment_id: experimentId, decided_by: "owner", verdict: "inconclusive" })).toMatchObject({ ok: true });
    expect(await statusOf(experimentId)).toBe("running");
    expect(await lastBlock(w)).toMatchObject({ verdict: "verified", after: { state: { status: "running", outcome_recorded: true, outcome_verdict: "inconclusive" } } });
    const w2 = await mark();
    expect(await r.run("growth", "conclude_experiment", { experiment_id: experimentId, decided_by: "owner", verdict: "inconclusive" })).toMatchObject({ ok: true });
    expect(await lastBlock(w2)).toMatchObject({ verdict: "verified", after: { context: { replayed: true } } });
    expect((await admin.query("SELECT count(*)::int AS n FROM marketing_experiment_outcomes WHERE experiment_id = $1", [experimentId])).rows[0].n).toBe(1);
  });

  it("abandoned avslutter som `abandoned`; en vinner som ikke er variant i eksperimentet, et ukjent eksperiment og et eksperiment i en annen tenant blokkeres FØR noe skrives", async () => {
    const r = rig("enforce");
    const { experimentId } = await newRunningExperiment();
    const key = "auth2b-grw-badwinner";
    expect(await r.run("growth", "conclude_experiment", { experiment_id: experimentId, decided_by: "owner", verdict: "winner", winner_variant_id: "grw-xv-ikke-med" }, key)).toEqual({ ok: false, reason: "class_c_preflight_invalid:winner_not_in_experiment" });
    expect(await ledger(key)).toBeUndefined();
    // registeret krever en plan før et utfall kan registreres (også `abandoned`): blokkeres i preflight i stedet for å feile etter reservasjon
    const noPlan = await newRunningExperiment(false);
    const planKey = "auth2b-grw-noplan";
    expect(await r.run("growth", "conclude_experiment", { experiment_id: noPlan.experimentId, decided_by: "owner", verdict: "abandoned" }, planKey)).toEqual({ ok: false, reason: "class_c_preflight_invalid:experiment_plan_missing" });
    expect(await ledger(planKey)).toBeUndefined();
    const unknown = await r.run("growth", "conclude_experiment", { experiment_id: "grw-ex-finnes-ikke", decided_by: "owner", verdict: "abandoned" });
    expect(unknown.ok).toBe(false);
    expect((unknown as { reason: string }).reason).toMatch(/^class_c_(target_not_found|preflight_failed|preflight_invalid)/);
    const foreign = await r.run("growth", "conclude_experiment", { experiment_id: experimentId, decided_by: "owner", verdict: "abandoned" }, undefined, otherIdentity);
    expect(foreign.ok).toBe(false);
    expect(await statusOf(experimentId)).toBe("running");
    const w = await mark();
    expect(await r.run("growth", "conclude_experiment", { experiment_id: experimentId, decided_by: "owner", verdict: "abandoned" })).toMatchObject({ ok: true });
    expect(await statusOf(experimentId)).toBe("abandoned");
    expect(await lastBlock(w)).toMatchObject({ verdict: "verified", after: { state: { status: "abandoned", outcome_verdict: "abandoned" } } });
  });

  it("F-3: regelmodus med en oppgitt vinner (tjenesten ignorerer den): en id utenfor eksperimentet (flyt A) og en variant evalueringen ikke kårer (flyt B) gir begge `ok` og `verified` mot det ekte registeret; raden har evalueringens vinner", async () => {
    const r = rig("enforce");
    const a = await newRunningExperiment();
    const wa = await mark();
    expect(await r.run("growth", "conclude_experiment", { experiment_id: a.experimentId, decided_by: "rule", winner_variant_id: "grw-xv-ikke-med" })).toMatchObject({ ok: true });
    expect(await lastBlock(wa)).toMatchObject({ verdict: "verified", violations: [], after: { state: { outcome_recorded: true, outcome_winner: null } } });
    const b = await newRunningExperiment();
    const wb = await mark();
    expect(await r.run("growth", "conclude_experiment", { experiment_id: b.experimentId, decided_by: "rule", winner_variant_id: b.challenger })).toMatchObject({ ok: true });
    expect(await lastBlock(wb)).toMatchObject({ verdict: "verified", violations: [], after: { state: { outcome_recorded: true, outcome_winner: null } } });
    // tjenestens rad: evalueringens vinner (ingen observasjoner = ingen vinner), aldri den oppgitte
    expect((await admin.query("SELECT winner_variant_id, decided_by FROM marketing_experiment_outcomes WHERE experiment_id = $1", [b.experimentId])).rows).toEqual([{ winner_variant_id: null, decided_by: "rule" }]);
  });

  it("observe: samme utfall som uten pipeline, `class_c` med `verified`; AV: ingen class_c-blokk og eksperimentet avsluttes som på main", async () => {
    const a = await newRunningExperiment();
    const w = await mark();
    expect(await rig("observe").run("growth", "conclude_experiment", { experiment_id: a.experimentId, decided_by: "owner", verdict: "no_winner" })).toMatchObject({ ok: true });
    expect(await lastBlock(w)).toMatchObject({ mode: "observe", verdict: "verified", would_block: [] });
    expect(await statusOf(a.experimentId)).toBe("concluded");
    const b = await newRunningExperiment();
    const w2 = await mark();
    expect(await rig("off").run("growth", "conclude_experiment", { experiment_id: b.experimentId, decided_by: "owner", verdict: "no_winner" })).toMatchObject({ ok: true });
    expect((await auditSince(w2)).every((x) => x.payload["class_c"] === undefined)).toBe(true);
    expect(await statusOf(b.experimentId)).toBe("concluded");
  });
});
