import { inspect, format } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import type { ResolutionScope } from "@jarvis/contracts";
import { OrgSecretResolver, type IdentityGrant } from "@jarvis/core";
import { FakeSecretRefReader, MemoryVaultAuditSink, RecordingVaultSignalSink } from "../../core/test/support/vault-v2-fakes.ts";
import { PolicyGateway, KillSwitch } from "@jarvis/policy";
import { ToolGateway } from "@jarvis/tool-gateway";
import { runWithCallSignal } from "../src/call-signal.ts";
import {
  InfisicalMachineIdentityProvider, InfisicalOrgVaultReader, ORG_IDENTITY_CACHE_MAX_ENTRIES, ORG_IDENTITY_REVOKED_BACKOFF_MS, ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS, StaticIdentityCredentialSource,
  type IdentityCredentials
} from "../src/infisical-org-vault.ts";
import { FakePlatformInfisical } from "./support/fake-infisical-platform.ts";

/**
 * WP-MC5b fiksrunde 1 (B-L1, B-L2, B-L3 og testhullene I04, I05, I09, I09b, I20, I27) mot en LOKAL fake Infisical-server (ekte HTTP pa loopback):
 *  A. identitetsbufferet ryddes (utlopt oppforing slettes ved oppslag; utlopte fjernes og antallet kappes ved innsetting) - B-L1.
 *  B. negativ cache pr scope-nokkel: 25 kall mot en tilbakekalt/utilgjengelig identitet gir hoyst ett forsok pr vindu (30 s / 5 s) - B-L3.
 *  C. klienthemmeligheten lekker aldri via `util.inspect` (ogsa med `customInspect: false`/`showHidden`), JSON, `String()`, malstreng eller en dyp traversering av noe objekt som holder den - B-L2.
 *  D. leserens grenser (testhull): utlop pa noyaktig `now`, `null` i omfangsfeltene, skjult verdi (kun flagg / kun plassholder), tokenets minste/storste lengde, `AbortError`.
 * Rod-forst: mot 4581553a feiler A (ingen opprydding), B (hvert kall logger inn) og C (`source`/`map` lå synlig). Alle verdier er sammensatt ved kjoring.
 */
const VALUE = ["org-hemmelig", "5a1c9e03b7d24f68"].join("-");
const T = "tenant-a";
const U = "tenant-b";
let fx: FakePlatformInfisical;
let nowMs = 0;

beforeAll(async () => { fx = new FakePlatformInfisical(); await fx.start(); });
afterAll(async () => { await fx.stop(); });
beforeEach(() => {
  fx.reset();
  nowMs = Date.parse("2026-12-01T12:00:00Z");
  fx.clock = () => nowMs;
});

const scopeOf = (over: Partial<ResolutionScope> = {}): ResolutionScope => ({ tenant_id: T, environment: "prod", job_class: "interactive", ...over });
const creds = (): IdentityCredentials => ({ clientId: fx.clientId, clientSecret: fx.clientSecret });
const goodSource = (): StaticIdentityCredentialSource => new StaticIdentityCredentialSource(new Map([[`${T}/prod`, creds()], [`${U}/prod`, creds()]]));
const wrongSource = (): StaticIdentityCredentialSource => new StaticIdentityCredentialSource(new Map([[`${T}/prod`, { clientId: fx.clientId, clientSecret: "feil-hemmelighet-123" }]]));
const provider = (src = goodSource()): InfisicalMachineIdentityProvider => new InfisicalMachineIdentityProvider({ baseUrl: fx.baseUrl }, src, { sleep: async () => undefined, now: () => nowMs });
const reader = (): InfisicalOrgVaultReader => new InfisicalOrgVaultReader({ baseUrl: fx.baseUrl, projectId: fx.projectId, environment: "prod" }, { sleep: async () => undefined, now: () => nowMs });
const loginRequests = (): number => fx.requestsMatching("POST", /universal-auth\/login$/).length;
const parts = { tenant_id: T, environment: "prod", name: "STRIPE_KEY" } as const;
const seed = (): void => fx.seed("prod", `/orgs/${T}/prod`, "STRIPE_KEY", VALUE);
async function grantFor(p: InfisicalMachineIdentityProvider, scope = scopeOf()): Promise<IdentityGrant> {
  const r = await p.acquire(scope);
  if (r.status !== "granted") throw new Error(`ingen grant: ${r.code}`);
  return r.grant;
}

describe("A: identitetsbufferet ryddes (B-L1)", () => {
  it("en utlopt oppforing slettes ved oppslag (aldri liggende til evig tid), selv om den nye innloggingen feiler; et nytt token settes inn ellers", async () => {
    const p = provider();
    const first = await grantFor(p, scopeOf({ job_id: "j1" }));
    expect(p.cacheSizes()).toEqual({ tokens: 1, negative: 0 });
    nowMs = first.expires_at_ms + 1;
    p.invalidate(scopeOf({ job_id: "j-annen" })); // rorer ikke j1
    expect(p.cacheSizes().tokens).toBe(1);
    fx.failNext(/POST .*login/, 503);
    expect(await p.acquire(scopeOf({ job_id: "j1" }))).toEqual({ status: "denied", code: "identity_unavailable" });
    expect(p.cacheSizes()).toEqual({ tokens: 0, negative: 1 }); // den utlopte oppforingen er slettet ved oppslaget, ikke bare erstattet ved en vellykket innsetting
    nowMs += ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS;
    const second = await grantFor(p, scopeOf({ job_id: "j1" }));
    expect(second.token()).not.toBe(first.token());
    expect(p.cacheSizes()).toEqual({ tokens: 1, negative: 0 });
  });

  it("fornyelsesmarginen er noyaktig 60 s: ett millisekund for marginen gjenbrukes tokenet, ved marginen fornyes det", async () => {
    const p = provider();
    const first = await grantFor(p);
    nowMs = first.expires_at_ms - 60_000 - 1;
    expect((await grantFor(p)).token()).toBe(first.token());
    expect(loginRequests()).toBe(1);
    nowMs = first.expires_at_ms - 60_000;
    const renewed = await grantFor(p);
    expect(renewed.token()).not.toBe(first.token());
    expect(loginRequests()).toBe(2);
  });

  it("utlopte oppforinger fjernes ved innsetting av en ny (en jobb-id pr kall vokser ikke bufferet uten grense)", async () => {
    const p = provider();
    for (let i = 0; i < 20; i += 1) await grantFor(p, scopeOf({ job_id: `job-${i}` }));
    expect(p.cacheSizes().tokens).toBe(20);
    nowMs += 16 * 60_000; // alle (maks 15 minutter) er utlopt
    await grantFor(p, scopeOf({ job_id: "ny" }));
    expect(p.cacheSizes().tokens).toBe(1);
  });

  it(`antallet kappes til ${ORG_IDENTITY_CACHE_MAX_ENTRIES} (eldste fjernes forst); en fjernet oppforing gir en ny innlogging, en beholdt gjenbrukes`, async () => {
    const p = provider();
    const total = ORG_IDENTITY_CACHE_MAX_ENTRIES + 8;
    for (let i = 0; i < total; i += 1) await grantFor(p, scopeOf({ job_id: `kapp-${i}` }));
    expect(p.cacheSizes().tokens).toBe(ORG_IDENTITY_CACHE_MAX_ENTRIES);
    const logins = loginRequests();
    expect(logins).toBe(total);
    const newest = await grantFor(p, scopeOf({ job_id: `kapp-${total - 1}` }));
    expect(newest).toBeDefined();
    expect(loginRequests()).toBe(logins); // den nyeste er beholdt
    await grantFor(p, scopeOf({ job_id: "kapp-0" }));
    expect(loginRequests()).toBe(logins + 1); // den eldste er fjernet: ny innlogging
    expect(p.cacheSizes().tokens).toBe(ORG_IDENTITY_CACHE_MAX_ENTRIES);
  }, 60_000);
});

describe("B: negativ cache pr scope-nokkel (B-L3)", () => {
  it("25 kall mot en tilbakekalt identitet (400/401/403) gir hoyst ETT innloggingsforsok pr vindu; etter vinduet prøves det igjen", async () => {
    const p = provider(wrongSource());
    const first = await p.acquire(scopeOf());
    expect(first).toEqual({ status: "denied", code: "identity_revoked" });
    for (let i = 0; i < 24; i += 1) expect(await p.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_revoked" });
    expect(loginRequests()).toBe(1);
    expect(p.cacheSizes().negative).toBe(1);
    nowMs += ORG_IDENTITY_REVOKED_BACKOFF_MS - 1;
    expect(await p.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_revoked" });
    expect(loginRequests()).toBe(1);
    nowMs += 1; // noyaktig vinduet: neste kall prover paa nytt
    expect(await p.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_revoked" });
    expect(loginRequests()).toBe(2);
  });

  it("samtidige kall (single-flight) og en forbigaaende feil (5xx) har et kort vindu (5 s), og en vellykket innlogging etterpaa fjerner oppforingen", async () => {
    const p = provider();
    fx.failNext(/POST .*login/, 503);
    const burst = await Promise.all(Array.from({ length: 25 }, () => p.acquire(scopeOf())));
    expect(burst.every((r) => r.status === "denied" && r.code === "identity_unavailable")).toBe(true);
    expect(loginRequests()).toBe(1);
    expect(await p.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_unavailable" });
    expect(loginRequests()).toBe(1);
    nowMs += ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS - 1;
    expect(await p.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_unavailable" });
    expect(loginRequests()).toBe(1);
    nowMs += 1;
    const ok = await p.acquire(scopeOf());
    expect(ok.status).toBe("granted");
    expect(p.cacheSizes()).toEqual({ tokens: 1, negative: 0 });
    expect(loginRequests()).toBe(2);
  });

  it("vinduet gjelder KUN scope-nokkelen som feilet (et annet scope og en annen tenant er uberort), og invalidate fjerner ikke et negativt vindu", async () => {
    const wrong = new StaticIdentityCredentialSource(new Map([[`${T}/prod`, { clientId: fx.clientId, clientSecret: "feil-hemmelighet-123" }], [`${U}/prod`, creds()]]));
    const p = provider(wrong);
    expect((await p.acquire(scopeOf())).status).toBe("denied");
    expect((await p.acquire(scopeOf({ tenant_id: U }))).status).toBe("granted");
    expect((await p.acquire(scopeOf({ job_class: "background_job", job_id: "j1" }))).status).toBe("denied");
    expect(loginRequests()).toBe(3); // T/interactive (avslag), U (ok), T/job j1 (avslag): tre forsok i alt
    p.invalidate(scopeOf());
    expect((await p.acquire(scopeOf())).status).toBe("denied");
    expect(loginRequests()).toBe(3); // fortsatt i vinduet: ingen nytt forsok
  });

  it("negative oppforinger kappes og ryddes som tokens (utlopte fjernes, antallet er begrenset)", async () => {
    const p = provider(wrongSource());
    const total = ORG_IDENTITY_CACHE_MAX_ENTRIES + 5;
    for (let i = 0; i < total; i += 1) await p.acquire(scopeOf({ job_class: "background_job", job_id: `neg-${i}` }));
    expect(p.cacheSizes().negative).toBe(ORG_IDENTITY_CACHE_MAX_ENTRIES);
    nowMs += ORG_IDENTITY_REVOKED_BACKOFF_MS + 1;
    await p.acquire(scopeOf({ job_class: "background_job", job_id: "neg-ny" }));
    expect(p.cacheSizes().negative).toBe(1);
  }, 60_000);

  it("ingen identitet for scopet (kilden har ingen) gir et rent avslag uten nettverk og uten negativ oppforing", async () => {
    const p = provider(new StaticIdentityCredentialSource(new Map()));
    for (let i = 0; i < 3; i += 1) expect(await p.acquire(scopeOf())).toEqual({ status: "denied", code: "identity_unavailable" });
    expect(fx.requests).toEqual([]);
    expect(p.cacheSizes().negative).toBe(0);
  });
});

describe("C: klienthemmeligheten lekker aldri (B-L2)", () => {
  const CANARY = ["kanarifugl", "klient", "9f3a7c21b0d84e56"].join("-");
  const probes = (x: unknown): string[] => {
    const out: string[] = [];
    for (const options of [{ depth: null }, { depth: null, showHidden: true }, { depth: null, customInspect: false }, { depth: null, showHidden: true, customInspect: false }, { depth: 12, getters: true }] as const) {
      try { out.push(inspect(x, options as never)); } catch { out.push(""); }
    }
    for (const f of [() => JSON.stringify(x), () => String(x), () => `${(x as { toString(): string }).toString()}`, () => format("%o %O %s %j", x, x, x, x)]) {
      try { out.push(f() ?? ""); } catch { out.push(""); }
    }
    return out;
  };
  /** Dyp traversering av alle egne nokler (ogsa ikke-tallbare og symboler) etter kanarifuglen: fanger en TypeScript-`private` som likevel er en vanlig egenskap. */
  const holds = (root: unknown, canary: string): boolean => {
    const seen = new Set<unknown>();
    const walk = (v: unknown, depth: number): boolean => {
      if (typeof v === "string") return v.includes(canary);
      if (typeof v !== "object" && typeof v !== "function") return false;
      if (v === null || seen.has(v) || depth > 8) return false;
      seen.add(v);
      if (v instanceof Map) { for (const [k, val] of v) if (walk(k, depth + 1) || walk(val, depth + 1)) return true; }
      if (v instanceof Set) { for (const val of v) if (walk(val, depth + 1)) return true; }
      for (const key of Reflect.ownKeys(v as object)) {
        let value: unknown;
        try { value = (v as Record<PropertyKey, unknown>)[key]; } catch { continue; }
        if (walk(value, depth + 1)) return true;
      }
      return false;
    };
    return walk(root, 0);
  };

  it("kilden, leverandoren, resolveren og objekter som holder dem viser aldri klienthemmeligheten (inspect i alle varianter, JSON, String, malstreng, dyp traversering)", () => {
    const secretSource = new StaticIdentityCredentialSource(new Map([[`${T}/prod`, { clientId: "id-for-kanarifugl", clientSecret: CANARY }]]));
    const idp = new InfisicalMachineIdentityProvider({ baseUrl: "http://infisical:8080" }, secretSource);
    const resolver = new OrgSecretResolver({
      mode: "enforce", environment: "prod", defaultJobClass: "interactive", registry: new FakeSecretRefReader(), audit: new MemoryVaultAuditSink(), signals: new RecordingVaultSignalSink(), identity: idp,
      vault: new InfisicalOrgVaultReader({ baseUrl: "http://infisical:8080", projectId: "p", environment: "prod" })
    });
    const gateway = new ToolGateway({} as pg.Pool, new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: "o", owner_tenants: ["t"] } }), { name: "s", get: async () => null }, undefined, undefined, { orgSecrets: resolver });
    const holder = { runtime: { resolver, idp, secretSource }, list: [resolver, idp], map: new Map([["k", resolver]]) };
    for (const [name, subject] of [["kilde", secretSource], ["leverandor", idp], ["resolver", resolver], ["gateway", gateway], ["holder", holder]] as const) {
      for (const text of probes(subject)) expect(text, name).not.toContain(CANARY);
      expect(holds(subject, CANARY), `${name}: dyp traversering`).toBe(false);
    }
  });

  it("det som vises er kun et kort navn og tellere (aldri tom, sa feil er synlige)", () => {
    const secretSource = new StaticIdentityCredentialSource(new Map([[`${T}/prod`, { clientId: "a", clientSecret: CANARY }]]));
    expect(inspect(secretSource)).toBe("StaticIdentityCredentialSource<1>");
    expect(JSON.stringify(secretSource)).toBe(JSON.stringify({ name: "static-identity-source", identities: 1 }));
    expect(inspect(provider(secretSource))).toBe("InfisicalMachineIdentityProvider");
    const resolver = new OrgSecretResolver({ mode: "observe", environment: "staging", defaultJobClass: "scheduled", registry: new FakeSecretRefReader(), audit: new MemoryVaultAuditSink(), signals: new RecordingVaultSignalSink() });
    expect(inspect(resolver)).toBe("OrgSecretResolver<observe/staging>");
    expect(JSON.stringify(resolver)).toBe(JSON.stringify({ name: "org-secret-resolver", mode: "observe", environment: "staging" }));
  });

  it("resolveren og leverandoren virker uendret etter at feltene ble #private (ende til ende mot fake-serveren)", async () => {
    seed();
    const p = provider();
    const grant = await grantFor(p);
    expect(await reader().read(parts, grant)).toEqual({ status: "found", value: VALUE });
  });
});

describe("D: leserens grenser (testhull I04, I05, I09, I09b, I20, I27)", () => {
  const withExpiry = (grant: IdentityGrant, expires_at_ms: number): IdentityGrant => ({ scope: grant.scope, scope_key: grant.scope_key, expires_at_ms, token: () => grant.token() });
  const withToken = (grant: IdentityGrant, token: string): IdentityGrant => ({ scope: grant.scope, scope_key: grant.scope_key, expires_at_ms: nowMs + 60_000, token: () => token });
  const STRIPE = /GET .*secrets\/raw\/STRIPE_KEY/;

  it("I04: en grant som utloper NOYAKTIG naa er utlopt (auth_failed, ingen forespørsel); ett millisekund igjen er gyldig", async () => {
    seed();
    const grant = await grantFor(provider());
    fx.requests.length = 0;
    expect(await reader().read(parts, withExpiry(grant, nowMs))).toEqual({ status: "unavailable", reason: "auth_failed" });
    expect(await reader().read(parts, withExpiry(grant, nowMs - 1))).toEqual({ status: "unavailable", reason: "auth_failed" });
    expect(fx.requests).toEqual([]);
    expect(await reader().read(parts, withExpiry(grant, nowMs + 1))).toEqual({ status: "found", value: VALUE });
  });

  it("I05: `null` i omfangsfeltene i svaret er IKKE et avvik (kun en annen verdi er det)", async () => {
    const grant = await grantFor(provider());
    fx.rawNext(STRIPE, 200, JSON.stringify({ secret: { secretKey: "STRIPE_KEY", secretValue: VALUE, environment: null, workspace: null, workspaceId: null, projectId: null, secretPath: null } }));
    expect(await reader().read(parts, grant)).toEqual({ status: "found", value: VALUE });
    for (const wrong of [{ environment: "dev" }, { workspace: "annet" }, { workspaceId: "annet" }, { projectId: "annet" }, { secretPath: "/orgs/tenant-b/prod" }]) {
      fx.rawNext(STRIPE, 200, JSON.stringify({ secret: { secretKey: "STRIPE_KEY", secretValue: VALUE, ...wrong } }));
      expect(await reader().read(parts, grant), JSON.stringify(wrong)).toEqual({ status: "unavailable", reason: "invalid_response" });
    }
  });

  it("I09/I09b: en skjult verdi er forbidden bade med KUN flagget (en ekte-ser-ut verdi) og med KUN plassholderen (uten flagg eller med flagget av)", async () => {
    const grant = await grantFor(provider());
    fx.rawNext(STRIPE, 200, JSON.stringify({ secret: { secretKey: "STRIPE_KEY", secretValue: VALUE, secretValueHidden: true } }));
    expect(await reader().read(parts, grant)).toEqual({ status: "unavailable", reason: "forbidden" });
    fx.rawNext(STRIPE, 200, JSON.stringify({ secret: { secretKey: "STRIPE_KEY", secretValue: "<hidden-by-infisical>" } }));
    expect(await reader().read(parts, grant)).toEqual({ status: "unavailable", reason: "forbidden" });
    fx.rawNext(STRIPE, 200, JSON.stringify({ secret: { secretKey: "STRIPE_KEY", secretValue: "<hidden-by-infisical>", secretValueHidden: false } }));
    expect(await reader().read(parts, grant)).toEqual({ status: "unavailable", reason: "forbidden" });
    // flagget av (eller fraværende) med en vanlig verdi er en vanlig lesing
    fx.rawNext(STRIPE, 200, JSON.stringify({ secret: { secretKey: "STRIPE_KEY", secretValue: VALUE, secretValueHidden: false } }));
    expect(await reader().read(parts, grant)).toEqual({ status: "found", value: VALUE });
  });

  it("I10: en verdi paa NOYAKTIG 65 536 tegn leveres; 65 537 tegn er invalid_value (aldri levert)", async () => {
    const grant = await grantFor(provider());
    fx.seed("prod", `/orgs/${T}/prod`, "STRIPE_KEY", "v".repeat(65_536));
    expect(await reader().read(parts, grant)).toEqual({ status: "found", value: "v".repeat(65_536) });
    fx.seed("prod", `/orgs/${T}/prod`, "STRIPE_KEY", "v".repeat(65_537));
    expect(await reader().read(parts, grant)).toEqual({ status: "unavailable", reason: "invalid_value" });
  });

  it("I20: et token under 10 tegn eller over 4096 avvises uten forespørsel (auth_failed); 10 og 4096 tegn passerer formsjekken (serveren avgjør)", async () => {
    const grant = await grantFor(provider());
    fx.requests.length = 0;
    for (const bad of ["x".repeat(9), "", "x".repeat(4097)]) expect(await reader().read(parts, withToken(grant, bad)), String(bad.length)).toEqual({ status: "unavailable", reason: "auth_failed" });
    expect(fx.requests).toEqual([]);
    for (const edge of ["t".repeat(10), "t".repeat(4096)]) {
      fx.requests.length = 0;
      expect(await reader().read(parts, withToken(grant, edge)), String(edge.length)).toEqual({ status: "unavailable", reason: "auth_failed" }); // serveren kjenner ikke tokenet: 401
      expect(fx.requestsMatching("GET", /secrets\/raw\/STRIPE_KEY$/).length, String(edge.length)).toBe(1);
    }
  });

  it("I27: et avbrutt kall (AbortError) og et tidsavbrudd (TimeoutError) er unreachable, uten forespørsel", async () => {
    seed();
    const grant = await grantFor(provider());
    fx.requests.length = 0;
    const aborted = new AbortController();
    aborted.abort(); // standardaarsaken er en DOMException med navnet AbortError
    expect((aborted.signal.reason as { name?: string }).name).toBe("AbortError");
    expect(await runWithCallSignal(aborted.signal, () => reader().read(parts, grant))).toEqual({ status: "unavailable", reason: "unreachable" });
    const timedOut = new AbortController();
    timedOut.abort(new DOMException("tidsavbrudd", "TimeoutError"));
    expect(await runWithCallSignal(timedOut.signal, () => reader().read(parts, grant))).toEqual({ status: "unavailable", reason: "unreachable" });
    expect(fx.requests).toEqual([]);
  });
});
