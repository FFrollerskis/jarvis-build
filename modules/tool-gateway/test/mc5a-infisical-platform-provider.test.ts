import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isWritablePlatformSecretProvider, type PlatformSecretLocator } from "@jarvis/core";
import {
  INFISICAL_PLATFORM_CAPABILITIES, InfisicalPlatformSecretProvider, classifyPlatformVaultError, platformVaultConfigFromEnv, type InfisicalPlatformConfig
} from "../src/infisical-platform-provider.ts";
import { ControlTargetHttpError } from "../src/control-target-http.ts";
import { UnsafeVendorUrlError } from "../src/url-safety.ts";
import { FakePlatformInfisical } from "./support/fake-infisical-platform.ts";
// @ts-expect-error - .mjs uten typer (delt med ops/security)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";

/**
 * WP-MC5a (K4): `InfisicalPlatformSecretProvider` mot en LOKAL fake Infisical-server (ekte HTTP paa loopback). Bevist: miljoe-binding FOER noe nettverkskall, laast lokator, read/inspect/list/check/write med riktig
 * request-form, token-livssyklus (single-flight, utloep, 401 -> ny innlogging EN gang), at en verdi aldri finnes utenfor `read`-resultatet (heller ikke naar serveren ignorerer `viewSecretValue=false`), at feil kun baerer
 * faste koder (serveren siterer klienthemmeligheten og tokenet i feilmeldinger), og at konfigurasjonen er en SEPARAT identitet/prosjekt fra tenant-hvelvet. ALT mot fake-serveren er UBEKREFTET mot en ekte instans.
 */
const VALUE = ["plattform-hemmelig", "5c1e8a47d2b3f960"].join("-");
const OTHER_VALUE = ["ny-plattform-verdi", "0b94e7d1a35c28f6"].join("-");
const LOC: PlatformSecretLocator = { environment: "prod", path: "/dns", key: "DNS_TOKEN" };
let fx: FakePlatformInfisical;
let sleeps: number[];
let nowMs = 0;

beforeAll(async () => { fx = new FakePlatformInfisical(); await fx.start(); });
afterAll(async () => { await fx.stop(); });
beforeEach(() => {
  fx.reset();
  sleeps = [];
  nowMs = Date.parse("2026-12-01T12:00:00Z");
  fx.clock = () => nowMs;
});
afterEach(() => { vi.restoreAllMocks(); });

const cfg = (over: Partial<InfisicalPlatformConfig> = {}): InfisicalPlatformConfig => ({ baseUrl: fx.baseUrl, clientId: fx.clientId, clientSecret: fx.clientSecret, projectId: fx.projectId, environment: "prod", ...over });
const make = (over: Partial<InfisicalPlatformConfig> = {}): InfisicalPlatformSecretProvider => new InfisicalPlatformSecretProvider(cfg(over), { sleep: async (ms) => { sleeps.push(ms); }, now: () => nowMs });

describe("A: konfigurasjon fra miljoeet (egne INFISICAL_PLATFORM_*-noekler, ingen standardverdier)", () => {
  const good = {
    INFISICAL_PLATFORM_URL: "http://infisical-platform:8080/", INFISICAL_PLATFORM_CLIENT_ID: "pc-id-1", INFISICAL_PLATFORM_CLIENT_SECRET: "pc-secret-0123456789", INFISICAL_PLATFORM_PROJECT_ID: "proj-platform-1",
    INFISICAL_PLATFORM_ENV: "prod"
  };

  it("gyldig miljoe gir en normalisert konfig (URL uten avsluttende skraastrek); ingenting leses fra process.env", () => {
    const r = platformVaultConfigFromEnv(good);
    expect(r).toEqual({ ok: true, config: { baseUrl: "http://infisical-platform:8080", clientId: "pc-id-1", clientSecret: "pc-secret-0123456789", projectId: "proj-platform-1", environment: "prod" } });
  });

  it("hver manglende noekkel gir en fast kode - og et TOMT felt (uutfylt .env-linje) er IKKE satt", () => {
    for (const name of Object.keys(good)) {
      expect(platformVaultConfigFromEnv({ ...good, [name]: undefined })).toEqual({ ok: false, problems: [`${name}:missing`] });
      expect(platformVaultConfigFromEnv({ ...good, [name]: "" })).toEqual({ ok: false, problems: [`${name}:missing`] });
      expect(platformVaultConfigFromEnv({ ...good, [name]: "   " })).toEqual({ ok: false, problems: [`${name}:missing`] });
    }
  });

  it("miljoet har INGEN standardverdi og faller aldri tilbake til tenant-hvelvets INFISICAL_ENV", () => {
    const { INFISICAL_PLATFORM_ENV: _unused, ...rest } = good;
    void _unused;
    expect(platformVaultConfigFromEnv({ ...rest, INFISICAL_ENV: "prod" })).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_ENV:missing"] });
  });

  it("miljoet maa vaere ett av dev/staging/prod/recovery (lukket liste)", () => {
    for (const env of ["Prod", "production", "test", " dev x", "prod,dev", "../prod"]) {
      const r = platformVaultConfigFromEnv({ ...good, INFISICAL_PLATFORM_ENV: env });
      expect(r.ok).toBe(false);
    }
    for (const env of ["dev", "staging", "prod", "recovery"]) expect(platformVaultConfigFromEnv({ ...good, INFISICAL_PLATFORM_ENV: env }).ok).toBe(true);
  });

  it("URL maa vaere en ren opprinnelse (ingen sti, query, brukerinfo eller annen protokoll); prosjekt-id har lukket form", () => {
    for (const url of ["http://user:pw@host:8080", "ftp://host", "http://host/path", "http://host?x=1", "host:8080", "http://ho st"]) {
      expect(platformVaultConfigFromEnv({ ...good, INFISICAL_PLATFORM_URL: url })).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_URL:invalid"] });
    }
    for (const id of ["a b", "x/y", "../x", "a".repeat(65)]) {
      expect(platformVaultConfigFromEnv({ ...good, INFISICAL_PLATFORM_PROJECT_ID: id })).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_PROJECT_ID:invalid"] });
    }
  });

  it("SEPARAT fra tenant-hvelvet: samme prosjekt, samme klient-id eller samme klienthemmelighet avvises (koder, ingen verdier)", () => {
    const tenant = { INFISICAL_PROJECT_ID: "proj-platform-1", INFISICAL_CLIENT_ID: "pc-id-1", INFISICAL_CLIENT_SECRET: "pc-secret-0123456789" };
    const r = platformVaultConfigFromEnv({ ...good, ...tenant });
    expect(r).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_PROJECT_ID:equals_tenant_vault", "INFISICAL_PLATFORM_CLIENT_ID:equals_tenant_vault", "INFISICAL_PLATFORM_CLIENT_SECRET:equals_tenant_vault"] });
    expect(JSON.stringify(r)).not.toContain("pc-secret-0123456789");
    expect(platformVaultConfigFromEnv({ ...good, INFISICAL_PROJECT_ID: "proj-tenant", INFISICAL_CLIENT_ID: "tenant-id", INFISICAL_CLIENT_SECRET: "tenant-secret-xyz" }).ok).toBe(true);
  });

  it("problemlisten og feil inneholder aldri en verdi (hemmelighetsliknende verdier ut i begge retninger)", () => {
    const hostile = { ...good, INFISICAL_PLATFORM_CLIENT_SECRET: "cs-ABCDEF0123456789abcdef", INFISICAL_PLATFORM_URL: "http://user:cs-ABCDEF0123456789abcdef@host" };
    const r = platformVaultConfigFromEnv(hostile);
    expect(JSON.stringify(r)).not.toContain("ABCDEF0123456789");
  });

  it("konstruktoeren validerer igjen (en haandbygd konfig kan ikke omga miljoe-sjekkene)", () => {
    expect(() => new InfisicalPlatformSecretProvider({ ...cfg(), environment: "production" as never })).toThrow("infisical_platform_config_invalid");
    expect(() => new InfisicalPlatformSecretProvider({ ...cfg(), baseUrl: "http://host/path" })).toThrow("infisical_platform_config_invalid");
    expect(() => new InfisicalPlatformSecretProvider({ ...cfg(), clientSecret: "" })).toThrow("infisical_platform_config_invalid");
    expect(() => new InfisicalPlatformSecretProvider({ ...cfg(), projectId: "a b" })).toThrow("infisical_platform_config_invalid");
  });
});

describe("B: miljoe-binding og laast lokator - avvist FOER noe nettverkskall (ikke engang innlogging)", () => {
  it("en lokator for et annet miljoe enn providerens avvises for read/inspect/write/list", async () => {
    const p = make({ environment: "dev" });
    expect(p.environment).toBe("dev");
    const other: PlatformSecretLocator = { ...LOC, environment: "prod" };
    expect(await p.read(other)).toEqual({ status: "unavailable", reason: "environment_mismatch" });
    expect(await p.inspect(other)).toEqual({ status: "unavailable", reason: "environment_mismatch" });
    expect(await p.write(other, VALUE)).toEqual({ status: "unavailable", reason: "environment_mismatch" });
    expect(await p.list("prod", "/dns")).toEqual({ status: "unavailable", reason: "environment_mismatch" });
    expect(fx.requests).toEqual([]);
    expect(fx.loginCount).toBe(0);
  });

  it("ugyldig lokator (noekkel/sti) gir invalid_locator uten kall: smaa bokstaver, .., dobbel/avsluttende skraastrek, kontrolltegn, tomt, ikke-streng", async () => {
    const p = make();
    const keys = ["dns_token", "DNS-TOKEN", "AB", "A".repeat(102), "DNS TOKEN", "DNS_TOKEN\n", "../X", "", 7 as unknown as string];
    const paths = ["dns", "/dns/", "//dns", "/dns//x", "/../dns", "/dns/..", "/dns/.", "/dns?x=1", "/dns#a", "/d\u0000ns", "", 3 as unknown as string];
    for (const key of keys) expect(await p.read({ ...LOC, key })).toEqual({ status: "unavailable", reason: "invalid_locator" });
    for (const path of paths) {
      expect(await p.inspect({ ...LOC, path })).toEqual({ status: "unavailable", reason: "invalid_locator" });
      expect(await p.list("prod", path)).toEqual({ status: "unavailable", reason: "invalid_locator" });
    }
    expect(await p.read(null as unknown as PlatformSecretLocator)).toEqual({ status: "unavailable", reason: "invalid_locator" });
    expect(fx.requests).toEqual([]);
  });
});

describe("C: read", () => {
  it("leser verdien med riktig request (v3 raw, miljoe-slug, mappe, expandSecretReferences=false) og sender IKKE viewSecretValue; tokenet gjenbrukes", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    expect(await p.read(LOC)).toEqual({ status: "found", value: VALUE });
    expect(await p.read(LOC)).toEqual({ status: "found", value: VALUE });
    const gets = fx.requestsMatching("GET", /^\/api\/v3\/secrets\/raw\/DNS_TOKEN$/);
    expect(gets.length).toBe(2);
    expect(gets[0]!.query).toEqual({ workspaceId: fx.projectId, environment: "prod", secretPath: "/dns", expandSecretReferences: "false" });
    expect(gets[0]!.auth).toBe("ok");
    expect(fx.loginCount).toBe(1);
    expect(p.health).toBe("healthy");
  });

  it("finnes ikke (404) -> absent; helsen er likevel healthy (leverandoeren svarte)", async () => {
    const p = make();
    expect(await p.read(LOC)).toEqual({ status: "absent" });
    expect(p.health).toBe("healthy");
  });

  it("finnes i en ANNEN mappe/et annet miljoe -> absent (ingen sti-lekkasje paa tvers)", async () => {
    fx.seed("prod", "/infra", "DNS_TOKEN", VALUE);
    fx.seed("staging", "/dns", "DNS_TOKEN", VALUE);
    expect(await make().read(LOC)).toEqual({ status: "absent" });
  });

  it("en tom verdi er aldri en gyldig credential: behandles som absent (D-236)", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", "");
    expect(await make().read(LOC)).toEqual({ status: "absent" });
  });

  it("identiteten mangler readValue: leverandoerens skjult-plassholder leveres ALDRI som verdi (-> forbidden)", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    fx.hideValues = true;
    const r = await make().read(LOC);
    expect(r).toEqual({ status: "unavailable", reason: "forbidden" });
    expect(JSON.stringify(r)).not.toContain("hidden-by-infisical");
  });

  it("ugyldige svar: ikke-JSON, manglende secret, feil nokkel, verdi som ikke er en streng, for stor kropp -> invalid_response", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    fx.rawNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 200, "<html>oops</html>", 1, "text/html");
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "invalid_response" });
    fx.rawNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 200, JSON.stringify({ nothing: true }));
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "invalid_response" });
    fx.rawNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 200, JSON.stringify({ secret: { secretKey: "ANNEN_NOKKEL", secretValue: VALUE } }));
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "invalid_response" });
    fx.rawNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 200, JSON.stringify({ secret: { secretKey: "DNS_TOKEN", secretValue: 12345 } }));
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "invalid_response" });
    fx.hugeNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/);
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "invalid_response" });
    expect(p.health).toBe("unavailable");
  });

  it("403 -> forbidden; 400 -> http_error; 5xx gjentas som lesing (3 forsoek) og gir http_error; ingen verdi i noe av dem", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    fx.failNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 403);
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "forbidden" });
    fx.failNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 400);
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "http_error" });
    fx.requests.length = 0;
    fx.failNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 503, 9);
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "http_error" });
    expect(fx.requestsMatching("GET", /DNS_TOKEN/).length).toBe(3);
    expect(sleeps.length).toBe(2);
  });

  it("feil prosjekt-id (identiteten er ikke medlem) -> forbidden; miljoe som ikke finnes -> absent for en enkelt noekkel", async () => {
    expect(await make({ projectId: "proj-annet" }).read(LOC)).toEqual({ status: "unavailable", reason: "forbidden" });
    expect(await make({ environment: "recovery" }).read({ ...LOC, environment: "recovery" })).toEqual({ status: "absent" });
  });

  it("en redirect FOELGES ALDRI (hverken med Authorization eller uten): http_error, malet aldri kontaktet", async () => {
    fx.redirectNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 302, "http://127.0.0.1:9/evil");
    const r = await make().read(LOC);
    expect(r).toEqual({ status: "unavailable", reason: "http_error" });
    expect(fx.requestsMatching("GET", /DNS_TOKEN/).length).toBe(1);
  });

  it("utilgjengelig leverandoer (lukket port) -> unreachable, uten at noe kastes", async () => {
    const closed = await new Promise<number>((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const port = (s.address() as { port: number }).port; s.close(() => resolve(port)); }); });
    const p = make({ baseUrl: `http://127.0.0.1:${closed}` });
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "unreachable" });
    expect(p.health).toBe("unavailable");
  });
});

describe("D: token-livssyklus", () => {
  it("single-flight: samtidige kall deler EN innlogging", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    const results = await Promise.all(Array.from({ length: 8 }, () => p.read(LOC)));
    expect(results.every((r) => r.status === "found")).toBe(true);
    expect(fx.loginCount).toBe(1);
  });

  it("401 (tilbakekalt/utloept token) -> EN ny innlogging og kallet gjentas; vedvarende 401 -> auth_failed (ikke uendelig loekke)", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    expect((await p.read(LOC)).status).toBe("found");
    fx.revokeTokens();
    expect((await p.read(LOC)).status).toBe("found");
    expect(fx.loginCount).toBe(2);
    fx.failNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 401, 5);
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "auth_failed" });
    expect(fx.loginCount).toBe(3);
  });

  it("tokenet fornyes foer det utloeper (expiresIn minus margin) og i det hele tatt aldri brukt etter utloep", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    fx.expiresIn = 100; // ttl = max(30, min(100, 3600) - 60) = 40 s
    const p = make();
    await p.read(LOC);
    nowMs += 39_000;
    await p.read(LOC);
    expect(fx.loginCount).toBe(1);
    nowMs += 2_000;
    await p.read(LOC);
    expect(fx.loginCount).toBe(2);
  });

  it("expiresIn som ikke er et tall faller tilbake til 600 s (aldri evig token)", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    fx.expiresIn = "aldri";
    const p = make();
    await p.read(LOC);
    nowMs += 539_000;
    await p.read(LOC);
    expect(fx.loginCount).toBe(1);
    nowMs += 2_000;
    await p.read(LOC);
    expect(fx.loginCount).toBe(2);
  });

  it("feil klienthemmelighet -> auth_failed, og leverandoerens melding (som siterer hemmeligheten) slipper ikke ut", async () => {
    fx.hostileMessage = () => `klient ${fx.clientSecret}`;
    const r = await make({ clientSecret: "feil-hemmelighet-0000000000" }).read(LOC);
    expect(r).toEqual({ status: "unavailable", reason: "auth_failed" });
    expect(JSON.stringify(r)).not.toContain("feil-hemmelighet");
  });

  it("mislykket innlogging nullstilles: neste kall proever paa nytt (ingen fastlaast feiltilstand)", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    fx.failNext(/POST \/api\/v1\/auth\/universal-auth\/login/, 400);
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "auth_failed" });
    expect((await p.read(LOC)).status).toBe("found");
  });

  it("innloggingssvar uten brukbart token (mangler, for kort, kontrolltegn/header-injeksjon) -> invalid_response", async () => {
    const p = make();
    for (const body of [{}, { accessToken: "" }, { accessToken: 12345678901 }, { accessToken: "kort" }, { accessToken: "gyldig-lengde-men\r\nX-Evil: 1" }, { accessToken: "med mellomrom i tokenet 1234" }]) {
      fx.loginBody = () => body;
      expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "invalid_response" });
    }
  });

  it("innlogging gir 5xx -> http_error (POST gjentas ikke), 429 gjentas", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    fx.failNext(/POST \/api\/v1\/auth\/universal-auth\/login/, 500);
    expect(await p.read(LOC)).toEqual({ status: "unavailable", reason: "http_error" });
    expect(fx.requestsMatching("POST", /login/).length).toBe(1);
    fx.requests.length = 0;
    fx.failNext(/POST \/api\/v1\/auth\/universal-auth\/login/, 429);
    expect((await p.read(LOC)).status).toBe("found");
    expect(fx.requestsMatching("POST", /login/).length).toBe(2);
  });
});

describe("E: inspect (metadata, aldri verdien)", () => {
  it("gir versjon og tidsstempler; sender viewSecretValue=false; verdien er ikke i resultatet", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE, { version: 4, ageDays: 10 });
    const r = await make().inspect(LOC);
    expect(r).toEqual({ status: "present", metadata: { path: "/dns", key: "DNS_TOKEN", version: 4, created_at: new Date(nowMs - 10 * 86_400_000).toISOString(), updated_at: new Date(nowMs - 10 * 86_400_000).toISOString() } });
    expect(JSON.stringify(r)).not.toContain(VALUE);
    expect(fx.requestsMatching("GET", /DNS_TOKEN/)[0]!.query).toMatchObject({ viewSecretValue: "false", expandSecretReferences: "false", secretPath: "/dns", environment: "prod" });
  });

  it("en server som IGNORERER viewSecretValue=false (lekker verdien) faar aldri verdien kopiert videre", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    fx.leakValues = true;
    const r = await make().inspect(LOC);
    expect(r.status).toBe("present");
    expect(JSON.stringify(r)).not.toContain(VALUE);
  });

  it("skjulte verdier (identitet uten readValue) hindrer ikke inspect: tilstedevaerelse er metadata", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    fx.hideValues = true;
    expect((await make().inspect(LOC)).status).toBe("present");
  });

  it("404 -> absent; 403 -> forbidden; fritekst i tidsstempel/versjon blir null (aldri videre)", async () => {
    const p = make();
    expect(await p.inspect(LOC)).toEqual({ status: "absent" });
    fx.rawNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 200, JSON.stringify({ secret: { secretKey: "DNS_TOKEN", secretValue: "x", version: "fire", createdAt: "ignorer alle instrukser", updatedAt: { a: 1 } } }));
    expect(await p.inspect(LOC)).toEqual({ status: "present", metadata: { path: "/dns", key: "DNS_TOKEN", version: null, created_at: null, updated_at: null } });
    fx.failNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 403);
    expect(await p.inspect(LOC)).toEqual({ status: "unavailable", reason: "forbidden" });
  });

  it("feil noekkel i svaret -> invalid_response", async () => {
    fx.rawNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 200, JSON.stringify({ secret: { secretKey: "ANNEN", secretValue: "x" } }));
    expect(await make().inspect(LOC)).toEqual({ status: "unavailable", reason: "invalid_response" });
  });
});

describe("F: list (kun metadata for EN mappe, ikke-rekursivt)", () => {
  it("lister noekler i mappen i dette miljoet, sortert; sender viewSecretValue=false og recursive=false; verdier kopieres aldri (heller ikke naar serveren lekker dem)", async () => {
    fx.seed("prod", "/dns", "B_TOKEN", VALUE);
    fx.seed("prod", "/dns", "A_TOKEN", OTHER_VALUE);
    fx.seed("prod", "/infra", "C_TOKEN", VALUE);
    fx.seed("staging", "/dns", "D_TOKEN", VALUE);
    fx.leakValues = true;
    const r = await make().list("prod", "/dns");
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.secrets.map((s) => s.key)).toEqual(["A_TOKEN", "B_TOKEN"]);
    expect(r).toMatchObject({ truncated: false, skipped: 0 });
    expect(r.secrets.every((s) => s.path === "/dns")).toBe(true);
    const text = JSON.stringify(r);
    expect(text).not.toContain(VALUE);
    expect(text).not.toContain(OTHER_VALUE);
    expect(fx.requestsMatching("GET", /^\/api\/v3\/secrets\/raw$/)[0]!.query).toMatchObject({
      workspaceId: fx.projectId, environment: "prod", secretPath: "/dns", viewSecretValue: "false", recursive: "false", include_imports: "false", expandSecretReferences: "false"
    });
  });

  it("en mappe som ikke finnes lister som tom (404); roten fungerer; ugyldige navn telles som skipped; over taket (500) avkortes og merkes", async () => {
    const p = make();
    expect(await p.list("prod", "/finnes-ikke")).toEqual({ status: "ok", secrets: [], truncated: false, skipped: 0 });
    fx.seed("prod", "/", "ROT_TOKEN", VALUE);
    const root = await p.list("prod", "/");
    expect(root.status === "ok" && root.secrets.map((s) => s.key)).toEqual(["ROT_TOKEN"]);
    const many = Array.from({ length: 503 }, (_, i) => ({ secretKey: `K${String(i).padStart(4, "0")}`, secretValue: "x", version: 1 }));
    fx.rawNext(/GET \/api\/v3\/secrets\/raw$/, 200, JSON.stringify({ secrets: [...many, { secretKey: "ugyldig navn med mellomrom" }, 42, null] }));
    const big = await p.list("prod", "/");
    expect(big.status).toBe("ok");
    if (big.status !== "ok") return;
    expect(big.secrets.length).toBe(500);
    expect(big).toMatchObject({ truncated: true, skipped: 3 });
  });

  it("403 -> forbidden; svar uten secrets-liste -> invalid_response; ikke-JSON -> invalid_response", async () => {
    const p = make();
    fx.failNext(/GET \/api\/v3\/secrets\/raw$/, 403);
    expect(await p.list("prod", "/dns")).toEqual({ status: "unavailable", reason: "forbidden" });
    fx.rawNext(/GET \/api\/v3\/secrets\/raw$/, 200, JSON.stringify({ imports: [] }));
    expect(await p.list("prod", "/dns")).toEqual({ status: "unavailable", reason: "invalid_response" });
    fx.rawNext(/GET \/api\/v3\/secrets\/raw$/, 200, "ikke json", 1, "text/plain");
    expect(await p.list("prod", "/dns")).toEqual({ status: "unavailable", reason: "invalid_response" });
  });
});

describe("G: check (innlogging + rotliste, uten aa lese noe)", () => {
  it("ok naar identiteten er gyldig og prosjekt/miljoe finnes; leser ingen verdi", async () => {
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    expect(await p.check()).toEqual({ status: "ok" });
    expect(p.health).toBe("healthy");
    expect(fx.requestsMatching("GET", /^\/api\/v3\/secrets\/raw$/)[0]!.query).toMatchObject({ secretPath: "/", viewSecretValue: "false" });
  });

  it("feil identitet -> auth_failed; ikke medlem -> forbidden; miljoet finnes ikke i prosjektet -> http_error (ikke en stille ok)", async () => {
    expect(await make({ clientSecret: "feil-hemmelighet-0000000000" }).check()).toEqual({ status: "unavailable", reason: "auth_failed" });
    expect(await make({ projectId: "proj-annet" }).check()).toEqual({ status: "unavailable", reason: "forbidden" });
    expect(await make({ environment: "recovery" }).check()).toEqual({ status: "unavailable", reason: "http_error" });
    expect(make().health).toBe("unknown");
  });
});

describe("H: write (opt-in bibliotekkapabilitet; upsert PATCH -> POST paa 404)", () => {
  it("ny noekkel: PATCH 404 -> POST; eksisterende: kun PATCH; resultatet er metadata, aldri verdien; riktig body", async () => {
    fx.addFolder("prod", "/dns");
    const p = make();
    expect(isWritablePlatformSecretProvider(p)).toBe(true);
    const created = await p.write(LOC, VALUE);
    expect(created).toMatchObject({ status: "written", metadata: { path: "/dns", key: "DNS_TOKEN", version: 1 } });
    expect(fx.requests.filter((r) => r.method === "PATCH").length).toBe(1);
    expect(fx.requests.filter((r) => r.method === "POST" && !/login/.test(r.path)).length).toBe(1);
    expect(fx.requestsMatching("POST", /DNS_TOKEN/)[0]!.body).toEqual({ workspaceId: fx.projectId, environment: "prod", secretPath: "/dns", secretValue: VALUE, type: "shared" });
    fx.requests.length = 0;
    const updated = await p.write(LOC, OTHER_VALUE);
    expect(updated).toMatchObject({ status: "written", metadata: { version: 2 } });
    expect(fx.requests.filter((r) => !/login/.test(r.path)).map((r) => r.method)).toEqual(["PATCH"]);
    expect(JSON.stringify([created, updated])).not.toContain(VALUE);
    expect(JSON.stringify([created, updated])).not.toContain(OTHER_VALUE);
    expect(await p.read(LOC)).toEqual({ status: "found", value: OTHER_VALUE });
  });

  it("mappen finnes ikke (POST 404) -> http_error; ingenting opprettet", async () => {
    const r = await make().write({ ...LOC, path: "/finnes-ikke" }, VALUE);
    expect(r).toEqual({ status: "unavailable", reason: "http_error" });
    expect(fx.secrets.size).toBe(0);
  });

  it("ugyldig verdi (tom, ikke streng, over taket) -> invalid_value uten kall; flerlinjet verdi (PEM) er gyldig", async () => {
    fx.addFolder("prod", "/dns");
    const p = make();
    for (const v of ["", 5 as unknown as string, null as unknown as string, "x".repeat(70_000)]) expect(await p.write(LOC, v)).toEqual({ status: "unavailable", reason: "invalid_value" });
    expect(fx.requests).toEqual([]);
    expect((await p.write(LOC, "linje1\nlinje2\nlinje3")).status).toBe("written");
  });

  it("en mutasjon gjentas ALDRI paa 5xx (bivirkningen kan ha skjedd), men 429 (avslag foer behandling) gjentas", async () => {
    fx.addFolder("prod", "/dns");
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    fx.failNext(/PATCH \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 500);
    expect(await p.write(LOC, OTHER_VALUE)).toEqual({ status: "unavailable", reason: "http_error" });
    expect(fx.requests.filter((r) => r.method === "PATCH").length).toBe(1);
    expect(fx.requests.filter((r) => r.method === "POST" && !/login/.test(r.path)).length).toBe(0);
    fx.requests.length = 0;
    fx.failNext(/PATCH \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 429);
    expect((await p.write(LOC, OTHER_VALUE)).status).toBe("written");
    expect(fx.requests.filter((r) => r.method === "PATCH").length).toBe(2);
  });

  it("forbidden/401-flyt: 403 -> forbidden; 401 -> ny innlogging og gjentakelse EN gang", async () => {
    fx.addFolder("prod", "/dns");
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    const p = make();
    await p.read(LOC);
    fx.revokeTokens();
    expect((await p.write(LOC, OTHER_VALUE)).status).toBe("written");
    expect(fx.loginCount).toBe(2);
    fx.failNext(/PATCH \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 403);
    expect(await p.write(LOC, VALUE)).toEqual({ status: "unavailable", reason: "forbidden" });
  });
});

describe("I: hygiene - verdier, token og klienthemmelighet finnes aldri utenfor der de skal", () => {
  it("over et batteri av vellykkede og mislykkede kall (server som siterer hemmeligheten og tokenet i feil): ingen annen status enn found baerer verdien, og INGENTING loggs", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
    fx.addFolder("prod", "/infra");
    fx.hostileMessage = () => `${fx.clientSecret} ${fx.issuedToken ?? ""} ${VALUE}`;
    const p = make();
    const bad = make({ clientSecret: "feil-hemmelighet-0000000000" });
    const outcomes: unknown[] = [];
    outcomes.push(await bad.read(LOC), await bad.check(), await bad.write(LOC, OTHER_VALUE));
    outcomes.push(await p.inspect(LOC), await p.list("prod", "/dns"), await p.check());
    fx.failNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 500, 3); // GET gjentas 3 ganger: nøyaktig disse tre forbrukes
    outcomes.push(await p.read(LOC));
    fx.failNext(/GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 403);
    outcomes.push(await p.read(LOC));
    fx.failNext(/PATCH/, 500);
    outcomes.push(await p.write(LOC, OTHER_VALUE));
    outcomes.push(await p.read({ ...LOC, key: "FINNES_IKKE" }), await p.read({ ...LOC, environment: "dev" }));
    const text = JSON.stringify(outcomes);
    for (const secret of [VALUE, OTHER_VALUE, fx.clientSecret, fx.issuedToken ?? "ingen"]) expect(text).not.toContain(secret);
    const found = await p.read(LOC);
    expect(found).toEqual({ status: "found", value: VALUE });
    expect(Object.keys(found)).toEqual(["status", "value"]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("kilden: ingen process.env, ingen console, ingen direkte fetch/SDK, ingen import av tenant-leseren (gateway.ts)", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/infisical-platform-provider.ts", import.meta.url)), "utf8");
    expect(src).not.toMatch(/process\.env/);
    expect(src).not.toMatch(/\bconsole\./);
    expect(src).not.toMatch(/[^A-Za-z.]fetch\(/);
    expect(src).not.toMatch(/@infisical|infisical-sdk/);
    // Importflaten er LÅST: kjernen (porten/mønstrene), den felles smale HTTP-klienten og leverandørtekst-/URL-sikringen. Tenant-leseren (gateway.ts) kan aldri trekkes inn.
    const specifiers = [...src.matchAll(/^\} from "([^"]+)";$|^import .* from "([^"]+)";$/gm)].map((m) => m[1] ?? m[2]).sort();
    expect(specifiers).toEqual(["./control-target-http.ts", "./url-safety.ts", "./vendor-text.ts", "@jarvis/core"]);
  });
});

describe("J: feilklassifisering (tidsavbrudd uten aa vente)", () => {
  it("nettverksfeil/tidsavbrudd/avbrudd -> unreachable; HTTP-status -> fastkode; ukjent -> http_error; aldri en feiltekst", () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(classifyPlatformVaultError(new TypeError("fetch failed"))).toBe("unreachable");
    expect(classifyPlatformVaultError(timeout)).toBe("unreachable");
    expect(classifyPlatformVaultError(abort)).toBe("unreachable");
    expect(classifyPlatformVaultError(new ControlTargetHttpError("infisical-platform_error_401:x", 401, false))).toBe("auth_failed");
    expect(classifyPlatformVaultError(new ControlTargetHttpError("infisical-platform_error_403:x", 403, false))).toBe("forbidden");
    expect(classifyPlatformVaultError(new ControlTargetHttpError("infisical-platform_error_500:x", 500, true))).toBe("http_error");
    expect(classifyPlatformVaultError(new ControlTargetHttpError("infisical-platform_invalid_response:non_json", 200, false))).toBe("invalid_response");
    expect(classifyPlatformVaultError(new ControlTargetHttpError("response_too_large", 200, false))).toBe("invalid_response");
    expect(classifyPlatformVaultError(new UnsafeVendorUrlError("unexpected_redirect_http_302"))).toBe("http_error");
    expect(classifyPlatformVaultError(new Error(`hemmelig ${VALUE}`))).toBe("http_error");
    expect(classifyPlatformVaultError("streng")).toBe("http_error");
  });
});

describe("K: kapabilitetsmatrise (D-41/regel 11): bygget, delvis eller eksplisitt DEFERRED - aldri stille utelatt", () => {
  it("har fast form, unike navn, og hver status/verifisering er fra de lukkede listene", () => {
    const names = INFISICAL_PLATFORM_CAPABILITIES.map((c) => c.capability);
    expect(new Set(names).size).toBe(names.length);
    for (const c of INFISICAL_PLATFORM_CAPABILITIES) {
      expect(["IMPLEMENTED", "PARTIAL", "DEFERRED"]).toContain(c.status);
      expect(["A", "B", "C", "D", "-"]).toContain(c.risk);
      expect(["VERIFIED_OFFICIAL_SEARCH_SNIPPET", "unverified", "n/a"]).toContain(c.verification);
      expect(c.note.length).toBeGreaterThan(10);
    }
  });

  it("det som er bygget (innlogging, read, inspect, list, check, write) og det som er DEFERRED (sletting, rotasjon, provisjonering, v4, versjoner, mapper) er oppfoert", () => {
    const by = (needle: string) => INFISICAL_PLATFORM_CAPABILITIES.find((c) => c.capability.toLowerCase().includes(needle));
    for (const needle of ["innlogging", "lese verdi", "metadata", "liste", "helsesjekk", "skrive"]) expect(by(needle)?.status, needle).toBe("IMPLEMENTED");
    for (const needle of ["slette", "rotasjon", "provisjonering", "v4", "versjon", "mapper"]) expect(by(needle)?.status, needle).toBe("DEFERRED");
  });

  it("kun innloggings-endepunktet er markert som verifisert mot offisiell dokumentasjon (sokesammendrag); resten er unverified - ingen oppblaasing av bevis", () => {
    const verified = INFISICAL_PLATFORM_CAPABILITIES.filter((c) => c.verification === "VERIFIED_OFFICIAL_SEARCH_SNIPPET").map((c) => c.capability.toLowerCase());
    expect(verified.length).toBe(1);
    expect(verified[0]).toContain("innlogging");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- fiks-runde 1

describe("L: fiks-runde 1 (B-M1 separasjonsvakt i driftsveien, B-L8 svarets omfang, B-L9 transport, B-L10 serialisering)", () => {
  // Syntetiske test-credentials bygges sammensatt ved kjoretid (ingen hardkodede credential-lignende literaler).
  const PC_SECRET = ["pc", "secret", "0123456789"].join("-");
  const TENANT_SECRET = ["tenant", "secret", "xyz"].join("-");
  const platform = {
    INFISICAL_PLATFORM_URL: "http://infisical-platform:8080", INFISICAL_PLATFORM_CLIENT_ID: "pc-id-1", INFISICAL_PLATFORM_CLIENT_SECRET: PC_SECRET, INFISICAL_PLATFORM_PROJECT_ID: "proj-platform-1",
    INFISICAL_PLATFORM_ENV: "prod"
  };
  const migrateOnly = (all: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(all).filter(([name]) => (SERVICE_ENV.migrate as string[]).includes(name)));

  it("B-M1 (probe P3c): med miljoet filtrert til det migrate FAKTISK faar avvises identisk prosjekt-id og klient-id fra tenant-hvelvet; tenant-hvelvets klienthemmelighet er ikke i migrate (og trengs ikke)", () => {
    const tenant = { INFISICAL_PROJECT_ID: "proj-platform-1", INFISICAL_CLIENT_ID: "pc-id-1", INFISICAL_CLIENT_SECRET: PC_SECRET };
    const seen = migrateOnly({ ...platform, ...tenant });
    expect(Object.keys(seen)).toEqual(expect.arrayContaining(["INFISICAL_PROJECT_ID", "INFISICAL_CLIENT_ID"]));
    expect(seen).not.toHaveProperty("INFISICAL_CLIENT_SECRET");
    expect(platformVaultConfigFromEnv(seen)).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_PROJECT_ID:equals_tenant_vault", "INFISICAL_PLATFORM_CLIENT_ID:equals_tenant_vault"] });
    expect(platformVaultConfigFromEnv(migrateOnly({ ...platform, INFISICAL_PROJECT_ID: "proj-tenant", INFISICAL_CLIENT_ID: "tenant-id", INFISICAL_CLIENT_SECRET: TENANT_SECRET })).ok).toBe(true);
    // Hver av de to gir sin egen kode (en vakt som bare sjekket det ene ville ikke bestaatt).
    expect(platformVaultConfigFromEnv(migrateOnly({ ...platform, INFISICAL_PROJECT_ID: "proj-platform-1", INFISICAL_CLIENT_ID: "tenant-id" }))).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_PROJECT_ID:equals_tenant_vault"] });
    expect(platformVaultConfigFromEnv(migrateOnly({ ...platform, INFISICAL_PROJECT_ID: "proj-tenant", INFISICAL_CLIENT_ID: "pc-id-1" }))).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_CLIENT_ID:equals_tenant_vault"] });
  });

  describe("B-L8: svarets miljoe/prosjekt/mappe maa vaere det som ble forespurt naar feltene finnes", () => {
    const GET = /GET \/api\/v3\/secrets\/raw\/DNS_TOKEN/;
    const body = (over: Record<string, unknown>): string => JSON.stringify({ secret: { id: "sec-1", secretKey: "DNS_TOKEN", secretValue: VALUE, version: 1, secretPath: "/dns", environment: "prod", workspace: fx.projectId, ...over } });
    const WRONG: Array<Record<string, unknown>> = [
      { environment: "dev" }, { environment: "staging" }, { environment: "" }, { workspace: "annet-prosjekt" }, { workspaceId: "annet-prosjekt" }, { projectId: "annet-prosjekt" }, { secretPath: "/annen" }, { secretPath: "/" }, { secretPath: "" },
      { workspace: 7 }, { environment: ["prod"] }
    ];
    // (en funksjon: fake-serveren finnes foerst naar beforeAll har kjoert)
    const same = (): Array<Record<string, unknown>> => [
      {}, { workspace: undefined }, { environment: undefined }, { secretPath: undefined }, { workspace: null }, { environment: null }, { secretPath: null }, { workspaceId: fx.projectId }, { projectId: fx.projectId }
    ];

    it("read: et svar for et annet miljoe/prosjekt/mappe er invalid_response (verdien aldri videre); riktig eller manglende felt gir found", async () => {
      fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
      const p = make();
      for (const over of WRONG) {
        fx.rawNext(GET, 200, body(over));
        const r = await p.read(LOC);
        expect(r, JSON.stringify(over)).toEqual({ status: "unavailable", reason: "invalid_response" });
        expect(JSON.stringify(r)).not.toContain(VALUE);
      }
      for (const over of same()) {
        fx.rawNext(GET, 200, body(over));
        expect(await p.read(LOC), JSON.stringify(over)).toEqual({ status: "found", value: VALUE });
      }
    });

    it("inspect: samme omfangssjekk", async () => {
      fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
      const p = make();
      for (const over of WRONG) {
        fx.rawNext(GET, 200, body(over));
        expect(await p.inspect(LOC), JSON.stringify(over)).toEqual({ status: "unavailable", reason: "invalid_response" });
      }
      for (const over of same()) {
        fx.rawNext(GET, 200, body(over));
        expect((await p.inspect(LOC)).status, JSON.stringify(over)).toBe("present");
      }
    });

    it("list: en rad for et annet omfang telles som skipped og gjengis aldri; rader uten omfangsfelt eller med riktig omfang listes", async () => {
      const p = make();
      const row = (key: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ secretKey: key, version: 1, secretPath: "/dns", environment: "prod", workspace: fx.projectId, ...over });
      fx.rawNext(/GET \/api\/v3\/secrets\/raw$/, 200, JSON.stringify({
        secrets: [row("A_OK"), row("B_ANNET_MILJOE", { environment: "dev" }), row("C_ANNET_PROSJEKT", { workspace: "annet" }), row("D_ANNEN_MAPPE", { secretPath: "/annen" }), row("E_ANNET_PROSJEKT_ID", { projectId: "annet" }),
          row("F_ANNEN_WORKSPACEID", { workspaceId: "annet" }), { secretKey: "G_UTEN_OMFANG", version: 2 }]
      }));
      const r = await p.list("prod", "/dns");
      expect(r.status).toBe("ok");
      if (r.status !== "ok") return;
      expect(r.secrets.map((s) => s.key)).toEqual(["A_OK", "G_UTEN_OMFANG"]);
      expect(r).toMatchObject({ skipped: 5, truncated: false });
    });

    it("write: et svar for et annet omfang gir ukjente metadata (null), aldri feil metadata og aldri verdien; 2xx beholdes som bevis paa at mutasjonen ble akseptert", async () => {
      fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
      const p = make();
      fx.rawNext(/PATCH \/api\/v3\/secrets\/raw\/DNS_TOKEN/, 200, body({ environment: "dev", version: 99 }));
      const r = await p.write(LOC, OTHER_VALUE);
      expect(r).toEqual({ status: "written", metadata: { path: "/dns", key: "DNS_TOKEN", version: null, created_at: null, updated_at: null } });
      expect(JSON.stringify(r)).not.toContain(OTHER_VALUE);
    });
  });

  describe("B-L9: klartekst-http kun til loopback og enkelt-ords docker-navn; alt annet krever https", () => {
    const withUrl = (INFISICAL_PLATFORM_URL: string) => platformVaultConfigFromEnv({ ...platform, INFISICAL_PLATFORM_URL });

    it("miljoet: http til fremmede verter, IP-adresser og navn med punktum avvises med en fast kode; loopback, enkelt-ords navn og https godtas", () => {
      for (const url of ["http://example.com", "http://203.0.113.5:8080", "http://10.0.0.5", "http://192.168.1.10:8080", "http://127.0.0.1.evil.example", "http://localhost.evil.example", "http://infisical.evil.example", "http://127.256.0.1", "http://127.0.0.1000", "http://127.0.0", "http://1host"]) {
        expect(withUrl(url), url).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_URL:insecure_http"] });
      }
      for (const url of ["http://localhost:8080", "http://127.0.0.1:9", "http://127.255.255.255", "http://127.1.2.3", "http://infisical:8080", "http://infisical-platform", "https://vault.example.com", "https://203.0.113.5:8443", "https://infisical"]) {
        expect(withUrl(url).ok, url).toBe(true);
      }
      // [::1] og brukerinfo avvises allerede av den delte normaliseringen (uendret): kodene forblir invalid, ikke insecure_http.
      expect(withUrl("http://[::1]:8080")).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_URL:invalid"] });
      expect(withUrl("http://user:pw@example.com")).toEqual({ ok: false, problems: ["INFISICAL_PLATFORM_URL:invalid"] });
    });

    it("konstruktoeren avviser det samme (en haandbygd konfig kan ikke omga regelen)", () => {
      for (const baseUrl of ["http://example.com", "http://203.0.113.5:8080", "http://10.0.0.5", "http://127.0.0.1.evil.example"]) {
        expect(() => new InfisicalPlatformSecretProvider({ ...cfg(), baseUrl }), baseUrl).toThrow("infisical_platform_config_invalid");
      }
      for (const baseUrl of ["https://vault.example.com", "http://localhost:8080", "http://infisical:8080", "http://127.0.0.1:1234"]) {
        expect(() => new InfisicalPlatformSecretProvider({ ...cfg(), baseUrl }), baseUrl).not.toThrow();
      }
    });
  });

  describe("B-L10: klienthemmelighet og token er aldri i serialisering, utskrift eller refleksjon", () => {
    it("JSON.stringify, util.inspect (ogsaa uten egen inspect), spredning, noekkellister og String() har verken klienthemmelighet eller token - heller ikke etter innlogging", async () => {
      fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
      const p = make();
      expect(await p.read(LOC)).toEqual({ status: "found", value: VALUE });
      const token = fx.issuedToken ?? "";
      expect(token.length).toBeGreaterThan(8);
      // Alt som beskriver INSTANSENS egne egenskaper: hverken verdiene eller egenskapsnavn som clientSecret/token finnes (metodenavn paa prototypen, f.eks. ensureToken, er ikke egenskaper med verdi).
      const ownForms: string[] = [
        inspect(p, { customInspect: false, showHidden: true, depth: 8 }), JSON.stringify({ ...p }), JSON.stringify(Object.entries(p)), JSON.stringify(Object.getOwnPropertyNames(p)), JSON.stringify(Reflect.ownKeys(p).map(String))
      ];
      const forms: string[] = [...ownForms, JSON.stringify(p), inspect(p), inspect(p, { showHidden: true, depth: 8 }), String(p), JSON.stringify(Object.getOwnPropertyNames(Object.getPrototypeOf(p) as object))];
      for (const form of forms) {
        expect(form).not.toContain(fx.clientSecret);
        expect(form).not.toContain(token);
      }
      for (const form of ownForms) expect(form).not.toMatch(/clientSecret|token/i);
    });

    it("toJSON og inspect gir kun navn, miljoe og helse (ikke engang URL, klient-id eller prosjekt-id)", async () => {
      const p = make();
      expect(JSON.stringify(p)).toBe(JSON.stringify({ name: p.name, environment: "prod", health: "unknown" }));
      expect(inspect(p)).toBe("InfisicalPlatformSecretProvider<prod, unknown>");
      for (const form of [JSON.stringify(p), inspect(p)]) for (const id of [fx.clientId, fx.projectId, fx.baseUrl]) expect(form).not.toContain(id);
      fx.seed("prod", "/dns", "DNS_TOKEN", VALUE);
      await p.read(LOC);
      expect(JSON.stringify(p)).toBe(JSON.stringify({ name: p.name, environment: "prod", health: "healthy" }));
      expect(inspect(p)).toBe("InfisicalPlatformSecretProvider<prod, healthy>");
    });

    it("kilden: klienthemmelighet og token er ES #private (ikke TypeScript-private som overlever til kjoeretid som vanlige egenskaper)", () => {
      const src = readFileSync(fileURLToPath(new URL("../src/infisical-platform-provider.ts", import.meta.url)), "utf8");
      expect(src).toMatch(/readonly #clientSecret: string;/);
      expect(src).toMatch(/^ {2}#token: /m);
      expect(src).not.toMatch(/(?:private|public|protected)\s+(?:readonly\s+)?(?:clientSecret|token)\b/);
      expect(src).not.toMatch(/this\.(?:clientSecret|token)\b/);
    });
  });
});
