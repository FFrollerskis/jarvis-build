import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JobContract, JsonValue, SecretRefRow } from "@jarvis/contracts";
import { OrgSecretResolver, createPool, runMigrations, type OrgCredentialOutcome, type OrgCredentialRequest, type OrgCredentialResolver } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { FakeOrgVaultReader, FakeSecretRefReader, InMemoryMachineIdentityProvider, MemoryVaultAuditSink, RecordingVaultSignalSink } from "../../core/test/support/vault-v2-fakes.ts";
import { KillSwitch, PolicyGateway, type OwnerControls } from "@jarvis/policy";
import { ToolGateway, type ToolDefinition, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";

/**
 * WP-MC5b (K3/K9): kroken `ToolGatewayOptions.orgSecrets` i `ToolGateway.execute`, mot ekte Postgres (revisjon) og en politikk som tillater alt (resten av pipelinen er urort):
 *  A. kroken UTELATT (flagg AV) er main: `secrets.get(ref)` kalles NOYAKTIG som for (en gang, med refen verktoyet ba om), og et manglende secret gir `credential_unavailable`.
 *  B. kroken svarer `legacy` (observe, uregistrert ref): atferden er IDENTISK med A (samme `secrets.get`-kall, samme credential til transporten, samme resultat).
 *  C. kroken PA (enforce): verdien fra resolveren gar til transporten og eldre `secrets.get` rores ikke; et avslag er den ene koden `credential_unavailable` (samme som en manglende verdi), revidert som `tool.denied`.
 *  D. portenes rekkefolge og styrke er uendret: eier-binding, `credential_ref_resolver`, frys og revokering avgjores FOR kroken (resolveren kalles aldri for et allerede nektet kall); interne markorer gar aldri gjennom den.
 *  E. ende til ende med den ekte `OrgSecretResolver` (registerlesing i minnet): miljoavvik nekter uten hvelvkall.
 */
class CredentialTransport implements ToolTransport {
  readonly credentials: string[] = [];
  readonly contexts: ToolInvocationContext[] = [];
  invoke(_action: string, _parameters: Record<string, JsonValue>, credential: string, context: ToolInvocationContext): Promise<{ data: JsonValue }> {
    this.credentials.push(credential);
    this.contexts.push(context);
    return Promise.resolve({ data: { ok: true } });
  }
}

function def(over: Partial<ToolDefinition> & { transport: ToolTransport; tool_id: string; action: string }): ToolDefinition {
  return {
    description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"], capability_class: "A", scopes: [], reversible: true, rollback_procedure: "manuell rutine",
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "STRIPE_API_KEY", output_trust: "internal", ...over
  } as ToolDefinition;
}

const OWNER = "person-mc5b-gw-owner";
const T = "tenant-mc5b-gw";
const OTHER_TENANT = "tenant-mc5b-gw-other";
const identity = (tenant = T, person = OWNER): IdentityContext => ({ person_id: person, tenant_id: tenant, memory_space_id: "business", session_id: "sess-mc5b", device_id: "dev-pc", channel: "api", auth_strength: "active" });

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
const SECRET_LEGACY = `legacy-${Date.now().toString(36)}-aaaa`;
const SECRET_VAULT = `vault-${Date.now().toString(36)}-bbbb`;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5b-gw-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc5b_gw LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc5b_gw");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  for (const t of [T, OTHER_TENANT]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, t]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc5b_gw", password: "pw2" });
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T, OTHER_TENANT] } });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

interface Rig { gw: ToolGateway; transport: CredentialTransport; gets: string[] }
function rig(options: ConstructorParameters<typeof ToolGateway>[5], extra: { controls?: OwnerControls; defs?: Array<Partial<ToolDefinition>>; provider?: Record<string, string> } = {}): Rig {
  const gets: string[] = [];
  const map = extra.provider ?? { STRIPE_API_KEY: SECRET_LEGACY };
  const secrets = { name: "spy", get: async (ref: string) => { gets.push(ref); return map[ref] ?? null; } };
  const transport = new CredentialTransport();
  const gw = new ToolGateway(app, policy, secrets, extra.controls, undefined, options);
  gw.register(def({ tool_id: "mc5bgw", action: "read", transport }));
  for (const d of extra.defs ?? []) gw.register(def({ tool_id: "mc5bgw", action: "x", transport, ...d }));
  return { gw, transport, gets };
}
const call = (gw: ToolGateway, over: Record<string, unknown> = {}) => gw.execute({ identity: identity(), tool_id: "mc5bgw", action: "read", parameters: {}, ...over } as Parameters<ToolGateway["execute"]>[0]);
const denialRows = async (reason: string): Promise<number> => (await admin.query("SELECT 1 FROM audit_events WHERE tenant_id = $1 AND type = 'tool.denied' AND reason = $2", [T, reason])).rowCount ?? 0;

class SpyResolver implements OrgCredentialResolver {
  readonly requests: OrgCredentialRequest[] = [];
  constructor(readonly mode: "observe" | "enforce", private readonly outcome: OrgCredentialOutcome | "throw") {}
  resolve(request: OrgCredentialRequest): Promise<OrgCredentialOutcome> {
    this.requests.push(request);
    if (this.outcome === "throw") return Promise.reject(new Error("resolver boom"));
    return Promise.resolve(this.outcome);
  }
}

describe("A: kroken utelatt (flagg AV) er main", () => {
  it("secrets.get kalles en gang med den statiske refen og credentialen gar uendret til transporten", async () => {
    const r = rig({});
    const res = await call(r.gw);
    expect(res.ok).toBe(true);
    expect(r.gets).toEqual(["STRIPE_API_KEY"]);
    expect(r.transport.credentials).toEqual([SECRET_LEGACY]);
  });

  it("et manglende secret gir credential_unavailable og revidert avslag, som for MC5b", async () => {
    const r = rig({}, { provider: {} });
    const before = await denialRows("credential_unavailable");
    expect(await call(r.gw)).toEqual({ ok: false, reason: "credential_unavailable" });
    expect(r.transport.credentials).toEqual([]);
    expect(await denialRows("credential_unavailable")).toBe(before + 1);
  });
});

describe("B: kroken svarer legacy: identisk med A", () => {
  it("samme secrets.get-kall, samme credential, samme resultat (observe og uregistrert ref)", async () => {
    const off = rig({});
    const resolver = new SpyResolver("observe", { kind: "legacy" });
    const on = rig({ orgSecrets: resolver });
    const a = await call(off.gw);
    const b = await call(on.gw);
    expect(b).toEqual(a);
    expect(on.gets).toEqual(off.gets);
    expect(on.transport.credentials).toEqual(off.transport.credentials);
    expect(resolver.requests.length).toBe(1);
    expect(resolver.requests[0]).toEqual({
      credentialRef: "STRIPE_API_KEY", identity: { tenant_id: T, person_id: OWNER, session_id: "sess-mc5b", device_id: "dev-pc" }, tool: { tool_id: "mc5bgw", action: "read" }
    });
    const missingOff = rig({}, { provider: {} });
    const missingOn = rig({ orgSecrets: new SpyResolver("observe", { kind: "legacy" }) }, { provider: {} });
    expect(await call(missingOn.gw)).toEqual(await call(missingOff.gw));
  });

  it("task_id og trace_id fra det ytre kallet folger med som korrelasjon; en jobbkontrakt gir job.task_id", async () => {
    const resolver = new SpyResolver("observe", { kind: "legacy" });
    const r = rig({ orgSecrets: resolver });
    await call(r.gw, { task_id: "task-9", trace_id: "trace-9" });
    expect(resolver.requests[0]!.correlation).toEqual({ task_id: "task-9", trace_id: "trace-9" });
    expect(resolver.requests[0]!.job).toBeUndefined();
    const job = { task_id: "job-77", owner_person_id: OWNER, tenant_id: T, allowed_tools: ["mc5bgw"], allowed_memory_spaces: ["business"] } as unknown as JobContract;
    await call(r.gw, { jobContract: job });
    expect(resolver.requests[1]!.job).toEqual({ task_id: "job-77" });
  });
});

describe("C: kroken PA (enforce)", () => {
  it("verdien fra resolveren gar til transporten og den eldre leseren rores IKKE", async () => {
    const r = rig({ orgSecrets: new SpyResolver("enforce", { kind: "value", value: SECRET_VAULT }) });
    expect((await call(r.gw)).ok).toBe(true);
    expect(r.transport.credentials).toEqual([SECRET_VAULT]);
    expect(r.gets).toEqual([]);
  });

  it("et avslag er den ene koden credential_unavailable (samme som en manglende verdi), revidert, og transporten kalles aldri", async () => {
    const r = rig({ orgSecrets: new SpyResolver("enforce", { kind: "denied", reason: "credential_unavailable" }) });
    const before = await denialRows("credential_unavailable");
    expect(await call(r.gw)).toEqual({ ok: false, reason: "credential_unavailable" });
    expect(r.transport.credentials).toEqual([]);
    expect(r.gets).toEqual([]);
    expect(await denialRows("credential_unavailable")).toBe(before + 1);
  });

  it("en resolver som kaster: enforce nekter, observe bruker legacy (observe endrer aldri atferd)", async () => {
    const enforce = rig({ orgSecrets: new SpyResolver("enforce", "throw") });
    expect(await call(enforce.gw)).toEqual({ ok: false, reason: "credential_unavailable" });
    expect(enforce.gets).toEqual([]);
    const observe = rig({ orgSecrets: new SpyResolver("observe", "throw") });
    expect((await call(observe.gw)).ok).toBe(true);
    expect(observe.gets).toEqual(["STRIPE_API_KEY"]);
    expect(observe.transport.credentials).toEqual([SECRET_LEGACY]);
  });

  it("en tom verdi fra resolveren er et avslag (en tom streng er aldri en gyldig credential)", async () => {
    const r = rig({ orgSecrets: new SpyResolver("enforce", { kind: "value", value: "" }) });
    expect(await call(r.gw)).toEqual({ ok: false, reason: "credential_unavailable" });
    expect(r.transport.credentials).toEqual([]);
  });
});

describe("D: portenes rekkefolge og styrke er uendret", () => {
  const binding = { owner_person_id: OWNER, owner_tenants: [T], internalRefs: new Set(["INTERNAL_MARKER_REF"]) };

  it("eier-bindingen avgjores FOR kroken: en annen person far credential_not_bound_to_identity uten at resolveren kalles", async () => {
    const resolver = new SpyResolver("enforce", { kind: "value", value: SECRET_VAULT });
    const r = rig({ orgSecrets: resolver, credentialBinding: binding });
    expect(await call(r.gw, { identity: identity(T, "person-annen") })).toEqual({ ok: false, reason: "credential_not_bound_to_identity" });
    expect(resolver.requests.length).toBe(0);
    expect((await call(r.gw)).ok).toBe(true);
    expect(resolver.requests.length).toBe(1);
  });

  it("revokering og frys avgjores FOR kroken (resolveren kalles aldri for et allerede nektet kall)", async () => {
    const revoked = { isFrozenDurable: async () => false, isRevokedDurable: async () => true } as unknown as OwnerControls;
    const frozen = { isFrozenDurable: async () => true, isRevokedDurable: async () => false } as unknown as OwnerControls;
    const a = new SpyResolver("enforce", { kind: "value", value: SECRET_VAULT });
    expect(await call(rig({ orgSecrets: a }, { controls: revoked }).gw)).toEqual({ ok: false, reason: "credential_revoked" });
    expect(a.requests.length).toBe(0);
    const b = new SpyResolver("enforce", { kind: "value", value: SECRET_VAULT });
    expect(await call(rig({ orgSecrets: b }, { controls: frozen }).gw)).toEqual({ ok: false, reason: "connector_frozen" });
    expect(b.requests.length).toBe(0);
  });

  it("credential_ref_resolver kjorer FOR kroken og den LOSTE refen er det resolveren far", async () => {
    const resolver = new SpyResolver("observe", { kind: "legacy" });
    const r = rig({ orgSecrets: resolver }, { defs: [{ action: "dyn", credential_ref_resolver: async () => "DYN_RESOLVED_REF" }], provider: { DYN_RESOLVED_REF: SECRET_LEGACY } });
    expect((await call(r.gw, { action: "dyn" })).ok).toBe(true);
    expect(resolver.requests.map((q) => q.credentialRef)).toEqual(["DYN_RESOLVED_REF"]);
    expect(r.gets).toEqual(["DYN_RESOLVED_REF"]);
    const unresolved = rig({ orgSecrets: resolver }, { defs: [{ action: "dyn", credential_ref_resolver: async () => null }] });
    expect(await call(unresolved.gw, { action: "dyn" })).toEqual({ ok: false, reason: "credential_ref_unresolved" });
    expect(resolver.requests.length).toBe(1);
  });

  it("interne markorer (internalRefs) gar aldri gjennom resolveren (ingen leverandor-secret)", async () => {
    const resolver = new SpyResolver("enforce", { kind: "denied", reason: "credential_unavailable" });
    const r = rig({ orgSecrets: resolver, credentialBinding: binding }, { defs: [{ action: "internal", credential_ref: "INTERNAL_MARKER_REF" }], provider: { INTERNAL_MARKER_REF: "internal-constant" } });
    expect((await call(r.gw, { action: "internal" })).ok).toBe(true);
    expect(resolver.requests.length).toBe(0);
    expect(r.gets).toEqual(["INTERNAL_MARKER_REF"]);
    expect(r.transport.credentials).toEqual(["internal-constant"]);
  });

  it("policy-avslag og ugyldige parametre avgjores foer kroken", async () => {
    const resolver = new SpyResolver("enforce", { kind: "value", value: SECRET_VAULT });
    const r = rig({ orgSecrets: resolver }, { defs: [{ action: "bad", input_schema: { safeParse: () => ({ success: false }) } as unknown as ToolDefinition["input_schema"] }] });
    expect(await call(r.gw, { action: "bad" })).toEqual({ ok: false, reason: "invalid_parameters" });
    expect(await call(r.gw, { action: "unknown_action" })).toEqual({ ok: false, reason: "unknown_tool" });
    expect(await call(r.gw, { parameters: { tenant_id: "tenant-annen" } })).toEqual({ ok: false, reason: "scope_mismatch:tenant_id" });
    expect(resolver.requests.length).toBe(0);
  });
});

describe("E: ende til ende med den ekte OrgSecretResolver", () => {
  const ref = (over: Partial<SecretRefRow> = {}): SecretRefRow => ({
    secret_ref_id: `sref_${"a".repeat(25)}b`, tenant_id: T, environment: "prod", purpose: "payments", connector_id: "stripe", credential_ref: "STRIPE_API_KEY", vault_locator: `orgs/${T}/prod/STRIPE_KEY`, risk_class: "D", rotation_max_age_days: 30,
    status: "active", allowed_job_classes: ["interactive", "background_job"], created_at: "2026-12-01T00:00:00.000Z", last_rotated_at: "2026-12-01T00:00:00.000Z", last_used_at: null, status_changed_at: "2026-12-01T00:00:00.000Z", ...over
  });
  const real = (rows: SecretRefRow[], environment: "dev" | "prod" = "prod") => {
    const registry = new FakeSecretRefReader();
    for (const r of rows) registry.put(r);
    const vault = new FakeOrgVaultReader(environment);
    for (const env of ["dev", "prod"]) vault.set(`orgs/${T}/${env}/STRIPE_KEY`, SECRET_VAULT);
    const identityProvider = new InMemoryMachineIdentityProvider();
    const resolver = new OrgSecretResolver({ mode: "enforce", environment, defaultJobClass: "interactive", registry, audit: new MemoryVaultAuditSink(), signals: new RecordingVaultSignalSink(), identity: identityProvider, vault });
    return { resolver, vault, identityProvider };
  };

  it("et registrert statisk navn loeses fra hvelvet; et uregistrert navn er legacy; et miljoavvik nekter uten hvelvkall", async () => {
    const ok = real([ref()]);
    const a = rig({ orgSecrets: ok.resolver });
    expect((await call(a.gw)).ok).toBe(true);
    expect(a.transport.credentials).toEqual([SECRET_VAULT]);
    expect(a.gets).toEqual([]);
    const legacy = real([]);
    const b = rig({ orgSecrets: legacy.resolver });
    expect((await call(b.gw)).ok).toBe(true);
    expect(b.transport.credentials).toEqual([SECRET_LEGACY]);
    expect(legacy.vault.calls.length).toBe(0);
    // en prod-registrering styrer ikke et statisk NAVN i en dev-prosess (legacy: dev har sitt eget hvelvmiljo), men en prod-`secret_ref_id` nektes i dev FOR noe hvelv- eller identitetskall
    const wrongEnv = real([ref({ environment: "prod" })], "dev");
    const named = rig({ orgSecrets: wrongEnv.resolver });
    expect((await call(named.gw)).ok).toBe(true);
    expect(named.transport.credentials).toEqual([SECRET_LEGACY]);
    const c = rig({ orgSecrets: wrongEnv.resolver }, { defs: [{ action: "byid", credential_ref: `sref_${"a".repeat(25)}b` }] });
    expect(await call(c.gw, { action: "byid" })).toEqual({ ok: false, reason: "credential_unavailable" });
    expect(c.transport.credentials).toEqual([]);
    expect(wrongEnv.vault.calls.length).toBe(0);
    expect(wrongEnv.identityProvider.acquireCalls).toBe(0);
  });

  it("en annen tenants identitet far aldri raden (RLS skjuler den): legacy for et navn, avslag for en gjettet id", async () => {
    const world = real([ref()]);
    const g = rig({ orgSecrets: world.resolver });
    expect((await call(g.gw, { identity: identity(OTHER_TENANT) })).ok).toBe(true);
    expect(g.transport.credentials).toEqual([SECRET_LEGACY]);
    const byId = rig({ orgSecrets: world.resolver }, { defs: [{ action: "byid", credential_ref: `sref_${"a".repeat(25)}b` }] });
    expect(await call(byId.gw, { action: "byid", identity: identity(OTHER_TENANT) })).toEqual({ ok: false, reason: "credential_unavailable" });
    expect(world.vault.calls.length).toBe(0);
  });
});
