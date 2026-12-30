import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BusinessService, BusinessTransport } from "@jarvis/business";
import { canonicalizeStrict, type IdentityContext, type JsonValue, type MemorySpace } from "@jarvis/contracts";
import { PgApprovalStore } from "@jarvis/core";
import { ControlCenterRegistry, ExecutiveService, ExecutiveTransport, executiveToolDefinitions, type ControlCenterReport, type ExecutiveServiceOptions } from "@jarvis/executive";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { DomainPauseRegistry, SituationEngine, SituationsTransport, situationsToolDefinitions, type AutonomyGrantOptions, type SituationEngineOptions } from "@jarvis/situations";
import { ToolGateway, buildToolManifest, firstWaveTools, isUnconfirmedOutcomeReason, type SecretProvider, type ToolResult } from "@jarvis/tool-gateway";
import { withDomainAdvisoryLocks } from "../../../modules/situations/src/advisory-lock.ts";
import { autonomyClearAuditInTx, autonomyClearAuditRestorableInTx, autonomyGrantAuditInTx, createAutonomyAudit, readRevokedAutonomyInTx } from "../src/autonomy-audit.ts";
import { createAuthorityCenter } from "../src/control-center/authority.ts";
import { createControlCenterRegistry, registerControlCenters } from "../src/control-center/register.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-AUTONOMY1 (D-41) mot EKTE Postgres/RLS (app-rolle), EKTE `ToolGateway` + `PolicyGateway` + `SituationEngine` og de EKTE revisjonskrokene: eierens opprettelse, erstatning og gjenoppretting av autonomi-bindinger.
 * Hver sperre bevises for seg (ingen rad og ingen innvilgelsesrad), tilbakelesing, revisjonsrad med før-bilde i samme transaksjon, idempotens og «alt eller ingenting» ved gjenoppretting.
 */
let db: H0Db;
const TENANT_A = "tenant-ag-a";
const TENANT_B = "tenant-ag-b";
const OWNER = "person-ag-owner";
const OWNER_B = "person-ag-b";
const MEMBER = "person-ag-member";
const secrets: SecretProvider = { name: "test", async get() { return "test-token"; } };
const authority = { owner_person_id: OWNER, owner_tenants: [TENANT_A] };
const idFor = (person: string, tenant: string, extra: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: "personal", session_id: `s-${person}`, device_id: "dev", channel: "web", auth_strength: "signed", ...extra
});
const owner = idFor(OWNER, TENANT_A);
// Sammensatt ved kjøring (ingen nøkkellignende literal i repoet).
const FAKE = `${["sk", "ant", "api03"].join("-")}-${"FALSKNOKKELFORTEST".concat("0123456789ABCDEF")}`;
// Utløp må ligge i fremtiden og høyst 365 dager frem: regnet fra kjøretidspunktet.
const EXPIRES = new Date(Date.now() + 100 * 86_400_000).toISOString();

const PRODUCTION_DEFS = new Map(firstWaveTools({}).map((d) => [`${d.tool_id}:${d.action}`, d] as const));
const productionLookup = (t: string, a: string) => PRODUCTION_DEFS.get(`${t}:${a}`);
const followup = (tenant = TENANT_A, title = "Følg opp {{situation_id}}"): Record<string, JsonValue> => ({ tenant_id: tenant, title, due_at: "2030-01-01T00:00:00Z" });

const grantHooks: AutonomyGrantOptions = { audit: autonomyGrantAuditInTx, readRevoked: readRevokedAutonomyInTx };
/** `grant: false` = motoren slik den er uten flagget (ingen innvilgelseskrok). */
const newEngine = (options: Partial<SituationEngineOptions> & { grant?: boolean } = {}): SituationEngine => {
  const { grant, ...rest } = options;
  return new SituationEngine(db.appPool, new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER }), { owner_person_id: OWNER }, {
    definitionLookup: productionLookup, autonomyClearAudit: autonomyClearAuditInTx,
    // samme kobling som komposisjonsroten: med grant på erstattes tilbakekallets revisjonskrok av den gjenopprettbare
    ...(grant === false ? {} : { autonomyGrant: grantHooks, autonomyClearAudit: autonomyClearAuditRestorableInTx }), ...rest
  });
};

interface Wired { gateway: ToolGateway; engine: SituationEngine; service: ExecutiveService; registry: ControlCenterRegistry }
/** Ny gateway pr. kall (rate-grensen er pr. gateway). `grant: false` = flagget AV: verken motorkrok, definisjoner eller tjenesteport. */
function wire(options: { grant?: boolean; engine?: SituationEngine; serviceOptions?: ExecutiveServiceOptions; killSwitch?: KillSwitch } = {}): Wired {
  const grant = options.grant !== false;
  const engine = options.engine ?? newEngine({ grant });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.appPool), killSwitch: options.killSwitch ?? new KillSwitch(), authority });
  const gateway = new ToolGateway(db.appPool, policy, secrets);
  const pauses = new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER });
  for (const tool of situationsToolDefinitions(new SituationsTransport(engine, pauses), { autonomyExpiry: true, autonomyScope: true, ...(grant ? { autonomyGrant: true } : {}) })) gateway.register(tool);
  const registry = createControlCenterRegistry({ authority });
  const service = new ExecutiveService(gateway, {
    controlCenters: registry, autonomyAudit: createAutonomyAudit(db.appPool), ...(grant ? { autonomyGrantAudited: () => engine.auditsAutonomyGrants } : {}), ...options.serviceOptions
  });
  for (const tool of executiveToolDefinitions(new ExecutiveTransport(service), { autonomyRevoke: true, ...(grant ? { autonomyGrant: true } : {}) })) gateway.register(tool);
  return { gateway, engine, service, registry };
}

/** Senterets verktøyoppslag slik komposisjonsroten har det: ett register med de gatede verktøyene OG målene en binding peker på. */
const centerTools = (w: Wired) => ({ list: () => w.gateway.list(), get: (t: string, a: string) => w.gateway.get(t, a) ?? productionLookup(t, a) });
const set = (w: Wired, parameters: Record<string, JsonValue>, identity: IdentityContext = owner, extra: { idempotency_key?: string } = {}) =>
  w.gateway.execute({ identity, tool_id: "executive", action: "set_autonomy_binding", parameters, ...extra });
const restore = (w: Wired, domain: string, identity: IdentityContext = owner) => w.gateway.execute({ identity, tool_id: "executive", action: "restore_autonomy_binding", parameters: { domain } });
const revoke = (w: Wired, domain: string, identity: IdentityContext = owner) => w.gateway.execute({ identity, tool_id: "executive", action: "revoke_autonomy_binding", parameters: { domain } });
const reasonOf = (r: ToolResult): string => (r.ok ? "" : r.reason);

interface PolicyRow {
  tenant_id: string; memory_space_id: string; domain: string; scope_key: string; tool_id: string; action: string; enabled: boolean; parameters: Record<string, unknown>; actor_person_id: string;
  max_acts_per_day: number; expires_at: Date | null; acts_in_window: number; acts_window_start: Date | null;
}
const rowsOf = async (domain: string): Promise<PolicyRow[]> =>
  (await db.adminPool.query("SELECT * FROM situation_autonomy_policies WHERE domain = $1 ORDER BY tenant_id, memory_space_id, scope_key", [domain])).rows as PolicyRow[];
interface AuditRow { audit_id: string; type: string; tool_id: string | null; action: string | null; person_id: string | null; payload: Record<string, unknown> }
const auditOf = async (type: string, domain: string, tenant = TENANT_A): Promise<AuditRow[]> =>
  (await db.adminPool.query("SELECT audit_id, type, tool_id, action, person_id, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 AND payload->>'domain' = $3 ORDER BY audit_id", [tenant, type, domain])).rows as AuditRow[];
const untouched = async (domain: string): Promise<void> => {
  expect(await rowsOf(domain), "ingen binding skrevet").toEqual([]);
  expect(await auditOf("autonomy_binding.granted", domain)).toEqual([]);
};

beforeAll(async () => {
  db = await startH0Db("ag");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: OWNER }, { tenant_id: TENANT_B, person_id: OWNER_B }]);
  await db.adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [MEMBER]);
  await db.adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [MEMBER, TENANT_A]);
}, 240_000);

afterAll(async () => { await db?.stop(); }, 120_000);

describe("eieren oppretter og erstatter en binding (revisjon med før-bilde, tilbakelesing, idempotens)", () => {
  it("ny binding: raden skrives, revisjonsraden har `before: null` og etter-bildet, svaret gjentar aldri parametrene", async () => {
    const w = wire();
    const r = await set(w, { domain: "ag-ny", tool_id: "business", action: "create_followup", parameters: followup(), max_acts_per_day: 3, expires_at: EXPIRES });
    expect(r, reasonOf(r)).toMatchObject({ ok: true, data: { domain: "ag-ny", memory_space: "personal", scope_key: "*", tool_id: "business", action: "create_followup", enabled: true, max_acts_per_day: 3, expires_at: EXPIRES, replaced: false } });
    expect(JSON.stringify((r as { data: unknown }).data)).not.toContain("parameters");
    expect(await rowsOf("ag-ny")).toMatchObject([{ tenant_id: TENANT_A, memory_space_id: "personal", scope_key: "*", parameters: followup(), actor_person_id: OWNER, max_acts_per_day: 3, enabled: true }]);
    const granted = await auditOf("autonomy_binding.granted", "ag-ny");
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({ tool_id: "situations", action: "set_autonomy_policy", person_id: OWNER });
    expect(granted[0]!.payload).toMatchObject({ domain: "ag-ny", memory_space: "personal", scope_key: "*", replaced: false, before: null, after: { tool_id: "business", action: "create_followup", parameters: followup(), max_acts_per_day: 3, expires_at: EXPIRES } });
  });

  it("erstatning: før-bildet er forrige verdier; samme kall igjen gir samme tilstand (ingen duplikatrad) og en idempotensnøkkel dedupliseres", async () => {
    const w = wire();
    expect((await set(w, { domain: "ag-erstatt", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "gammel") })).ok).toBe(true);
    const second = await set(w, { domain: "ag-erstatt", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "ny"), enabled: false }, owner, { idempotency_key: "k-ag-1" });
    expect(second).toMatchObject({ ok: true, data: { replaced: true, enabled: false } });
    const audit = await auditOf("autonomy_binding.granted", "ag-erstatt");
    expect(audit.map((a) => a.payload["replaced"])).toEqual([false, true]);
    expect(audit[1]!.payload["before"]).toMatchObject({ parameters: followup(TENANT_A, "gammel"), enabled: true, actor_person_id: OWNER });
    expect(audit[1]!.payload["after"]).toMatchObject({ parameters: followup(TENANT_A, "ny"), enabled: false });
    const again = await set(w, { domain: "ag-erstatt", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "ny"), enabled: false }, owner, { idempotency_key: "k-ag-1" });
    expect(again).toMatchObject({ ok: true, deduplicated: true });
    expect(await auditOf("autonomy_binding.granted", "ag-erstatt")).toHaveLength(2);
    expect(await rowsOf("ag-erstatt")).toHaveLength(1);
  });

  it("atomisk: en revisjonskrok som kaster gir INGEN skriving (ny binding) og lar en eksisterende binding stå uendret (erstatning)", async () => {
    expect((await set(wire(), { domain: "ag-atom", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "behold") })).ok).toBe(true);
    const broken = newEngine({ autonomyGrant: { audit: async () => { throw new Error("audit_db_down"); }, readRevoked: readRevokedAutonomyInTx } });
    const replace = await set(wire({ engine: broken }), { domain: "ag-atom", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "skal-ikke-skrives") });
    expect(replace.ok).toBe(false);
    const create = await set(wire({ engine: broken }), { domain: "ag-atom-ny", tool_id: "business", action: "create_followup", parameters: followup() });
    expect(create.ok).toBe(false);
    expect((await rowsOf("ag-atom")).map((r) => r.parameters["title"])).toEqual(["behold"]);
    expect(await rowsOf("ag-atom-ny")).toEqual([]);
  });

  it("uten revisjonsporten (motoren reviderer ikke) avvises innvilgelsen lukket, før noe leses eller skrives", async () => {
    const w = wire({ serviceOptions: { autonomyGrantAudited: () => false } });
    const r = await set(w, { domain: "ag-ukoblet", tool_id: "business", action: "create_followup", parameters: followup() });
    expect(reasonOf(r)).toContain("autonomy_grant_not_configured");
    await untouched("ag-ukoblet");
    expect(reasonOf(await restore(w, "ag-ukoblet"))).toContain("autonomy_grant_not_configured");
  });
});

describe("sperrer for å GI autonomi: hver for seg, ingen rad og ingen innvilgelsesrad", () => {
  const good = (domain: string): Record<string, JsonValue> => ({ domain, tool_id: "business", action: "create_followup", parameters: followup() });
  const identities: ReadonlyArray<readonly [string, string, IdentityContext, RegExp]> = [
    ["delegat (delegation_id)", "ag-n-delegat", idFor(OWNER, TENANT_A, { delegation_id: "del-1" }), /./],
    ["tale", "ag-n-voice", idFor(OWNER, TENANT_A, { channel: "voice" }), /^written_surface_required:channel_voice_not_allowed$/],
    ["Telegram", "ag-n-telegram", idFor(OWNER, TENANT_A, { channel: "telegram" }), /^written_surface_required:channel_telegram_not_allowed$/],
    ["klokke", "ag-n-watch", idFor(OWNER, TENANT_A, { channel: "watch" }), /^written_surface_required:channel_watch_not_allowed$/],
    ["ingen step-up (aktiv økt uten enhetssignatur)", "ag-n-active", idFor(OWNER, TENANT_A, { auth_strength: "active" }), /^step_up_required:signed_device_session$/],
    ["annen person i tenanten", "ag-n-member", idFor(MEMBER, TENANT_A), /^class_c_no_mandate$/],
    ["en annen tenants eier i egen tenant", "ag-n-b", idFor(OWNER_B, TENANT_B), /^class_c_no_mandate$/],
    ["eieren i en tenant som ikke er eierens", "ag-n-owner-b", idFor(OWNER, TENANT_B), /./]
  ];
  for (const [label, domain, identity, reason] of identities) {
    it(`${label}: opprettelse og gjenoppretting nektes`, async () => {
      const w = wire();
      const r = await set(w, good(domain), identity);
      expect(r.ok, label).toBe(false);
      expect(reasonOf(r)).toMatch(reason);
      await untouched(domain);
      const back = await restore(w, domain, identity);
      expect(back.ok).toBe(false);
      expect(reasonOf(back)).toMatch(reason);
    });
  }

  it("en modellbetjent tur (servingModel satt) nektes, lokal som sky", async () => {
    for (const [provider, action] of [["ollama", "set"], ["anthropic", "restore"]] as const) {
      const w = wire();
      const serving = { provider, model: "m" };
      const r = action === "set"
        ? await w.gateway.execute({ identity: owner, tool_id: "executive", action: "set_autonomy_binding", parameters: good("ag-n-model"), servingModel: serving })
        : await w.gateway.execute({ identity: owner, tool_id: "executive", action: "restore_autonomy_binding", parameters: { domain: "ag-n-model" }, servingModel: serving });
      expect(reasonOf(r)).toContain("autonomy_grant_model_origin_denied");
    }
    await untouched("ag-n-model");
  });

  const targets: ReadonlyArray<readonly [string, string, Record<string, JsonValue>, RegExp]> = [
    ["ukjent verktøy", "ag-n-unknown", { tool_id: "finnes_ikke", action: "gjor_noe", parameters: {} }, /action_not_bindable/],
    ["ukjent handling", "ag-n-unknown-action", { tool_id: "business", action: "finnes_ikke", parameters: {} }, /action_not_bindable/],
    ["klasse C-handling", "ag-n-class-c", { tool_id: "business", action: "complete_followup", parameters: { tenant_id: TENANT_A, followup_id: "f1" } }, /action_not_bindable/],
    ["ugyldig parameter (ukjent felt)", "ag-n-param", { tool_id: "business", action: "create_followup", parameters: { ...followup(), kanal: "web" } }, /bad_parameters:parameters:unrecognized_keys/],
    ["ugyldig parameter (feil type)", "ag-n-type", { tool_id: "business", action: "create_followup", parameters: { tenant_id: TENANT_A, title: 7, due_at: "2030-01-01" } }, /bad_parameters:title:invalid_type/],
    ["parametre for en annen tenant", "ag-n-scope", { tool_id: "business", action: "create_followup", parameters: followup(TENANT_B) }, /parameters_scope_mismatch:tenant_id/],
    ["ukjent plassholder", "ag-n-placeholder", { tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "{{reason}}") }, /situation_autonomy_placeholder_unknown/]
  ];
  for (const [label, domain, target, reason] of targets) {
    it(`${label}: avslått uten skriving`, async () => {
      const r = await set(wire(), { domain, ...target });
      expect(r.ok, label).toBe(false);
      expect(reasonOf(r)).toMatch(reason);
      await untouched(domain);
    });
  }

  it("motorens EGEN port: uten identitet, med en delegat eller en annen aktør enn identiteten skrives ingenting (uavhengig av gatewayen)", async () => {
    const engine = newEngine();
    const input = { domain: "ag-n-engine", tool_id: "business", action: "create_followup", parameters: followup() };
    await expect(engine.setAutonomyPolicy(TENANT_A, "personal", input, OWNER)).rejects.toThrow("autonomy_grant_refused:identity_missing");
    await expect(engine.setAutonomyPolicy(TENANT_A, "personal", input, OWNER, idFor(OWNER, TENANT_A, { delegation_id: "d" }))).rejects.toThrow("autonomy_grant_refused:delegated_identity");
    await expect(engine.setAutonomyPolicy(TENANT_A, "personal", input, OWNER, idFor(MEMBER, TENANT_A))).rejects.toThrow("autonomy_grant_refused:identity_mismatch");
    await expect(engine.setAutonomyPolicy(TENANT_A, "personal", input, OWNER, idFor(OWNER, TENANT_A, { channel: "voice" }))).rejects.toThrow("autonomy_grant_refused:step_up_required:channel_voice_not_allowed");
    await expect(engine.restoreAutonomyPolicies(TENANT_A, "personal", "ag-n-engine", OWNER)).rejects.toThrow("autonomy_grant_refused:identity_missing");
    await untouched("ag-n-engine");
  });

  it("flagget AV: handlingene finnes ikke, `restore_autonomy_policy` er ikke registrert og motoren skriver som før (ingen innvilgelsesrad)", async () => {
    const w = wire({ grant: false });
    expect(w.gateway.get("executive", "set_autonomy_binding")).toBeUndefined();
    expect(w.gateway.get("executive", "restore_autonomy_binding")).toBeUndefined();
    expect(w.gateway.get("situations", "restore_autonomy_policy")).toBeUndefined();
    expect((await set(w, good("ag-av"))).ok).toBe(false);
    const nested = await w.gateway.execute({ identity: owner, tool_id: "situations", action: "set_autonomy_policy", parameters: { domain: "ag-av", tool_id: "business", action: "create_followup", parameters: { kanal: "web" } } });
    expect(nested.ok, reasonOf(nested)).toBe(true);
    expect(await auditOf("autonomy_binding.granted", "ag-av")).toEqual([]);
    await expect(w.engine.restoreAutonomyPolicies(TENANT_A, "personal", "ag-av", OWNER, owner)).rejects.toThrow("situation_autonomy_restore_refused:grant_not_configured");
  });
});

describe("gjenoppretting av siste tilbakekall: alt eller ingenting, nøyaktig slik det sto", () => {
  const seedTwoScopes = async (domain: string): Promise<void> => {
    const w = wire();
    expect((await set(w, { domain, tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "bred"), max_acts_per_day: 4, expires_at: EXPIRES })).ok).toBe(true);
    const scoped = await set(w, { domain, tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "regel"), rule: "incident:incident_active", enabled: false });
    expect(scoped.ok, reasonOf(scoped)).toBe(true);
    await db.adminPool.query("UPDATE situation_autonomy_policies SET acts_in_window = 3, acts_window_start = now() WHERE domain = $1 AND scope_key = '*'", [domain]);
  };

  it("tilbakekall og gjenoppretting gir byte-like verdier (parametre, av/på, skop, døgntak, teller og utløp), revisjon med kilderaden; en ny gjenoppretting er en no-op", async () => {
    await seedTwoScopes("infra");
    const before = await rowsOf("infra");
    expect((await revoke(wire(), "infra")).ok).toBe(true);
    expect(await rowsOf("infra")).toEqual([]);
    const source = await auditOf("autonomy_binding.revoked", "infra");
    const r = await restore(wire(), "infra");
    expect(r, reasonOf(r)).toMatchObject({ ok: true, data: { restored: true, restored_scopes: ["*", "rule:incident:incident_active"] } });
    const after = await rowsOf("infra");
    const comparable = (rows: PolicyRow[]) => rows.map((x) => [x.scope_key, x.tool_id, x.action, x.enabled, x.parameters, x.max_acts_per_day, x.expires_at?.toISOString() ?? null, x.acts_in_window, x.acts_window_start?.toISOString() ?? null]);
    expect(comparable(after)).toEqual(comparable(before));
    expect(after.map((x) => x.actor_person_id)).toEqual([OWNER, OWNER]);
    const restored = await auditOf("autonomy_binding.restored", "infra");
    expect(restored).toHaveLength(1);
    expect(restored[0]!.payload).toMatchObject({ memory_space: "personal", restored_count: 2, source_audit_id: String(source.at(-1)!.audit_id) });
    const again = await restore(wire(), "infra");
    expect(again).toMatchObject({ ok: true, data: { restored: false } });
    expect(await auditOf("autonomy_binding.restored", "infra")).toHaveLength(1);
    expect(comparable(await rowsOf("infra"))).toEqual(comparable(before));
  });

  it("atomisk: en revisjonskrok som kaster ved gjenoppretting gir INGEN skriving, og en ny gjenoppretting med virkende revisjon går gjennom", async () => {
    expect((await set(wire(), { domain: "ag-atom-gjenopprett", tool_id: "business", action: "create_followup", parameters: followup() })).ok).toBe(true);
    expect((await revoke(wire(), "ag-atom-gjenopprett")).ok).toBe(true);
    const broken = newEngine({ autonomyGrant: { audit: async () => { throw new Error("audit_db_down"); }, readRevoked: readRevokedAutonomyInTx } });
    expect((await restore(wire({ engine: broken }), "ag-atom-gjenopprett")).ok).toBe(false);
    expect(await rowsOf("ag-atom-gjenopprett")).toEqual([]);
    expect(await auditOf("autonomy_binding.restored", "ag-atom-gjenopprett")).toEqual([]);
    expect((await restore(wire(), "ag-atom-gjenopprett")).ok).toBe(true);
  });

  it("en ny (annen) binding etter tilbakekallet stopper gjenopprettingen: ingenting overskrives eller legges til", async () => {
    expect((await set(wire(), { domain: "ag-konflikt", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "gammel") })).ok).toBe(true);
    expect((await revoke(wire(), "ag-konflikt")).ok).toBe(true);
    expect((await set(wire(), { domain: "ag-konflikt", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "nyere") })).ok).toBe(true);
    const r = await restore(wire(), "ag-konflikt");
    expect(reasonOf(r)).toContain("situation_autonomy_restore_refused:domain_has_bindings");
    expect((await rowsOf("ag-konflikt")).map((x) => x.parameters["title"])).toEqual(["nyere"]);
  });

  it("ingen tilbakekall å gjenopprette; annet minnerom og annen tenant sitt tilbakekall leses ikke", async () => {
    expect(reasonOf(await restore(wire(), "ag-aldri"))).toContain("situation_autonomy_restore_refused:nothing_to_restore");
    const business = idFor(OWNER, TENANT_A, { memory_space_id: "business" });
    expect((await set(wire(), { domain: "ag-rom", tool_id: "business", action: "create_followup", parameters: followup() }, business)).ok).toBe(true);
    expect((await revoke(wire(), "ag-rom", business)).ok).toBe(true);
    expect(reasonOf(await restore(wire(), "ag-rom"))).toContain("nothing_to_restore");
    expect((await restore(wire(), "ag-rom", business)).ok).toBe(true);
    expect((await rowsOf("ag-rom")).map((x) => `${x.tenant_id}/${x.memory_space_id}`)).toEqual([`${TENANT_A}/business`]);
  });

  it("redigerte verdier kan ikke gjenskapes: et parameter med en hemmelighetslignende verdi gir `image_incomplete`, verdien står aldri i revisjonen og ingenting skrives", async () => {
    expect((await set(wire(), { domain: "ag-hemmelig", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, `bruk ${FAKE}`) })).ok).toBe(true);
    expect((await revoke(wire(), "ag-hemmelig")).ok).toBe(true);
    for (const type of ["autonomy_binding.granted", "autonomy_binding.revoked"]) {
      expect(JSON.stringify(await auditOf(type, "ag-hemmelig")), type).not.toContain("FALSKNOKKELFORTEST");
    }
    expect((await auditOf("autonomy_binding.revoked", "ag-hemmelig"))[0]!.payload["removed"]).toEqual([expect.not.objectContaining({ parameters_digest: expect.anything() })]);
    expect(reasonOf(await restore(wire(), "ag-hemmelig"))).toContain("image_incomplete");
    expect(await rowsOf("ag-hemmelig")).toEqual([]);
  });

  it("et bilde som ikke stemmer med fingeravtrykket (eller en eldre rad uten) gjenopprettes ikke", async () => {
    const old = { scope_key: "*", tool_id: "business", action: "create_followup", enabled: true, parameters: followup(), actor_person_id: OWNER, expires_at: null, updated_at: EXPIRES };
    for (const [domain, row] of [["ag-gammel", old], ["ag-endret", { ...old, parameters_digest: "0".repeat(64), max_acts_per_day: 3, acts_window_start: null, acts_in_window: 0 }]] as const) {
      await db.adminPool.query(
        "INSERT INTO audit_events (tenant_id, person_id, type, decision, tool_id, action, payload) VALUES ($1, $2, 'autonomy_binding.revoked', 'ALLOW', 'situations', 'clear_autonomy_policy', $3)",
        [TENANT_A, OWNER, JSON.stringify({ domain, memory_space: "personal", removed_count: 1, removed: [row] })]
      );
      expect(reasonOf(await restore(wire(), domain)), domain).toContain("image_incomplete");
      expect(await rowsOf(domain)).toEqual([]);
    }
  });
});

describe("kontrollsenteret: «Gjenopprett autonomi» fra samme sted som tilbakekallet", () => {
  const report = async (w: Wired, restoreOn: boolean): Promise<ControlCenterReport> => {
    const center = createAuthorityCenter({
      pool: db.appPool, env: {}, authority, toolGateway: centerTools(w), autonomyRevoke: true, ...(restoreOn ? { autonomyRestore: true } : {}),
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] }, killSwitch: { currentStateDurable: async () => null }
    });
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date() });
    registry.register(center);
    return (await registry.report("authority", owner)) as ControlCenterReport;
  };

  it("etter et tilbakekall står domenet som «tilbakekalt» med en knapp, og å trykke på den gjenoppretter; uten gjenopprettingen finnes verken rad eller knapp", async () => {
    const hidden = "PARAMETERVERDI-SOM-IKKE-SKAL-VISES";
    expect((await set(wire(), { domain: "ag-senter", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, hidden) })).ok).toBe(true);
    expect((await revoke(wire(), "ag-senter")).ok).toBe(true);
    const w = wire();
    const off = await report(w, false);
    expect(off.actions.filter((a) => a.id.startsWith("authority.restore_autonomy:"))).toEqual([]);
    expect(off.sections.find((s) => s.id === "autonomy")!.items.some((i) => i.id.startsWith("revoked:"))).toBe(false);
    const on = await report(w, true);
    const action = on.actions.find((a) => a.id === "authority.restore_autonomy:personal:ag-senter")!;
    expect(action).toMatchObject({ endpoint: "/executive/mutate", body: { action: "restore_autonomy_binding", parameters: { domain: "ag-senter" } }, risk_class: "C", requires_step_up: true, item_id: "revoked:personal:ag-senter" });
    expect(JSON.stringify(on)).not.toContain(hidden);
    const pressed = await w.gateway.execute({ identity: owner, tool_id: "executive", action: "restore_autonomy_binding", parameters: action.body["parameters"] as Record<string, JsonValue> });
    expect(pressed.ok, reasonOf(pressed)).toBe(true);
    const bound = await report(wire(), true);
    expect(bound.actions.some((a) => a.id === "authority.restore_autonomy:personal:ag-senter")).toBe(false);
    expect(bound.actions.some((a) => a.id === "authority.revoke_autonomy:personal:ag-senter")).toBe(true);
  });
});

/** En rad i et tilbakekallsbilde slik revisjonen skriver den (med gyldig fingeravtrykk), med vilkårlige felt overstyrt. */
const image = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  const parameters = (over["parameters"] ?? followup()) as Record<string, JsonValue>;
  return {
    scope_key: "*", tool_id: "business", action: "create_followup", enabled: true, parameters, parameters_digest: createHash("sha256").update(canonicalizeStrict(parameters), "utf8").digest("hex"),
    expires_at: null, max_acts_per_day: 5, acts_window_start: null, acts_in_window: 0, ...over
  };
};
/** Skriver en `autonomy_binding.revoked`-rad utenom applikasjonen (det gjenopprettingen leser). */
const fakeRevocation = async (domain: string, removed: unknown[], extra: { count?: number; space?: string; ageDays?: number } = {}): Promise<void> => {
  await db.adminPool.query(
    "INSERT INTO audit_events (tenant_id, person_id, type, decision, tool_id, action, payload, at) VALUES ($1, $2, 'autonomy_binding.revoked', 'ALLOW', 'situations', 'clear_autonomy_policy', $3, now() - make_interval(days => $4::integer))",
    [TENANT_A, OWNER, JSON.stringify({ domain, memory_space: extra.space ?? "personal", removed_count: extra.count ?? removed.length, removed }), extra.ageDays ?? 0]
  );
};
const nothingRestored = async (domain: string): Promise<void> => {
  expect(await rowsOf(domain), "ingen binding gjenopprettet").toEqual([]);
  expect(await auditOf("autonomy_binding.restored", domain)).toEqual([]);
};
const DOOR = "home_assistant:door_open_too_long";
const scopedDelete = async (domain: string): Promise<void> => { await db.adminPool.query("DELETE FROM situation_autonomy_policies WHERE domain = $1", [domain]); };
const readsVia = (engine: SituationEngine) => (identity: IdentityContext) => engine.listAutonomyPolicies(identity.tenant_id, identity.memory_space_id as MemorySpace);

describe("gjenopprettingens vakter, hver for seg: revisjonsraden prøves som en ny innvilgelse", () => {
  const cases: ReadonlyArray<readonly [string, string, ReadonlyArray<Record<string, unknown>>, RegExp]> = [
    ["klasse C-handling", "ag-r-c", [image({ action: "complete_followup", parameters: { tenant_id: TENANT_A, followup_id: "f1" } })], /action_not_bindable/],
    ["ukjent felt i parametrene", "ag-r-felt", [image({ parameters: { ...followup(), kanal: "web" } })], /bad_parameters:parameters:unrecognized_keys/],
    ["fysisk handling", "ag-r-fysisk", [image({ tool_id: "home-assistant", action: "lock_set", parameters: {} })], /physical_action_not_bindable/],
    ["ukjent plassholder", "ag-r-plassholder", [image({ parameters: followup(TENANT_A, "{{reason}}") })], /situation_autonomy_placeholder_unknown/],
    ["en annen tenants id i parametrene", "ag-r-tenant", [image({ parameters: followup(TENANT_B) })], /parameters_scope_mismatch:tenant_id/],
    ["skop fra et annet domene", "ag-r-skop", [image({ scope_key: "rule:incident:incident_active" })], /rule_not_in_domain/],
    ["ansvarlig person uten medlemskap i tenanten", "ag-r-medlem", [image({ parameters: { ...followup(), owner_person_id: OWNER_B } })], /owner_not_in_tenant/],
    ["samme skop to ganger", "ag-r-dobbelt", [image(), image({ parameters: followup(TENANT_A, "annen") })], /image_incomplete/]
  ];
  for (const [label, domain, removed, reason] of cases) {
    it(`${label}: ingenting gjenopprettes`, async () => {
      await fakeRevocation(domain, [...removed]);
      const r = await restore(wire(), domain);
      expect(r.ok, label).toBe(false);
      expect(reasonOf(r)).toMatch(reason);
      await nothingRestored(domain);
    });
  }

  it("avkortet bilde (antallet stemmer ikke) gjenopprettes ikke", async () => {
    await fakeRevocation("ag-r-antall", [image()], { count: 2 });
    expect(reasonOf(await restore(wire(), "ag-r-antall"))).toContain("image_incomplete");
    await nothingRestored("ag-r-antall");
  });

  it("eldre enn gjenopprettingsvinduet finnes ikke lenger; innenfor vinduet går det", async () => {
    await fakeRevocation("ag-r-gammel", [image()], { ageDays: 400 });
    expect(reasonOf(await restore(wire(), "ag-r-gammel"))).toContain("nothing_to_restore");
    await nothingRestored("ag-r-gammel");
    await fakeRevocation("ag-r-fersk", [image()], { ageDays: 10 });
    expect((await restore(wire(), "ag-r-fersk")).ok).toBe(true);
    expect(await rowsOf("ag-r-fersk")).toHaveLength(1);
  });

  it("et domene som kun informerer gjenopprettes aldri, heller ikke fra en rad", async () => {
    await fakeRevocation("health", [image()]);
    expect(reasonOf(await restore(wire(), "health"))).toContain("situation_act_domain_forbidden:health");
    await nothingRestored("health");
  });

  it("verktøyet må fortsatt være bindbart ved gjenopprettingen (definisjonen kan ha endret seg)", async () => {
    await fakeRevocation("ag-r-sperret", [image()]);
    const gone = newEngine({ definitionLookup: () => undefined });
    expect(reasonOf(await restore(wire({ engine: gone }), "ag-r-sperret"))).toContain("action_not_bindable");
    const flagged = newEngine({ definitionLookup: (t, a) => { const d = productionLookup(t, a); return d === undefined ? undefined : { ...d, autonomy_bindable: false }; } });
    expect(reasonOf(await restore(wire({ engine: flagged }), "ag-r-sperret"))).toContain("action_not_bindable");
    await nothingRestored("ag-r-sperret");
    expect((await restore(wire(), "ag-r-sperret")).ok).toBe(true);
  });

  it("en skopform motoren ikke kjenner avslås av motoren selv, uansett hva leseren gir", async () => {
    const odd = newEngine({
      autonomyGrant: { audit: autonomyGrantAuditInTx, readRevoked: async () => ({ complete: true, source_audit_id: "1", revoked_at: "", bindings: [{ scope_key: "bogus", tool_id: "business", action: "create_followup", enabled: true, parameters: followup(), expires_at: null, max_acts_per_day: 5, acts_window_start: null, acts_in_window: 0 }] }) }
    });
    await expect(odd.restoreAutonomyPolicies(TENANT_A, "personal", "ag-r-form", OWNER, owner)).rejects.toThrow("image_incomplete");
    await nothingRestored("ag-r-form");
  });

  it("kun eieren: motorens egen eier-port gjelder selv med en annen persons signerte økt", async () => {
    await fakeRevocation("ag-r-eier", [image()]);
    await expect(newEngine().restoreAutonomyPolicies(TENANT_A, "personal", "ag-r-eier", MEMBER, idFor(MEMBER, TENANT_A))).rejects.toThrow("unauthorized");
    // eierens navn som aktør er ikke nok: identiteten må være eierens egen, og aldri en delegats
    await expect(newEngine().restoreAutonomyPolicies(TENANT_A, "personal", "ag-r-eier", OWNER, idFor(MEMBER, TENANT_A))).rejects.toThrow("identity_mismatch");
    await expect(newEngine().restoreAutonomyPolicies(TENANT_A, "personal", "ag-r-eier", OWNER, idFor(OWNER, TENANT_A, { delegation_id: "del-1" }))).rejects.toThrow("delegated_identity");
    await nothingRestored("ag-r-eier");
  });

  it("det SISTE tilbakekallet vinner", async () => {
    for (const title of ["første", "andre"]) {
      expect((await set(wire(), { domain: "ag-siste", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, title) })).ok).toBe(true);
      expect((await revoke(wire(), "ag-siste")).ok).toBe(true);
    }
    expect((await restore(wire(), "ag-siste")).ok).toBe(true);
    expect((await rowsOf("ag-siste")).map((x) => x.parameters["title"])).toEqual(["andre"]);
  });

  it("«allerede gjenopprettet» krever NØYAKTIG like bindinger: en avslått kopi, eller bare en del av dem, er en konflikt", async () => {
    const grant = { domain: "ag-like", tool_id: "business", action: "create_followup", parameters: followup() };
    expect((await set(wire(), grant)).ok).toBe(true);
    expect((await revoke(wire(), "ag-like")).ok).toBe(true);
    expect((await set(wire(), { ...grant, enabled: false })).ok).toBe(true);
    expect(reasonOf(await restore(wire(), "ag-like"))).toContain("domain_has_bindings");

    await scopedDelete("home");
    const broad = { domain: "home", tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, "bred") };
    expect((await set(wire(), broad)).ok).toBe(true);
    expect((await set(wire(), { ...broad, parameters: followup(TENANT_A, "regel"), rule: DOOR })).ok).toBe(true);
    expect((await revoke(wire(), "home")).ok).toBe(true);
    expect((await set(wire(), broad)).ok).toBe(true);
    expect(reasonOf(await restore(wire(), "home"))).toContain("domain_has_bindings");
    expect(await rowsOf("home")).toHaveLength(1);
    await scopedDelete("home");
  });

  it("verktøyene krever step-up og er eier-kun på gateway-nivå (både executive og situations)", async () => {
    const w = wire();
    for (const [tool, action] of [["situations", "restore_autonomy_policy"], ["executive", "set_autonomy_binding"], ["executive", "restore_autonomy_binding"]] as const) {
      expect(w.gateway.get(tool, action), `${tool}.${action}`).toMatchObject({ step_up_required: true, owner_only: true, capability_class: "C" });
    }
    const weak = await w.gateway.execute({ identity: idFor(OWNER, TENANT_A, { auth_strength: "active" }), tool_id: "situations", action: "restore_autonomy_policy", parameters: { domain: "ag-gw" } });
    expect(reasonOf(weak)).toBe("step_up_required:signed_device_session");
  });

  it("modellbetjente kall til situations-verktøyene avvises i deterministisk kode", async () => {
    const serving = { provider: "ollama", model: "m" };
    const w = wire();
    for (const [action, parameters] of [["set_autonomy_policy", { domain: "ag-modell", tool_id: "business", action: "create_followup", parameters: followup() }], ["restore_autonomy_policy", { domain: "ag-modell" }]] as const) {
      const r = await w.gateway.execute({ identity: owner, tool_id: "situations", action, parameters: parameters as unknown as Record<string, JsonValue>, servingModel: serving });
      expect(reasonOf(r), action).toContain("autonomy_grant_model_origin_denied");
    }
    await untouched("ag-modell");
  });
});

describe("ansvarlig person i parametrene må høre til bindingens tenant", () => {
  const grant = (domain: string, person: string): Record<string, JsonValue> => ({ domain, tool_id: "business", action: "create_followup", parameters: { ...followup(), owner_person_id: person } });

  it("en annen tenants person, en ukjent person og et utløpt medlemskap avslås; et brukbart medlem går gjennom", async () => {
    await db.adminPool.query("INSERT INTO people (person_id, display_name) VALUES ('person-ag-gammel', 'person-ag-gammel')");
    await db.adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role, valid_to) VALUES ('person-ag-gammel', $1, 'member', now() - interval '1 day')", [TENANT_A]);
    for (const [label, person] of [["annen tenant", OWNER_B], ["ukjent", "person-ag-finnes-ikke"], ["utløpt medlemskap", "person-ag-gammel"]] as const) {
      const r = await set(wire(), grant("ag-medlem", person));
      expect(r.ok, label).toBe(false);
      expect(reasonOf(r), label).toContain("autonomy_grant_refused:owner_not_in_tenant");
      await untouched("ag-medlem");
    }
    expect((await set(wire(), grant("ag-medlem", MEMBER))).ok).toBe(true);
    expect((await rowsOf("ag-medlem"))[0]!.parameters["owner_person_id"]).toBe(MEMBER);
  });
});

describe("grant AV (tilbakekallet PÅ): tilbakekallets rad, angretekst og knapp er byte-like dem fra før flagget fantes", () => {
  const BASE_RECOVERY = "set_autonomy_policy med verdiene i hvert element i `removed` (domene, tool_id, action, enabled, parameters; `scope_key` rule:<regel> eller category:<kategori> gir `rule`/`category`)";
  const BASE_ROLLBACK = "set_autonomy_policy med verdiene i før-bildet i revisjonsraden `autonomy_binding.revoke_requested` (`before` = den domenebrede; `before_scoped` = regel-/kategoribindingene med `scope_key`; domene, tool_id, action, enabled, parameters)";
  const BASE_BUTTON = "Kan ikke angres herfra: bind domenet på nytt med situations.set_autonomy_policy (én gang per skop; handling og parametre står i før-bildet i revisjonsraden `autonomy_binding.revoke_requested`).";

  it("revisjonsraden har nøyaktig de gamle feltene og teksten; verktøyets angretekst og senterets knapp likeså", async () => {
    const w = wire({ grant: false });
    await db.adminPool.query("INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, scope_key, tool_id, action, parameters, actor_person_id) VALUES ($1, 'personal', 'ag-flaggav', '*', 'telegram', 'notify', '{\"message\":\"m\"}', $2)", [TENANT_A, OWNER]);
    const center = createAuthorityCenter({
      pool: db.appPool, env: {}, authority, toolGateway: w.gateway, autonomyRevoke: true,
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] }, killSwitch: { currentStateDurable: async () => null }
    });
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date() });
    registry.register(center);
    const report = (await registry.report("authority", owner)) as ControlCenterReport;
    expect(report.actions.find((a) => a.id === "authority.revoke_autonomy:personal:ag-flaggav")?.rollback_no).toBe(BASE_BUTTON);
    expect(w.gateway.get("executive", "revoke_autonomy_binding")?.rollback_procedure).toBe(BASE_ROLLBACK);
    expect((await revoke(w, "ag-flaggav")).ok).toBe(true);
    const [row] = await auditOf("autonomy_binding.revoked", "ag-flaggav");
    expect(Object.keys(row!.payload).sort()).toEqual(["domain", "memory_space", "recovery", "removed", "removed_count"]);
    expect(row!.payload["recovery"]).toBe(BASE_RECOVERY);
    expect(Object.keys((row!.payload["removed"] as Array<Record<string, unknown>>)[0]!).sort()).toEqual(["action", "actor_person_id", "enabled", "expires_at", "parameters", "scope_key", "tool_id", "updated_at"]);
    // og med flagget PÅ er teksten og feltene de gjenopprettbare (ikke de gamle)
    expect((await set(wire(), { domain: "ag-pa", tool_id: "business", action: "create_followup", parameters: followup() })).ok).toBe(true);
    expect((await revoke(wire(), "ag-pa")).ok).toBe(true);
    const [on] = await auditOf("autonomy_binding.revoked", "ag-pa");
    expect(on!.payload["recovery"]).not.toBe(BASE_RECOVERY);
    expect(Object.keys((on!.payload["removed"] as Array<Record<string, unknown>>)[0]!)).toEqual(expect.arrayContaining(["parameters_digest", "max_acts_per_day", "acts_window_start", "acts_in_window"]));
  });

  it("tilbakekallets tekst lover ett-trinns gjenoppretting kun når domenet står tomt etterpå", async () => {
    await scopedDelete("home");
    const broad = { domain: "home", tool_id: "business", action: "create_followup", parameters: followup() };
    expect((await set(wire(), broad)).ok).toBe(true);
    expect((await set(wire(), { ...broad, rule: DOOR })).ok).toBe(true);
    const recovery = async (): Promise<string> => String((await auditOf("autonomy_binding.revoked", "home")).at(-1)!.payload["recovery"]);
    expect((await wire().gateway.execute({ identity: owner, tool_id: "situations", action: "clear_autonomy_policy", parameters: { domain: "home", rule: DOOR } })).ok).toBe(true);
    expect(await recovery()).toContain("domain_has_bindings");
    expect((await wire().gateway.execute({ identity: owner, tool_id: "situations", action: "clear_autonomy_policy", parameters: { domain: "home" } })).ok).toBe(true);
    expect(await recovery()).toContain("ett steg");
    expect(await recovery()).not.toContain("så gjenoppretting i ett steg avslås");
  });
});

describe("manifestet: å gi og gjenopprette autonomi er kontrollhandlinger (aldri på en modellflate)", () => {
  it("begge executive-verktøyene har effekt `control`, ikke den navneutledede", () => {
    const manifest = buildToolManifest(executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(wire().gateway)), { autonomyGrant: true, autonomyRevoke: true }));
    for (const action of ["set_autonomy_binding", "restore_autonomy_binding"]) expect(manifest.get(`executive.${action}`)?.effect, action).toBe("control");
  });
});

describe("hva `memory_space` i parametrene får lov til ved utførelse", () => {
  it("handlingen skrives i rommet PARAMETRENE navngir (standard `business`), i bindingens tenant; bindingens rom velger kun hvilke situasjoner som utløser", async () => {
    const executing = (): ToolGateway => {
      const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.appPool), killSwitch: new KillSwitch(), authority });
      const gateway = new ToolGateway(db.appPool, policy, secrets);
      const transport = new BusinessTransport(new BusinessService(db.appPool), undefined, db.appPool);
      for (const tool of firstWaveTools({ business: transport }).filter((d) => d.tool_id === "business" && d.action === "create_followup")) gateway.register(tool);
      return gateway;
    };
    const followupsOf = async (title: string): Promise<unknown[]> => (await db.adminPool.query("SELECT tenant_id, memory_space_id FROM business_followups WHERE title = $1", [title])).rows;
    for (const [domain, extra, space] of [["ag-rom-hjem", { memory_space: "home" }, "home"], ["ag-rom-helse", { memory_space: "health" }, "health"], ["ag-rom-std", {}, "business"]] as const) {
      expect((await set(wire(), { domain, tool_id: "business", action: "create_followup", parameters: { ...followup(TENANT_A, domain), ...extra } })).ok).toBe(true);
      await db.adminPool.query("INSERT INTO situations (situation_id, tenant_id, memory_space_id, domain, detection_key, stage, priority, confidence, reason) VALUES ($1, $2, 'personal', $3, $1, 'suggest', 'high', 0.9, 'r')", [`sit-${domain}`, TENANT_A, domain]);
      expect(await newEngine().autoActPending(TENANT_A, "personal", executing(), owner), domain).toMatchObject({ succeeded: 1, denied: 0 });
      expect(await followupsOf(domain), domain).toEqual([{ tenant_id: TENANT_A, memory_space_id: space }]);
    }
  });
});

describe("erstatning: av/på og utløp arves når kallet ikke sier noe", () => {
  const grant = (over: Record<string, JsonValue> = {}): Record<string, JsonValue> => ({ domain: "ag-arv", tool_id: "business", action: "create_followup", parameters: followup(), ...over });
  const stored = async (): Promise<{ enabled: boolean; expires_at: string | null }> => {
    const [r] = await rowsOf("ag-arv");
    return { enabled: r!.enabled, expires_at: r!.expires_at?.toISOString() ?? null };
  };

  it("avslått og tidsbegrenset forblir det; eksplisitte verdier vinner, og `expires_at: null` fjerner utløpet", async () => {
    await scopedDelete("ag-arv");
    expect((await set(wire(), grant({ enabled: false, expires_at: EXPIRES }))).ok).toBe(true);
    expect(await set(wire(), grant())).toMatchObject({ ok: true, data: { enabled: false, expires_at: EXPIRES, replaced: true } });
    expect(await stored()).toEqual({ enabled: false, expires_at: EXPIRES });
    expect((await set(wire(), grant({ enabled: true }))).ok).toBe(true);
    expect(await stored()).toEqual({ enabled: true, expires_at: EXPIRES });
    expect(await set(wire(), grant({ expires_at: null }))).toMatchObject({ ok: true, data: { enabled: true, expires_at: null } });
    expect(await stored()).toEqual({ enabled: true, expires_at: null });
  });

  it("et passert utløp arves ikke: kallet må gi et nytt (eller `null`), og raden står urørt til da", async () => {
    await scopedDelete("ag-arv");
    expect((await set(wire(), grant({ enabled: false, expires_at: EXPIRES }))).ok).toBe(true);
    await db.adminPool.query("UPDATE situation_autonomy_policies SET expires_at = now() - interval '1 hour' WHERE domain = 'ag-arv'");
    const before = await stored();
    expect(reasonOf(await set(wire(), grant()))).toContain("autonomy_grant_refused:expiry_passed_give_new_or_null");
    expect(await stored()).toEqual(before);
    expect((await set(wire(), grant({ expires_at: EXPIRES }))).ok).toBe(true);
    expect(await stored()).toEqual({ enabled: false, expires_at: EXPIRES });
    await db.adminPool.query("UPDATE situation_autonomy_policies SET expires_at = now() - interval '1 hour' WHERE domain = 'ag-arv'");
    expect((await set(wire(), grant({ expires_at: null }))).ok).toBe(true);
    expect(await stored()).toEqual({ enabled: false, expires_at: null });
  });

  it("uten grant er erstatningen uendret fra før (på og uten utløp), og uten hendelsesabonnementet tar skjemaet kun «uten utløp»", async () => {
    await scopedDelete("ag-arv");
    const engine = newEngine({ grant: false });
    await engine.setAutonomyPolicy(TENANT_A, "personal", { ...grant({ enabled: false }), expires_at: EXPIRES } as never, OWNER);
    await engine.setAutonomyPolicy(TENANT_A, "personal", grant() as never, OWNER);
    expect(await stored()).toEqual({ enabled: true, expires_at: null });
    const schemaOf = (options: { autonomyGrant?: boolean }) => situationsToolDefinitions(new SituationsTransport(engine, new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER })), options).find((d) => d.action === "set_autonomy_policy")!.input_schema;
    const call = { domain: "d", tool_id: "t", action: "a" };
    expect(schemaOf({}).safeParse({ ...call, expires_at: "never" }).success).toBe(false);
    expect(schemaOf({ autonomyGrant: true }).safeParse({ ...call, expires_at: "never" }).success).toBe(true);
    expect(schemaOf({ autonomyGrant: true }).safeParse({ ...call, expires_at: EXPIRES }).success).toBe(false);
  });
});

describe("en skopet fjerning som utvider autonomien krever samme myndighet som å gi", () => {
  /** Bred, aktiv binding og et AVSLÅTT unntak for dørregelen: å fjerne unntaket slipper den brede løs på døren. */
  const seedException = async (): Promise<void> => {
    await scopedDelete("home");
    const broad = { domain: "home", tool_id: "business", action: "create_followup", parameters: followup() };
    expect((await set(wire(), broad)).ok).toBe(true);
    expect((await set(wire(), { ...broad, rule: DOOR, enabled: false })).ok).toBe(true);
  };
  const clearRule = (w: Wired, identity: IdentityContext, extra: { servingModel?: { provider: string; model: string } } = {}) =>
    w.gateway.execute({ identity, tool_id: "situations", action: "clear_autonomy_policy", parameters: { domain: "home", rule: DOOR }, ...extra });
  const scopes = async (): Promise<string[]> => (await rowsOf("home")).map((r) => r.scope_key);

  for (const [label, identity] of [
    ["tale", idFor(OWNER, TENANT_A, { channel: "voice" })],
    ["Telegram", idFor(OWNER, TENANT_A, { channel: "telegram" })],
    ["aktiv økt uten enhetssignatur", idFor(OWNER, TENANT_A, { auth_strength: "active" })],
    ["systemjobb", idFor(OWNER, TENANT_A, { channel: "system", auth_strength: "active" })]
  ] as const) {
    it(`${label}: nektes og unntaket står, også uten grant på motoren`, async () => {
      await seedException();
      for (const w of [wire(), wire({ grant: false })]) {
        const r = await clearRule(w, identity);
        expect(reasonOf(r)).toContain("widening_refused:step_up_required");
        expect(await scopes()).toEqual(["*", `rule:${DOOR}`]);
      }
    });
  }

  it("delegat og modellbetjent kall nektes; eieren fra signert flate får lov", async () => {
    await seedException();
    expect((await clearRule(wire(), idFor(OWNER, TENANT_A, { delegation_id: "del-1" }))).ok).toBe(false);
    expect(reasonOf(await clearRule(wire(), owner, { servingModel: { provider: "ollama", model: "m" } }))).toContain("widening_refused:model_origin");
    await expect(newEngine().clearAutonomyPolicy(TENANT_A, "personal", "home", OWNER, { rule: DOOR }, idFor(OWNER, TENANT_A, { delegation_id: "del-1" }))).rejects.toThrow("widening_refused:delegated_identity");
    await expect(newEngine().clearAutonomyPolicy(TENANT_A, "personal", "home", OWNER, { rule: DOOR })).rejects.toThrow("widening_refused:identity_missing");
    expect(await scopes()).toEqual(["*", `rule:${DOOR}`]);
    const ok = await clearRule(wire(), owner);
    expect(ok, reasonOf(ok)).toMatchObject({ ok: true, data: { removed_scopes: [`rule:${DOOR}`] } });
    expect(await scopes()).toEqual(["*"]);
  });

  it("uten håndhevet kanalbinding kreves ikke step-up, men fortsatt eier og ikke modell", async () => {
    await seedException();
    const loose = newEngine({ stepUpForWidening: false });
    await expect(loose.clearAutonomyPolicy(TENANT_A, "personal", "home", OWNER, { rule: DOOR }, idFor(MEMBER, TENANT_A))).rejects.toThrow("widening_refused:identity_mismatch");
    expect(await loose.clearAutonomyPolicy(TENANT_A, "personal", "home", OWNER, { rule: DOOR }, idFor(OWNER, TENANT_A, { channel: "voice", auth_strength: "active" }))).toBe(true);
    expect(await scopes()).toEqual(["*"]);
  });

  it("innsnevrende fjerning (ingen bredere rad bak) og domenebredt tilbakekall nektes aldri", async () => {
    const base = { domain: "home", tool_id: "business", action: "create_followup", parameters: followup() };
    const voice = idFor(OWNER, TENANT_A, { channel: "voice" });
    await scopedDelete("home");
    expect((await set(wire(), { ...base, rule: DOOR })).ok).toBe(true);
    const narrow = await clearRule(wire(), voice);
    expect(narrow.ok, reasonOf(narrow)).toBe(true);
    expect(await scopes()).toEqual([]);
    await seedException();
    const all = await wire().gateway.execute({ identity: voice, tool_id: "situations", action: "clear_autonomy_policy", parameters: { domain: "home" } });
    expect(all, reasonOf(all)).toMatchObject({ ok: true, data: { removed: true } });
    expect(await scopes()).toEqual([]);
  });

  it("under en AVSLÅTT bred binding er fjerning av et unntak fortsatt en utvidelse: den brede kan slås på igjen", async () => {
    await scopedDelete("home");
    const broad = { domain: "home", tool_id: "business", action: "create_followup", parameters: followup() };
    expect((await set(wire(), { ...broad, enabled: false })).ok).toBe(true);
    expect((await set(wire(), { ...broad, rule: DOOR, enabled: false })).ok).toBe(true);
    for (const [identity, extra] of [[idFor(OWNER, TENANT_A, { channel: "voice" }), {}], [owner, { servingModel: { provider: "ollama", model: "m" } }]] as const) {
      expect(reasonOf(await clearRule(wire(), identity, extra))).toContain("widening_refused:");
      expect(await scopes()).toEqual(["*", `rule:${DOOR}`]);
    }
    expect((await clearRule(wire(), owner)).ok).toBe(true);
    expect(await scopes()).toEqual(["*"]);
    await scopedDelete("home");
  });

  it("et UTLØPT unntak er også uvirksomt: å fjerne det slipper den brede løs og krever samme myndighet", async () => {
    await scopedDelete("home");
    const broad = { domain: "home", tool_id: "business", action: "create_followup", parameters: followup() };
    expect((await set(wire(), broad)).ok).toBe(true);
    expect((await set(wire(), { ...broad, rule: DOOR, expires_at: EXPIRES })).ok).toBe(true);
    await db.adminPool.query("UPDATE situation_autonomy_policies SET expires_at = now() - interval '1 hour' WHERE domain = 'home' AND scope_key <> '*'");
    expect(reasonOf(await clearRule(wire(), idFor(OWNER, TENANT_A, { channel: "voice" })))).toContain("widening_refused:");
    expect(await scopes()).toEqual(["*", `rule:${DOOR}`]);
    expect((await clearRule(wire(), owner)).ok).toBe(true);
    await scopedDelete("home");
  });

  it("over en avslått eller utløpt kategorirad (uten bred rad) er fjerning av et regelunntak fortsatt en utvidelse: kategorien kan slås på igjen", async () => {
    const base = { domain: "home", tool_id: "business", action: "create_followup", parameters: followup() };
    const category = { ...base, category: "opening" };
    const inactivate = {
      avslått: async () => expect((await set(wire(), { ...category, enabled: false })).ok).toBe(true),
      utløpt: async () => db.adminPool.query("UPDATE situation_autonomy_policies SET expires_at = now() - interval '1 hour' WHERE domain = 'home' AND scope_key = 'category:opening'")
    };
    for (const [label, makeInactive] of Object.entries(inactivate)) {
      await scopedDelete("home");
      expect((await set(wire(), { ...category, expires_at: EXPIRES })).ok).toBe(true);
      expect((await set(wire(), { ...base, rule: DOOR, enabled: false })).ok).toBe(true);
      await makeInactive();
      for (const [identity, extra] of [[idFor(OWNER, TENANT_A, { channel: "voice" }), {}], [owner, { servingModel: { provider: "ollama", model: "m" } }]] as const) {
        expect(reasonOf(await clearRule(wire(), identity, extra)), label).toContain("widening_refused:");
        expect(await scopes(), label).toEqual(["category:opening", `rule:${DOOR}`]);
      }
      expect((await clearRule(wire(), owner)).ok, label).toBe(true);
      expect(await scopes()).toEqual(["category:opening"]);
    }
    await scopedDelete("home");
  });

  it("under en aktiv kategorirad er enhver fjerning av en regelrad en utvidelse, også når tilbakefallet er likt eller strammere", async () => {
    const base = { domain: "home", tool_id: "business", action: "create_followup", parameters: followup() };
    const voice = idFor(OWNER, TENANT_A, { channel: "voice" });
    for (const [label, over] of [["likt", {}], ["lavere tak på unntaket", { max_acts_per_day: 1 }], ["tidligere utløp på unntaket", { expires_at: EXPIRES }]] as const) {
      await scopedDelete("home");
      expect((await set(wire(), { ...base, category: "opening" })).ok).toBe(true);
      expect((await set(wire(), { ...base, rule: DOOR, ...over })).ok).toBe(true);
      expect(reasonOf(await clearRule(wire(), voice)), label).toContain("widening_refused:");
      expect(await scopes()).toEqual(["category:opening", `rule:${DOOR}`]);
    }
    await scopedDelete("home");
  });
});

describe("tilbakelesing: egen lesevei og «skrevet, ikke verifisert»", () => {
  const grant = (domain: string): Record<string, JsonValue> => ({ domain, tool_id: "business", action: "create_followup", parameters: followup() });

  it("lesefeil FØR skrivingen: ingenting skrives. Lesefeil ETTER: skrivingen står og svaret sier «skrevet, ikke verifisert», aldri «feilet»", async () => {
    const engine = newEngine();
    const reads = (failing: number) => {
      let n = 0;
      return async (identity: IdentityContext) => { n += 1; if (n === failing) throw new Error("db_down"); return readsVia(engine)(identity); };
    };
    const before = await set(wire({ engine, serviceOptions: { readAutonomyBindings: reads(1) } }), grant("ag-les-for"));
    expect(reasonOf(before)).toContain("before_image_unreadable:read_failed");
    await untouched("ag-les-for");
    const after = await set(wire({ engine, serviceOptions: { readAutonomyBindings: reads(2) } }), grant("ag-les-etter"));
    expect(after, reasonOf(after)).toMatchObject({ ok: true, data: { verified: false, unverified_reason: "readback_unreadable:read_failed", scope_key: "*" } });
    expect(JSON.stringify((after as { data: unknown }).data)).not.toContain("parameters");
    expect(await rowsOf("ag-les-etter")).toHaveLength(1);
    expect((await revoke(wire(), "ag-les-etter")).ok).toBe(true);
    const back = await restore(wire({ engine, serviceOptions: { readAutonomyBindings: reads(1) } }), "ag-les-etter");
    expect(back, reasonOf(back)).toMatchObject({ ok: true, data: { restored: true, verified: false, unverified_reason: "readback_unreadable:read_failed" } });
    expect(await rowsOf("ag-les-etter")).toHaveLength(1);
  });

  it("verifisert tilbakelesing; og den deler ikke rate-grense med eierens egne list-kall", async () => {
    const list = (w: Wired) => w.gateway.execute({ identity: owner, tool_id: "situations", action: "list_autonomy_policies", parameters: {} });
    const exhaust = async (w: Wired): Promise<void> => { for (let i = 0; i < 30; i += 1) expect((await list(w)).ok, `kall ${i + 1}`).toBe(true); expect(reasonOf(await list(w))).toBe("rate_limited"); };
    const engine = newEngine();
    const own = wire({ engine, serviceOptions: { readAutonomyBindings: readsVia(engine) } });
    await exhaust(own);
    expect(await set(own, grant("ag-grense"))).toMatchObject({ ok: true, data: { verified: true } });
    const shared = wire();
    await exhaust(shared);
    expect(reasonOf(await set(shared, grant("ag-grense-delt")))).toContain("before_image_unreadable:rate_limited");
    await untouched("ag-grense-delt");
  });
});

describe("domenenavn med blanktegn eller kontrolltegn", () => {
  const bad = ["ag bad", "ag-bad ", "ag-bad\t", `ag-bad${String.fromCodePoint(0x200b)}`];

  it("avslås i skjema og motor (innvilgelse, gjenoppretting og pause); oppheving av pause nektes aldri på navnet", async () => {
    const w = wire();
    const pauses = new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER });
    for (const domain of bad) {
      const label = JSON.stringify(domain);
      expect(reasonOf(await set(w, { domain, tool_id: "business", action: "create_followup", parameters: followup() })), label).toBe("invalid_parameters");
      expect(reasonOf(await restore(w, domain)), label).toBe("invalid_parameters");
      expect(reasonOf(await w.gateway.execute({ identity: owner, tool_id: "situations", action: "set_autonomy_policy", parameters: { domain, tool_id: "business", action: "create_followup", parameters: followup() } })), label).toBe("invalid_parameters");
      expect(reasonOf(await w.gateway.execute({ identity: owner, tool_id: "situations", action: "restore_autonomy_policy", parameters: { domain } })), label).toBe("invalid_parameters");
      expect(reasonOf(await w.gateway.execute({ identity: owner, tool_id: "executive", action: "pause_domain", parameters: { domain, reason: "r" } })), label).toBe("invalid_parameters");
      expect(reasonOf(await w.gateway.execute({ identity: owner, tool_id: "situations", action: "pause_domain", parameters: { domain, reason: "r" } })), label).toBe("invalid_parameters");
      await expect(newEngine().setAutonomyPolicy(TENANT_A, "personal", { domain, tool_id: "business", action: "create_followup", parameters: followup() }, OWNER, owner), label).rejects.toThrow("invalid_domain_name");
      await expect(newEngine().restoreAutonomyPolicies(TENANT_A, "personal", domain, OWNER, owner), label).rejects.toThrow("invalid_domain_name");
      await expect(pauses.pauseDurable(domain, "r", OWNER), label).rejects.toThrow("invalid_domain_name");
      await pauses.unpauseDurable(domain, OWNER);
      await untouched(domain);
    }
  });
});

describe("kontrollsenteret tåler gamle rader med ugyldig domenenavn", () => {
  const report = async (w: Wired, revokeOn = true): Promise<ControlCenterReport> => {
    const center = createAuthorityCenter({
      pool: db.appPool, env: {}, authority, toolGateway: centerTools(w), ...(revokeOn ? { autonomyRevoke: true, autonomyRestore: true } : {}),
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] }, killSwitch: { currentStateDurable: async () => null }
    });
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date() });
    registry.register(center);
    return (await registry.report("authority", owner)) as ControlCenterReport;
  };
  const BAD = "ag-rar ";
  const BAD_ELSEWHERE = "ag-rar annet rom";
  const BAD_LONG = `ag-lang-${"x".repeat(100)}`;
  const seed = (domain: string, space: string): Promise<unknown> =>
    db.adminPool.query("INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, scope_key, tool_id, action, parameters, actor_person_id) VALUES ($1, $2, $3, '*', 'telegram', 'notify', '{\"message\":\"m\"}', $4)", [TENANT_A, space, domain, OWNER]);

  it("raden vises som eget varsel med en knapp som fjerner den; kill switch-knappen står; tilbakekalte og pausede domener med ugyldig navn velter ikke siden", async () => {
    await seed(BAD, "personal");
    // ingen knapp for det senteret ikke kan fjerne: en rad i et annet rom enn øktas, og et navn som er for langt for verktøyet
    await seed(BAD_ELSEWHERE, "business");
    await seed(BAD_LONG, "personal");
    await fakeRevocation("ag-rar tilbakekalt", [image()]);
    await db.adminPool.query("INSERT INTO situation_domain_pauses (domain, reason, paused_by) VALUES ($1, 'r', $2)", ["ag-rar pause ", OWNER]);
    try {
      const first = await report(wire());
      expect(first.sections.map((s) => s.id)).toEqual(expect.arrayContaining(["autonomy", "switches", "pauses"]));
      expect(first.actions.some((a) => a.id === "authority.kill_switch.activate")).toBe(true);
      const autonomy = first.sections.find((s) => s.id === "autonomy")!;
      const odd = autonomy.items.filter((i) => i.id.startsWith("odd_domain:"));
      expect(odd.map((i) => i.label).sort()).toEqual([`Ugyldig domenenavn (business): ag-rar<U+0020>annet<U+0020>rom`, `Ugyldig domenenavn (personal): ag-lang-${"x".repeat(52)}…`, "Ugyldig domenenavn (personal): ag-rar<U+0020>"].sort());
      expect(odd.every((i) => i.status === "WARN")).toBe(true);
      expect(autonomy.summary_no).toContain("ugyldig navn");
      // radene med ugyldig navn står KUN som varsler, aldri som vanlige bindingsrader (med en id utledet av det rå navnet)
      expect(autonomy.items.filter((i) => !i.id.startsWith("odd_domain:")).filter((i) => /ag-rar|ag-lang/.test(`${i.id} ${i.label}`))).toEqual([]);
      expect(first.actions.some((a) => a.id.startsWith("authority.restore_autonomy:") && a.id.includes("ag-rar"))).toBe(false);
      expect(first.actions.find((a) => a.id === "authority.resume_odd:1")).toMatchObject({ body: { action: "resume_domain", parameters: { domain: "ag-rar pause " } } });
      const removals = first.actions.filter((a) => a.id.startsWith("authority.revoke_autonomy_odd:"));
      expect(removals).toHaveLength(1);
      const remove = removals[0]!;
      expect(remove.body).toEqual({ action: "revoke_autonomy_binding", parameters: { domain: BAD } });
      // uten tilbakekallet slått på finnes varselet, men ingen knapp som kaller det
      const withoutRevoke = await report(wire(), false);
      expect(withoutRevoke.sections.find((s) => s.id === "autonomy")!.items.filter((i) => i.id.startsWith("odd_domain:"))).toHaveLength(3);
      expect(withoutRevoke.actions.some((a) => a.id.startsWith("authority.revoke_autonomy"))).toBe(false);
      const w = wire();
      const gone = await w.gateway.execute({ identity: owner, tool_id: "executive", action: "revoke_autonomy_binding", parameters: remove.body["parameters"] as Record<string, JsonValue> });
      expect(gone.ok, reasonOf(gone)).toBe(true);
      expect((await w.gateway.execute({ identity: owner, tool_id: "executive", action: "resume_domain", parameters: { domain: "ag-rar pause " } })).ok).toBe(true);
      const second = await report(wire());
      expect(second.sections.find((s) => s.id === "autonomy")!.items.filter((i) => i.id.startsWith("odd_domain")).map((i) => i.label)).not.toContain("Ugyldig domenenavn (personal): ag-rar<U+0020>");
      expect(second.actions.some((a) => a.id.startsWith("authority.resume_odd") || a.id.startsWith("authority.revoke_autonomy_odd"))).toBe(false);
    } finally {
      await db.adminPool.query("DELETE FROM situation_autonomy_policies WHERE domain = ANY($1::text[])", [[BAD, BAD_ELSEWHERE, BAD_LONG]]);
      await db.adminPool.query("DELETE FROM situation_domain_pauses WHERE domain LIKE 'ag-rar%'");
    }
  });
});

describe("gjenoppretting i kontrollsenteret lover aldri utførelse for en uvirksom binding", () => {
  type KillState = () => Promise<{ reason: string; actor_person_id: string | null; changed_at: string } | null>;
  const view = async (killState: KillState = async () => null): Promise<ControlCenterReport> => {
    const center = createAuthorityCenter({
      pool: db.appPool, env: {}, authority, toolGateway: centerTools(wire()), autonomyRevoke: true, autonomyRestore: true,
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] }, killSwitch: { currentStateDurable: killState }
    });
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date() });
    registry.register(center);
    return (await registry.report("authority", owner)) as ControlCenterReport;
  };
  const description = async (domain: string, killState?: KillState): Promise<string> => (await view(killState)).actions.find((a) => a.id === `authority.restore_autonomy:personal:${domain}`)!.description_no;
  const PROMISE = "Jarvis utfører deretter handlingene selv igjen.";

  it("aktiv: lover utførelse. Avslått, utløpt eller pauset: sier at ingenting utføres av seg selv; delvis: sier hvor mange som forblir uvirksomme", async () => {
    await fakeRevocation("ag-tekst-aktiv", [image()]);
    expect(await description("ag-tekst-aktiv")).toContain(PROMISE);
    await fakeRevocation("ag-tekst-av", [image({ enabled: false })]);
    await fakeRevocation("ag-tekst-utlopt", [image({ expires_at: "2020-01-01T00:00:00.000Z" })]);
    for (const domain of ["ag-tekst-av", "ag-tekst-utlopt"]) {
      const text = await description(domain);
      expect(text, domain).not.toContain(PROMISE);
      expect(text, domain).toContain("utfører ingenting selv før");
    }
    await fakeRevocation("home", [image(), image({ scope_key: `rule:${DOOR}`, enabled: false })]);
    await scopedDelete("home");
    expect(await description("home")).toContain("1 av 2 er av eller utløpt");
    // en avslått BRED binding er taket: heller ikke den smale, påslåtte regelbindingen virker da
    await fakeRevocation("home", [image({ enabled: false }), image({ scope_key: `rule:${DOOR}` })]);
    const ceiling = await description("home");
    expect(ceiling).toContain("utfører ingenting selv før");
    expect(ceiling).not.toContain(PROMISE);
    await fakeRevocation("ag-tekst-pause", [image()]);
    const pauses = new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER });
    await pauses.pauseDurable("ag-tekst-pause", "r", OWNER);
    try {
      const text = await description("ag-tekst-pause");
      expect(text).toContain("pauset");
      expect(text).not.toContain(PROMISE);
    } finally {
      await pauses.unpauseDurable("ag-tekst-pause", OWNER);
    }
    // global pause (alle domener) gjelder også et domene uten egen pause
    await pauses.pauseAllDurable("r", OWNER);
    try {
      const text = await description("ag-tekst-aktiv");
      expect(text).toContain("pauset");
      expect(text).not.toContain(PROMISE);
    } finally {
      await pauses.unpauseAllDurable(OWNER);
    }
  });

  it("oppbrukt døgnkvote: ingenting før neste UTC-døgn (delvis: sier hvor mange); gårsdagens forbruk teller ikke", async () => {
    const today = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    const spent = (dayStart: number, over: Record<string, unknown> = {}) => image({ acts_window_start: new Date(dayStart).toISOString(), acts_in_window: 5, ...over });
    await fakeRevocation("ag-tekst-kvote", [spent(today)]);
    const full = await description("ag-tekst-kvote");
    expect(full).toContain("Døgnkvoten er brukt opp");
    expect(full).not.toContain(PROMISE);
    await fakeRevocation("ag-tekst-kvote-gammel", [spent(today - 86_400_000)]);
    expect(await description("ag-tekst-kvote-gammel")).toContain(PROMISE);
    await fakeRevocation("home", [image(), spent(today, { scope_key: `rule:${DOOR}` })]);
    await scopedDelete("home");
    const partial = await description("home");
    expect(partial).toContain("1 har brukt opp døgnkvoten til neste UTC-døgn");
    expect(partial).not.toContain(PROMISE);
  });

  it("aktiv eller ulesbar kill switch: intet løfte om utførelse, og gjenopprettingen avvises faktisk så lenge den er på", async () => {
    await fakeRevocation("ag-tekst-kill", [image()]);
    const active = await description("ag-tekst-kill", async () => ({ reason: "r", actor_person_id: OWNER, changed_at: new Date().toISOString() }));
    expect(active).toContain("Kill switch er på: gjenopprettingen avvises");
    expect(active).not.toContain(PROMISE);
    const unknown = await description("ag-tekst-kill", async () => { throw new Error("db_down"); });
    expect(unknown).toContain("ukjent om kill switch");
    expect(unknown).not.toContain(PROMISE);
    const killSwitch = new KillSwitch();
    killSwitch.activate("r");
    expect(reasonOf(await restore(wire({ killSwitch }), "ag-tekst-kill"))).toContain("kill_switch");
    await nothingRestored("ag-tekst-kill");
  });

  it("en handling som ikke lenger kan bindes: ingen knapp (den ville alltid feilet), og raden sier hvorfor", async () => {
    const gone = image({ action: "complete_followup", parameters: { tenant_id: TENANT_A, followup_id: "f1" } });
    await fakeRevocation("ag-tekst-sperret", [gone]);
    await fakeRevocation("home", [image(), { ...gone, scope_key: `rule:${DOOR}` }]);
    await scopedDelete("home");
    const r = await view();
    for (const domain of ["ag-tekst-sperret", "home"]) {
      expect(r.actions.some((a) => a.id === `authority.restore_autonomy:personal:${domain}`), domain).toBe(false);
      const row = r.sections.find((s) => s.id === "autonomy")!.items.find((i) => i.id === `revoked:personal:${domain}`)!;
      expect(row.detail_no, domain).toContain("Kan IKKE gjenopprettes: business.complete_followup kan ikke lenger bindes");
      expect(row.facts, domain).toMatchObject({ restorable: false });
      expect(reasonOf(await restore(wire(), domain)), domain).toContain("action_not_bindable");
    }
  });
});

describe("senterets liste over tilbakekalte domener: kun egne (ikke health), kun gjenopprettbare får knapp, 90 dagers vindu", () => {
  const view = async (identity: IdentityContext): Promise<ControlCenterReport> => {
    const center = createAuthorityCenter({
      pool: db.appPool, env: {}, authority, toolGateway: centerTools(wire()), autonomyRevoke: true, autonomyRestore: true,
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] }, killSwitch: { currentStateDurable: async () => null }
    });
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date() });
    registry.register(center);
    return (await registry.report("authority", identity)) as ControlCenterReport;
  };
  const restoreButton = (r: ControlCenterReport, domain: string): boolean => r.actions.some((a) => a.id.startsWith("authority.restore_autonomy:") && a.id.endsWith(`:${domain}`));
  const item = (r: ControlCenterReport, domain: string): string | undefined =>
    r.sections.find((s) => s.id === "autonomy")!.items.find((i) => i.id.startsWith("revoked:") && i.id.endsWith(`:${domain}`))?.detail_no;

  it("ufullstendig bilde: rad uten knapp; et tilbakekall eldre enn 90 dager listes ikke (men kan gjenopprettes med et direkte kall); et tilbakekall i health-rommet vises aldri fra en health-økt", async () => {
    await fakeRevocation("ag-vis-ufullstendig", [image({ parameters_digest: "0".repeat(64) })]);
    await fakeRevocation("ag-vis-gammel", [image()], { ageDays: 100 });
    await fakeRevocation("ag-vis-helse", [image()], { space: "health" });
    await fakeRevocation("ag-vis-fersk", [image()]);
    const mine = await view(owner);
    expect(item(mine, "ag-vis-ufullstendig")).toContain("Kan IKKE gjenopprettes");
    expect(restoreButton(mine, "ag-vis-ufullstendig")).toBe(false);
    expect(restoreButton(mine, "ag-vis-fersk")).toBe(true);
    expect(item(mine, "ag-vis-gammel")).toBeUndefined();
    expect((await restore(wire(), "ag-vis-gammel")).ok).toBe(true);
    // og gjenopprettingen leser kun eget rom
    expect(reasonOf(await restore(wire(), "ag-vis-helse"))).toContain("nothing_to_restore");
    const health = await view(idFor(OWNER, TENANT_A, { memory_space_id: "health" }));
    expect(health.sections.map((s) => s.id)).toContain("autonomy");
    expect(health.actions.some((a) => a.id.startsWith("authority.restore_autonomy:"))).toBe(false);
  });
});

describe("registreringen: gjenoppretting tilbys kun når grant-verktøyene er koblet OG tilbakekallet er på", () => {
  const entries = async (env: Record<string, string>, autonomyRestore: boolean | undefined): Promise<number> => {
    const w = wire();
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date() });
    registerControlCenters(registry, {
      pool: db.appPool, env, authority, toolGateway: centerTools(w), ...(autonomyRestore === undefined ? {} : { autonomyRestore }),
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] }, killSwitch: { currentStateDurable: async () => null }
    } as never);
    const r = (await registry.report("authority", owner)) as ControlCenterReport;
    return r.actions.filter((a) => a.id.startsWith("authority.restore_autonomy:")).length;
  };

  it("de fire kombinasjonene", async () => {
    await fakeRevocation("ag-registrering", [image()]);
    const revokeOn = { JARVIS_CONTROL_AUTONOMY_REVOKE: "on" };
    expect(await entries(revokeOn, true)).toBeGreaterThan(0);
    expect(await entries(revokeOn, undefined)).toBe(0);
    expect(await entries(revokeOn, false)).toBe(0);
    expect(await entries({}, true)).toBe(0);
  });
});

describe("eierens kommandoer mot en opptatt domenelås eller radlås: det som utvider forkastes, bremser lander", () => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  const advisory = (client: pg.PoolClient, call: "pg_advisory_lock" | "pg_advisory_unlock", domain: string) => client.query(`SELECT ${call}(hashtext($1)::bigint)`, [domain]);
  const followupBinding = (domain: string, title: string) => ({ domain, tool_id: "business", action: "create_followup", parameters: followup(TENANT_A, title) });
  const PAUSE_SQL = "INSERT INTO situation_domain_pauses (domain, reason, paused_by) VALUES ($1, 'r', $2)";
  const domainCommand = (action: "pause_domain" | "resume_domain", domain: string) =>
    wire().gateway.execute({ identity: owner, tool_id: "executive", action, parameters: { domain, ...(action === "pause_domain" ? { reason: "r" } : {}) } });
  const clearScope = (domain: string, rule: string) => wire().gateway.execute({ identity: owner, tool_id: "situations", action: "clear_autonomy_policy", parameters: { domain, rule } });
  const pauseRows = async (domains: string[]) => (await db.adminPool.query("SELECT domain, paused_by FROM situation_domain_pauses WHERE domain = ANY($1::text[]) ORDER BY domain", [domains])).rows;
  const audits = async (domains: string[]): Promise<Record<string, number>> => Object.fromEntries(await Promise.all(domains.flatMap((domain) =>
    ["granted", "restored", "revoked"].map(async (kind) => [`${kind}:${domain}`, (await auditOf(`autonomy_binding.${kind}`, domain)).length] as const))));
  const pauseCallAudits = async (): Promise<number> =>
    (await db.adminPool.query("SELECT 1 FROM audit_events WHERE tenant_id = $1 AND tool_id = 'situations' AND action = 'pause_domain' AND type = 'tool.failed' AND payload->>'outcome_unknown' = 'true'", [TENANT_A])).rows.length;
  /** Svaret på en brems som venter: utfallet er uavklart, aldri «ikke utført» - den kan fortsatt lande. */
  const expectUnsettled = (results: ToolResult[]): void => {
    for (const r of results) {
      expect(isUnconfirmedOutcomeReason(reasonOf(r)), reasonOf(r)).toBe(true);
      expect(reasonOf(r)).not.toContain("ikke utført");
    }
  };

  it("domenelåsen holdt over verktøyfristen (som ved en auto-ACT i flukt): pause, tilbakekall og annen innstramming lander og revideres, svaret er uavklart; det som utvider svarer «ikke utført, prøv igjen» uten skriving", async () => {
    const [revoked, off, capped, paused, held, empty, resumed] = ["ag-las-tilbake", "ag-las-av", "ag-las-tak", "ag-las-pause", "ag-las", "ag-las-tom", "ag-las-gjenoppta"];
    const INCIDENT = "incident:incident_active";
    for (const domain of [revoked, off, capped, held]) expect((await set(wire(), followupBinding(domain, "behold"))).ok).toBe(true);
    // en smal binding uten bred bak (å fjerne den strammer inn) og et unntak under en bred (å fjerne det utvider)
    await scopedDelete("infra");
    await scopedDelete("home");
    expect((await set(wire(), { ...followupBinding("infra", "smal"), rule: INCIDENT })).ok).toBe(true);
    expect((await set(wire(), followupBinding("home", "bred"))).ok).toBe(true);
    expect((await set(wire(), { ...followupBinding("home", "bred"), rule: DOOR, enabled: false })).ok).toBe(true);
    await fakeRevocation(empty, [image()]);
    await db.adminPool.query(PAUSE_SQL, [resumed, OWNER]);
    const domains = [revoked, off, capped, paused, held, empty, resumed, "infra", "home"];
    const rows = async () => Promise.all([revoked, off, capped, held, empty, "infra", "home"].map(async (d) => (await rowsOf(d)).map((r) => `${r.scope_key} ${String(r.enabled)} ${r.max_acts_per_day} ${String(r.parameters["title"])}`)));
    const [rowsBefore, auditsBefore, pauseAuditsBefore] = [await rows(), await audits(domains), await pauseCallAudits()];
    const holder = await db.adminPool.connect();
    let engineDone = false;
    let engine: Promise<string> | undefined;
    try {
      for (const domain of domains) await advisory(holder, "pg_advisory_lock", domain);
      const started = Date.now();
      engine = withDomainAdvisoryLocks(db.adminPool, [held], async () => "kjørt").finally(() => { engineDone = true; });
      const brakes = Promise.all([
        domainCommand("pause_domain", paused),
        revoke(wire(), revoked),
        set(wire(), { ...followupBinding(off, "behold"), enabled: false }),
        set(wire(), { ...followupBinding(capped, "behold"), max_acts_per_day: 2 }),
        clearScope("infra", INCIDENT)
      ]);
      const widening = await Promise.all([set(wire(), followupBinding(held, "for-sent")), restore(wire(), empty), domainCommand("resume_domain", resumed), clearScope("home", DOOR)]);
      for (const r of widening) expect(reasonOf(r)).toContain("ikke utført, prøv igjen");
      expect(Date.now() - started).toBeLessThan(10_000);
      expectUnsettled(await brakes);
      await sleep(11_000 - (Date.now() - started)); // låsen holdes også forbi verktøyfristen
      expect(await rows(), "ingen brems har landet ennå").toEqual(rowsBefore);
      expect(engineDone, "motorens ventetid er ikke kortet ned").toBe(false);
    } finally {
      for (const domain of domains) await advisory(holder, "pg_advisory_unlock", domain);
      holder.release();
    }
    await expect(engine).resolves.toBe("kjørt");
    const expected = { ...auditsBefore, [`revoked:${revoked}`]: 1, [`granted:${off}`]: 2, [`granted:${capped}`]: 2, "revoked:infra": auditsBefore["revoked:infra"]! + 1 };
    await vi.waitFor(async () => {
      expect(await audits(domains)).toEqual(expected);
      expect(await pauseRows([paused])).toEqual([{ domain: paused, paused_by: OWNER }]);
    }, { timeout: 20_000, interval: 250 });
    expect(await rows()).toEqual([[], ["* false 10 behold"], ["* true 2 behold"], rowsBefore[3], [], [], rowsBefore[6]]);
    expect(await pauseRows([resumed]), "gjenopptaket er forkastet").toEqual([{ domain: resumed, paused_by: OWNER }]);
    expect(await pauseCallAudits()).toBe(pauseAuditsBefore + 1);
    await db.adminPool.query("DELETE FROM situation_domain_pauses WHERE domain = ANY($1::text[])", [[paused, resumed]]);
    await scopedDelete("home");
  }, 60_000);

  it("venter skrivingen på noe annet (en radlås) forbi fristen: det som utvider rulles tilbake i stedet for å lande etter svaret, bremsene lander når raden blir ledig", async () => {
    const [bound, cleared, disabled, restored, paused, resumed] = ["ag-radlas", "ag-radlas-slett", "ag-radlas-av", "ag-radlas-gjen", "ag-radlas-pause", "ag-radlas-gjenoppta"];
    const domains = [bound, cleared, disabled, restored, paused, resumed];
    for (const domain of [bound, cleared, disabled]) expect((await set(wire(), followupBinding(domain, "behold"))).ok).toBe(true);
    // et unntak under en bred binding: å fjerne det utvider
    await scopedDelete("home");
    expect((await set(wire(), followupBinding("home", "bred"))).ok).toBe(true);
    expect((await set(wire(), { ...followupBinding("home", "bred"), rule: DOOR, enabled: false })).ok).toBe(true);
    await fakeRevocation(restored, [image()]);
    await db.adminPool.query(PAUSE_SQL, [resumed, OWNER]);
    const auditsBefore = await audits(domains);
    const holder = await db.adminPool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM situation_autonomy_policies WHERE domain = ANY($1::text[]) FOR UPDATE", [[bound, cleared, disabled, "home"]]);
      await holder.query("SELECT 1 FROM situation_domain_pauses WHERE domain = $1 FOR UPDATE", [resumed]);
      // en uferdig innsetting på samme nøkkel får gjenopprettingen og pausen til å vente
      await holder.query("INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, scope_key, tool_id, action, parameters, actor_person_id) VALUES ($1, 'personal', $2, '*', 'telegram', 'notify', '{}', $3)", [TENANT_A, restored, OWNER]);
      await holder.query(PAUSE_SQL, [paused, OWNER]);
      // verktøyfristen (10 s) går mens kommandoene venter
      const [brakes, widening] = await Promise.all([
        Promise.all([revoke(wire(), cleared), set(wire(), { ...followupBinding(disabled, "behold"), enabled: false }), domainCommand("pause_domain", paused)]),
        Promise.all([set(wire(), followupBinding(bound, "for-sent")), restore(wire(), restored), domainCommand("resume_domain", resumed), clearScope("home", DOOR)])
      ]);
      expectUnsettled(brakes);
      expect(widening.map((r) => r.ok)).toEqual([false, false, false, false]);
    } finally {
      await holder.query("ROLLBACK");
    }
    await vi.waitFor(async () => {
      expect(await rowsOf(cleared)).toEqual([]);
      expect((await rowsOf(disabled)).map((r) => r.enabled)).toEqual([false]);
      expect(await pauseRows([paused])).toEqual([{ domain: paused, paused_by: OWNER }]);
    }, { timeout: 20_000, interval: 250 });
    // domenelåsen er ledig først når de forlatte skrivingene er ferdige
    for (const domain of [...domains, "home"]) {
      await advisory(holder, "pg_advisory_lock", domain);
      await advisory(holder, "pg_advisory_unlock", domain);
    }
    holder.release();
    expect((await rowsOf(bound)).map((r) => r.parameters["title"])).toEqual(["behold"]);
    expect((await rowsOf("home")).map((r) => r.scope_key)).toEqual(["*", `rule:${DOOR}`]);
    expect(await rowsOf(restored)).toEqual([]);
    expect(await pauseRows([resumed])).toEqual([{ domain: resumed, paused_by: OWNER }]);
    expect(await audits(domains)).toEqual({ ...auditsBefore, [`revoked:${cleared}`]: 1, [`granted:${disabled}`]: 2 });
    await db.adminPool.query("DELETE FROM situation_domain_pauses WHERE domain = ANY($1::text[])", [[paused, resumed]]);
    await scopedDelete("home");
  }, 60_000);

  it("en brems som i mellomtiden ville utvide (bindingene endret mens den ventet på domenet), forkastes i stedet for å lande sent", async () => {
    const raced = "ag-kapplop";
    const INCIDENT = "incident:incident_active";
    await scopedDelete("infra");
    expect((await set(wire(), followupBinding(raced, "behold"))).ok).toBe(true);
    expect((await set(wire(), { ...followupBinding("infra", "smal"), rule: INCIDENT })).ok).toBe(true);
    const auditsBefore = await audits([raced, "infra"]);
    const holder = await db.adminPool.connect();
    try {
      for (const domain of [raced, "infra"]) await advisory(holder, "pg_advisory_lock", domain);
      const started = Date.now();
      // begge er innstramminger slik radene er nå: lavere døgntak, og en smal binding uten bred bak
      const pending = Promise.all([set(wire(), { ...followupBinding(raced, "behold"), max_acts_per_day: 5 }), clearScope("infra", INCIDENT)]);
      await sleep(3_000);
      await db.adminPool.query("UPDATE situation_autonomy_policies SET max_acts_per_day = 2 WHERE domain = $1", [raced]);
      await db.adminPool.query("INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, scope_key, tool_id, action, parameters, actor_person_id) VALUES ($1, 'personal', 'infra', '*', 'business', 'create_followup', '{}', $2)", [TENANT_A, OWNER]);
      expectUnsettled(await pending);
      await sleep(10_500 - (Date.now() - started));
    } finally {
      for (const domain of [raced, "infra"]) await advisory(holder, "pg_advisory_unlock", domain);
    }
    for (const domain of [raced, "infra"]) {
      await advisory(holder, "pg_advisory_lock", domain);
      await advisory(holder, "pg_advisory_unlock", domain);
    }
    holder.release();
    expect((await rowsOf(raced)).map((r) => r.max_acts_per_day)).toEqual([2]);
    expect((await rowsOf("infra")).map((r) => r.scope_key)).toEqual(["*", `rule:${INCIDENT}`]);
    expect(await audits([raced, "infra"])).toEqual(auditsBefore);
    await scopedDelete("infra");
  }, 60_000);

  const HOLD_RESUME = "test-hold-resume";
  const waitingForLock = async (): Promise<number> => (await db.adminPool.query(
    "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"
  )).rows[0].n as number;
  /** Kallene venter på hver sin domenelås. Revisjonskjedens lås (migrasjon 180) tas før domenene slippes, og slippes først etter commit-fristen og verktøyfristen: skrivingene står da i den utsatte triggeren. */
  const behindChainLock = async (domains: string[], calls: () => Array<Promise<ToolResult>>, beforeRelease: () => Promise<void> = async () => undefined): Promise<ToolResult[]> => {
    const holder = await db.adminPool.connect();
    try {
      for (const domain of domains) await advisory(holder, "pg_advisory_lock", domain);
      const started = Date.now();
      const pending = Promise.all(calls());
      await vi.waitFor(async () => expect(await waitingForLock()).toBe(domains.length), { timeout: 4_000, interval: 50 });
      await holder.query("SELECT pg_advisory_lock(hashtextextended('jarvis_audit_chain:' || $1, 0)), pg_advisory_lock(hashtext($2)::bigint)", [TENANT_A, HOLD_RESUME]);
      for (const domain of domains) await advisory(holder, "pg_advisory_unlock", domain);
      await sleep(11_000 - (Date.now() - started));
      await beforeRelease();
      await holder.query("SELECT pg_advisory_unlock_all()");
      const results = await pending;
      // domenelåsene er ledige først når skrivingene bak kallene er ferdige
      for (const domain of domains) {
        await advisory(holder, "pg_advisory_lock", domain);
        await advisory(holder, "pg_advisory_unlock", domain);
      }
      return results;
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
    }
  };

  it("commit-fristen sjekkes etter de utsatte triggerne: venter en utvidelse på revisjonskjeden forbi fristen, rulles den tilbake (binding, gjenoppretting, utvidende fjerning, gjenopptak)", async () => {
    const [bound, restored, resumed] = ["ag-kjede", "ag-kjede-gjen", "ag-kjede-gjenoppta"];
    const domains = [bound, restored, "home", resumed];
    expect((await set(wire(), followupBinding(bound, "behold"))).ok).toBe(true);
    await fakeRevocation(restored, [image()]);
    await scopedDelete("home");
    expect((await set(wire(), followupBinding("home", "bred"))).ok).toBe(true);
    expect((await set(wire(), { ...followupBinding("home", "bred"), rule: DOOR, enabled: false })).ok).toBe(true);
    await db.adminPool.query(PAUSE_SQL, [resumed, OWNER]);
    const auditsBefore = await audits(domains);
    // gjenopptak reviderer ikke i skrivetransaksjonen: en utsatt trigger bare for testen gir samme venting i COMMIT
    await db.adminPool.query(`CREATE FUNCTION test_hold_resume() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('${HOLD_RESUME}')::bigint); RETURN NULL; END $$`);
    await db.adminPool.query("CREATE CONSTRAINT TRIGGER test_hold_resume AFTER DELETE ON situation_domain_pauses DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_hold_resume()");
    try {
      const results = await behindChainLock(domains, () => [set(wire(), followupBinding(bound, "for-sent")), restore(wire(), restored), clearScope("home", DOOR), domainCommand("resume_domain", resumed)]);
      expect(results.map((r) => r.ok)).toEqual([false, false, false, false]);
    } finally {
      await db.adminPool.query("DROP TRIGGER test_hold_resume ON situation_domain_pauses");
      await db.adminPool.query("DROP FUNCTION test_hold_resume()");
    }
    expect((await rowsOf(bound)).map((r) => r.parameters["title"])).toEqual(["behold"]);
    expect(await rowsOf(restored)).toEqual([]);
    expect((await rowsOf("home")).map((r) => r.scope_key)).toEqual(["*", `rule:${DOOR}`]);
    expect(await pauseRows([resumed])).toEqual([{ domain: resumed, paused_by: OWNER }]);
    expect(await audits(domains)).toEqual(auditsBefore);
    await db.adminPool.query("DELETE FROM situation_domain_pauses WHERE domain = $1", [resumed]);
    await scopedDelete("home");
  }, 60_000);

  it("bremser påvirkes ikke: venter de på revisjonskjeden forbi fristen, lander og revideres de likevel", async () => {
    const [revoked, off] = ["ag-kjede-tilbake", "ag-kjede-av"];
    const INCIDENT = "incident:incident_active";
    const domains = [revoked, off, "infra"];
    for (const domain of [revoked, off]) expect((await set(wire(), followupBinding(domain, "behold"))).ok).toBe(true);
    await scopedDelete("infra");
    expect((await set(wire(), { ...followupBinding("infra", "smal"), rule: INCIDENT })).ok).toBe(true);
    const auditsBefore = await audits(domains);
    const results = await behindChainLock(
      domains,
      () => [revoke(wire(), revoked), set(wire(), { ...followupBinding(off, "behold"), enabled: false }), clearScope("infra", INCIDENT)],
      async () => expect((await rowsOf(revoked)).length, "ennå ikke landet").toBe(1)
    );
    for (const r of results) expect(reasonOf(r)).not.toContain("ikke utført");
    expect(await rowsOf(revoked)).toEqual([]);
    expect((await rowsOf(off)).map((r) => r.enabled)).toEqual([false]);
    expect(await rowsOf("infra")).toEqual([]);
    expect(await audits(domains)).toEqual({ ...auditsBefore, [`revoked:${revoked}`]: 1, [`granted:${off}`]: 2, "revoked:infra": auditsBefore["revoked:infra"]! + 1 });
  }, 60_000);

  it("fristen regnes fra kallet startet: venter førlesningen på en mettet pool forbi den, skrives ingenting (binding, utvidende fjerning, frigjøring av claim)", async () => {
    const [bound, claimed] = ["ag-mettet", "ag-mettet-claim"];
    const situationId = `sit-${claimed}`;
    expect((await set(wire(), followupBinding(bound, "behold"))).ok).toBe(true);
    await scopedDelete("home");
    expect((await set(wire(), followupBinding("home", "bred"))).ok).toBe(true);
    expect((await set(wire(), { ...followupBinding("home", "bred"), rule: DOOR, enabled: false })).ok).toBe(true);
    await db.adminPool.query(
      "INSERT INTO situations (situation_id, tenant_id, memory_space_id, domain, detection_key, stage, priority, confidence, reason, act_claimed_at, act_idempotency_key, act_operation_fingerprint, act_notify_message) VALUES ($1, $2, 'personal', $3, $1, 'suggest', 'high', 0.9, 'r', now(), 'k', 'f', 'm')",
      [situationId, TENANT_A, claimed]
    );
    const engine = newEngine();
    const outcome = (call: Promise<unknown>): Promise<string> => call.then(() => "skrevet", (e: Error) => e.message);
    const taken = await Promise.all(Array.from({ length: 10 }, () => db.appPool.connect())); // hele poolen
    const calls = Promise.all([
      outcome(engine.setAutonomyPolicy(TENANT_A, "personal", followupBinding(bound, "for-sent") as Parameters<SituationEngine["setAutonomyPolicy"]>[2], OWNER, owner)),
      outcome(engine.clearAutonomyPolicyScopes(TENANT_A, "personal", "home", OWNER, { rule: DOOR }, owner)),
      outcome(engine.releaseStuckActClaim(TENANT_A, "personal", situationId, owner))
    ]);
    try {
      await sleep(9_000);
    } finally {
      for (const client of taken) client.release();
    }
    expect(await calls).toEqual(Array(3).fill("domain_lock_busy: ikke utført, prøv igjen"));
    expect((await rowsOf(bound)).map((r) => r.parameters["title"])).toEqual(["behold"]);
    expect((await rowsOf("home")).map((r) => r.scope_key)).toEqual(["*", `rule:${DOOR}`]);
    expect((await db.adminPool.query("SELECT act_idempotency_key FROM situations WHERE situation_id = $1", [situationId])).rows).toEqual([{ act_idempotency_key: "k" }]);
    await scopedDelete("home");
  }, 60_000);
});
