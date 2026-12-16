import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { PgApprovalStore } from "@jarvis/core";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions, type ExecutiveServiceOptions } from "@jarvis/executive";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { DomainPauseRegistry, SituationEngine, SituationsTransport, situationsToolDefinitions, type SituationEngineOptions } from "@jarvis/situations";
import { ToolGateway, firstWaveTools, type SecretProvider } from "@jarvis/tool-gateway";
import { AUTONOMY_AUDIT_TRUNCATION_KEY, autonomyClearAuditInTx, createAutonomyAudit, redactAuditPayload, redactAuditValue } from "../src/autonomy-audit.ts";
import { createControlCenterRegistry } from "../src/control-center/register.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-H3 (WPH2 N6): tilbakekall av eierens autonomi-binding mot EKTE Postgres/RLS (app-rolle), EKTE ToolGateway + PolicyGateway + SituationEngine og den EKTE revisjonsskriveren.
 *  a) ATOMISK: raden `autonomy_binding.revoked` skrives i SAMME transaksjon som `DELETE ... RETURNING *` og bærer nøyaktig det som ble slettet - også en binding eieren la til etter at før-bildet ble lest;
 *     kaster den, rulles slettingen tilbake (bindingene står).
 *  b) ISO: `updated_at` i før-bildet er ISO 8601 (ikke `Date.toString()`).
 *  c) AVKORTINGSMARKØR: mer enn 50 elementer/nøkler i en revisjonsverdi gir en eksplisitt markør (ikke en stille avkorting).
 *  d) FLAGG AV: uten `autonomyClearAudit` på motoren er sletting og revisjon som før (ingen `revoked`-rad).
 */
let db: H0Db;
const TENANT = "tenant-n6-a";
const OWNER = "person-n6-owner";
const secrets: SecretProvider = { name: "test", async get() { return "test-token"; } };
const authority = { owner_person_id: OWNER, owner_tenants: [TENANT] };
const owner: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "s-n6", device_id: "dev", channel: "web", auth_strength: "signed" };
const PRODUCTION_DEFS = new Map(firstWaveTools({}).map((d) => [`${d.tool_id}:${d.action}`, d] as const));
const productionLookup = (t: string, a: string) => PRODUCTION_DEFS.get(`${t}:${a}`);

const engineWith = (options: Partial<SituationEngineOptions> = {}): SituationEngine =>
  new SituationEngine(db.appPool, new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER }), { owner_person_id: OWNER }, { definitionLookup: productionLookup, ...options });

function wire(engine: SituationEngine, autonomyAudit: ExecutiveServiceOptions["autonomyAudit"]): ToolGateway {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.appPool), killSwitch: new KillSwitch(), authority });
  const g = new ToolGateway(db.appPool, policy, secrets);
  for (const tool of situationsToolDefinitions(new SituationsTransport(engine, new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER })))) g.register(tool);
  const service = new ExecutiveService(g, { controlCenters: createControlCenterRegistry({ authority }), ...(autonomyAudit ? { autonomyAudit } : {}) });
  for (const tool of executiveToolDefinitions(new ExecutiveTransport(service), { autonomyRevoke: true })) g.register(tool);
  return g;
}
const revoke = (g: ToolGateway, domain: string) => g.execute({ identity: owner, tool_id: "executive", action: "revoke_autonomy_binding", parameters: { domain } });
const policyDomains = async (): Promise<string[]> => ((await db.adminPool.query("SELECT domain || ':' || scope_key AS k FROM situation_autonomy_policies WHERE tenant_id = $1 ORDER BY 1", [TENANT])).rows as Array<{ k: string }>).map((r) => r.k);
const auditRows = async (): Promise<Array<{ audit_id: string; type: string; tool_id: string | null; action: string | null; payload: Record<string, unknown> }>> =>
  (await db.adminPool.query("SELECT audit_id, type, tool_id, action, payload FROM audit_events WHERE tenant_id = $1 ORDER BY audit_id", [TENANT])).rows as never;

async function bind(engine: SituationEngine, domain: string, extra: { rule?: string; parameters?: Record<string, unknown> } = {}): Promise<void> {
  await engine.setAutonomyPolicy(TENANT, "personal", { domain, tool_id: "business", action: "create_followup", parameters: (extra.parameters ?? { kanal: "web" }) as never, enabled: true, ...(extra.rule ? { rule: extra.rule } : {}) }, OWNER);
}

beforeAll(async () => {
  db = await startH0Db("n6");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
}, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);

describe("a) atomisk: `autonomy_binding.revoked` skrives i samme transaksjon som slettingen og viser det som FAKTISK ble slettet", () => {
  it("raden står mellom før-bilde-raden og den nøstede `tool.executed`, har ISO-datoer, og bindingene er borte", async () => {
    const engine = engineWith({ autonomyClearAudit: autonomyClearAuditInTx });
    const g = wire(engine, createAutonomyAudit(db.appPool));
    await bind(engine, "atomic", { parameters: { kanal: "web", antall: 3 } });
    const before = (await auditRows()).length;
    const r = await revoke(g, "atomic");
    expect(r).toMatchObject({ ok: true, data: { removed: true, domain: "atomic" } });
    expect((await policyDomains()).filter((k) => k.startsWith("atomic:"))).toEqual([]);
    const rows = (await auditRows()).slice(before);
    const requested = rows.find((x) => x.type === "autonomy_binding.revoke_requested");
    const revoked = rows.find((x) => x.type === "autonomy_binding.revoked");
    const nested = rows.find((x) => x.type === "tool.executed" && x.tool_id === "situations" && x.action === "clear_autonomy_policy");
    expect(requested && revoked && nested).toBeTruthy();
    expect(Number(requested!.audit_id)).toBeLessThan(Number(revoked!.audit_id));
    expect(Number(revoked!.audit_id)).toBeLessThan(Number(nested!.audit_id));
    expect(revoked).toMatchObject({ tool_id: "situations", action: "clear_autonomy_policy" });
    expect(revoked!.payload).toMatchObject({ domain: "atomic", memory_space: "personal", removed_count: 1 });
    const removed = revoked!.payload["removed"] as Array<Record<string, unknown>>;
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ scope_key: "*", tool_id: "business", action: "create_followup", enabled: true, parameters: { kanal: "web", antall: 3 }, actor_person_id: OWNER });
  });

  it("kappløp: en smal binding eieren legger til ETTER at før-bildet er lest, står i `revoked`-raden (som er slettet) men ikke i `revoke_requested`", async () => {
    const engine = engineWith({ autonomyClearAudit: autonomyClearAuditInTx });
    const real = createAutonomyAudit(db.appPool);
    // simulerer at eieren binder på nytt akkurat mellom lesingen og slettingen: etter at før-bilde-raden er skrevet
    const g = wire(engine, async (identity, entry) => { await real(identity, entry); await bind(engine, "infra", { rule: "incident:incident_active", parameters: { kanal: "sms" } }); });
    await bind(engine, "infra");
    const before = (await auditRows()).length;
    const r = await revoke(g, "infra");
    expect(r).toMatchObject({ ok: true, data: { removed: true } });
    expect(((r as unknown as { data: { removed_scopes: string[] } }).data.removed_scopes).sort()).toEqual(["*", "rule:incident:incident_active"]);
    expect((await policyDomains()).filter((k) => k.startsWith("infra:"))).toEqual([]);
    const rows = (await auditRows()).slice(before);
    const requested = rows.find((x) => x.type === "autonomy_binding.revoke_requested")!;
    const revoked = rows.find((x) => x.type === "autonomy_binding.revoked")!;
    expect(JSON.stringify(requested.payload)).not.toContain("incident_active");
    expect((revoked.payload["removed"] as Array<{ scope_key: string }>).map((x) => x.scope_key).sort()).toEqual(["*", "rule:incident:incident_active"]);
    expect(revoked.payload["removed_count"]).toBe(2);
  });

  it("fail-closed: kaster `revoked`-skriveren, rulles slettingen tilbake (bindingene står) og kallet feiler", async () => {
    const engine = engineWith({ autonomyClearAudit: async () => { throw new Error("audit_tx_down"); } });
    const g = wire(engine, createAutonomyAudit(db.appPool));
    await bind(engine, "rollback");
    const r = await revoke(g, "rollback");
    expect(r.ok).toBe(false);
    expect(await policyDomains()).toContain("rollback:*");
  });

  it("fail-closed: en konfigurert revisjonskrok uten betrodd identitet gir `autonomy_clear_audit_identity_missing`, og bindingene står (ingen sletting uten revisjon)", async () => {
    const engine = engineWith({ autonomyClearAudit: autonomyClearAuditInTx });
    await bind(engine, "uten-identitet");
    await expect(engine.clearAutonomyPolicyScopes(TENANT, "personal", "uten-identitet", OWNER)).rejects.toThrow("autonomy_clear_audit_identity_missing");
    expect(await policyDomains()).toContain("uten-identitet:*");
    expect((await auditRows()).some((x) => x.type === "autonomy_binding.revoked" && JSON.stringify(x.payload).includes("uten-identitet"))).toBe(false);
  });

  it("en tilbakekalling som ikke fjerner noe skriver ingen `revoked`-rad (forsøket står i `revoke_requested`)", async () => {
    const engine = engineWith({ autonomyClearAudit: autonomyClearAuditInTx });
    const g = wire(engine, createAutonomyAudit(db.appPool));
    const before = (await auditRows()).length;
    expect(await revoke(g, "finnes-ikke")).toMatchObject({ ok: true, data: { removed: false } });
    const rows = (await auditRows()).slice(before);
    expect(rows.some((x) => x.type === "autonomy_binding.revoke_requested")).toBe(true);
    expect(rows.some((x) => x.type === "autonomy_binding.revoked")).toBe(false);
  });

  it("hemmeligheter i de slettede parametrene lagres aldri i `revoked`-raden", async () => {
    const engine = engineWith({ autonomyClearAudit: autonomyClearAuditInTx });
    const g = wire(engine, createAutonomyAudit(db.appPool));
    const fake = `${["sk", "ant", "api03"].join("-")}-${"FALSKNOKKELFORTEST".concat("0123456789ABCDEF")}`;
    await bind(engine, "hemmelig", { parameters: { notat: `bruk ${fake} i meldingen`, kanal: "web" } });
    const before = (await auditRows()).length;
    expect((await revoke(g, "hemmelig")).ok).toBe(true);
    const revoked = (await auditRows()).slice(before).find((x) => x.type === "autonomy_binding.revoked")!;
    expect(JSON.stringify(revoked.payload)).not.toContain("FALSKNOKKELFORTEST");
    expect(JSON.stringify(revoked.payload)).toContain("REDACTED");
  });
});

describe("b) ISO-dato i før-bildet", () => {
  it("`updated_at` i `before` og `before_scoped` er ISO 8601 (round-trip gjennom Date), aldri `Date.toString()`", async () => {
    const engine = engineWith();
    const g = wire(engine, createAutonomyAudit(db.appPool));
    await bind(engine, "infra");
    await bind(engine, "infra", { rule: "incident:incident_active" });
    const before = (await auditRows()).length;
    expect((await revoke(g, "infra")).ok).toBe(true);
    const requested = (await auditRows()).slice(before).find((x) => x.type === "autonomy_binding.revoke_requested")!;
    const broad = requested.payload["before"] as { updated_at: string };
    const scoped = requested.payload["before_scoped"] as Array<{ updated_at: string }>;
    for (const stamp of [broad.updated_at, scoped[0]!.updated_at]) {
      expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(new Date(stamp).toISOString()).toBe(stamp);
    }
  });
});

describe("d) flagg AV: uten `autonomyClearAudit` er sletting og revisjon som før", () => {
  it("ingen `revoked`-rad, men før-bilde-raden og slettingen er uendret", async () => {
    const engine = engineWith();
    const g = wire(engine, createAutonomyAudit(db.appPool));
    await bind(engine, "avflagg");
    const before = (await auditRows()).length;
    expect(await revoke(g, "avflagg")).toMatchObject({ ok: true, data: { removed: true } });
    const rows = (await auditRows()).slice(before);
    expect(rows.some((x) => x.type === "autonomy_binding.revoke_requested")).toBe(true);
    expect(rows.some((x) => x.type === "autonomy_binding.revoked")).toBe(false);
    expect(await policyDomains()).not.toContain("avflagg:*");
  });
});

describe("c) avkortingsmarkør: ingenting kuttes stille", () => {
  it("en liste på 60 elementer gir 50 + en markør som sier hvor mange som ble utelatt; nøyaktig 50 gir ingen markør", () => {
    const out = redactAuditValue(Array.from({ length: 60 }, (_, n) => n)) as unknown[];
    expect(out).toHaveLength(51);
    expect(out.slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, n) => n));
    expect(out[50]).toBe("[avkortet: 10 elementer til]");
    expect(redactAuditValue(Array.from({ length: 50 }, (_, n) => n)) as unknown[]).toHaveLength(50);
  });

  it("et objekt med 55 nøkler gir 50 + markørnøkkelen med antallet utelatt; nøyaktig 50 gir ingen markør", () => {
    const big = Object.fromEntries(Array.from({ length: 55 }, (_, n) => [`k${String(n).padStart(2, "0")}`, n]));
    const out = redactAuditValue(big) as Record<string, unknown>;
    expect(Object.keys(out)).toHaveLength(51);
    expect(out[AUTONOMY_AUDIT_TRUNCATION_KEY]).toBe("[avkortet: 5 nøkler til]");
    expect(Object.keys(redactAuditValue(Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`k${n}`, n]))) as object)).toHaveLength(50);
  });

  it("markøren gjelder også nøstede verdier, og dybdemarkøren er uendret", () => {
    const nested = redactAuditPayload({ before: { parameters: { liste: Array.from({ length: 51 }, (_, n) => n) } } });
    expect(((nested["before"] as { parameters: { liste: unknown[] } }).parameters.liste)).toHaveLength(51);
    expect(((nested["before"] as { parameters: { liste: unknown[] } }).parameters.liste)[50]).toBe("[avkortet: 1 elementer til]");
    const deep = redactAuditValue({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } }) as Record<string, unknown>;
    expect(JSON.stringify(deep)).toContain("[avkortet: for dypt]");
  });
});
