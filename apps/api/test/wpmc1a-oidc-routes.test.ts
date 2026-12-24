import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { subjectRef } from "@jarvis/core";
import { FakeIdp } from "../../../packages/provider-adapters/test/support/fake-idp.ts";
import { signJws, unsignedNoneToken } from "../../../packages/provider-adapters/test/support/jose-test.ts";
import { P_BIZ, P_MEMBER, P_OUTSIDER, P_OWNER, T_BIZ, T_LOGIN, T_OWNER, startMc1aDb, type Mc1aDb } from "../../../modules/core/test/support/mc1a-db.ts";
import { ownerPredicate } from "../src/control-center/register.ts";
import type { OidcApiDeps } from "../src/oidc-routes.ts";
import { buildOidcWiring, type OidcWiring } from "../src/oidc-wiring.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-MC1a K5/K6/K8: HTTP-atferd for OIDC-rutene mot ekte Postgres (app-rollen/RLS), den ekte OIDC-adapteren og en fake IdP på loopback. Det som bevises: start/callback (omdirigering kun til allowlisten, cookie-binding, enkeltbruk,
 * nøytrale feilsvar uten detaljer, ingen sesjon utstedes), eierens koblingsrute (grant + eier + signert økt + typet bekreftelse, issuer alltid fra konfigurasjonen), DORMANT (404 og ingen strenge grenser uten flagget) og at
 * ingen respons eller revisjonsrad lekker hemmeligheter.
 */
const REDIRECT = "http://127.0.0.1:3010/auth/oidc/callback";
const SUBJECT = "idp-sub-member";
let db: Mc1aDb;
let idp: FakeIdp;
let wiring: Extract<OidcWiring, { state: "on" }>;
let tiny: Extract<OidcWiring, { state: "on" }>;
let url = "";
let urlOff = "";
let urlLimited = "";
let urlLimitedOff = "";
let urlTiny = "";
const closers: Array<() => Promise<void>> = [];
/** Alt servere har svart (statuslinje, headere, kropp), for sluttskanningen etter hemmeligheter. */
const transcript: string[] = [];
const secrets: string[] = [];

const GRANTS: Record<string, { person_id: string; tenant_id: string; channel: string; auth_strength: string; session_id: string }> = {
  "owner-signed": { person_id: P_OWNER, tenant_id: T_OWNER, channel: "web", auth_strength: "signed", session_id: "s-owner" },
  "owner-active": { person_id: P_OWNER, tenant_id: T_OWNER, channel: "web", auth_strength: "active", session_id: "s-active" },
  "owner-passive": { person_id: P_OWNER, tenant_id: T_OWNER, channel: "web", auth_strength: "passive", session_id: "s-passive" },
  "owner-voice": { person_id: P_OWNER, tenant_id: T_OWNER, channel: "voice", auth_strength: "signed", session_id: "s-voice" },
  "owner-telegram": { person_id: P_OWNER, tenant_id: T_OWNER, channel: "telegram", auth_strength: "signed", session_id: "s-tg" },
  "member-signed": { person_id: P_MEMBER, tenant_id: T_OWNER, channel: "web", auth_strength: "signed", session_id: "s-member" },
  "owner-elsewhere": { person_id: P_OWNER, tenant_id: T_BIZ, channel: "web", auth_strength: "signed", session_id: "s-else" },
  "delegate": { person_id: P_OWNER, tenant_id: T_OWNER, channel: "web", auth_strength: "signed", session_id: "s-delegate" }
};

function makeDeps(oidc: OidcApiDeps | undefined, rateLimits?: ApiDeps["rateLimits"]): ApiDeps {
  return {
    grants: { verify: async (token: string) => (GRANTS[token] ? { ok: true, grant: { ...GRANTS[token], memory_space: "business", device_id: "d1" } } : { ok: false, reason: "grant_invalid" }) },
    identity: {
      resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"], ...(i["session_id"] === "s-delegate" ? { delegation_id: "delegation-1" } : {}) } })
    },
    owner: { tenant_id: T_OWNER, person_id: P_OWNER },
    ownerGate: ownerPredicate({ owner_person_id: P_OWNER, owner_tenants: [T_OWNER] }),
    rateLimits: rateLimits ?? { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 },
    // WP-SECFIX4: `link` kalles gjennom nødbremsen (fail closed uten kobling); bryteren er AV her, så ruten oppfører seg som før.
    emergencyBrake: { killSwitch: { isActiveDurable: async () => false } },
    ...(oidc !== undefined ? { oidc } : {})
  } as unknown as ApiDeps;
}

async function listen(deps: ApiDeps): Promise<string> {
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const ownerActor: IdentityContext = { person_id: P_OWNER, tenant_id: T_OWNER, memory_space_id: "business", session_id: "seed-session", device_id: "seed-device", channel: "web", auth_strength: "signed" };

function envFor(over: Record<string, string> = {}): Record<string, string> {
  return { JARVIS_OIDC: "on", JARVIS_OIDC_ISSUER: idp.issuer, JARVIS_OIDC_CLIENT_ID: idp.clientId, JARVIS_OIDC_REDIRECT_URIS: REDIRECT, ...over };
}

function build(env: Record<string, string>): Extract<OidcWiring, { state: "on" }> {
  const built = buildOidcWiring({ env, pool: db.app, defaultAuditTenantId: T_LOGIN, ownerGate: ownerPredicate({ owner_person_id: P_OWNER, owner_tenants: [T_OWNER] }), secrets: { get: async () => undefined }, allowInsecureLoopback: true });
  if (built.state !== "on") throw new Error(`wiring not on: ${JSON.stringify(built)}`);
  return built;
}

beforeAll(async () => {
  db = await startMc1aDb("mc1a-routes");
  idp = new FakeIdp({ redirectUris: [REDIRECT] });
  await idp.start();
  wiring = build(envFor());
  // egen kobling med lavt tak og egen tenant for forsøk (isolert fra de andre testene)
  tiny = build(envFor({ JARVIS_OIDC_MAX_PENDING_ATTEMPTS: "2", JARVIS_OIDC_AUDIT_TENANT_ID: T_BIZ }));
  url = await listen(makeDeps(wiring.api));
  urlOff = await listen(makeDeps(undefined));
  const low = { perIpPerMinute: 100_000, authPerIpPerMinute: 3, perDevicePerMinute: 100_000 };
  urlLimited = await listen(makeDeps(wiring.api, low));
  urlLimitedOff = await listen(makeDeps(undefined, low));
  urlTiny = await listen(makeDeps(tiny.api));
  // seed: IdP-brukeren `SUBJECT` er koblet til et medlem i eierens tenant (via den ekte, eier-autoriserte tjenesten)
  const seeded = await wiring.links.createLink(ownerActor, { person_id: P_MEMBER, issuer: idp.issuer, subject: SUBJECT });
  if (!seeded.ok) throw new Error(`seed link failed: ${seeded.reason}`);
}, 300_000);

afterAll(async () => {
  for (const close of closers) await close();
  await idp?.stop();
  await db?.stop();
}, 120_000);

interface Reply { status: number; headers: Headers; text: string; body: Record<string, unknown> }
async function call(input: string, init: RequestInit = {}): Promise<Reply> {
  const res = await fetch(input, { redirect: "manual", ...init });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { body = { __raw: text }; }
  const headerText = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  transcript.push(`${init.method ?? "GET"} ${input}\n${res.status}\n${headerText}\n${text}`);
  return { status: res.status, headers: res.headers, text, body };
}
const postLinks = (body: unknown, base = url): Promise<Reply> => call(`${base}/owner/identity-links`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.admin.query(sql, params)).rows as T[];
const count = async (table: string, where = "true"): Promise<number> => ((await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`))[0] as { n: number }).n;
const auditMark = async (): Promise<number> => ((await q<{ m: number }>("SELECT COALESCE(max(audit_id), 0)::int AS m FROM audit_events"))[0] as { m: number }).m;
const auditSince = (mark: number, like = "oidc_login%") => q<{ type: string; decision: string; reason: string; person_id: string; tenant_id: string; payload: Record<string, unknown> }>(
  "SELECT type, decision, reason, person_id, tenant_id, payload FROM audit_events WHERE audit_id > $1 AND type LIKE $2 ORDER BY audit_id", [mark, like]);

interface Flow { start: Reply; location: string; cookie: string; cookieValue: string; state: string }
async function startFlow(base = url): Promise<Flow> {
  const start = await call(`${base}/auth/oidc/start`);
  if (start.status !== 302) throw new Error(`start failed: ${start.status} ${start.text}`);
  const location = start.headers.get("location") ?? "";
  const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const cookieValue = cookie.slice(cookie.indexOf("=") + 1);
  const state = new URL(location).searchParams.get("state") ?? "";
  secrets.push(cookieValue, state);
  return { start, location, cookie, cookieValue, state };
}
/** «Nettleseren» besøker IdP-en og får tilbake callback-spørringen (`?code=..&state=..`). */
async function browse(flow: Flow): Promise<string> {
  const browsed = await idp.browse(flow.location);
  const search = browsed.location ? new URL(browsed.location).search : "";
  const code = new URLSearchParams(search).get("code");
  if (code) secrets.push(code);
  return search;
}
const callbackWith = (search: string, cookie: string | undefined, base = url): Promise<Reply> => call(`${base}/auth/oidc/callback${search}`, { headers: cookie ? { cookie } : {} });
async function login(user: { sub: string; acr?: string; amr?: string[]; email?: string }, base = url): Promise<{ flow: Flow; reply: Reply }> {
  idp.user = { ...user };
  const flow = await startFlow(base);
  const reply = await callbackWith(await browse(flow), flow.cookie, base);
  return { flow, reply };
}
const resetIdp = (): void => {
  idp.override = {};
  idp.claims = undefined;
  idp.sign = undefined;
  idp.header = {};
  idp.user = { sub: SUBJECT, acr: "phr", amr: ["hwk"] };
};

describe("DORMANT: uten deps.oidc finnes ingen OIDC-rute og ingen streng grense", () => {
  it("start, callback og koblingsruten er 404 (også med gyldig eier-grant), og ingenting skrives", async () => {
    const attempts = await count("oidc_login_attempts");
    const links = await count("identity_provider_links");
    for (const [method, path, body] of [["GET", "/auth/oidc/start", undefined], ["GET", `/auth/oidc/callback?code=c&state=${"s".repeat(40)}`, undefined], ["POST", "/owner/identity-links", { grant_token: "owner-signed", action: "list", target_person: P_MEMBER }]] as const) {
      const res = await call(`${urlOff}${path}`, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect(await count("oidc_login_attempts")).toBe(attempts);
    expect(await count("identity_provider_links")).toBe(links);
  });

  it("AUTH_ROUTES-grensen er uendret: uten flagget er /auth/oidc/start aldri 429 (6 kall = 6 x 404), mens samme grense kutter en AV-rute som ER streng", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await call(`${urlLimitedOff}/auth/oidc/start`)).status);
    expect(statuses).toEqual([404, 404, 404, 404, 404, 404]);
    const challenge: number[] = [];
    for (let i = 0; i < 5; i += 1) challenge.push((await call(`${urlLimitedOff}/devices/challenge`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status);
    expect(challenge).toContain(429);
  });
});

describe("start: kun allowlistet redirect, binding-cookie, forsøk lagres server-side", () => {
  it("302 til IdP-ens authorize med code+PKCE S256, state, nonce og eksakt redirect_uri; cookien er HttpOnly/SameSite=Lax/begrenset; ingen hemmeligheter i URL-en", async () => {
    const before = await count("oidc_login_attempts");
    const flow = await startFlow();
    expect(flow.start.status).toBe(302);
    const location = new URL(flow.location);
    expect(`${location.origin}${location.pathname}`).toBe(`${idp.issuer}/authorize`);
    const p = location.searchParams;
    expect(p.get("response_type")).toBe("code");
    expect(p.get("client_id")).toBe(idp.clientId);
    expect(p.get("redirect_uri")).toBe(REDIRECT);
    expect(p.get("scope")).toBe("openid");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.get("state")).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(p.get("nonce")).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    expect([...p.keys()].sort()).toEqual(["client_id", "code_challenge", "code_challenge_method", "nonce", "redirect_uri", "response_type", "scope", "state"]);
    expect(flow.start.body).toEqual({ ok: true });
    const setCookie = flow.start.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^jarvis_oidc_bind=[A-Za-z0-9_-]{43}; Max-Age=300; Path=\/auth\/oidc; HttpOnly; SameSite=Lax$/);
    expect(setCookie).not.toMatch(/Domain=/i);
    expect(flow.start.headers.get("cache-control")).toBe("no-store");
    expect(flow.start.headers.get("referrer-policy")).toBe("no-referrer");
    expect(flow.start.headers.get("x-content-type-options")).toBe("nosniff");
    // forsøket ligger server-side (hashet), verifieren når aldri nettleseren
    expect(await count("oidc_login_attempts")).toBe(before + 1);
    const row = (await q<{ state_hash: string; binding_hash: string; code_verifier: string; nonce: string; tenant_id: string; issuer: string }>("SELECT state_hash, binding_hash, code_verifier, nonce, tenant_id, issuer FROM oidc_login_attempts WHERE state_hash = $1", [createHash("sha256").update(flow.state).digest("hex")]))[0]!;
    expect(row).toMatchObject({ tenant_id: T_LOGIN, issuer: idp.issuer, nonce: p.get("nonce") });
    expect(row.binding_hash).toBe(createHash("sha256").update(flow.cookieValue).digest("hex"));
    expect(createHash("sha256").update(row.code_verifier).digest("base64url")).toBe(p.get("code_challenge"));
    secrets.push(row.code_verifier);
    expect(flow.location).not.toContain(row.code_verifier);
    expect(flow.start.text).not.toContain(row.code_verifier);
    expect(setCookie).not.toContain(row.code_verifier);
  });

  it("redirect_uri utelatt = første allowlistede; oppgitt og eksakt lik = akseptert", async () => {
    expect((await call(`${url}/auth/oidc/start`)).status).toBe(302);
    expect((await call(`${url}/auth/oidc/start?redirect_uri=${encodeURIComponent(REDIRECT)}`)).status).toBe(302);
  });

  it("ÅPEN OMDIRIGERING: alt som ikke er EKSAKT en allowlistet redirect_uri avvises (400) uten forsøk, uten cookie og uten at IdP-en kontaktes", async () => {
    const before = await count("oidc_login_attempts");
    const idpRequests = idp.requests.length;
    const bad = [
      "http://127.0.0.1:3010/auth/oidc/callback/", "http://127.0.0.1:3010/auth/oidc/callback?x=1", "http://127.0.0.1:3010/auth/oidc/callback#frag", "http://127.0.0.1:3011/auth/oidc/callback", "http://localhost:3010/auth/oidc/callback",
      "HTTP://127.0.0.1:3010/auth/oidc/callback", "http://127.0.0.1:3010/auth/oidc/callbac", "http://127.0.0.1:3010/auth/oidc/callback%2f", "https://evil.example/cb", "//evil.example/cb", "javascript:alert(1)",
      "http://127.0.0.1:3010@evil.example/auth/oidc/callback", "http://evil.example/?http://127.0.0.1:3010/auth/oidc/callback", "", " http://127.0.0.1:3010/auth/oidc/callback", `${REDIRECT}%0d%0aSet-Cookie:x=1`, "x".repeat(2100)
    ];
    for (const redirect of bad) {
      const res = await call(`${url}/auth/oidc/start?redirect_uri=${encodeURIComponent(redirect)}`);
      expect(res.status, redirect.slice(0, 60)).toBe(400);
      expect(res.body).toMatchObject({ error: "malformed_request", reason: "invalid_redirect_uri" });
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("location")).toBeNull();
    }
    const dup = await call(`${url}/auth/oidc/start?redirect_uri=${encodeURIComponent(REDIRECT)}&redirect_uri=https%3A%2F%2Fevil.example%2Fcb`);
    expect(dup.status).toBe(400);
    expect(await count("oidc_login_attempts")).toBe(before);
    expect(idp.requests.length).toBe(idpRequests);
  });

  it("ukjente parametre avvises (ingen return_to/next/state/client_id/scope/prompt som kan styre omdirigeringen eller IdP-kallet)", async () => {
    const before = await count("oidc_login_attempts");
    for (const param of ["return_to=/admin", "next=https://evil.example", "state=attacker", "client_id=other", "scope=admin", "prompt=none", "login_hint=x", "acr_values=phr", "code_challenge=x", "nonce=x"]) {
      const res = await call(`${url}/auth/oidc/start?${param}`);
      expect(res.status, param).toBe(400);
      expect(res.body).toMatchObject({ error: "malformed_request", reason: "unknown_parameter" });
    }
    expect(await count("oidc_login_attempts")).toBe(before);
  });

  it("andre metoder enn GET gir ikke en omdirigering og skriver ingenting", async () => {
    const before = await count("oidc_login_attempts");
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await call(`${url}/auth/oidc/start`, { method, headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status, method).not.toBe(302);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect((await call(`${url}/auth/oidc/start`, { method: "HEAD" })).status).not.toBe(302);
    expect((await call(`${url}/auth/oidc/start/`)).status).not.toBe(302);
    expect(await count("oidc_login_attempts")).toBe(before);
  });

  it("taket på åpne forsøk gir 503 too_many_attempts med retry-after (ingen cookie), og er revidert", async () => {
    expect((await call(`${urlTiny}/auth/oidc/start`)).status).toBe(302);
    expect((await call(`${urlTiny}/auth/oidc/start`)).status).toBe(302);
    const mark = await auditMark();
    const third = await call(`${urlTiny}/auth/oidc/start`);
    expect(third.status).toBe(503);
    expect(third.body).toMatchObject({ error: "too_many_attempts" });
    expect(third.headers.get("retry-after")).toBe("30");
    expect(third.headers.get("set-cookie")).toBeNull();
    expect((await auditSince(mark))[0]).toMatchObject({ type: "oidc_login_failed", reason: "too_many_pending", tenant_id: T_BIZ });
  });

  it("https-redirect gir en __Host--cookie (Secure, Path=/, ingen Domain) - ruten bygger cookien nøyaktig slik", async () => {
    const httpsRedirect = "https://jarvis.example.test/auth/oidc/callback";
    const stub: OidcApiDeps = {
      login: { start: async () => ({ ok: true as const, authorizationUrl: "https://idp.example.test/authorize?state=s", bindingSecret: "B".repeat(43), ttlSeconds: 300 }), complete: async () => ({ ok: false as const, category: "callback_invalid" as const, code: "x" }) },
      redirectUris: [httpsRedirect], cookie: { name: "__Host-jarvis_oidc_bind", path: "/", secure: true }, issuer: "https://idp.example.test",
      links: wiring.api.links
    };
    const base = await listen(makeDeps(stub));
    const res = await call(`${base}/auth/oidc/start`);
    expect(res.status).toBe(302);
    expect(res.headers.get("set-cookie")).toBe(`__Host-jarvis_oidc_bind=${"B".repeat(43)}; Max-Age=300; Path=/; HttpOnly; SameSite=Lax; Secure`);
    expect(res.headers.get("location")).toBe("https://idp.example.test/authorize?state=s");
    const cleared = await call(`${base}/auth/oidc/callback?state=s`, { headers: { cookie: `__Host-jarvis_oidc_bind=${"B".repeat(43)}` } });
    expect(cleared.headers.get("set-cookie")).toBe("__Host-jarvis_oidc_bind=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure");
  });
});

describe("callback: vellykket innlogging utsteder INGEN sesjon", () => {
  it("koblet identitet: 200 verified, binding-cookien slettes, svaret har kun nøytrale felt, revisjon i koblingens tenant, og ingen sesjon/grant/enhet/godkjenning opprettes", async () => {
    resetIdp();
    const tables = ["sessions", "session_grants", "devices", "approvals", "people", "person_tenants", "identity_provider_links"];
    const before = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await count(t)])));
    const mark = await auditMark();
    const { flow, reply } = await login({ sub: SUBJECT, acr: "phr", amr: ["hwk"], email: "member@example.test" });
    expect(reply.status).toBe(200);
    expect(Object.keys(reply.body).sort()).toEqual(["ok", "request_id", "session", "status"]);
    expect(reply.body).toMatchObject({ ok: true, status: "verified", session: "not_issued" });
    expect(reply.headers.get("set-cookie")).toBe("jarvis_oidc_bind=; Max-Age=0; Path=/auth/oidc; HttpOnly; SameSite=Lax");
    expect(reply.headers.get("cache-control")).toBe("no-store");
    for (const forbidden of ["grant", "token", "session_id", "identity", "person", "tenant", "member@example.test", SUBJECT, P_MEMBER, T_OWNER]) expect(reply.text, forbidden).not.toContain(forbidden);
    const after = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await count(t)])));
    expect(after).toEqual(before);
    const rows = await auditSince(mark);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "oidc_login_verified", decision: "ALLOW", tenant_id: T_OWNER, person_id: P_MEMBER });
    expect(rows[0]!.payload).toMatchObject({ auth_strength: "active", issuer: idp.issuer });
    // IdP-en så nøyaktig ÉN tokenutveksling, uten klienthemmelighet (offentlig klient + PKCE)
    expect(idp.requestsTo("/token").at(-1)!.hasBasicAuth).toBe(false);
    expect(idp.requestsTo("/token").at(-1)!.form).toMatchObject({ grant_type: "authorization_code", redirect_uri: REDIRECT, client_id: idp.clientId });
    expect(idp.requestsTo("/token").at(-1)!.form["code_verifier"]).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(flow.cookie.length).toBeGreaterThan(20);
  });

  it("REPLAY: samme callback to ganger = 400 login_failed (og IdP-en får ikke et nytt tokenkall); cookie slettes også da", async () => {
    resetIdp();
    const flow = await startFlow();
    const search = await browse(flow);
    expect((await callbackWith(search, flow.cookie)).status).toBe(200);
    const tokenCalls = idp.tokenCalls;
    const again = await callbackWith(search, flow.cookie);
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ error: "login_failed" });
    expect(again.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(idp.tokenCalls).toBe(tokenCalls);
  });
});

describe("callback: feil gir nøytrale svar (kategori, aldri valideringsdetaljer) og revideres internt med lukket kode", () => {
  it("INNLOGGINGS-CSRF: callback uten cookie, eller med en ANNEN nettlesers cookie, avvises (400) uten å brenne offerets forsøk; riktig cookie fullfører siden", async () => {
    resetIdp();
    const victim = await startFlow();
    const attacker = await startFlow();
    const search = await browse(victim);
    for (const cookie of [undefined, attacker.cookie, "jarvis_oidc_bind=short", `jarvis_oidc_bind=${"Z".repeat(43)}`, `${victim.cookie}; ${victim.cookie}`]) {
      const res = await callbackWith(search, cookie);
      expect(res.status, String(cookie)).toBe(400);
      expect(res.body).toMatchObject({ error: "login_failed" });
    }
    const consumed = (await q<{ consumed_at: Date | null }>("SELECT consumed_at FROM oidc_login_attempts WHERE state_hash = $1", [createHash("sha256").update(victim.state).digest("hex")]))[0]!;
    expect(consumed.consumed_at).toBeNull();
    expect((await callbackWith(search, victim.cookie)).status).toBe(200);
  });

  it("ukjent/manglende state, duplikate og for lange parametre: 400 login_failed, cookie slettes, ingen revisjon av noe verifisert", async () => {
    resetIdp();
    const mark = await auditMark();
    const flow = await startFlow();
    const search = await browse(flow);
    const params = new URLSearchParams(search);
    const code = params.get("code")!;
    const cases = [
      "", `?code=${code}`, `?code=${code}&state=${"u".repeat(40)}`, `?code=${code}&state=${flow.state}&state=${flow.state}`, `?code=${code}&code=${code}&state=${flow.state}`, `?code=${"c".repeat(3000)}&state=${flow.state}`,
      `?code=${code}&state=${"s".repeat(300)}`, `?code=${code}&state=${flow.state}&iss=${"i".repeat(600)}`, `?error=${"e".repeat(200)}&state=${flow.state}`
    ];
    for (const query of cases) {
      const res = await callbackWith(query, flow.cookie);
      expect(res.status, query.slice(0, 50)).toBe(400);
      expect(res.body).toMatchObject({ error: "login_failed" });
      expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    }
    expect(await auditSince(mark, "oidc_login_verified")).toEqual([]);
  });

  it("B55 (B-L7): for lange parametre (code > 2048, state > 256, iss > 512, error > 128) avvises av RUTEN FØR tjenesten: ingen revisjon, forsøket er urørt; nøyaktig maks-lengde slipper gjennom til tjenesten (revideres)", async () => {
    resetIdp();
    const flow = await startFlow();
    const search = await browse(flow);
    const code = new URLSearchParams(search).get("code")!;
    const mark = await auditMark();
    for (const query of [`?code=${"c".repeat(2049)}&state=${flow.state}`, `?code=${code}&state=${"s".repeat(257)}`, `?code=${code}&state=${flow.state}&iss=${"i".repeat(513)}`, `?error=${"e".repeat(129)}&state=${flow.state}`]) {
      const res = await callbackWith(query, flow.cookie);
      expect(res.status, query.slice(0, 40)).toBe(400);
      expect(res.body).toMatchObject({ error: "login_failed" });
    }
    expect(await auditSince(mark), "ruten avviser FØR tjenesten: ingen innloggingsrevisjon").toEqual([]);
    const untouched = (await q<{ consumed_at: Date | null }>("SELECT consumed_at FROM oidc_login_attempts WHERE state_hash = $1", [createHash("sha256").update(flow.state).digest("hex")]))[0]!;
    expect(untouched.consumed_at, "forsøket er urørt").toBeNull();
    // kontroll (følsomhet): nøyaktig maks-lengde er lovlig, når tjenesten og revideres (her: en ukjent state med lengde 256, og en kode på 2048 tegn mot et ekte forsøk)
    const known = await callbackWith(`?code=${code}&state=${"u".repeat(256)}`, flow.cookie);
    expect(known.status).toBe(400);
    const lawful = await startFlow();
    const reply = await callbackWith(`?code=${"c".repeat(2048)}&state=${lawful.state}`, lawful.cookie);
    expect(reply.status).not.toBe(200);
    expect((await auditSince(mark)).length, "lovlig lengde når tjenesten, som reviderer").toBeGreaterThanOrEqual(2);
  });

  it("IdP-feil (error=access_denied) gir 400 uten detaljer; forsøket er brukt", async () => {
    resetIdp();
    const flow = await startFlow();
    const res = await callbackWith(`?error=access_denied&state=${flow.state}`, flow.cookie);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "login_failed" });
    expect(JSON.stringify(res.body)).not.toContain("access_denied");
    expect((await callbackWith(`?code=x&state=${flow.state}`, flow.cookie)).status).toBe(400);
  });

  const TOKEN_ATTACKS: Array<[string, string, () => void]> = [
    ["feil nonce", "id_token_nonce_mismatch", () => { idp.claims = (c) => ({ ...c, nonce: "attacker-nonce-value-0000" }); }],
    ["utløpt token", "id_token_expired", () => { idp.claims = (c) => ({ ...c, iat: (c["iat"] as number) - 7200, exp: (c["exp"] as number) - 7200, auth_time: (c["auth_time"] as number) - 7200 }); }],
    ["feil audience", "id_token_audience_mismatch", () => { idp.claims = (c) => ({ ...c, aud: "some-other-client" }); }],
    ["feil utsteder", "id_token_issuer_mismatch", () => { idp.claims = (c) => ({ ...c, iss: "https://evil.example" }); }],
    ["alg=none", "id_token_alg_not_allowed", () => { idp.sign = (c) => unsignedNoneToken(c); }],
    ["signert med en annen nøkkel", "id_token_key_unknown", () => { idp.header = { kid: "unknown-kid" }; }],
    ["manipulert signatur", "id_token_signature_invalid", () => { idp.sign = (c, key) => { const t = signJws(key, c).split("."); t[2] = `${t[2]!.slice(0, -2)}AA`; return t.join("."); }; }]
  ];
  it.each(TOKEN_ATTACKS)("ugyldig id_token (%s): 401 login_failed med identisk, nøytral kropp; den konkrete årsaken står kun i revisjonen", async (_name, code, attack) => {
    resetIdp();
    attack();
    const mark = await auditMark();
    const { reply } = await login({ sub: SUBJECT, acr: "phr", amr: ["hwk"] });
    expect(reply.status).toBe(401);
    expect(Object.keys(reply.body).sort()).toEqual(["error", "request_id"]);
    expect(reply.body["error"]).toBe("login_failed");
    expect(reply.text).not.toContain(code);
    const rows = await auditSince(mark);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "oidc_login_failed", decision: "DENY", reason: code, tenant_id: T_LOGIN, person_id: "system" });
    resetIdp();
  });

  it("ukoblet identitet: 403 identity_not_linked (revidert som oidc_login_unlinked med hashet subject); ingenting opprettes", async () => {
    resetIdp();
    const links = await count("identity_provider_links");
    const mark = await auditMark();
    const { reply } = await login({ sub: "idp-sub-stranger", acr: "phr", amr: ["hwk"], email: "stranger@example.test" });
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ error: "identity_not_linked" });
    expect(await count("identity_provider_links")).toBe(links);
    const rows = await auditSince(mark);
    expect(rows.map((r) => r.type)).toEqual(["oidc_login_unlinked"]);
    expect(JSON.stringify(rows)).not.toContain("idp-sub-stranger");
    expect(JSON.stringify(rows)).not.toContain("stranger@example.test");
  });

  it("for svak autentisering (ingen acr/amr som gir `active`): 403 auth_strength_insufficient og ingen innlogging", async () => {
    resetIdp();
    const mark = await auditMark();
    const { reply } = await login({ sub: SUBJECT });
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ error: "auth_strength_insufficient" });
    expect(await auditSince(mark, "oidc_login_verified")).toEqual([]);
    resetIdp();
  });

  it("IdP NEDE under utvekslingen: 503 idp_unavailable med retry-after (ingen sesjon, cookie slettes); IdP tilbake = ny innlogging virker uten omstart", async () => {
    resetIdp();
    const flow = await startFlow();
    const search = await browse(flow);
    await idp.stop();
    try {
      const down = await callbackWith(search, flow.cookie);
      expect(down.status).toBe(503);
      expect(down.body).toMatchObject({ error: "idp_unavailable" });
      expect(down.headers.get("retry-after")).toBe("30");
      expect(down.headers.get("set-cookie")).toContain("Max-Age=0");
    } finally {
      await idp.start();
    }
    const recovered = await login({ sub: SUBJECT, acr: "phr", amr: ["hwk"] });
    expect(recovered.reply.status).toBe(200);
  });

  it("annen kobling: samme IdP-bruker uten kobling i en annen utstedelse påvirkes ikke (kobling er per issuer+subject)", async () => {
    resetIdp();
    expect((await login({ sub: `${SUBJECT}-other`, acr: "phr", amr: ["hwk"] })).reply.status).toBe(403);
  });
});

describe("POST /owner/identity-links: grant + eier + signert økt + typet bekreftelse", () => {
  const T = "idp-sub-linked";
  const base = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ grant_token: "owner-signed", action: "preview", target_person: P_OWNER, subject: T, ...over });
  /** B-L5: den typede bekreftelsen binder PERSON OG SUBJECT: `LINK <person> <subject_ref>` (eieren har sammenlignet `subject_ref` i preview med revisjonsraden). */
  const phrase = (person: string, subject: string = T): string => `LINK ${person} ${subjectRef(idp.issuer, subject)}`;

  it("uten grant -> 401; bogus grant -> 403; identitetsfelt -> 400; issuer/ukjent felt -> 400; ugyldig action -> 400", async () => {
    expect((await postLinks({ action: "list", target_person: P_MEMBER })).status).toBe(401);
    const bogus = await postLinks(base({ grant_token: "bogus" }));
    expect(bogus.status).toBe(403);
    expect(bogus.body).toMatchObject({ error: "identity_denied" });
    for (const field of ["person_id", "tenant_id", "memory_space", "device_id"]) {
      const res = await postLinks(base({ [field]: "x" }));
      expect(res.status, field).toBe(400);
      expect(res.body["error"]).toBe("identity_field_forbidden");
    }
    for (const field of ["issuer", "surprise", "email", "roles", "groups"]) {
      const res = await postLinks(base({ [field]: "x" }));
      expect(res.status, field).toBe(400);
      expect(res.body).toMatchObject({ error: "malformed_request", reason: "unknown_field" });
    }
    for (const action of ["delete", "link_all", "", 7, undefined]) {
      const res = await postLinks(base({ action }));
      expect(res.status, String(action)).toBe(400);
      expect(res.body).toMatchObject({ reason: "action_not_allowed" });
    }
    expect((await postLinks([1, 2, 3])).status).toBe(400);
  });

  it("KUN den suverene eieren: annen person, eieren i en annen tenant og en delegat -> 403 owner_required (ingenting skrives)", async () => {
    const links = await count("identity_provider_links");
    for (const token of ["member-signed", "owner-elsewhere", "delegate"]) {
      for (const action of ["preview", "link", "revoke", "list"]) {
        const res = await postLinks(base({ grant_token: token, action, link_id: "idpl_00000000", reason: "x", confirm: phrase(P_OWNER) }));
        expect(res.status, `${token}/${action}`).toBe(403);
        expect(res.body["error"], `${token}/${action}`).toBe("owner_required");
      }
    }
    expect(await count("identity_provider_links")).toBe(links);
  });

  it("B-L1 (+ delta-review D2/D4): kontrolltegn (NUL, tab, linjeskift, U+001F, ESC, DEL, C1 U+0085/U+009F, U+2028/U+2029) i target_person, subject, link_id og reason gir 400 invalid_characters (aldri 500) for ALLE handlinger, med en revidert avvisning uten tekst, og ingenting skrives", async () => {
    const CONTROL = [0x00, 0x09, 0x0a, 0x1b, 0x1f, 0x7f, 0x85, 0x9f, 0x2028, 0x2029].map((cp) => String.fromCodePoint(cp));
    const cases: ReadonlyArray<[string, string, string]> = [
      ["preview", "target_person", "preview"], ["preview", "subject", "preview"], ["link", "target_person", "create"], ["link", "subject", "create"],
      ["revoke", "link_id", "revoke"], ["revoke", "reason", "revoke"], ["list", "target_person", "list"]
    ];
    const links = await count("identity_provider_links");
    const mark = await auditMark();
    const expectedActions: string[] = [];
    for (const ch of CONTROL) {
      for (const [action, field, audited] of cases) {
        const res = await postLinks(base({ action, link_id: "idpl_00000000", reason: "lost device", confirm: "x", [field]: `ab${ch}cd` }));
        expectedActions.push(audited);
        expect(res.status, `${action}/${field}/${JSON.stringify(ch)}`).toBe(400);
        expect(res.body, `${action}/${field}`).toMatchObject({ error: "malformed_request", reason: "invalid_characters" });
        expect(res.text, "teksten ekkoes aldri").not.toContain("abcd");
        expect(res.text.includes(ch), "kontrolltegnet ekkoes aldri").toBe(false);
      }
    }
    expect(await count("identity_provider_links")).toBe(links);
    const denials = await auditSince(mark, "idp_link_denied");
    expect(denials).toHaveLength(expectedActions.length);
    expect(denials.map((d) => d.payload["action"])).toEqual(expectedActions);
    for (const d of denials) {
      expect(d).toMatchObject({ decision: "DENY", reason: "invalid_input", tenant_id: T_OWNER, person_id: P_OWNER });
      expect(Object.keys(d.payload)).toEqual(["action"]); // lukket kode: kun handlingen, aldri feltverdien
    }
    // en ren forespørsel samme sted virker fortsatt (kontrollen avviser ikke vanlig tekst)
    expect((await postLinks(base({ action: "list", target_person: P_OWNER }))).status).toBe(200);
  });

  it("B67 (B-L7): TJENESTEN alene (uten rutens requireOwner) avviser en signert aktør som ikke er eier: createLink, revokeLink og listForPerson gir not_authorized og ingenting skrives (forsvar i dybden mot en feilkoblet authorize)", async () => {
    const member: IdentityContext = { ...ownerActor, person_id: P_MEMBER, session_id: "member-session", device_id: "member-device" };
    const before = await count("identity_provider_links");
    const mark = await auditMark();
    expect(await wiring.links.createLink(member, { person_id: P_MEMBER, issuer: idp.issuer, subject: "idp-sub-b67" })).toEqual({ ok: false, reason: "not_authorized" });
    expect(await wiring.links.createLink(member, { person_id: P_OWNER, issuer: idp.issuer, subject: "idp-sub-b67" })).toEqual({ ok: false, reason: "not_authorized" });
    const existing = (await q<{ link_id: string; status: string }>("SELECT link_id, status FROM identity_provider_links WHERE subject = $1", [SUBJECT]))[0]!;
    expect(await wiring.links.revokeLink(member, { link_id: existing.link_id, reason: "b67" })).toEqual({ ok: false, reason: "not_authorized" });
    expect(await wiring.links.listForPerson(member, P_MEMBER)).toEqual({ ok: false, reason: "not_authorized" });
    expect(await count("identity_provider_links")).toBe(before);
    expect((await q<{ status: string }>("SELECT status FROM identity_provider_links WHERE link_id = $1", [existing.link_id]))[0]!.status, "ikke-eieren revokerte ingenting").toBe(existing.status);
    const denials = await auditSince(mark, "idp_link_denied");
    expect(denials.map((d) => d.reason)).toEqual(["not_authorized", "not_authorized", "not_authorized", "not_authorized"]);
    // kontroll: den ekte eieren (samme tjeneste, samme kall) lykkes
    expect((await wiring.links.listForPerson(ownerActor, P_MEMBER)).ok).toBe(true);
  });

  it("preview viser planen (utsteder FRA KONFIGURASJONEN, bekreftelsesfrase) og skriver ingenting - også for en svakere økt", async () => {
    const links = await count("identity_provider_links");
    const res = await postLinks(base({ grant_token: "owner-active" }));
    expect(res.status).toBe(200);
    expect(res.body["data"]).toEqual({ issuer: idp.issuer, target_person: P_OWNER, subject: T, subject_ref: subjectRef(idp.issuer, T), tenant_id: T_OWNER, confirm_phrase: phrase(P_OWNER), requires_step_up: true });
    expect(await count("identity_provider_links")).toBe(links);
  });

  it("preview-svarets subject_ref er NØYAKTIG den hashen et faktisk, ukoblet innloggingsforsøk legger i revisjonen: eieren kan bekrefte at riktig IdP-identitet kobles", async () => {
    resetIdp();
    const stranger = "idp-sub-to-be-linked";
    const mark = await auditMark();
    expect((await login({ sub: stranger, acr: "phr", amr: ["hwk"] })).reply.status).toBe(403);
    const unlinked = (await auditSince(mark, "oidc_login_unlinked"))[0]!;
    const preview = await postLinks(base({ subject: stranger }));
    expect(preview.status).toBe(200);
    expect((preview.body["data"] as { subject_ref: string }).subject_ref).toBe((unlinked.payload as { subject_ref: string }).subject_ref);
    // en annen subject gir en annen referanse (ingen kollisjon mellom forskjellige identiteter)
    const other = await postLinks(base({ subject: `${stranger}-2` }));
    expect((other.body["data"] as { subject_ref: string }).subject_ref).not.toBe((unlinked.payload as { subject_ref: string }).subject_ref);
  });

  it("STEP-UP: link fra active/passive/tale/Telegram -> 403 step_up_required (også med riktig bekreftelse); ingenting skrives", async () => {
    const links = await count("identity_provider_links");
    for (const token of ["owner-active", "owner-passive", "owner-voice", "owner-telegram"]) {
      const res = await postLinks(base({ grant_token: token, action: "link", confirm: phrase(P_OWNER) }));
      expect(res.status, token).toBe(403);
      expect(res.body["error"], token).toBe("step_up_required");
    }
    expect(await count("identity_provider_links")).toBe(links);
  });

  it("TYPET bekreftelse kreves: manglende, feil person, uten subject_ref (den gamle frasen), feil store/små bokstaver, ekstra blanke og ikke-streng -> 400 confirmation_required UTEN å ekko frasen; ingenting skrives", async () => {
    const links = await count("identity_provider_links");
    const ref = subjectRef(idp.issuer, T);
    for (const confirm of [undefined, "", "LINK", `LINK ${P_OWNER}`, `LINK ${P_MEMBER} ${ref}`, `link ${P_OWNER} ${ref}`, `LINK ${P_OWNER} ${ref} `, `LINK ${P_OWNER}  ${ref}`, `LINK ${P_OWNER} ${ref.toUpperCase()}`, true, 1, null]) {
      const res = await postLinks(base({ action: "link", ...(confirm !== undefined ? { confirm } : {}) }));
      expect(res.status, String(confirm)).toBe(400);
      expect(res.body, String(confirm)).toMatchObject({ error: "confirmation_required" });
      // B-L5: ingen ekko av frasen (eller noe den består av): en feilet bekreftelse gir aldri svaret man trenger for å lykkes ved neste forsøk
      expect(res.body["confirm_phrase"], String(confirm)).toBeUndefined();
      expect(res.text, String(confirm)).not.toContain(ref);
      expect(res.text, String(confirm)).not.toContain(`LINK ${P_OWNER}`);
    }
    expect(await count("identity_provider_links")).toBe(links);
  });

  it("B-L5: bekreftelsen binder SUBJECT: en frase fra preview av ET ANNET subject (en bytte mellom preview og link) avvises og skriver ingenting; riktig frase for riktig subject virker", async () => {
    const links = await count("identity_provider_links");
    const wanted = `${T}-swap`;
    const other = `${T}-swap-other`;
    const previewOther = await postLinks(base({ action: "preview", subject: other }));
    const otherPhrase = (previewOther.body["data"] as { confirm_phrase: string }).confirm_phrase;
    expect(otherPhrase).toBe(phrase(P_OWNER, other));
    expect(phrase(P_OWNER, wanted)).not.toBe(otherPhrase);
    const swapped = await postLinks(base({ action: "link", subject: wanted, confirm: otherPhrase }));
    expect(swapped.status).toBe(400);
    expect(swapped.body).toMatchObject({ error: "confirmation_required" });
    expect(swapped.text).not.toContain(subjectRef(idp.issuer, wanted));
    expect(await count("identity_provider_links")).toBe(links);
    const done = await postLinks(base({ action: "link", subject: wanted, confirm: phrase(P_OWNER, wanted) }));
    expect(done.status).toBe(200);
    expect(done.body["data"]).toMatchObject({ outcome: "created", target_person: P_OWNER });
    expect(await count("identity_provider_links")).toBe(links + 1);
  });

  it("riktig økt + bekreftelse oppretter koblingen (issuer fra konfigurasjonen, approval_ref fra den verifiserte økten) med revisjon uten rå subject; samme kall igjen er `unchanged`", async () => {
    const mark = await auditMark();
    const res = await postLinks(base({ action: "link", confirm: phrase(P_OWNER) }));
    expect(res.status).toBe(200);
    expect(res.body["data"]).toMatchObject({ outcome: "created", status: "active", target_person: P_OWNER });
    const row = (await q<{ issuer: string; person_id: string; tenant_id: string; linked_by: string; approval_ref: string; status: string }>("SELECT issuer, person_id, tenant_id, linked_by, approval_ref, status FROM identity_provider_links WHERE subject = $1", [T]))[0]!;
    expect(row).toEqual({ issuer: idp.issuer, person_id: P_OWNER, tenant_id: T_OWNER, linked_by: P_OWNER, approval_ref: "session:s-owner:d1", status: "active" });
    const rows = await auditSince(mark, "idp_link%");
    expect(rows.map((r) => r.type)).toEqual(["idp_link_created"]);
    expect(JSON.stringify(rows)).not.toContain(T);
    const again = await postLinks(base({ action: "link", confirm: phrase(P_OWNER) }));
    expect(again.status).toBe(200);
    expect(again.body["data"]).toMatchObject({ outcome: "unchanged" });
  });

  it("samme IdP-identitet kan ikke koples om til en annen person (409), en person uten medlemskap avvises (409), og ugyldig subject avvises (400)", async () => {
    const other = await postLinks(base({ action: "link", target_person: P_MEMBER, confirm: phrase(P_MEMBER) }));
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ error: "link_denied", reason: "subject_linked_to_other_person" });
    for (const person of [P_BIZ, P_OUTSIDER, "p-nobody"]) {
      const res = await postLinks(base({ action: "link", target_person: person, subject: `${T}-x`, confirm: phrase(person, `${T}-x`) }));
      expect(res.status, person).toBe(409);
      expect(res.body).toMatchObject({ reason: "membership_missing" });
    }
    for (const subject of [" leading-space", "trailing-space ", `wide${String.fromCodePoint(0xe6)}char`]) {
      const res = await postLinks(base({ action: "link", subject, confirm: phrase(P_OWNER, subject) }));
      expect(res.status, JSON.stringify(subject)).toBe(400);
      expect(res.body).toMatchObject({ error: "link_denied", reason: "invalid_input" });
    }
    // et kontrolltegn (tab) avvises nå allerede ved ruten (B-L1: 400 invalid_characters + revidert avvisning), ikke av tjenesten
    const tabbed = await postLinks(base({ action: "link", subject: "tab\there", confirm: phrase(P_OWNER, "tab\there") }));
    expect(tabbed.status).toBe(400);
    expect(tabbed.body).toMatchObject({ error: "malformed_request", reason: "invalid_characters" });
  });

  it("ETTER kobling fullfører den samme IdP-brukeren en innlogging (200) - og kobling til person X gir aldri tilgang som person Y", async () => {
    resetIdp();
    const mark = await auditMark();
    const { reply } = await login({ sub: T, acr: "phr", amr: ["hwk"] });
    expect(reply.status).toBe(200);
    const rows = await auditSince(mark, "oidc_login_verified");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ person_id: P_OWNER, tenant_id: T_OWNER });
  });

  it("list: eieren ser koblingene til en person (subject og status), mangler person -> 400", async () => {
    const res = await postLinks({ grant_token: "owner-active", action: "list", target_person: P_OWNER });
    expect(res.status).toBe(200);
    const links = (res.body["data"] as { links: Array<{ subject: string; status: string; issuer: string }> }).links;
    expect(links).toEqual(expect.arrayContaining([expect.objectContaining({ subject: T, status: "active", issuer: idp.issuer })]));
    expect((await postLinks({ grant_token: "owner-active", action: "list" })).status).toBe(400);
  });

  it("REVOKERING: typet bekreftelse (REVOKE <link_id>) kreves; økter uten enhetssignatur (aktiv, passiv, tale) avvises med step_up_required (WP-SECFIX6 R7); en signert eier-økt kan revokere; deretter er innlogging avvist, og ny revokering gir 404", async () => {
    const linkId = (await q<{ link_id: string }>("SELECT link_id FROM identity_provider_links WHERE subject = $1", [T]))[0]!.link_id;
    for (const confirm of [undefined, "REVOKE", `REVOKE ${linkId}x`, `revoke ${linkId}`]) {
      const res = await postLinks({ grant_token: "owner-signed", action: "revoke", link_id: linkId, reason: "lost device", ...(confirm ? { confirm } : {}) });
      expect(res.status, String(confirm)).toBe(400);
      expect(res.body).toMatchObject({ error: "confirmation_required", confirm_phrase: `REVOKE ${linkId}` });
    }
    expect((await postLinks({ grant_token: "owner-signed", action: "revoke", link_id: linkId })).status).toBe(400);
    for (const token of ["owner-active", "owner-passive", "owner-voice"]) {
      const weak = await postLinks({ grant_token: token, action: "revoke", link_id: linkId, reason: "lost device", confirm: `REVOKE ${linkId}` });
      expect(weak.status, token).toBe(403);
      expect(weak.body["error"], token).toBe("step_up_required");
      expect((await q<{ status: string }>("SELECT status FROM identity_provider_links WHERE link_id = $1", [linkId]))[0]!.status, token).toBe("active");
    }
    const done = await postLinks({ grant_token: "owner-signed", action: "revoke", link_id: linkId, reason: "lost device", confirm: `REVOKE ${linkId}` });
    expect(done.status).toBe(200);
    expect(done.body["data"]).toMatchObject({ link_id: linkId, status: "revoked" });
    resetIdp();
    expect((await login({ sub: T, acr: "phr", amr: ["hwk"] })).reply.status).toBe(403);
    const twice = await postLinks({ grant_token: "owner-signed", action: "revoke", link_id: linkId, reason: "again", confirm: `REVOKE ${linkId}` });
    expect(twice.status).toBe(404);
    // eieren kan koble på nytt (reaktivering), og innlogging virker igjen
    const relink = await postLinks(base({ action: "link", confirm: phrase(P_OWNER) }));
    expect(relink.status).toBe(200);
    expect(relink.body["data"]).toMatchObject({ outcome: "reactivated" });
    expect((await login({ sub: T, acr: "phr", amr: ["hwk"] })).reply.status).toBe(200);
  });
});

describe("rate limits: kun med flagget PÅ", () => {
  it("start og callback får den strenge per-IP-grensen (3/min her): det fjerde kallet er 429 med retry-after", async () => {
    const start: number[] = [];
    for (let i = 0; i < 5; i += 1) start.push((await call(`${urlLimited}/auth/oidc/start`)).status);
    expect(start.slice(0, 3)).toEqual([302, 302, 302]);
    expect(start.slice(3)).toEqual([429, 429]);
    const callbacks: number[] = [];
    for (let i = 0; i < 5; i += 1) callbacks.push((await call(`${urlLimited}/auth/oidc/callback?state=${"s".repeat(40)}`)).status);
    expect(callbacks.slice(0, 3)).toEqual([400, 400, 400]);
    expect(callbacks.slice(3)).toEqual([429, 429]);
  });
});

describe("hygiene: ingen respons lekker en hemmelighet", () => {
  it("ingen respons (statuslinje, headere, kropp) i hele kjøringen inneholder en state, binding-cookie-verdi, kode, verifier, rå subject eller e-post", () => {
    expect(secrets.length).toBeGreaterThan(20);
    expect(transcript.length).toBeGreaterThan(100);
    // cookie-verdien og state kan forekomme der de HØRER hjemme: i cookien/authorize-URL-en som start-svaret setter. Alt annet (callback-svar, koblingsruten) må være fritt.
    const callbackAndLinks = transcript.filter((t) => !t.includes("/auth/oidc/start"));
    for (const secret of secrets) {
      for (const entry of callbackAndLinks) {
        if (entry.includes(`/auth/oidc/callback?`) && entry.includes(secret)) {
          // selve forespørselslinjen bærer code/state (det er nettleserens URL); responsen (etter første linje) skal ikke gjenta dem
          const responsePart = entry.split("\n").slice(1).join("\n");
          expect(responsePart.includes(secret), `callback-respons gjentar en hemmelighet (${secret.slice(0, 8)}...)`).toBe(false);
        } else if (!entry.includes(`/auth/oidc/callback?`)) {
          expect(entry.includes(secret), `respons gjentar en hemmelighet (${secret.slice(0, 8)}...)`).toBe(false);
        }
      }
    }
    const responses = transcript.map((t) => t.split("\n").slice(1).join("\n")).join("\n");
    for (const forbidden of ["member@example.test", "stranger@example.test", SUBJECT, "idp-sub-stranger", "id_token", "access_token", "client_secret", "code_verifier"]) expect(responses.includes(forbidden), forbidden).toBe(false);
  });
});
