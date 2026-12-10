import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolutionScopeKey, type ResolutionScope, type SecretRefRow, type VaultEnvironment, type VaultLocatorParts } from "@jarvis/contracts";
import { OrgSecretResolver, type IdentityGrant } from "@jarvis/core";
import { FakeSecretRefReader, MemoryVaultAuditSink, RecordingVaultSignalSink } from "../../core/test/support/vault-v2-fakes.ts";
import {
  INFISICAL_ORG_VAULT_CAPABILITIES, InfisicalMachineIdentityProvider, InfisicalOrgVaultReader, ORG_IDENTITY_MAX_TOKEN_MS, StaticIdentityCredentialSource, infisicalOrgVaultConfigFromEnv,
  type IdentityCredentials, type IdentityCredentialSource
} from "../src/infisical-org-vault.ts";
import { FakePlatformInfisical } from "./support/fake-infisical-platform.ts";

/**
 * WP-MC5b (K1/K4/K5): leverandorgrensen mot Infisical (tenant-siden) mot en LOKAL fake-server (ekte HTTP pa loopback). Bevist: miljo-, lokator- og scope-binding FOR noe nettverkskall, riktig request-form, hver feilkode, at verdi/token/klienthemmelighet aldri
 * finnes i en feil eller serialisering, ett token per scope (bufret, single-flight, kort levetid, aldri delt), avslag uten fallback for en ugyldig/tilbakekalt identitet, og ende til ende med den ekte `OrgSecretResolver`. ALT mot fake-serveren er UBEKREFTET mot en ekte instans.
 */
const VALUE = ["org-hemmelig", "7d3f9b21c4a85e60"].join("-");
const T = "tenant-a";
const U = "tenant-b";
let fx: FakePlatformInfisical;
let nowMs = 0;
let sleeps: number[];

beforeAll(async () => { fx = new FakePlatformInfisical(); await fx.start(); });
afterAll(async () => { await fx.stop(); });
beforeEach(() => {
  fx.reset();
  sleeps = [];
  nowMs = Date.parse("2026-12-01T12:00:00Z");
  fx.clock = () => nowMs;
});

const scopeOf = (over: Partial<ResolutionScope> = {}): ResolutionScope => ({ tenant_id: T, environment: "prod", job_class: "interactive", ...over });
const creds = (): IdentityCredentials => ({ clientId: fx.clientId, clientSecret: fx.clientSecret });
const source = (): StaticIdentityCredentialSource => new StaticIdentityCredentialSource(new Map([[`${T}/prod`, creds()], [`${U}/prod`, creds()], [`${T}/dev`, creds()]]));
const reader = (environment: VaultEnvironment = "prod"): InfisicalOrgVaultReader => new InfisicalOrgVaultReader({ baseUrl: fx.baseUrl, projectId: fx.projectId, environment }, { sleep: async (ms) => { sleeps.push(ms); }, now: () => nowMs });
const identities = (src: IdentityCredentialSource = source()): InfisicalMachineIdentityProvider => new InfisicalMachineIdentityProvider({ baseUrl: fx.baseUrl }, src, { sleep: async (ms) => { sleeps.push(ms); }, now: () => nowMs });
const parts = (over: Partial<VaultLocatorParts> = {}): VaultLocatorParts => ({ tenant_id: T, environment: "prod", name: "STRIPE_KEY", ...over });
async function grantFor(scope: ResolutionScope = scopeOf(), provider = identities()): Promise<IdentityGrant> {
  const r = await provider.acquire(scope);
  if (r.status !== "granted") throw new Error(`ingen grant: ${r.code}`);
  return r.grant;
}
const seed = (over: { env?: string; tenant?: string; key?: string; value?: string } = {}): void => fx.seed(over.env ?? "prod", `/orgs/${over.tenant ?? T}/${over.env ?? "prod"}`, over.key ?? "STRIPE_KEY", over.value ?? VALUE);

describe("A: konfigurasjon (INFISICAL_URL og INFISICAL_PROJECT_ID, miljoet er et EKSPLISITT argument)", () => {
  const good = { INFISICAL_URL: "http://infisical:8080/", INFISICAL_PROJECT_ID: "proj-1" };
  it("gyldig miljo gir en normalisert konfig; miljoet er alltid argumentet (aldri INFISICAL_ENV, aldri en stille dev)", () => {
    expect(infisicalOrgVaultConfigFromEnv({ ...good, INFISICAL_ENV: "dev" }, "prod")).toEqual({ ok: true, config: { baseUrl: "http://infisical:8080", projectId: "proj-1", environment: "prod" } });
    expect(infisicalOrgVaultConfigFromEnv(good, "recovery")).toMatchObject({ ok: true, config: { environment: "recovery" } });
    expect(infisicalOrgVaultConfigFromEnv(good, "production" as never)).toEqual({ ok: false, problems: ["environment:invalid"] });
  });
  it("hver feil er en fast kode, og et tomt felt er IKKE satt", () => {
    expect(infisicalOrgVaultConfigFromEnv({}, "prod")).toEqual({ ok: false, problems: ["INFISICAL_URL:missing", "INFISICAL_PROJECT_ID:missing"] });
    expect(infisicalOrgVaultConfigFromEnv({ ...good, INFISICAL_URL: "  " }, "prod")).toEqual({ ok: false, problems: ["INFISICAL_URL:missing"] });
    expect(infisicalOrgVaultConfigFromEnv({ ...good, INFISICAL_URL: "http://host/path" }, "prod")).toEqual({ ok: false, problems: ["INFISICAL_URL:invalid"] });
    expect(infisicalOrgVaultConfigFromEnv({ ...good, INFISICAL_URL: "http://example.com:8080" }, "prod")).toEqual({ ok: false, problems: ["INFISICAL_URL:insecure_http"] });
    expect(infisicalOrgVaultConfigFromEnv({ ...good, INFISICAL_URL: "https://example.com" }, "prod").ok).toBe(true);
    expect(infisicalOrgVaultConfigFromEnv({ ...good, INFISICAL_PROJECT_ID: "a b" }, "prod")).toEqual({ ok: false, problems: ["INFISICAL_PROJECT_ID:invalid"] });
  });
  it("konstruktoerene validerer igjen (en haandbygd konfig kan ikke omga sjekkene)", () => {
    const ok = { baseUrl: "http://infisical:8080", projectId: "p", environment: "prod" as const };
    expect(() => new InfisicalOrgVaultReader({ ...ok, environment: "production" as never })).toThrow("infisical_org_vault_config_invalid");
    expect(() => new InfisicalOrgVaultReader({ ...ok, baseUrl: "http://host/x" })).toThrow("infisical_org_vault_config_invalid");
    expect(() => new InfisicalOrgVaultReader({ ...ok, baseUrl: "http://example.com" })).toThrow("infisical_org_vault_config_invalid");
    expect(() => new InfisicalOrgVaultReader({ ...ok, projectId: "a b" })).toThrow("infisical_org_vault_config_invalid");
    expect(() => new InfisicalMachineIdentityProvider({ baseUrl: "http://example.com" }, source())).toThrow("infisical_org_identity_config_invalid");
  });
});

describe("B: miljo-, lokator- og scope-binding FOR noe nettverkskall", () => {
  it("en lokator for et annet miljo enn leserens avvises uten ett eneste kall (heller ikke innlogging)", async () => {
    const grant = await grantFor(scopeOf({ environment: "dev" }));
    fx.loginCount = 0;
    fx.requests.length = 0;
    const r = reader("prod");
    expect(await r.read(parts({ environment: "dev" }), grant)).toEqual({ status: "unavailable", reason: "environment_mismatch" });
    expect(fx.requests).toEqual([]);
  });

  it("ugyldige lokatordeler gir invalid_locator uten kall (inkludert ..-sti, stort miljo, tom nokkel, ikke-objekt)", async () => {
    const grant = await grantFor();
    fx.requests.length = 0;
    const r = reader();
    for (const bad of [parts({ name: "../x" }), parts({ name: "a..b" }), parts({ name: "" }), parts({ tenant_id: "Tenant" }), parts({ tenant_id: "t/../x" }), { ...parts(), environment: "Prod" } as never, null as never, "orgs/x" as never, { tenant_id: 1 } as never]) {
      expect(await r.read(bad, grant)).toEqual({ status: "unavailable", reason: "invalid_locator" });
    }
    expect(fx.requests).toEqual([]);
  });

  it("en grant for et ANNET scope (annen tenant eller miljo) enn lokatoren brukes aldri", async () => {
    const grantA = await grantFor(scopeOf({ tenant_id: T }));
    fx.requests.length = 0;
    const r = reader();
    expect(await r.read(parts({ tenant_id: U }), grantA)).toEqual({ status: "unavailable", reason: "scope_mismatch" });
    const grantDev = await grantFor(scopeOf({ environment: "dev" }));
    fx.requests.length = 0;
    expect(await r.read(parts(), grantDev)).toEqual({ status: "unavailable", reason: "scope_mismatch" });
    // en forfalsket grant (scope_key som ikke hører til scopet, eller uten token()) avvises
    const forged = { scope: scopeOf(), scope_key: "ikke-nokkelen", expires_at_ms: nowMs + 60_000, token: () => "tok-0123456789" } as IdentityGrant;
    expect(await r.read(parts(), forged)).toEqual({ status: "unavailable", reason: "scope_mismatch" });
    expect(await r.read(parts(), null as never)).toEqual({ status: "unavailable", reason: "scope_mismatch" });
    expect(fx.requests).toEqual([]);
  });

  it("en utlopt grant og et token med ugyldig form avvises uten kall", async () => {
    const r = reader();
    const expired = { scope: scopeOf(), scope_key: resolutionScopeKey(scopeOf()), expires_at_ms: nowMs - 1, token: () => "tok-0123456789" } as IdentityGrant;
    expect(await r.read(parts(), expired)).toEqual({ status: "unavailable", reason: "auth_failed" });
    const badToken = { scope: scopeOf(), scope_key: resolutionScopeKey(scopeOf()), expires_at_ms: nowMs + 60_000, token: () => "tok with space\n" } as IdentityGrant;
    expect(await r.read(parts(), badToken)).toEqual({ status: "unavailable", reason: "auth_failed" });
    expect(fx.requests).toEqual([]);
  });
});

describe("C: lesing - request-form og hver feilkode", () => {
  it("riktig request: v3 raw, prosjekt, miljo, secretPath = /orgs/<tenant>/<miljo>, expandSecretReferences=false, Authorization med scopets token", async () => {
    seed();
    const grant = await grantFor();
    const res = await reader().read(parts(), grant);
    expect(res).toEqual({ status: "found", value: VALUE });
    const get = fx.requestsMatching("GET", /secrets\/raw\/STRIPE_KEY$/)[0]!;
    expect(get.query).toEqual({ workspaceId: fx.projectId, environment: "prod", secretPath: "/orgs/tenant-a/prod", expandSecretReferences: "false" });
    expect(get.auth).toBe("ok");
  });

  it("404 er absent, tom verdi er absent, skjult plassholder er forbidden, 401 auth_failed, 403 forbidden, 5xx http_error", async () => {
    const grant = await grantFor();
    const r = reader();
    expect(await r.read(parts({ name: "NOT_THERE" }), grant)).toEqual({ status: "absent" });
    seed({ key: "EMPTY_ONE", value: "" });
    expect(await r.read(parts({ name: "EMPTY_ONE" }), grant)).toEqual({ status: "absent" });
    seed();
    fx.hideValues = true;
    expect(await r.read(parts(), grant)).toEqual({ status: "unavailable", reason: "forbidden" });
    fx.hideValues = false;
    fx.revokeTokens();
    expect(await r.read(parts(), grant)).toEqual({ status: "unavailable", reason: "auth_failed" });
    const fresh = await grantFor(scopeOf({ job_id: "j1" }));
    fx.failNext(/GET .*secrets\/raw\/STRIPE_KEY/, 403);
    expect(await r.read(parts(), fresh)).toEqual({ status: "unavailable", reason: "forbidden" });
    fx.failNext(/GET .*secrets\/raw\/STRIPE_KEY/, 503, 3);
    expect(await r.read(parts(), fresh)).toEqual({ status: "unavailable", reason: "http_error" });
    expect(sleeps.length).toBeGreaterThan(0);
  });

  it("ikke-JSON, for stor kropp og et svar for et annet omfang eller en annen nokkel er invalid_response; en redirect er http_error", async () => {
    seed();
    const grant = await grantFor();
    const r = reader();
    fx.rawNext(/GET .*secrets\/raw\/STRIPE_KEY/, 200, "ikke json");
    expect(await r.read(parts(), grant)).toEqual({ status: "unavailable", reason: "invalid_response" });
    fx.hugeNext(/GET .*secrets\/raw\/STRIPE_KEY/);
    expect(await r.read(parts(), grant)).toEqual({ status: "unavailable", reason: "invalid_response" });
    fx.rawNext(/GET .*secrets\/raw\/STRIPE_KEY/, 200, JSON.stringify({ secret: { secretKey: "ANNEN", secretValue: VALUE } }));
    expect(await r.read(parts(), grant)).toEqual({ status: "unavailable", reason: "invalid_response" });
    for (const wrong of [{ environment: "dev" }, { workspaceId: "annet-prosjekt" }, { secretPath: "/orgs/tenant-b/prod" }]) {
      fx.rawNext(/GET .*secrets\/raw\/STRIPE_KEY/, 200, JSON.stringify({ secret: { secretKey: "STRIPE_KEY", secretValue: VALUE, ...wrong } }));
      expect(await r.read(parts(), grant)).toEqual({ status: "unavailable", reason: "invalid_response" });
    }
    fx.rawNext(/GET .*secrets\/raw\/STRIPE_KEY/, 200, JSON.stringify({ secret: { secretKey: "STRIPE_KEY", secretValue: 5 } }));
    expect(await r.read(parts(), grant)).toEqual({ status: "unavailable", reason: "invalid_response" });
    fx.redirectNext(/GET .*secrets\/raw\/STRIPE_KEY/, 302, "http://127.0.0.1:1/x");
    expect(await r.read(parts(), grant)).toEqual({ status: "unavailable", reason: "http_error" });
  });

  it("en for lang verdi er invalid_value (aldri levert)", async () => {
    seed({ value: "x".repeat(70_000) });
    expect(await reader().read(parts(), await grantFor())).toEqual({ status: "unavailable", reason: "invalid_value" });
  });

  it("feil bærer kun faste koder: serverens feilmeldinger siterer token og klienthemmelighet, og ingen av dem (eller verdien) finnes i noe resultat", async () => {
    seed();
    const grant = await grantFor();
    fx.hostileMessage = () => `${fx.issuedToken ?? ""} ${fx.clientSecret} ${VALUE}`;
    fx.failNext(/GET .*secrets\/raw\/STRIPE_KEY/, 500, 3);
    const out = await reader().read(parts(), grant);
    expect(out).toEqual({ status: "unavailable", reason: "http_error" });
    expect(JSON.stringify(out)).not.toContain(fx.clientSecret);
    expect(JSON.stringify(out)).not.toContain(fx.issuedToken ?? "NONE");
  });

  it("leseren og grantet serialiserer/inspiseres aldri med token eller verdi", async () => {
    seed();
    const grant = await grantFor();
    const r = reader();
    const blob = `${JSON.stringify(r)} ${inspect(r)} ${JSON.stringify(grant)} ${inspect(grant)} ${String(grant)}`;
    expect(blob).not.toContain(fx.issuedToken ?? "NONE");
    expect(blob).not.toContain(VALUE);
    expect(JSON.stringify(grant)).toBe(JSON.stringify({ scope_key: grant.scope_key, expires_at_ms: grant.expires_at_ms }));
  });
});

describe("D: maskinidentitet pr scope (K5)", () => {
  it("login-kallet har riktig form (universal auth, clientId + clientSecret), og tokenet bæres kun av grantet", async () => {
    const p = identities();
    const grant = await grantFor(scopeOf(), p);
    const login = fx.requestsMatching("POST", /universal-auth\/login$/);
    expect(login.length).toBe(1);
    expect(grant.token()).toBe(fx.issuedToken);
    expect(grant.scope_key).toBe(resolutionScopeKey(scopeOf()));
  });

  it("ett token per scope: ulike jobber/miljo/tenanter far ulike tokens; samme scope gjenbruker SITT; samtidige kall deler en innlogging (single-flight)", async () => {
    const p = identities();
    const scopes = [scopeOf(), scopeOf({ job_class: "background_job", job_id: "job-1" }), scopeOf({ job_class: "background_job", job_id: "job-2" }), scopeOf({ tenant_id: U }), scopeOf({ environment: "dev" })];
    const grants = await Promise.all(scopes.map((s) => p.acquire(s)));
    const tokens = grants.map((g) => (g.status === "granted" ? g.grant.token() : "DENIED"));
    expect(new Set(tokens).size).toBe(5);
    expect(fx.loginCount).toBe(5);
    const again = await p.acquire(scopes[1]!);
    expect(again.status === "granted" && again.grant.token()).toBe(tokens[1]);
    expect(fx.loginCount).toBe(5);
    // samtidige kall for et NYTT scope: en innlogging
    const twin = scopeOf({ job_class: "scheduled", job_id: "job-3" });
    const [a, b, c] = await Promise.all([p.acquire(twin), p.acquire(twin), p.acquire(twin)]);
    expect(fx.loginCount).toBe(6);
    const twinTokens = [a, b, c].map((x) => (x.status === "granted" ? x.grant.token() : "DENIED"));
    expect(new Set(twinTokens).size).toBe(1);
    expect(tokens).not.toContain(twinTokens[0]);
  });

  it("kort levetid: tokenet fornyes for utlop (60 s margin), aldri lenger enn 15 minutter uansett hva serveren lover, og ukjent levetid er 10 minutter", async () => {
    const p = identities();
    fx.expiresIn = 7200;
    const first = await grantFor(scopeOf(), p);
    expect(first.expires_at_ms - nowMs).toBe(ORG_IDENTITY_MAX_TOKEN_MS);
    nowMs += ORG_IDENTITY_MAX_TOKEN_MS - 60_000 - 1;
    expect((await grantFor(scopeOf(), p)).token()).toBe(first.token());
    nowMs += 2;
    const renewed = await grantFor(scopeOf(), p);
    expect(renewed.token()).not.toBe(first.token());
    expect(fx.loginCount).toBe(2);
    const short = identities();
    fx.expiresIn = 120;
    expect((await grantFor(scopeOf({ tenant_id: U }), short)).expires_at_ms - nowMs).toBe(120_000);
    fx.expiresIn = "ukjent";
    expect((await grantFor(scopeOf({ job_id: "k" }), short)).expires_at_ms - nowMs).toBe(600_000);
    fx.expiresIn = -5;
    expect((await grantFor(scopeOf({ job_id: "k2" }), short)).expires_at_ms - nowMs).toBe(600_000);
  });

  it("invalidate forkaster scopets token (neste acquire logger inn pa nytt), men rorer ikke andre scope", async () => {
    const p = identities();
    const a = await grantFor(scopeOf(), p);
    const b = await grantFor(scopeOf({ job_id: "x" }), p);
    p.invalidate(scopeOf());
    p.invalidate({ not: "a scope" } as never);
    const a2 = await grantFor(scopeOf(), p);
    expect(a2.token()).not.toBe(a.token());
    expect((await grantFor(scopeOf({ job_id: "x" }), p)).token()).toBe(b.token());
  });

  it("ingen identitet for scopet, ugyldig scope, ugyldige/tilbakekalte legitimasjoner og et utilgjengelig hvelv gir avslag - aldri en fallback", async () => {
    // ingen identitet for scopet: ingen kall
    const none = identities(new StaticIdentityCredentialSource(new Map()));
    expect(await none.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_unavailable" });
    expect(fx.requests).toEqual([]);
    expect(await identities().acquire({ tenant_id: "X", environment: "prod", job_class: "interactive" } as ResolutionScope)).toEqual({ status: "denied", code: "scope_invalid" });
    expect(await identities().acquire(null as never)).toEqual({ status: "denied", code: "scope_invalid" });
    // et scope uten egen identitet far IKKE en annens (kilden er per tenant+miljo)
    expect(await identities().acquire(scopeOf({ environment: "staging" }))).toEqual({ status: "denied", code: "identity_unavailable" });
    // ugyldige legitimasjoner
    const wrong = identities(new StaticIdentityCredentialSource(new Map([[`${T}/prod`, { clientId: fx.clientId, clientSecret: "feil-hemmelighet-123" }]])));
    expect(await wrong.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_revoked" });
    // legitimasjoner med ugyldig form
    for (const bad of [{ clientId: "", clientSecret: "x" }, { clientId: "a b", clientSecret: "x" }, { clientId: "a", clientSecret: "x\ny" }, { clientId: 5, clientSecret: "x" }]) {
      expect(await identities(new StaticIdentityCredentialSource(new Map([[`${T}/prod`, bad as unknown as IdentityCredentials]]))).acquire(scopeOf())).toEqual({ status: "denied", code: "identity_unavailable" });
    }
    // kilden kaster
    const throwing = identities({ credentialsFor: () => { throw new Error("kilde nede"); } });
    expect(await throwing.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_unavailable" });
    // serveren svarer 5xx eller returnerer et token med ugyldig form
    // en POST gjentas aldri pa 5xx (en mutasjon kan allerede ha skjedd): ett forsok, ett avslag
    fx.failNext(/POST .*login/, 503);
    expect(await identities().acquire(scopeOf({ job_id: "d1" }))).toEqual({ status: "denied", code: "identity_unavailable" });
    expect(fx.requestsMatching("POST", /login$/).length).toBeGreaterThanOrEqual(1);
    fx.loginBody = () => ({ accessToken: "x y", expiresIn: 60 });
    expect(await identities().acquire(scopeOf({ job_id: "d2" }))).toEqual({ status: "denied", code: "identity_unavailable" });
    fx.loginBody = null;
    // en mislykket innlogging bufres ikke: neste forsok logger inn
    expect((await identities().acquire(scopeOf({ job_id: "d3" }))).status).toBe("granted");
  });

  it("feil fra innloggingen bærer aldri klienthemmeligheten (serveren siterer den)", async () => {
    fx.hostileMessage = () => fx.clientSecret;
    const wrong = identities(new StaticIdentityCredentialSource(new Map([[`${T}/prod`, { clientId: fx.clientId, clientSecret: fx.clientSecret + "x" }]])));
    const res = await wrong.acquire(scopeOf());
    expect(JSON.stringify(res)).not.toContain(fx.clientSecret);
    expect(JSON.stringify(wrong)).not.toContain(fx.clientSecret);
  });
});

describe("E: ende til ende - OrgSecretResolver + ekte leser + ekte identitetsleverandor mot fake-serveren", () => {
  const row = (over: Partial<SecretRefRow> = {}): SecretRefRow => ({
    secret_ref_id: `sref_${"a".repeat(25)}c`, tenant_id: T, environment: "prod", purpose: "payments", connector_id: null, credential_ref: "STRIPE_API_KEY", vault_locator: `orgs/${T}/prod/STRIPE_KEY`, risk_class: "D", rotation_max_age_days: 30,
    status: "active", allowed_job_classes: ["interactive", "background_job"], created_at: "2026-12-01T00:00:00.000Z", last_rotated_at: "2026-12-01T00:00:00.000Z", last_used_at: null, status_changed_at: "2026-12-01T00:00:00.000Z", ...over
  });
  const build = (rows: SecretRefRow[], environment: VaultEnvironment = "prod", src = source()) => {
    const registry = new FakeSecretRefReader();
    for (const r of rows) registry.put(r);
    const audit = new MemoryVaultAuditSink();
    const signals = new RecordingVaultSignalSink();
    const resolver = new OrgSecretResolver({ mode: "enforce", environment, defaultJobClass: "interactive", registry, audit, signals, identity: identities(src), vault: reader(environment), timeoutMs: 5_000 });
    return { resolver, audit, signals };
  };
  const req = (over: Record<string, unknown> = {}) => ({ credentialRef: "STRIPE_API_KEY", identity: { tenant_id: T, person_id: "person-1" }, ...over });

  it("verdien leses fra hvelvet med scopets egen identitet; en annen jobb far sitt eget token", async () => {
    seed();
    const w = build([row()]);
    expect(await w.resolver.resolve(req())).toEqual({ kind: "value", value: VALUE });
    expect(await w.resolver.resolve(req({ job: { task_id: "job-5" } }))).toEqual({ kind: "value", value: VALUE });
    expect(fx.loginCount).toBe(2);
    expect(JSON.stringify(w.audit.entries)).not.toContain(VALUE);
    expect(JSON.stringify(w.audit.entries)).not.toContain(fx.clientSecret);
  });

  it("en prod-ref i en dev-prosess nekter FOR nettverket: serveren ser NULL kall (heller ikke innlogging)", async () => {
    seed();
    const w = build([row({ environment: "prod" })], "dev");
    // et statisk NAVN er ikke styrt i dev (legacy), men en id er det og nektes
    expect(await w.resolver.resolve(req({ credentialRef: row().secret_ref_id }))).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(fx.requests).toEqual([]);
    expect(fx.loginCount).toBe(0);
  });

  it("utlopt/tilbakekalt identitet = avslag uten fallback; 401 midt i en lesing gir en fersk innlogging og et nytt forsok, ikke mer", async () => {
    seed();
    const wrongCreds = build([row()], "prod", new StaticIdentityCredentialSource(new Map([[`${T}/prod`, { clientId: fx.clientId, clientSecret: "feil-hemmelighet-123" }]])));
    expect(await wrongCreds.resolver.resolve(req())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(fx.requestsMatching("GET", /secrets\/raw/).length).toBe(0);
    const w = build([row()]);
    expect((await w.resolver.resolve(req())).kind).toBe("value");
    fx.revokeTokens();
    expect((await w.resolver.resolve(req())).kind).toBe("value");
    expect(fx.loginCount).toBe(2);
    fx.failNext(/GET .*secrets\/raw\/STRIPE_KEY/, 401, 2);
    expect(await w.resolver.resolve(req())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(w.audit.ofType("vault.denied").at(-1)!.payload["reader_code"]).toBe("auth_failed");
  });
});

describe("F: kapabilitetsmatrisen (D-41) er ærlig", () => {
  it("hver rad har status, risiko og verifisering; kun innloggingen er sammendrags-bekreftet blant IMPLEMENTED; provisjonering og rotasjon er DEFERRED", () => {
    const byName = new Map(INFISICAL_ORG_VAULT_CAPABILITIES.map((c) => [c.capability, c]));
    expect(byName.size).toBe(INFISICAL_ORG_VAULT_CAPABILITIES.length);
    const implemented = INFISICAL_ORG_VAULT_CAPABILITIES.filter((c) => c.status === "IMPLEMENTED");
    expect(implemented.map((c) => c.verification).sort()).toEqual(["VERIFIED_OFFICIAL_SEARCH_SNIPPET", "unverified"]);
    for (const c of INFISICAL_ORG_VAULT_CAPABILITIES) {
      expect(c.note.length).toBeGreaterThan(20);
      if (/provisjonering|rotasjon|skrive/i.test(c.capability)) expect(c.status).toBe("DEFERRED");
    }
  });
});
