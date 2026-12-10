import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OWNER_DEFAULT_POLICY, authorityPolicyDigest, type AuthorityPolicy, type IdentityContext } from "@jarvis/contracts";
import { PgApprovalStore } from "@jarvis/core";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { AuthorityV2Gate, InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { DomainPauseRegistry, SituationEngine, SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import { ToolGateway, firstWaveTools, type SecretProvider, type ToolResult } from "@jarvis/tool-gateway";
import { InMemoryApprovalConsumerV2, InMemoryApproverRegistryV2, InMemoryAuthorityFacts, RecordingAuthorityAuditWriter } from "../../../modules/policy/test/support/authority-v2-in-memory.ts";
import { createAutonomyAudit } from "../src/autonomy-audit.ts";
import { createControlCenterRegistry } from "../src/control-center/register.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-MC7 fiks-runde 3 (D-497, dB2-1, reviewerens funn): `executive:revoke_autonomy_binding` er et GJENNOMSLAG som kaller `situations:list_autonomy_policies` (klasse A) og `situations:clear_autonomy_policy` (klasse C) gjennom Tool Gateway PÅ NYTT, og hvert nøstet kall går gjennom `policy.authorize` igjen.
 * Før fiksen var det nøstede `clear_autonomy_policy` ikke en bryter: under en policy som nekter klasse C (eller en uleselig policyrad) slapp den ytre bryteren gjennom i `enforce`, men det nøstede kallet ble nektet, og bremsen var STRENGERE enn i v1 (D-41: ingen kunstig sperre for eieren).
 *
 * Testen kjører HELE kjeden mot EKTE `ToolGateway` + `PolicyGateway` med authority v2 (`AuthorityV2Gate`) + `ExecutiveService` + situasjonsverktøyene + ekte Postgres (RLS som app-rolle), i tre moduser (`off`, `observe`, `enforce`) og fem policytilstander: ingen policyrad (implisitt standard), klasse C = deny,
 * klasse C = roles [system] uten owner, klasse B, C og D = deny, og en uleselig policyrad. Forventningen er den samme i ALLE: tilbakekallet virker og sletter bindingen, kontrollbryteren `pause_domain` virker, og v2 skriver ingen avslagsrad for kjeden (og ingen «ville nektet»-rad, bortsett
 * fra det dokumenterte sporet for en uleselig policyrad i `enforce`: `authority.would_deny` med avgjørelse ALLOW, fordi en bryter hopper over policyfeilen).
 * KONTROLL (så testen ikke er tom): en VANLIG klasse C-handling som IKKE er en bryter (`situations:set_autonomy_policy`, å GI autonomi) nektes i `enforce` under de fire restriktive tilstandene (med en `authority.denied`-rad), gir en `authority.would_deny`-rad i `observe` og virker i `off`.
 */
let db: H0Db;
const TENANT_A = "tenant-f3-a";
const OWNER = "person-f3-owner";
const secrets: SecretProvider = { name: "test", async get() { return "test-token"; } };
const authority = { owner_person_id: OWNER, owner_tenants: [TENANT_A] };
const owner: IdentityContext = { person_id: OWNER, tenant_id: TENANT_A, memory_space_id: "personal", session_id: `s-${OWNER}`, device_id: "dev", channel: "web", auth_strength: "signed" };
const PRODUCTION_DEFS = new Map(firstWaveTools({}).map((d) => [`${d.tool_id}:${d.action}`, d] as const));
const productionLookup = (toolId: string, action: string) => PRODUCTION_DEFS.get(`${toolId}:${action}`);
let engine: SituationEngine;

type Mode = "off" | "observe" | "enforce";
interface Wired { readonly gateway: ToolGateway; readonly audit: RecordingAuthorityAuditWriter }

function wire(mode: Mode, setup: (facts: InMemoryAuthorityFacts) => void): Wired {
  const facts = new InMemoryAuthorityFacts();
  facts.setRoles(TENANT_A, OWNER, ["owner"]);
  setup(facts);
  const registry = new InMemoryApproverRegistryV2();
  const audit = new RecordingAuthorityAuditWriter();
  const gate = mode === "off" ? undefined : new AuthorityV2Gate({ mode, authority, facts, registry, consumer: new InMemoryApprovalConsumerV2(registry, facts), audit });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.appPool), killSwitch: new KillSwitch(), authority, ...(gate !== undefined ? { authorityV2: gate } : {}) });
  const gateway = new ToolGateway(db.appPool, policy, secrets);
  for (const tool of situationsToolDefinitions(new SituationsTransport(engine, new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER })))) gateway.register(tool);
  const service = new ExecutiveService(gateway, { controlCenters: createControlCenterRegistry({ authority }), autonomyAudit: createAutonomyAudit(db.appPool) });
  for (const tool of executiveToolDefinitions(new ExecutiveTransport(service), { autonomyRevoke: true })) gateway.register(tool);
  return { gateway, audit };
}

const policyOf = (patch: (p: AuthorityPolicy) => void): AuthorityPolicy => {
  const draft = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as AuthorityPolicy;
  patch(draft);
  return draft;
};
const setPolicy = (facts: InMemoryAuthorityFacts, policy: AuthorityPolicy): void => facts.setPolicy({ tenant_id: TENANT_A, version: 1, policy, policy_digest: authorityPolicyDigest(policy) });

const revoke = (wired: Wired, domain: string): Promise<ToolResult> => wired.gateway.execute({ identity: owner, tool_id: "executive", action: "revoke_autonomy_binding", parameters: { domain } });
const pauseDomain = (wired: Wired, domain: string): Promise<ToolResult> => wired.gateway.execute({ identity: owner, tool_id: "executive", action: "pause_domain", parameters: { domain, reason: "kjedetest" } });
/** KONTROLLEN: å GI autonomi (opprette en binding) er en vanlig klasse C-handling og IKKE en bryter. */
const grantAutonomy = (wired: Wired, domain: string): Promise<ToolResult> =>
  wired.gateway.execute({ identity: owner, tool_id: "situations", action: "set_autonomy_policy", parameters: { domain, tool_id: "business", action: "create_followup", parameters: { kanal: "web" }, enabled: true } });
const isBound = async (domain: string): Promise<boolean> => (await db.adminPool.query("SELECT 1 FROM situation_autonomy_policies WHERE tenant_id = $1 AND domain = $2", [TENANT_A, domain])).rowCount === 1;
const bind = async (domain: string): Promise<void> => {
  await engine.setAutonomyPolicy(TENANT_A, "personal", { domain, tool_id: "business", action: "create_followup", parameters: { kanal: "web" } as never, enabled: true }, OWNER);
};
let counter = 0;
const nextDomain = (): string => `f3-${(counter += 1)}`;

/** Nøklene kjeden bærer: den ytre bryteren, de to nøstede situasjonskallene og kontrollbryteren `pause_domain` (med det nøstede `situations:pause_domain`). */
const CHAIN_KEYS = new Set(["executive:revoke_autonomy_binding", "situations:list_autonomy_policies", "situations:clear_autonomy_policy", "executive:pause_domain", "situations:pause_domain"]);
const chainRows = (wired: Wired): string[] => wired.audit.entries.filter((row) => CHAIN_KEYS.has(`${row.tool_id}:${row.action}`)).map((row) => `${row.type}:${row.decision}:${row.tool_id}:${row.action}:${row.reason}`).sort();
/**
 * Det ENE sporet kjeden får (kun i `enforce`): er policyraden uleselig, hopper en bryter over policyfeilen (v2 er aldri strengere enn v1), men gaten skriver likevel en `authority.would_deny`-rad med avgjørelse ALLOW så eieren ser at policyen ikke kunne leses. Fire rader: de to ytre
 * bryterne (`revoke_autonomy_binding`, `pause_domain`) og de to nøstede klasse C-bryterne (`clear_autonomy_policy`, `pause_domain`); lesingen `list_autonomy_policies` er klasse A og skriver ingen rad.
 */
const UNREADABLE_TRACE = [
  "authority.would_deny:ALLOW:executive:pause_domain:authority_v2_policy_unreadable", "authority.would_deny:ALLOW:executive:revoke_autonomy_binding:authority_v2_policy_unreadable",
  "authority.would_deny:ALLOW:situations:clear_autonomy_policy:authority_v2_policy_unreadable", "authority.would_deny:ALLOW:situations:pause_domain:authority_v2_policy_unreadable"
];
const rowsFor = (wired: Wired, key: string): string[] => wired.audit.entries.filter((row) => `${row.tool_id}:${row.action}` === key).map((row) => `${row.type}:${row.decision}`);

type Setup = (facts: InMemoryAuthorityFacts) => void;
const UNREADABLE = "uleselig policyrad";
const DEFAULT_STATE: [string, Setup] = ["ingen policyrad (implisitt standard)", () => undefined];
const RESTRICTIVE: Array<[string, Setup]> = [
  ["klasse C = deny", (facts) => setPolicy(facts, policyOf((p) => { p.classes.C = { authority: "deny", roles: [], min_auth_strength: "active" }; }))],
  ["klasse C = roles [system] (uten owner)", (facts) => setPolicy(facts, policyOf((p) => { p.classes.C = { authority: "roles", roles: ["system"], min_auth_strength: "active" }; }))],
  ["klasse B, C og D = deny", (facts) => setPolicy(facts, policyOf((p) => {
    p.classes.B = { authority: "deny", roles: [], min_auth_strength: "active" };
    p.classes.C = { authority: "deny", roles: [], min_auth_strength: "active" };
    p.classes.D = { authority: "deny", min_auth_strength: "active" };
  }))],
  [UNREADABLE, (facts) => facts.setUnreadable(TENANT_A)]
];
const STATES: Array<[string, Setup]> = [DEFAULT_STATE, ...RESTRICTIVE];

beforeAll(async () => {
  db = await startH0Db("f3chain");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: OWNER }]);
  engine = new SituationEngine(db.appPool, new DomainPauseRegistry(db.appPool, { owner_person_id: OWNER }), { owner_person_id: OWNER }, { definitionLookup: productionLookup });
}, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);

describe("dB2-1 (fiks-runde 3): tilbakekall av autonomi-binding (gjennomslag) er aldri strengere under authority v2 enn i v1, i off, observe og enforce", () => {
  for (const [label, setup] of STATES) {
    it(`${label}: tilbakekallet virker og sletter bindingen i off, observe og enforce, kontrollbryteren pause_domain virker, og v2 skriver ingen rad for kjeden`, async () => {
      for (const mode of ["off", "observe", "enforce"] as const) {
        const domain = nextDomain();
        await bind(domain);
        expect(await isBound(domain), `${mode}: bindingen finnes før tilbakekallet`).toBe(true);
        const wired = wire(mode, setup);
        const result = await revoke(wired, domain);
        expect(result.ok, `${mode} ${label}: ${JSON.stringify(result)}`).toBe(true);
        expect(await isBound(domain), `${mode} ${label}: bindingen er slettet`).toBe(false);
        const paused = await pauseDomain(wired, domain);
        expect(paused.ok, `${mode} ${label} pause_domain: ${JSON.stringify(paused)}`).toBe(true);
        // ingen avslag for noe i kjeden (det nøstede `clear_autonomy_policy` er en bryter, og lesingen er klasse A); eneste rad er sporet for en uleselig policyrad (under)
        const rows = chainRows(wired);
        expect(rows.filter((row) => row.startsWith("authority.denied")), `${mode} ${label}: ingen avslag`).toEqual([]);
        expect(rows, `${mode} ${label}`).toEqual(mode === "enforce" && label === UNREADABLE ? UNREADABLE_TRACE : []);
        if (mode === "off") expect(wired.audit.entries, "off: authority v2 er ikke koblet inn").toEqual([]);
      }
    }, 60_000);
  }

  for (const [label, setup] of RESTRICTIVE) {
    it(`KONTROLL ${label}: å GI autonomi (\`situations:set_autonomy_policy\`, en vanlig klasse C-handling) nektes i enforce med en \`authority.denied\`-rad, gir en \`authority.would_deny\`-rad i observe, og virker i off`, async () => {
      const off = wire("off", setup);
      const offDomain = nextDomain();
      expect((await grantAutonomy(off, offDomain)).ok, `off ${label}`).toBe(true);
      expect(await isBound(offDomain)).toBe(true);

      const observe = wire("observe", setup);
      const observeDomain = nextDomain();
      expect((await grantAutonomy(observe, observeDomain)).ok, `observe ${label}: observe endrer aldri atferden`).toBe(true);
      expect(await isBound(observeDomain)).toBe(true);
      expect(rowsFor(observe, "situations:set_autonomy_policy"), `observe ${label}`).toEqual(["authority.would_deny:ALLOW"]);

      const enforce = wire("enforce", setup);
      const enforceDomain = nextDomain();
      const denied = await grantAutonomy(enforce, enforceDomain);
      expect(denied.ok, `enforce ${label}: en vanlig klasse C-handling nektes`).toBe(false);
      expect(await isBound(enforceDomain)).toBe(false);
      expect(rowsFor(enforce, "situations:set_autonomy_policy"), `enforce ${label}`).toEqual(["authority.denied:DENY"]);
    }, 60_000);
  }

  it("KONTROLL (implisitt standard): uten en restriktiv policy virker også å GI autonomi i enforce, og det skrives ingen rad", async () => {
    const enforce = wire("enforce", () => undefined);
    const domain = nextDomain();
    expect((await grantAutonomy(enforce, domain)).ok).toBe(true);
    expect(await isBound(domain)).toBe(true);
    expect(rowsFor(enforce, "situations:set_autonomy_policy")).toEqual([]);
  }, 60_000);
});
