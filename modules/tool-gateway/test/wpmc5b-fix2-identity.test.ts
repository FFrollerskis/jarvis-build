import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ResolutionScope } from "@jarvis/contracts";
import { InfisicalMachineIdentityProvider, ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS, StaticIdentityCredentialSource, type IdentityCredentials } from "../src/infisical-org-vault.ts";
import { FakePlatformInfisical } from "./support/fake-infisical-platform.ts";

/**
 * WP-MC5b fiksrunde 2 (T2 fra delta-reviewen, mutant D53): et innloggingssvar med et token som har UGYLDIG FORM (mellomrom, for kort, ikke en streng, null) er `identity_unavailable` OG star i den negative bufferen (5 s) som en
 * transient feil: 25 kall mot en server som svarer slik gir hoyst ett innloggingsforsok pr vindu (ikke ett pr kall), og etter vinduet provar leverandoren pa nytt. Forut var kun nettverksfeil og 5xx festet. Mot en LOKAL fake Infisical-server
 * (ekte HTTP pa loopback). Rod-forst: testen er skrevet mot mutanten (den overlevde 4f85b620 og er drept av denne). Alle verdier er sammensatt ved kjoring.
 */
const T = "tenant-a";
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
const provider = (): InfisicalMachineIdentityProvider =>
  new InfisicalMachineIdentityProvider({ baseUrl: fx.baseUrl }, new StaticIdentityCredentialSource(new Map([[`${T}/prod`, creds()], ["tenant-b/prod", creds()]])), { sleep: async () => undefined, now: () => nowMs });
const loginRequests = (): number => fx.requestsMatching("POST", /universal-auth\/login$/).length;
const DENIED = { status: "denied", code: "identity_unavailable" } as const;

describe("T2: et token med ugyldig form gir identity_unavailable og en negativ cache pa 5 s", () => {
  it.each([
    ["mellomrom i tokenet", "x y"], ["for kort (9 tegn)", "abcdefghi"], ["ikke en streng (tall)", 123456789012], ["null", null], ["tom streng", ""], ["tegn utenfor tillatt sett", "abcdefghij\nklmno"], ["over 4096 tegn", "a".repeat(4097)]
  ])("%s: ett forsok pr vindu (24 nye kall = ingen nye innlogginger), og et nytt forsok noyaktig etter vinduet", async (_name, bad) => {
    fx.loginBody = () => ({ accessToken: bad, expiresIn: 60 });
    const p = provider();
    expect(await p.acquire(scopeOf())).toEqual(DENIED);
    expect(loginRequests()).toBe(1);
    expect(p.cacheSizes()).toEqual({ tokens: 0, negative: 1 });
    for (let i = 0; i < 24; i += 1) expect(await p.acquire(scopeOf())).toEqual(DENIED);
    expect(loginRequests()).toBe(1);
    nowMs += ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS - 1;
    expect(await p.acquire(scopeOf())).toEqual(DENIED);
    expect(loginRequests()).toBe(1);
    nowMs += 1; // noyaktig vinduet: neste kall prover pa nytt (serveren svarer fortsatt feil)
    expect(await p.acquire(scopeOf())).toEqual(DENIED);
    expect(loginRequests()).toBe(2);
  });

  it("serveren som friskner til: en vellykket innlogging etter vinduet gir et grant og fjerner den negative oppforingen; vinduet gjelder kun den scope-nokkelen som feilet", async () => {
    fx.loginBody = () => ({ accessToken: "x y", expiresIn: 60 });
    const p = provider();
    expect(await p.acquire(scopeOf())).toEqual(DENIED);
    fx.loginBody = null;
    // en annen tenant er uberort av vinduet: logger inn med en gang
    expect((await p.acquire(scopeOf({ tenant_id: "tenant-b" }))).status).toBe("granted");
    expect(loginRequests()).toBe(2);
    // samme scope-nokkel: fortsatt i vinduet, ingen ny innlogging
    expect(await p.acquire(scopeOf())).toEqual(DENIED);
    expect(loginRequests()).toBe(2);
    nowMs += ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS;
    expect((await p.acquire(scopeOf())).status).toBe("granted");
    expect(loginRequests()).toBe(3);
    expect(p.cacheSizes()).toEqual({ tokens: 2, negative: 0 });
  });

  it("et gyldig token med minste lengde (10 tegn) og storste lengde (4096) godtas (grensene til formen er de samme som for den negative cachen)", async () => {
    for (const ok of ["a".repeat(10), "a".repeat(4096)]) {
      fx.reset();
      fx.clock = () => nowMs;
      fx.loginBody = () => ({ accessToken: ok, expiresIn: 60 });
      const res = await provider().acquire(scopeOf());
      expect(res.status, `lengde ${ok.length}`).toBe("granted");
    }
  });
});
