import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BeginLoginInput, BeginLoginResult, CompleteLoginInput, CompleteLoginResult, IdentityAssertion, IdentityContext, IdentityProviderAdapter, IdpFailureCode, LoginAttemptSecrets } from "@jarvis/contracts";
import { IdentityProviderLinkService, OidcAttemptStore, OidcLoginService, VERIFIED_LOGIN_TTL_MS, consumeVerifiedLogin, subjectRef, type OidcCallbackResult, type ResolvedLink } from "@jarvis/core";
import { P_MEMBER, P_OUTSIDER, P_OWNER, T_LOGIN, T_OWNER, startMc1aDb, type Mc1aDb } from "./support/mc1a-db.ts";

/**
 * WP-MC1a K3/K5/K6: `OidcLoginService` mot ekte Postgres (attempt-lager, koblingstjeneste, revisjon) med en test-adapter som lar hvert bevis og hver adapterfeil styres. Det som bevises er TJENESTENS regler (ikke adapterens
 * kryptografi, som dekkes av provider-adapters-testene): forsøket forbrukes atomisk FØR utvekslingen, binding-CSRF, beviset valideres på nytt, styrketak, kobling kun fra Jarvis' tabell, revisjon uten hemmeligheter, og at
 * ingenting (ingen person, kobling eller medlemskap) opprettes av en innlogging.
 */
const ISSUER = "https://idp.example.test";
const OTHER_ISSUER = "https://other-idp.example.test";
const REDIRECT = "https://jarvis.example.test/auth/oidc/callback";
let db: Mc1aDb;
let attempts: OidcAttemptStore;
let links: IdentityProviderLinkService;
const secretsSeen: string[] = [];
let counter = 0;

const actor = (over: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: P_OWNER, tenant_id: T_OWNER, memory_space_id: "business", session_id: "sess-1", device_id: "dev-1", channel: "web", auth_strength: "signed", ...over
});

const assertion = (over: Record<string, unknown> = {}): IdentityAssertion =>
  ({ issuer: ISSUER, subject: "sub-member", auth_strength: "active", issued_at: 1_700_000_000, expires_at: 1_700_000_300, ...over }) as IdentityAssertion;

/** Test-adapter: styrer `beginLogin`/`completeLogin` og husker hva tjenesten ga den. */
class TestAdapter implements IdentityProviderAdapter {
  readonly kind = "oidc" as const;
  begun: LoginAttemptSecrets[] = [];
  beginCalls: BeginLoginInput[] = [];
  completeCalls: CompleteLoginInput[] = [];
  beginOutcome: BeginLoginResult | undefined;
  completeOutcome: CompleteLoginResult | ((input: CompleteLoginInput) => Promise<CompleteLoginResult> | CompleteLoginResult) = { ok: true, assertion: assertion() };
  constructor(readonly issuer: string = ISSUER) {}

  async beginLogin(input: BeginLoginInput): Promise<BeginLoginResult> {
    this.beginCalls.push(input);
    if (this.beginOutcome) return this.beginOutcome;
    counter += 1;
    const attempt: LoginAttemptSecrets = {
      state: `state-${counter}-${"s".repeat(40)}`, nonce: `nonce-${counter}-${"n".repeat(40)}`, codeVerifier: `verifier-${counter}-${"v".repeat(50)}`, redirectUri: input.redirectUri, createdAtMs: Date.now()
    };
    secretsSeen.push(attempt.state, attempt.nonce, attempt.codeVerifier);
    this.begun.push(attempt);
    return { ok: true, authorizationUrl: `${this.issuer}/authorize?state=${attempt.state}`, attempt };
  }

  async completeLogin(input: CompleteLoginInput): Promise<CompleteLoginResult> {
    this.completeCalls.push(input);
    return typeof this.completeOutcome === "function" ? this.completeOutcome(input) : this.completeOutcome;
  }
}

function makeService(adapter: TestAdapter, over: { links?: { resolve(issuer: string, subject: string): Promise<ResolvedLink | null> }; minAuthStrength?: "passive" | "active"; now?: () => number; onVerified?: (l: unknown) => void; attempts?: OidcAttemptStore } = {}): OidcLoginService {
  return new OidcLoginService({
    pool: db.app, adapter, attempts: over.attempts ?? attempts, links: over.links ?? links, auditTenantId: T_LOGIN,
    ...(over.minAuthStrength ? { minAuthStrength: over.minAuthStrength } : {}), ...(over.now ? { now: over.now } : {}), ...(over.onVerified ? { onVerified: over.onVerified as never } : {})
  });
}

/** start + callback i ett: returnerer startresultatet og forsøkets hemmeligheter. */
async function begin(service: OidcLoginService, adapter: TestAdapter): Promise<{ state: string; binding: string }> {
  const started = await service.start({ redirectUri: REDIRECT });
  if (!started.ok) throw new Error(`start failed: ${started.code}`);
  secretsSeen.push(started.bindingSecret);
  return { state: adapter.begun[adapter.begun.length - 1]!.state, binding: started.bindingSecret };
}

const auditMark = async (): Promise<number> => (await db.admin.query("SELECT COALESCE(max(audit_id), 0)::int AS m FROM audit_events")).rows[0].m;
const auditSince = async (mark: number, type?: string): Promise<Array<{ type: string; decision: string; reason: string; person_id: string; tenant_id: string; action: string; payload: Record<string, unknown> }>> =>
  (await db.admin.query(`SELECT type, decision, reason, person_id, tenant_id, action, payload FROM audit_events WHERE audit_id > $1 AND type LIKE 'oidc_login%' ${type ? "AND type = $2" : ""} ORDER BY audit_id`, type ? [mark, type] : [mark])).rows;
const count = async (table: string): Promise<number> => (await db.admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
const failed = (result: OidcCallbackResult): { category: string; code: string } => {
  if (result.ok) throw new Error("expected a failure");
  return { category: result.category, code: result.code };
};

beforeAll(async () => {
  db = await startMc1aDb("mc1a-login");
  attempts = new OidcAttemptStore(db.app, { tenantId: T_LOGIN, ttlSeconds: 300, maxPending: 200 });
  links = new IdentityProviderLinkService(db.app, { authorize: (a) => a.person_id === P_OWNER });
  for (const [person, subject] of [[P_MEMBER, "sub-member"], [P_OWNER, "sub-owner"]] as const) {
    const created = await links.createLink(actor(), { person_id: person, issuer: ISSUER, subject });
    if (!created.ok) throw new Error(`seed link failed: ${created.reason}`);
  }
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

describe("start", () => {
  it("oppretter et forsøk (kun i login-tenanten, med hashet state/binding), og gir autorisasjons-URL, binding-hemmelighet og TTL; ingenting revideres ved suksess", async () => {
    const adapter = new TestAdapter();
    const service = makeService(adapter);
    const mark = await auditMark();
    const started = await service.start({ redirectUri: REDIRECT });
    if (!started.ok) throw new Error("start failed");
    secretsSeen.push(started.bindingSecret);
    expect(adapter.beginCalls).toEqual([{ redirectUri: REDIRECT }]);
    expect(started.authorizationUrl).toBe(`${ISSUER}/authorize?state=${adapter.begun[0]!.state}`);
    expect(started.bindingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(started.ttlSeconds).toBe(300);
    const row = (await db.admin.query("SELECT tenant_id, issuer, redirect_uri, consumed_at FROM oidc_login_attempts WHERE state_hash = $1", [createHash("sha256").update(adapter.begun[0]!.state).digest("hex")])).rows[0];
    expect(row).toMatchObject({ tenant_id: T_LOGIN, issuer: ISSUER, redirect_uri: REDIRECT, consumed_at: null });
    expect(await auditSince(mark)).toEqual([]);
  });

  it("adapterfeil ved start (redirect ikke tillatt / IdP nede / konfigurasjon) gir en grov kategori og en revidert DENY med lukket kode; ingen attempt-rad", async () => {
    const cases: Array<[IdpFailureCode, string]> = [["redirect_uri_not_allowed", "callback_invalid"], ["idp_unavailable", "idp_unavailable"], ["pkce_s256_unsupported", "configuration"], ["idp_timeout", "idp_unavailable"]];
    for (const [code, category] of cases) {
      const adapter = new TestAdapter();
      adapter.beginOutcome = { ok: false, code };
      const before = await count("oidc_login_attempts");
      const mark = await auditMark();
      expect(await makeService(adapter).start({ redirectUri: REDIRECT })).toEqual({ ok: false, category, code });
      expect(await count("oidc_login_attempts")).toBe(before);
      const rows = await auditSince(mark);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ type: "oidc_login_failed", decision: "DENY", reason: code, tenant_id: T_LOGIN, person_id: "system", action: "oidc_start" });
      expect(rows[0]!.payload).toEqual({ stage: "start", category });
    }
  });

  it("taket på åpne forsøk gir too_many_attempts (revidert); et forbrukt forsøk frigjør plass", async () => {
    const tiny = new OidcAttemptStore(db.app, { tenantId: T_OWNER, ttlSeconds: 300, maxPending: 2 });
    const adapter = new TestAdapter();
    const service = makeService(adapter, { attempts: tiny });
    await service.start({ redirectUri: REDIRECT });
    await service.start({ redirectUri: REDIRECT });
    const mark = await auditMark();
    expect(await service.start({ redirectUri: REDIRECT })).toEqual({ ok: false, category: "too_many_attempts", code: "too_many_pending" });
    expect((await auditSince(mark))[0]).toMatchObject({ type: "oidc_login_failed", reason: "too_many_pending", payload: { stage: "start", category: "too_many_attempts" } });
  });
});

describe("callback: forsøket (enkeltbruk, binding, utløp)", () => {
  it("callback uten state eller med tom state avvises før noe forbrukes eller sendes til adapteren", async () => {
    const adapter = new TestAdapter();
    const service = makeService(adapter);
    for (const state of [undefined, "", 7 as unknown as string]) {
      expect(failed(await service.complete({ code: "c", ...(state !== undefined ? { state } : {}), bindingSecret: "b".repeat(43) }))).toEqual({ category: "callback_invalid", code: "callback_params_invalid" });
    }
    expect(adapter.completeCalls).toHaveLength(0);
  });

  it("ukjent state avvises (attempt_unknown_state) uten å nå adapteren", async () => {
    const adapter = new TestAdapter();
    expect(failed(await makeService(adapter).complete({ code: "c", state: `unknown-${"x".repeat(40)}`, bindingSecret: "b".repeat(43) }))).toEqual({ category: "callback_invalid", code: "attempt_unknown_state" });
    expect(adapter.completeCalls).toHaveLength(0);
  });

  it("INNLOGGINGS-CSRF: manglende eller feil binding avvises uten å nå adapteren, og offerets forsøk er IKKE brent (kan fullføres med riktig binding)", async () => {
    const adapter = new TestAdapter();
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    for (const bad of [undefined, "w".repeat(43), `${binding}x`]) {
      expect(failed(await service.complete({ code: "attacker-code", state, ...(bad !== undefined ? { bindingSecret: bad } : {}) }))).toEqual({ category: "callback_invalid", code: "attempt_binding_mismatch" });
    }
    expect(adapter.completeCalls).toHaveLength(0);
    const done = await service.complete({ code: "victim-code", state, bindingSecret: binding });
    expect(done.ok).toBe(true);
    expect(adapter.completeCalls).toHaveLength(1);
  });

  it("REPLAY: samme state/code kan ikke brukes to ganger (attempt_already_used), også ikke etter en vellykket innlogging; adapteren nås kun én gang", async () => {
    const adapter = new TestAdapter();
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    expect((await service.complete({ code: "c", state, bindingSecret: binding })).ok).toBe(true);
    for (let i = 0; i < 2; i += 1) expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category: "callback_invalid", code: "attempt_already_used" });
    expect(adapter.completeCalls).toHaveLength(1);
  });

  it("to samtidige callbacks med samme state: nøyaktig én lykkes og adapteren nås kun én gang", async () => {
    const adapter = new TestAdapter();
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    const results = await Promise.all([service.complete({ code: "c", state, bindingSecret: binding }), service.complete({ code: "c", state, bindingSecret: binding }), service.complete({ code: "c", state, bindingSecret: binding })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(adapter.completeCalls).toHaveLength(1);
  });

  it("forsøket er FORBRUKT før adapteren kalles (en feil i utvekslingen kan ikke prøves på nytt med samme state)", async () => {
    const adapter = new TestAdapter();
    let consumedDuringExchange: unknown = "not-checked";
    adapter.completeOutcome = async (input) => {
      const row = (await db.admin.query("SELECT consumed_at FROM oidc_login_attempts WHERE state_hash = $1", [createHash("sha256").update(input.callback.state ?? "").digest("hex")])).rows[0];
      consumedDuringExchange = row?.consumed_at;
      return { ok: false, code: "token_exchange_rejected" };
    };
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category: "token_invalid", code: "token_exchange_rejected" });
    expect(consumedDuringExchange).toBeInstanceOf(Date);
    adapter.completeOutcome = { ok: true, assertion: assertion() };
    expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category: "callback_invalid", code: "attempt_already_used" });
  });

  it("et utløpt forsøk avvises (attempt_expired)", async () => {
    const adapter = new TestAdapter();
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    await db.admin.query("UPDATE oidc_login_attempts SET created_at = now() - interval '10 minutes', expires_at = now() - interval '5 minutes' WHERE state_hash = $1", [createHash("sha256").update(state).digest("hex")]);
    expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category: "callback_invalid", code: "attempt_expired" });
    expect(adapter.completeCalls).toHaveLength(0);
  });

  it("et forsøk startet mot en ANNEN utsteder enn adapterens avvises (attempt_issuer_mismatch)", async () => {
    const adapter = new TestAdapter();
    const service = makeService(adapter);
    counter += 1;
    const foreign: LoginAttemptSecrets = { state: `foreign-${counter}-${"f".repeat(40)}`, nonce: `nonce-${counter}-${"n".repeat(40)}`, codeVerifier: `verifier-${counter}-${"v".repeat(50)}`, redirectUri: REDIRECT, createdAtMs: Date.now() };
    const created = await attempts.create(foreign, OTHER_ISSUER);
    if (!created.ok) throw new Error("create failed");
    expect(failed(await service.complete({ code: "c", state: foreign.state, bindingSecret: created.bindingSecret }))).toEqual({ category: "callback_invalid", code: "attempt_issuer_mismatch" });
    expect(adapter.completeCalls).toHaveLength(0);
  });

  it("adapteren får KUN forsøkets lagrede hemmeligheter og callback-parametrene (ikke binding-hemmeligheten); `error` og `iss` videreføres", async () => {
    const adapter = new TestAdapter();
    adapter.completeOutcome = { ok: false, code: "callback_error" };
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    const stored = adapter.begun[adapter.begun.length - 1]!;
    expect(failed(await service.complete({ error: "access_denied", iss: ISSUER, state, bindingSecret: binding }))).toEqual({ category: "callback_invalid", code: "callback_error" });
    const call = adapter.completeCalls[0]!;
    expect(call.callback).toEqual({ state, error: "access_denied", iss: ISSUER });
    expect(call.attempt).toMatchObject({ state: stored.state, nonce: stored.nonce, codeVerifier: stored.codeVerifier, redirectUri: REDIRECT });
    expect(JSON.stringify(call)).not.toContain(binding);
  });
});

describe("callback: beviset, styrke og kobling", () => {
  it("SUKSESS: kobling funnet -> forseglet VerifiedLogin (innhold kun via consume), revidert oidc_login_verified i koblingens tenant, ingen personer/koblinger/medlemskap opprettet", async () => {
    const adapter = new TestAdapter();
    adapter.completeOutcome = { ok: true, assertion: assertion({ acr: "phr", amr: ["hwk"], auth_time: 1_700_000_000, email: "someone@example.test", email_verified: true }) };
    const now = 1_800_000_000_000;
    const service = makeService(adapter, { now: () => now });
    const { state, binding } = await begin(service, adapter);
    const before = { people: await count("people"), links: await count("identity_provider_links"), memberships: await count("person_tenants") };
    const mark = await auditMark();
    const result = await service.complete({ code: "good-code", state, bindingSecret: binding });
    if (!result.ok) throw new Error(`login failed: ${result.code}`);
    expect(JSON.stringify(result)).toBe('{"ok":true,"login":{"sealed":true}}');
    const data = consumeVerifiedLogin(result.login);
    const link = (await db.admin.query("SELECT link_id FROM identity_provider_links WHERE issuer = $1 AND subject = 'sub-member'", [ISSUER])).rows[0];
    expect(data).toEqual({
      person_id: P_MEMBER, tenant_id: T_OWNER, link_id: link.link_id, issuer: ISSUER, subject_ref: subjectRef(ISSUER, "sub-member"), auth_strength: "active", acr: "phr", amr: ["hwk"], auth_time: 1_700_000_000,
      attempt_id: expect.any(String), verified_at_ms: now, expires_at_ms: now + VERIFIED_LOGIN_TTL_MS
    });
    for (const forbidden of ["email", "email_verified", "roles", "groups", "organization", "name", "token", "id_token"]) expect(Object.keys(data), forbidden).not.toContain(forbidden);
    const rows = await auditSince(mark);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "oidc_login_verified", decision: "ALLOW", reason: "verified", tenant_id: T_OWNER, person_id: P_MEMBER, action: "oidc_callback" });
    expect(rows[0]!.payload).toMatchObject({ link_id: link.link_id, issuer: ISSUER, subject_ref: subjectRef(ISSUER, "sub-member"), auth_strength: "active", acr: "phr", amr: ["hwk"], auth_time: 1_700_000_000 });
    expect(JSON.stringify(rows[0])).not.toContain("sub-member\"");
    expect(JSON.stringify(rows[0])).not.toContain("someone@example.test");
    expect({ people: await count("people"), links: await count("identity_provider_links"), memberships: await count("person_tenants") }).toEqual(before);
  });

  it("beviset som kommer fra adapteren valideres på nytt: ekstra felt (roller/grupper/org/tenant), `signed` og feil typer avvises (assertion_invalid) uten oppslag av kobling", async () => {
    const tracking = { resolved: 0 };
    const spyLinks = { resolve: async (issuer: string, subject: string) => { tracking.resolved += 1; return links.resolve(issuer, subject); } };
    const bad: Array<Record<string, unknown>> = [
      { roles: ["owner"] }, { groups: ["admins"] }, { tenant_id: T_OWNER }, { organization: "acme" }, { person_id: P_OWNER }, { auth_strength: "signed" }, { auth_strength: "strong" }, { subject: "" }, { subject: "x".repeat(256) }, { expires_at: "soon" }
    ];
    for (const over of bad) {
      const adapter = new TestAdapter();
      adapter.completeOutcome = { ok: true, assertion: assertion(over) };
      const service = makeService(adapter, { links: spyLinks });
      const { state, binding } = await begin(service, adapter);
      expect(failed(await service.complete({ code: "c", state, bindingSecret: binding })), JSON.stringify(over)).toEqual({ category: "token_invalid", code: "assertion_invalid" });
    }
    expect(tracking.resolved).toBe(0);
  });

  it("et bevis fra en ANNEN utsteder enn adapterens avvises (assertion_issuer_mismatch)", async () => {
    const adapter = new TestAdapter();
    adapter.completeOutcome = { ok: true, assertion: assertion({ issuer: OTHER_ISSUER }) };
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category: "token_invalid", code: "assertion_issuer_mismatch" });
  });

  it("STYRKETAK: `passive` avvises som standard (auth_strength_insufficient, revidert med styrken, ingen kobling slått opp); `active` godtas; minAuthStrength=passive godtar passive", async () => {
    const tracking = { resolved: 0 };
    const spyLinks = { resolve: async (issuer: string, subject: string) => { tracking.resolved += 1; return links.resolve(issuer, subject); } };
    const adapter = new TestAdapter();
    adapter.completeOutcome = { ok: true, assertion: assertion({ auth_strength: "passive" }) };
    const service = makeService(adapter, { links: spyLinks });
    const first = await begin(service, adapter);
    const mark = await auditMark();
    expect(failed(await service.complete({ code: "c", state: first.state, bindingSecret: first.binding }))).toEqual({ category: "auth_strength_insufficient", code: "auth_strength_insufficient" });
    expect(tracking.resolved).toBe(0);
    const rows = await auditSince(mark);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "oidc_login_failed", decision: "DENY", reason: "auth_strength_insufficient", tenant_id: T_LOGIN, person_id: "system" });
    expect(rows[0]!.payload).toMatchObject({ stage: "callback", auth_strength: "passive", subject_ref: subjectRef(ISSUER, "sub-member") });

    const lenient = makeService(adapter, { links: spyLinks, minAuthStrength: "passive" });
    const second = await begin(lenient, adapter);
    const done = await lenient.complete({ code: "c", state: second.state, bindingSecret: second.binding });
    expect(done.ok).toBe(true);
    if (done.ok) expect(consumeVerifiedLogin(done.login).auth_strength).toBe("passive");

    adapter.completeOutcome = { ok: true, assertion: assertion({ auth_strength: "active" }) };
    const third = await begin(service, adapter);
    expect((await service.complete({ code: "c", state: third.state, bindingSecret: third.binding })).ok).toBe(true);
  });

  it("UKOBLET identitet: identity_not_linked (revidert i login-tenanten med hashet subject, aldri rå subject/e-post), ingen VerifiedLogin, ingenting opprettet - aldri automatisk kobling, heller ikke via e-post", async () => {
    const adapter = new TestAdapter();
    adapter.completeOutcome = { ok: true, assertion: assertion({ subject: "sub-stranger", email: "member@example.test", email_verified: true, auth_strength: "active" }) };
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    const before = { people: await count("people"), links: await count("identity_provider_links") };
    const mark = await auditMark();
    expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category: "identity_not_linked", code: "identity_not_linked" });
    const rows = await auditSince(mark);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "oidc_login_unlinked", decision: "DENY", reason: "identity_not_linked", tenant_id: T_LOGIN, person_id: "system" });
    expect(rows[0]!.payload).toMatchObject({ subject_ref: subjectRef(ISSUER, "sub-stranger"), issuer: ISSUER, auth_strength: "active" });
    expect(JSON.stringify(rows[0])).not.toContain("sub-stranger\"");
    expect(JSON.stringify(rows[0])).not.toContain("member@example.test");
    expect({ people: await count("people"), links: await count("identity_provider_links") }).toEqual(before);
  });

  it("samme subject hos en annen utsteder er IKKE koblet (kobling er per (issuer, subject))", async () => {
    const adapter = new TestAdapter(OTHER_ISSUER);
    adapter.completeOutcome = { ok: true, assertion: assertion({ issuer: OTHER_ISSUER, subject: "sub-member" }) };
    const service = makeService(adapter);
    const { state, binding } = await begin(service, adapter);
    expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category: "identity_not_linked", code: "identity_not_linked" });
  });

  it("REVOKERT kobling gir identity_not_linked; reaktivert kobling virker igjen", async () => {
    const created = await links.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-revocable" });
    if (!created.ok) throw new Error("link failed");
    const adapter = new TestAdapter();
    adapter.completeOutcome = { ok: true, assertion: assertion({ subject: "sub-revocable" }) };
    const service = makeService(adapter);
    const login = async (): Promise<OidcCallbackResult> => {
      const { state, binding } = await begin(service, adapter);
      return service.complete({ code: "c", state, bindingSecret: binding });
    };
    expect((await login()).ok).toBe(true);
    expect((await links.revokeLink(actor(), { link_id: created.link.link_id, reason: "lost device" })).ok).toBe(true);
    expect(failed(await login())).toEqual({ category: "identity_not_linked", code: "identity_not_linked" });
    expect((await links.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-revocable" })).ok).toBe(true);
    expect((await login()).ok).toBe(true);
  });

  it("en kobling til en person UTEN medlemskap i koblingens tenant gir identity_not_linked (membership_missing revidert), og ingen oidc_login_verified skrives", async () => {
    const adapter = new TestAdapter();
    const stub = { resolve: async (): Promise<ResolvedLink> => ({ link_id: "idpl_stub", tenant_id: T_OWNER, person_id: P_OUTSIDER }) };
    const service = makeService(adapter, { links: stub });
    const { state, binding } = await begin(service, adapter);
    const mark = await auditMark();
    expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category: "identity_not_linked", code: "identity_not_linked" });
    const rows = await auditSince(mark);
    expect(rows.map((r) => r.type)).toEqual(["oidc_login_unlinked"]);
    expect(rows[0]).toMatchObject({ reason: "membership_missing", tenant_id: T_LOGIN });
  });

  it("databasefeil ved kobling-oppslag KASTES (fail closed, aldri tolket som «ingen kobling» eller som suksess), og ingen oidc_login_verified skrives", async () => {
    const adapter = new TestAdapter();
    const broken = { resolve: async (): Promise<ResolvedLink | null> => { throw new Error("db down"); } };
    const service = makeService(adapter, { links: broken });
    const { state, binding } = await begin(service, adapter);
    const mark = await auditMark();
    await expect(service.complete({ code: "c", state, bindingSecret: binding })).rejects.toThrow("db down");
    expect(await auditSince(mark, "oidc_login_verified")).toEqual([]);
  });

  it("IdP-feil under utvekslingen (nede / token avvist / signatur ugyldig) gir riktig grov kategori og revidert lukket kode; ingen VerifiedLogin", async () => {
    const cases: Array<[IdpFailureCode, string]> = [["idp_unavailable", "idp_unavailable"], ["idp_timeout", "idp_unavailable"], ["token_exchange_rejected", "token_invalid"], ["id_token_signature_invalid", "token_invalid"], ["id_token_nonce_mismatch", "token_invalid"], ["callback_issuer_mismatch", "callback_invalid"], ["config_invalid", "configuration"]];
    for (const [code, category] of cases) {
      const adapter = new TestAdapter();
      adapter.completeOutcome = { ok: false, code };
      const service = makeService(adapter);
      const { state, binding } = await begin(service, adapter);
      const mark = await auditMark();
      expect(failed(await service.complete({ code: "c", state, bindingSecret: binding }))).toEqual({ category, code });
      const rows = await auditSince(mark);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ type: "oidc_login_failed", decision: "DENY", reason: code, tenant_id: T_LOGIN, person_id: "system" });
      expect(rows[0]!.payload).toMatchObject({ stage: "callback", category, attempt_id: expect.any(String) });
    }
  });
});

describe("VerifiedLogin-kontrakten og hooken", () => {
  it("onVerified kalles nøyaktig én gang med den forseglede verdien ved suksess og aldri ved feil", async () => {
    const adapter = new TestAdapter();
    const seen: unknown[] = [];
    const service = makeService(adapter, { onVerified: (login) => { seen.push(login); } });
    const ok = await begin(service, adapter);
    const done = await service.complete({ code: "c", state: ok.state, bindingSecret: ok.binding });
    expect(seen).toHaveLength(1);
    expect(done.ok && done.login === seen[0]).toBe(true);
    adapter.completeOutcome = { ok: false, code: "token_exchange_rejected" };
    const bad = await begin(service, adapter);
    await service.complete({ code: "c", state: bad.state, bindingSecret: bad.binding });
    expect(seen).toHaveLength(1);
  });

  it("den utstedte verdien er kortlevd (60 s), enkeltbruk og bærer kun forhåndsdefinerte felt", async () => {
    const adapter = new TestAdapter();
    const t0 = 1_900_000_000_000;
    let clock = t0; // tjenestens EGEN, injiserte klokke: den er den eneste som avgjør utløpet (A-LOW-5: forbrukeren oppgir aldri tiden)
    const service = makeService(adapter, { now: () => clock });
    const { state, binding } = await begin(service, adapter);
    const done = await service.complete({ code: "c", state, bindingSecret: binding });
    if (!done.ok) throw new Error("login failed");
    expect(done.login.expires_at_ms).toBe(t0 + 60_000);
    clock = t0 + 60_000;
    expect(() => consumeVerifiedLogin(done.login)).toThrow("verified_login_expired");
    // en gammel tid fra kalleren omgår ikke utløpet (parameteren finnes ikke lenger)
    expect(() => (consumeVerifiedLogin as unknown as (l: unknown, nowMs: number) => unknown)(done.login, t0)).toThrow("verified_login_expired");
    clock = t0 + 59_999;
    const data = consumeVerifiedLogin(done.login);
    expect(Object.keys(data).sort()).toEqual(["attempt_id", "auth_strength", "issuer", "link_id", "person_id", "subject_ref", "tenant_id", "expires_at_ms", "verified_at_ms"].sort());
    clock = t0 + 1;
    expect(() => consumeVerifiedLogin(done.login)).toThrow("verified_login_already_consumed");
  });
});

describe("hygiene på tvers av hele kjøringen", () => {
  it("ingen oidc-revisjonsrad inneholder noen hemmelighet (state, nonce, verifier, binding-cookie, code) eller rå subject/e-post", async () => {
    const rows = (await db.admin.query("SELECT type, decision, reason, person_id, tenant_id, action, payload FROM audit_events WHERE type LIKE 'oidc_login%' OR type LIKE 'idp_link%'")).rows;
    expect(rows.length).toBeGreaterThan(10);
    const text = JSON.stringify(rows);
    expect(secretsSeen.length).toBeGreaterThan(20);
    for (const secret of secretsSeen) expect(text.includes(secret), `revisjon lekker en hemmelighet: ${secret.slice(0, 12)}`).toBe(false);
    for (const forbidden of ["good-code", "attacker-code", "victim-code", "someone@example.test", "member@example.test", "\"sub-member\"", "\"sub-stranger\"", "\"sub-revocable\""]) expect(text.includes(forbidden), forbidden).toBe(false);
  });

  it("alle forsøk i databasen ligger i login-tenanten eller i testtenanten med det lille taket - aldri i tilfeldige tenants, og ingen rad har klartekst-state", async () => {
    const tenants = (await db.admin.query("SELECT DISTINCT tenant_id FROM oidc_login_attempts ORDER BY 1")).rows.map((r) => r.tenant_id);
    expect(tenants).toEqual([T_LOGIN, T_OWNER]);
    const plain = (await db.admin.query("SELECT count(*)::int AS n FROM oidc_login_attempts WHERE state_hash LIKE 'state-%' OR binding_hash NOT SIMILAR TO '[0-9a-f]{64}'")).rows[0].n;
    expect(plain).toBe(0);
  });
});
