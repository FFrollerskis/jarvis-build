import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { PgApprovalStore } from "@jarvis/core";
import { ControlCenterRegistry, ExecutiveService, ExecutiveTransport, executiveToolDefinitions, type ControlCenterReport, type ExecutiveServiceOptions } from "@jarvis/executive";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { DomainPauseRegistry, SituationEngine, SituationsTransport, situationsToolDefinitions, type AutonomyGrantOptions, type SituationEngineOptions } from "@jarvis/situations";
import { ToolGateway, firstWaveTools, type SecretProvider, type ToolResult } from "@jarvis/tool-gateway";
import { autonomyClearAuditInTx, autonomyGrantAuditInTx, createAutonomyAudit, readRevokedAutonomyInTx } from "../src/autonomy-audit.ts";
import { createAuthorityCenter } from "../src/control-center/authority.ts";
import { createControlCenterRegistry } from "../src/control-center/register.ts";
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
    definitionLookup: productionLookup, autonomyClearAudit: autonomyClearAuditInTx, ...(grant === false ? {} : { autonomyGrant: grantHooks }), ...rest
  });
};

interface Wired { gateway: ToolGateway; engine: SituationEngine; service: ExecutiveService; registry: ControlCenterRegistry }
/** Ny gateway pr. kall (rate-grensen er pr. gateway). `grant: false` = flagget AV: verken motorkrok, definisjoner eller tjenesteport. */
function wire(options: { grant?: boolean; engine?: SituationEngine; serviceOptions?: ExecutiveServiceOptions } = {}): Wired {
  const grant = options.grant !== false;
  const engine = options.engine ?? newEngine({ grant });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.appPool), killSwitch: new KillSwitch(), authority });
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
      pool: db.appPool, env: {}, authority, toolGateway: w.gateway, autonomyRevoke: true, ...(restoreOn ? { autonomyRestore: true } : {}),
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
