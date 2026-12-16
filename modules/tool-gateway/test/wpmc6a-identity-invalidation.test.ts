import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ResolutionScope } from "@jarvis/contracts";
import { InfisicalMachineIdentityProvider, ORG_IDENTITY_INVALIDATION_MEMORY, StaticIdentityCredentialSource, type IdentityCredentials } from "../src/infisical-org-vault.ts";
import { FakePlatformInfisical } from "./support/fake-infisical-platform.ts";

/**
 * WP-MC6a (K5 pkt. 3): `InfisicalMachineIdentityProvider.invalidateTenant` - cache-invalideringen som kjøres når en tilkobling stoppes. Mot en LOKAL fake-server (ekte HTTP på loopback): alle bufrede tokens for en tenant (og valgfritt ett miljø) fjernes og neste kall
 * logger inn på nytt, andre tenanter og miljøer er uberørt, ugyldige argumenter er en no-op uten kast, negative avslag røres ikke, og et innloggingsforsøk som pågikk da tilkoblingen ble stoppet bufres ikke. ALT mot fake-serveren er UBEKREFTET mot en ekte instans.
 */
const T = "tenant-a";
const U = "tenant-b";
let fx: FakePlatformInfisical;
let nowMs = 0;

beforeAll(async () => {
  fx = new FakePlatformInfisical();
  await fx.start();
});
afterAll(async () => {
  await fx.stop();
});
beforeEach(() => {
  fx.reset();
  nowMs = Date.parse("2026-12-01T12:00:00Z");
  fx.clock = () => nowMs;
});

const scopeOf = (over: Partial<ResolutionScope> = {}): ResolutionScope => ({ tenant_id: T, environment: "prod", job_class: "interactive", ...over });
const creds = (): IdentityCredentials => ({ clientId: fx.clientId, clientSecret: fx.clientSecret });
const source = (): StaticIdentityCredentialSource => new StaticIdentityCredentialSource(new Map([[`${T}/prod`, creds()], [`${U}/prod`, creds()], [`${T}/dev`, creds()]]));
const provider = (): InfisicalMachineIdentityProvider => new InfisicalMachineIdentityProvider({ baseUrl: fx.baseUrl }, source(), { sleep: async () => undefined, now: () => nowMs });

describe("A: invalidateTenant", () => {
  it("fjerner ALLE bufrede tokens for tenanten (alle jobbklasser og miljøer), og neste kall logger inn på nytt; andre tenanter er uberørt", async () => {
    const p = provider();
    for (const scope of [scopeOf(), scopeOf({ job_class: "background_job" }), scopeOf({ environment: "dev" }), scopeOf({ tenant_id: U })]) expect((await p.acquire(scope)).status).toBe("granted");
    expect(p.cacheSizes().tokens).toBe(4);
    expect(fx.loginCount).toBe(4);
    expect(p.invalidateTenant(T)).toBe(3);
    expect(p.cacheSizes().tokens).toBe(1);
    expect((await p.acquire(scopeOf({ tenant_id: U }))).status).toBe("granted");
    expect(fx.loginCount).toBe(4);
    expect((await p.acquire(scopeOf())).status).toBe("granted");
    expect(fx.loginCount).toBe(5);
    expect(p.invalidateTenant(T)).toBe(1);
  });

  it("kun ett miljø: de andre miljøene i samme tenant beholder sine tokens", async () => {
    const p = provider();
    await p.acquire(scopeOf());
    await p.acquire(scopeOf({ environment: "dev" }));
    expect(p.invalidateTenant(T, "dev")).toBe(1);
    expect(p.cacheSizes().tokens).toBe(1);
    await p.acquire(scopeOf());
    expect(fx.loginCount).toBe(2);
    await p.acquire(scopeOf({ environment: "dev" }));
    expect(fx.loginCount).toBe(3);
  });

  it("ugyldige argumenter og ukjent tenant er en no-op uten kast (aldri en feilmelding med innhold)", async () => {
    const p = provider();
    await p.acquire(scopeOf());
    for (const bad of ["", null, undefined, 5, {}, []]) expect(p.invalidateTenant(bad as never), String(bad)).toBe(0);
    expect(p.invalidateTenant(T, "production")).toBe(0);
    expect(p.invalidateTenant("tenant-ukjent")).toBe(0);
    expect(p.cacheSizes().tokens).toBe(1);
  });

  it("negative avslag røres ikke: en tilbakekalt identitet er fortsatt avslått i vinduet (invalidering åpner aldri noe)", async () => {
    const p = provider();
    fx.revokeTokens();
    const failing = new InfisicalMachineIdentityProvider({ baseUrl: fx.baseUrl }, new StaticIdentityCredentialSource(new Map([[`${T}/prod`, { clientId: "x", clientSecret: "y".repeat(20) }]])), { sleep: async () => undefined, now: () => nowMs });
    const first = await failing.acquire(scopeOf());
    expect(first.status).toBe("denied");
    const before = failing.cacheSizes().negative;
    expect(failing.invalidateTenant(T)).toBe(0);
    expect(failing.cacheSizes().negative).toBe(before);
    expect((await failing.acquire(scopeOf())).status).toBe("denied");
    expect(p.cacheSizes().tokens).toBe(0);
  });
});

describe("B: et innloggingsforsøk som pågår når tilkoblingen stoppes", () => {
  it("kallet som ventet får sitt svar, men tokenet bufres ikke (neste kall logger inn på nytt)", async () => {
    const p = provider();
    const pending = p.acquire(scopeOf());
    expect(p.invalidateTenant(T)).toBe(0); // ingenting bufret ennå; invalideringen huskes for innloggingen som pågår
    expect((await pending).status).toBe("granted");
    expect(p.cacheSizes().tokens).toBe(0);
    expect(fx.loginCount).toBe(1);
    expect((await p.acquire(scopeOf())).status).toBe("granted");
    expect(fx.loginCount).toBe(2);
    expect(p.cacheSizes().tokens).toBe(1);
  });

  it("en invalidering FØR innloggingen startet påvirker den ikke (tokenet bufres som vanlig), og en invalidering av en annen tenant eller et annet miljø gjør det heller ikke", async () => {
    const p = provider();
    p.invalidateTenant(T);
    nowMs += 1;
    expect((await p.acquire(scopeOf())).status).toBe("granted");
    expect(p.cacheSizes().tokens).toBe(1);
    const q = provider();
    const pending = q.acquire(scopeOf());
    q.invalidateTenant(U);
    q.invalidateTenant(T, "dev");
    expect((await pending).status).toBe("granted");
    expect(q.cacheSizes().tokens).toBe(1);
  });

  it("invalideringshalen er begrenset: et pågående forsøk som startet FØR mer enn halen ble glemt behandles konservativt (ikke bufret), mens et nytt forsøk bufres som vanlig", async () => {
    const p = provider();
    const pending = p.acquire(scopeOf());
    for (let i = 0; i < ORG_IDENTITY_INVALIDATION_MEMORY + 50; i += 1) p.invalidateTenant(`tenant-x-${i}`);
    expect((await pending).status).toBe("granted");
    expect(p.cacheSizes().tokens).toBe(0);
    expect((await p.acquire(scopeOf())).status).toBe("granted");
    expect(p.cacheSizes().tokens).toBe(1);
  });

  it("ugyldige kall (tom tenant, ukjent miljø) forbruker aldri invalideringshalen: et pågående forsøk bufres som vanlig selv etter mange slike kall", async () => {
    const p = provider();
    const pending = p.acquire(scopeOf());
    for (let i = 0; i < ORG_IDENTITY_INVALIDATION_MEMORY + 50; i += 1) {
      expect(p.invalidateTenant("")).toBe(0);
      expect(p.invalidateTenant(T, "production")).toBe(0);
    }
    expect((await pending).status).toBe("granted");
    expect(p.cacheSizes().tokens).toBe(1);
  });

  it("tellernummeret er uavhengig av klokken: to hendelser i samme millisekund er aldri uavgjort (en invalidering rett etter start hindrer bufring, en rett før gjør det ikke)", async () => {
    const p = provider();
    p.invalidateTenant(T);
    expect((await p.acquire(scopeOf())).status).toBe("granted");
    expect(p.cacheSizes().tokens).toBe(1); // samme (frosne) millisekund, men invalideringen kom FØR forsøket startet
    const q = provider();
    const pending = q.acquire(scopeOf());
    q.invalidateTenant(T);
    await pending;
    expect(q.cacheSizes().tokens).toBe(0); // invalideringen kom ETTER at forsøket startet
  });
});
