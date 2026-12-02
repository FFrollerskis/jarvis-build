import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { STEPUP_BOUND_FLAG_GROUPS, STEPUP_CHANNEL_BINDING_ENV, applyStepUpBindingGate } from "@jarvis/contracts";
// @ts-expect-error - .mjs uten typer (delt med ops/security)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { OIDC_CALLBACK_PATH, OIDC_LINKS_PATH, OIDC_START_PATH, OIDC_STRICT_PATHS, readBindingCookie } from "../src/oidc-routes.ts";
import { OIDC_FLAG, buildOidcWiring, cookieSpecFor, type OidcWiring } from "../src/oidc-wiring.ts";

/**
 * WP-MC1a K5/K10: wiring og flagg. DORMANT: kun den eksakte verdien `on` slår OIDC på; AV = ingen rute, ingen tjeneste, ingen DB-/vault-/nettverkstilgang (identisk med main). PÅ med ugyldig konfigurasjon stopper oppstarten
 * (kun årsaksnavn, aldri verdier). IdP-en kontaktes aldri ved oppstart. Kilde-/konfig-vaktene sikrer at hver variabel når api-containeren (og kun den) og at produksjonskoblingen aldri kan åpne for http-loopback.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

const BASE: Record<string, string> = {
  JARVIS_OIDC: "on",
  JARVIS_OIDC_ISSUER: "https://idp.example.test",
  JARVIS_OIDC_CLIENT_ID: "jarvis-client",
  JARVIS_OIDC_REDIRECT_URIS: "https://jarvis.example.test/auth/oidc/callback"
};

/** Alt som røres av AV-/ugyldig-stiene skal være ubrukelig: enhver bruk kaster og telles. */
function guards(): { pool: pg.Pool; secrets: { get(ref: string): Promise<string | null | undefined> }; fetchImpl: typeof fetch; touched: string[] } {
  const touched: string[] = [];
  const pool = new Proxy({}, { get: (_t, prop) => { touched.push(`pool.${String(prop)}`); throw new Error("pool touched"); } }) as unknown as pg.Pool;
  return {
    pool,
    secrets: { get: async (ref) => { touched.push(`secrets.${ref}`); throw new Error("vault touched"); } },
    fetchImpl: (async () => { touched.push("fetch"); throw new Error("network touched"); }) as unknown as typeof fetch,
    touched
  };
}

function wire(env: Record<string, string | undefined>, extra: { allowInsecureLoopback?: boolean } = {}): { wiring: OidcWiring; touched: string[] } {
  const g = guards();
  const wiring = buildOidcWiring({ env, pool: g.pool, defaultAuditTenantId: "t-owner", ownerGate: () => false, secrets: g.secrets, fetchImpl: g.fetchImpl, ...extra });
  return { wiring, touched: g.touched };
}

describe("flagg: kun eksakt `on` slår OIDC på", () => {
  it("navnet er JARVIS_OIDC", () => {
    expect(OIDC_FLAG).toBe("JARVIS_OIDC");
  });

  it("ikke satt, tom og `off` = AV: ingen api, ingen logg, og INGENTING røres (pool, vault, nettverk)", () => {
    for (const value of [undefined, "", "off"]) {
      const { wiring, touched } = wire({ ...BASE, JARVIS_OIDC: value });
      expect(wiring, String(value)).toEqual({ state: "off", api: null, log: null });
      expect(touched).toEqual([]);
    }
    // helt uten OIDC-variabler (slik main kjører i dag)
    const none = wire({});
    expect(none.wiring).toEqual({ state: "off", api: null, log: null });
    expect(none.touched).toEqual([]);
  });

  it("alt annet enn eksakt `on` er AV og meldes høyt som ignorert (aldri en stille aktivering): true, ON, On, ' on', 'on ', 1, yes, enabled, tab, linjeskift", () => {
    for (const value of ["true", "ON", "On", " on", "on ", "1", "yes", "enabled", "onn", "\ton", "on\n", "oN"]) {
      const { wiring, touched } = wire({ ...BASE, JARVIS_OIDC: value });
      expect(wiring.state, JSON.stringify(value)).toBe("invalid_flag");
      expect(wiring.api).toBeNull();
      expect(wiring.log).toMatchObject({ msg: "oidc_flag_value_ignored", flag: "JARVIS_OIDC", effective: "off" });
      expect(JSON.stringify(wiring.log)).not.toMatch(/[\r\n\t]/);
      expect(touched).toEqual([]);
    }
  });

  it("den loggede verdien er sanert og kuttet (ingen kontrolltegn, maks 16 tegn)", () => {
    const { wiring } = wire({ ...BASE, JARVIS_OIDC: `${"x".repeat(40)}\u0007\u001b[31m` });
    const log = wiring.log as { received: string };
    expect(log.received.length).toBeLessThanOrEqual(16);
    expect(log.received).toMatch(/^[\x20-\x7E]*$/);
  });

  it("`on` med gyldig konfigurasjon bygger tjenestene og kontakter IKKE IdP-en, databasen eller vaulten ved oppstart", () => {
    const { wiring, touched } = wire(BASE);
    expect(wiring.state).toBe("on");
    expect(touched).toEqual([]);
    if (wiring.state !== "on") return;
    expect(wiring.api.issuer).toBe("https://idp.example.test");
    expect(wiring.api.redirectUris).toEqual(["https://jarvis.example.test/auth/oidc/callback"]);
    expect(wiring.api.cookie).toEqual({ name: "__Host-jarvis_oidc_bind", path: "/", secure: true });
    expect(wiring.log).toMatchObject({ msg: "oidc_enabled", issuer_host: "idp.example.test", redirect_uris: 1, confidential_client: false, min_auth_strength: "active" });
    // loggen inneholder ikke klient-id, hemmelighetsnavn eller redirect-URI-er
    expect(JSON.stringify(wiring.log)).not.toMatch(/jarvis-client|jarvis\.example\.test\/auth/);
  });

  it("konfidensiell klient: hemmelighetsNAVNET brukes (aldri verdien) og vaulten leses først ved tokenkall, ikke ved oppstart", () => {
    const { wiring, touched } = wire({ ...BASE, JARVIS_OIDC_CLIENT_SECRET_REF: "JARVIS_OIDC_TEST_SECRET" });
    expect(wiring.state).toBe("on");
    expect(touched).toEqual([]);
    expect(wiring.log).toMatchObject({ confidential_client: true });
    expect(JSON.stringify(wiring.log)).not.toContain("JARVIS_OIDC_TEST_SECRET");
  });
});

describe("WP-S1 (fiks-runde 1, B-M2): JARVIS_OIDC er bundet til step-up-kanalbindingen (fail-closed som de fire eldre familiene)", () => {
  it("observe (standard): `on` med gyldig konfigurasjon blokkeres av porten (årsak stepup_binding_not_enforced), og wiringen bygget av den effektive kopien er AV: ingen rute, ingen tjeneste, INGENTING røres", () => {
    for (const mode of [undefined, "", "observe", "enforced", "ENFORCE"]) {
      const gate = applyStepUpBindingGate({ ...BASE, ...(mode === undefined ? {} : { [STEPUP_CHANNEL_BINDING_ENV]: mode }) });
      expect(gate.blocked.map((b) => ({ flag: b.flag, group: b.group, reason: b.reason })), String(mode)).toEqual([{ flag: "JARVIS_OIDC", group: "oidc_identity_links", reason: "stepup_binding_not_enforced" }]);
      const { wiring, touched } = wire(gate.env);
      expect(wiring.state, String(mode)).toBe("off");
      expect(wiring.api, String(mode)).toBeNull();
      expect(touched, String(mode)).toEqual([]);
    }
  });

  it("observe: også en UGYLDIG OIDC-konfigurasjon gir AV (ikke oppstartsstopp): flagget har ingen effekt før enforce, og konfigurasjonen valideres først når bindingen er slått på", () => {
    const gate = applyStepUpBindingGate({ JARVIS_OIDC: "on" });
    const { wiring } = wire(gate.env);
    expect(wiring.state).toBe("off");
  });

  it("enforce: `on` slippes gjennom, og wiringen bygges (api satt) uten å røre IdP, database eller vault ved oppstart", () => {
    const gate = applyStepUpBindingGate({ ...BASE, [STEPUP_CHANNEL_BINDING_ENV]: "enforce" });
    expect(gate.blocked).toEqual([]);
    const { wiring, touched } = wire(gate.env);
    expect(wiring.state).toBe("on");
    expect(wiring.api).not.toBeNull();
    expect(touched).toEqual([]);
  });

  it("enforce + ugyldig konfigurasjon = invalid_config (oppstartsstopp i main.ts), som før fiks-runden", () => {
    const gate = applyStepUpBindingGate({ JARVIS_OIDC: "on", [STEPUP_CHANNEL_BINDING_ENV]: "enforce" });
    const { wiring } = wire(gate.env);
    expect(wiring.state).toBe("invalid_config");
  });

  it("flagget AV er uendret i alle moduser: `off`/usatt gir AV uten blokkering, og en ugyldig verdi som `true` gir AV (i enforce meldes den som ignorert; i observe fjerner porten den uten melding, AV uansett)", () => {
    for (const mode of [undefined, "enforce"]) {
      for (const value of [undefined, "off", ""]) {
        const gate = applyStepUpBindingGate({ ...BASE, JARVIS_OIDC: value, ...(mode === undefined ? {} : { [STEPUP_CHANNEL_BINDING_ENV]: mode }) });
        expect(gate.blocked, `${String(mode)}/${String(value)}`).toEqual([]);
        expect(wire(gate.env).wiring.state, `${String(mode)}/${String(value)}`).toBe("off");
      }
    }
    const enforced = wire(applyStepUpBindingGate({ ...BASE, JARVIS_OIDC: "true", [STEPUP_CHANNEL_BINDING_ENV]: "enforce" }).env).wiring;
    expect(enforced.state).toBe("invalid_flag");
    const observed = wire(applyStepUpBindingGate({ ...BASE, JARVIS_OIDC: "true" }).env).wiring;
    expect(observed.state).toBe("off");
  });

  it("porten kjenner JARVIS_OIDC som sitt eget navn: wiringens flaggkonstant og registerets navn er identiske (en omdøping i bare ett av stedene feller testen)", () => {
    const group = STEPUP_BOUND_FLAG_GROUPS.find((g) => g.id === "oidc_identity_links");
    expect(group?.flags.map((f) => f.name)).toEqual([OIDC_FLAG]);
  });
});

describe("ugyldig konfigurasjon med flagget PÅ = invalid_config (stopp), kun årsaksnavn", () => {
  const cases: Array<[string, Record<string, string | undefined>]> = [
    ["utsteder mangler", { JARVIS_OIDC_ISSUER: undefined }],
    ["klient-id mangler", { JARVIS_OIDC_CLIENT_ID: undefined }],
    ["redirect-URI-er mangler", { JARVIS_OIDC_REDIRECT_URIS: undefined }],
    ["utsteder over http (produksjonskoblingen tillater aldri http)", { JARVIS_OIDC_ISSUER: "http://idp.example.test" }],
    ["utsteder på http-loopback (kun tester kan tillate den)", { JARVIS_OIDC_ISSUER: "http://127.0.0.1:9000", JARVIS_OIDC_REDIRECT_URIS: "http://127.0.0.1:3010/auth/oidc/callback" }],
    ["redirect-URI med jokertegn", { JARVIS_OIDC_REDIRECT_URIS: "https://jarvis.example.test/auth/*" }],
    ["redirect-URI med fragment", { JARVIS_OIDC_REDIRECT_URIS: "https://jarvis.example.test/auth/oidc/callback#x" }],
    ["redirect-URI over http mot en vilkårlig vert", { JARVIS_OIDC_REDIRECT_URIS: "http://evil.example/cb" }],
    ["blandede https/http redirect-URI-er", { JARVIS_OIDC_REDIRECT_URIS: "https://jarvis.example.test/cb http://127.0.0.1:3010/cb" }],
    ["alg HS256", { JARVIS_OIDC_ALGS: "HS256" }],
    ["alg none", { JARVIS_OIDC_ALGS: "none" }],
    ["alg RS256 + none", { JARVIS_OIDC_ALGS: "RS256,none" }],
    ["alg PS256", { JARVIS_OIDC_ALGS: "PS256" }],
    ["scopes uten openid", { JARVIS_OIDC_SCOPES: "profile email" }],
    ["minste styrke signed", { JARVIS_OIDC_MIN_AUTH_STRENGTH: "signed" }],
    ["minste styrke med feil store bokstaver", { JARVIS_OIDC_MIN_AUTH_STRENGTH: "ACTIVE" }],
    ["klokkeskjevhet over taket", { JARVIS_OIDC_CLOCK_SKEW_SECONDS: "121" }],
    ["negativ klokkeskjevhet", { JARVIS_OIDC_CLOCK_SKEW_SECONDS: "-1" }],
    ["klokkeskjevhet er ikke et heltall", { JARVIS_OIDC_CLOCK_SKEW_SECONDS: "1.5" }],
    ["klokkeskjevhet er tekst", { JARVIS_OIDC_CLOCK_SKEW_SECONDS: "abc" }],
    ["token-levetid under minimum", { JARVIS_OIDC_MAX_TOKEN_LIFETIME_SECONDS: "59" }],
    ["token-levetid over maks", { JARVIS_OIDC_MAX_TOKEN_LIFETIME_SECONDS: "604801" }],
    ["forsøks-TTL under minimum", { JARVIS_OIDC_ATTEMPT_TTL_SECONDS: "29" }],
    ["forsøks-TTL over maks", { JARVIS_OIDC_ATTEMPT_TTL_SECONDS: "901" }],
    ["tak på åpne forsøk er null", { JARVIS_OIDC_MAX_PENDING_ATTEMPTS: "0" }],
    ["tak på åpne forsøk over maks", { JARVIS_OIDC_MAX_PENDING_ATTEMPTS: "100001" }],
    ["maks autentiseringsalder er null", { JARVIS_OIDC_MAX_AUTH_AGE_SECONDS: "0" }],
    ["styrketabell er ikke JSON", { JARVIS_OIDC_AUTH_STRENGTH_MAP: "not json" }],
    ["styrketabell uten active", { JARVIS_OIDC_AUTH_STRENGTH_MAP: "{}" }],
    ["styrketabell med regel uten betingelse (ville truffet alt)", { JARVIS_OIDC_AUTH_STRENGTH_MAP: '{"active":[{}]}' }],
    ["styrketabell med ukjent felt (signed)", { JARVIS_OIDC_AUTH_STRENGTH_MAP: '{"active":[{"acr":["phr"],"signed":true}]}' }],
    ["ugyldig ekstra endepunktvert", { JARVIS_OIDC_ENDPOINT_HOSTS: "https://not-a-host/with/path" }]
  ];

  it.each(cases)("%s", (_name, over) => {
    const { wiring, touched } = wire({ ...BASE, ...over });
    expect(wiring.state).toBe("invalid_config");
    expect(wiring.api).toBeNull();
    if (wiring.state !== "invalid_config") return;
    expect(wiring.reasons.length).toBeGreaterThan(0);
    for (const reason of wiring.reasons) expect(reason, "kun navn").toMatch(/^[A-Za-z0-9_]{3,80}$/);
    expect(wiring.log).toMatchObject({ msg: "oidc_config_invalid", flag: "JARVIS_OIDC" });
    expect(touched).toEqual([]);
  });

  it("årsakene (og loggen) gjentar aldri de oppgitte verdiene - heller ikke legitimasjon i utsteder-URL-en", () => {
    const { wiring } = wire({ ...BASE, JARVIS_OIDC_ISSUER: "https://user:pw-super-secret@idp.example.test/path?token=abc123", JARVIS_OIDC_ALGS: "none,secret-alg-value" });
    expect(wiring.state).toBe("invalid_config");
    const text = JSON.stringify(wiring);
    for (const leaked of ["pw-super-secret", "abc123", "secret-alg-value", "user:"]) expect(text, leaked).not.toContain(leaked);
  });

  it("ALLE feil samles (ikke kun den første), uten duplikater, slik at eieren kan rette alt i én runde", () => {
    const { wiring } = wire({ JARVIS_OIDC: "on" });
    expect(wiring.state).toBe("invalid_config");
    if (wiring.state !== "invalid_config") return;
    expect(wiring.reasons).toEqual(expect.arrayContaining(["JARVIS_OIDC_ISSUER_missing", "JARVIS_OIDC_CLIENT_ID_missing", "JARVIS_OIDC_REDIRECT_URIS_missing"]));
    expect(new Set(wiring.reasons).size).toBe(wiring.reasons.length);
  });
});

describe("test-bryteren allowInsecureLoopback (kun tester) og cookie-valg", () => {
  const LOOP = { JARVIS_OIDC_ISSUER: "http://127.0.0.1:9000", JARVIS_OIDC_REDIRECT_URIS: "http://127.0.0.1:3010/auth/oidc/callback" };

  it("uten bryteren avvises http-loopback; med den (kun testkode) aksepteres den og cookien er ikke Secure/__Host- og er begrenset til /auth/oidc", () => {
    expect(wire({ ...BASE, ...LOOP }).wiring.state).toBe("invalid_config");
    const { wiring } = wire({ ...BASE, ...LOOP }, { allowInsecureLoopback: true });
    expect(wiring.state).toBe("on");
    if (wiring.state === "on") expect(wiring.api.cookie).toEqual({ name: "jarvis_oidc_bind", path: "/auth/oidc", secure: false });
  });

  it("cookieSpecFor: alle https => __Host- (Secure, Path=/); alle http => enkel; blanding og andre skjemaer => ingen (avvises)", () => {
    expect(cookieSpecFor(["https://a.example.test/cb", "https://b.example.test/cb"])).toEqual({ name: "__Host-jarvis_oidc_bind", path: "/", secure: true });
    expect(cookieSpecFor(["http://127.0.0.1:3010/cb"])).toEqual({ name: "jarvis_oidc_bind", path: "/auth/oidc", secure: false });
    expect(cookieSpecFor(["https://a.example.test/cb", "http://127.0.0.1:3010/cb"])).toBeUndefined();
    expect(cookieSpecFor(["ftp://a.example.test/cb"])).toBeUndefined();
    expect(cookieSpecFor(["com.example.app:/cb"])).toBeUndefined();
  });
});

describe("binding-cookien leses strengt", () => {
  const NAME = "__Host-jarvis_oidc_bind";
  const VALUE = "A".repeat(43);
  const req = (cookie: string | string[] | undefined): IncomingMessage => ({ headers: { cookie } }) as unknown as IncomingMessage;

  it("én gyldig verdi leses (også blant andre cookies); mangler, duplikat, feil tegn, feil lengde, for lang header og navneprefiks-triks gir undefined", () => {
    expect(readBindingCookie(req(`${NAME}=${VALUE}`), NAME)).toBe(VALUE);
    expect(readBindingCookie(req(`a=1; ${NAME}=${VALUE}; b=2`), NAME)).toBe(VALUE);
    expect(readBindingCookie(req(undefined), NAME)).toBeUndefined();
    expect(readBindingCookie(req(""), NAME)).toBeUndefined();
    expect(readBindingCookie(req(`${NAME}=${VALUE}; ${NAME}=${"B".repeat(43)}`), NAME)).toBeUndefined();
    expect(readBindingCookie(req(`${NAME}=${"A".repeat(15)}`), NAME)).toBeUndefined();
    expect(readBindingCookie(req(`${NAME}=${"A".repeat(129)}`), NAME)).toBeUndefined();
    expect(readBindingCookie(req(`${NAME}=${"A".repeat(40)}!!!`), NAME)).toBeUndefined();
    expect(readBindingCookie(req(`x${NAME}=${VALUE}`), NAME)).toBeUndefined();
    expect(readBindingCookie(req(`${NAME}x=${VALUE}`), NAME)).toBeUndefined();
    expect(readBindingCookie(req(`${"a=b; ".repeat(1000)}${NAME}=${VALUE}`), NAME)).toBeUndefined();
    expect(readBindingCookie(req(["a=1", `${NAME}=${VALUE}`] as unknown as string), NAME)).toBeUndefined();
  });
});

describe("kilde- og konfigurasjonsvakter", () => {
  const wiringSrc = read("apps/api/src/oidc-wiring.ts");
  const mainSrc = read("apps/api/src/main.ts");
  const serverSrc = read("apps/api/src/server.ts");
  const routesSrc = read("apps/api/src/oidc-routes.ts");
  const names = [...new Set([...wiringSrc.matchAll(/"(JARVIS_OIDC[A-Z_]*)"/g)].map((m) => m[1] as string))].sort();

  it("wiringen leser nøyaktig de 17 forventede variablene", () => {
    expect(names).toEqual([
      "JARVIS_OIDC", "JARVIS_OIDC_ACR_VALUES", "JARVIS_OIDC_ALGS", "JARVIS_OIDC_ATTEMPT_TTL_SECONDS", "JARVIS_OIDC_AUDIT_TENANT_ID", "JARVIS_OIDC_AUTH_STRENGTH_MAP", "JARVIS_OIDC_CLIENT_ID", "JARVIS_OIDC_CLIENT_SECRET_REF",
      "JARVIS_OIDC_CLOCK_SKEW_SECONDS", "JARVIS_OIDC_ENDPOINT_HOSTS", "JARVIS_OIDC_ISSUER", "JARVIS_OIDC_MAX_AUTH_AGE_SECONDS", "JARVIS_OIDC_MAX_PENDING_ATTEMPTS", "JARVIS_OIDC_MAX_TOKEN_LIFETIME_SECONDS", "JARVIS_OIDC_MIN_AUTH_STRENGTH",
      "JARVIS_OIDC_REDIRECT_URIS", "JARVIS_OIDC_SCOPES"
    ].sort());
  });

  it("hver variabel når api-containeren (og KUN den): SERVICE_ENV.api, compose-seksjonen for api, og ingen annen tjeneste", () => {
    const compose = read("infra/local/docker-compose.yml");
    for (const name of names) {
      expect(SERVICE_ENV.api, name).toContain(name);
      for (const [service, list] of Object.entries(SERVICE_ENV as Record<string, string[]>)) {
        if (service !== "api") expect(list, `${name} i ${service}`).not.toContain(name);
      }
      expect(compose.match(new RegExp(`^ {6}${name}: "\\$\\{${name}:-\\}"$`, "gm")), name).toHaveLength(1);
    }
    expect(compose.match(/JARVIS_OIDC[A-Z_]*: /g)).toHaveLength(names.length);
  });

  it(".env.example dokumenterer alle variabler (kommentert) og slår aldri OIDC på: ingen aktiv JARVIS_OIDC*-linje, ingen hemmelighetsverdier", () => {
    const example = read(".env.example");
    for (const name of names) expect(example, name).toMatch(new RegExp(`^# ${name}=`, "m"));
    expect(example).not.toMatch(/^JARVIS_OIDC[A-Z_]*=/m);
    expect(example).toMatch(/^# JARVIS_OIDC=off$/m);
    expect(example).toContain("INGEN sesjon");
    expect(example).toContain("NAVNET");
  });

  it("main.ts: nøyaktig ÉN kobling, ugyldig konfigurasjon avslutter oppstarten, oidc settes kun når api er bygget, og produksjonskoblingen bærer aldri test-brytere", () => {
    expect(mainSrc.match(/buildOidcWiring\(/g)).toHaveLength(1);
    // B-M2: wiringen får den EFFEKTIVE miljø-kopien fra step-up-porten (`stepUpGate.env`), aldri rått prosessmiljø
    expect(mainSrc).toContain("buildOidcWiring({ env: stepUpGate.env, pool, defaultAuditTenantId: owner.tenant_id, ownerGate: ownerPredicate(ownerAuthority), secrets: readSecretProvider })");
    expect(mainSrc).not.toMatch(/buildOidcWiring\(\{\s*env:\s*process\.env/);
    expect(mainSrc).toMatch(/if \(oidcWiring\.state === "invalid_config"\) process\.exit\(1\);/);
    expect(mainSrc).toContain("...(oidcWiring.api !== null ? { oidc: oidcWiring.api } : {})");
    for (const forbidden of ["allowInsecureLoopback", "fetchImpl"]) expect(mainSrc, forbidden).not.toContain(forbidden);
    // flagget leses KUN i wiringen (en eneste kilde til sannhet om hva som er `on`)
    expect(mainSrc).not.toMatch(/process\.env\[\s*["']JARVIS_OIDC/);
    expect(mainSrc).not.toMatch(/env\.JARVIS_OIDC/);
    // koblingen skjer FØR deps bygges og IKKE betinget av noe annet flagg
    const at = mainSrc.indexOf("buildOidcWiring({");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(mainSrc.indexOf("const deps: ApiDeps = {"));
  });

  it("wiring: test-bryterne er KUN pass-through (aldri hardkodet på), og ingen sesjons-/grant-/cookie-utstedelse finnes", () => {
    // det ENESTE stedet `true` står er den betingede videresendingen av testalternativet (aldri en konstant)
    expect(wiringSrc.match(/allowInsecureLoopback:\s*true/g)).toHaveLength(1);
    expect(wiringSrc).toContain("...(options.allowInsecureLoopback === true ? { allowInsecureLoopback: true } : {})");
    for (const forbidden of ["set-cookie", "Set-Cookie", "grant_token", "issueGrant", "createSession"]) expect(wiringSrc, forbidden).not.toContain(forbidden);
  });

  it("server.ts: rutene finnes kun med deps.oidc (404 ellers), og de strenge grensene utvides kun når deps.oidc er satt", () => {
    expect(serverSrc).toContain('if (deps.oidc && (url.pathname.startsWith("/auth/oidc/") || url.pathname === OIDC_LINKS_PATH)) {');
    expect(serverSrc).toContain("const oidcStrict: ReadonlySet<string> = deps?.oidc !== undefined ? new Set(OIDC_STRICT_PATHS) : new Set<string>();");
    expect(serverSrc).toContain("limiters.auth.take(`${peer}|${path}`)");
    expect(serverSrc).toContain("commsStrict.has(path) || oidcStrict.has(path)");
    // blokken ligger før den første eier-ruten som ikke er OIDC, og er den ENESTE kilden til OIDC-ruter
    expect(serverSrc.match(/handleOidcRoute\(/g)).toHaveLength(1);
    expect(serverSrc).not.toContain("/auth/oidc/*");
  });

  it("rutenes stier og strenge grenser: kun start og callback er per-IP-strenge; koblingsruten er grant-beskyttet", () => {
    expect([OIDC_START_PATH, OIDC_CALLBACK_PATH, OIDC_LINKS_PATH]).toEqual(["/auth/oidc/start", "/auth/oidc/callback", "/owner/identity-links"]);
    expect([...OIDC_STRICT_PATHS]).toEqual([OIDC_START_PATH, OIDC_CALLBACK_PATH]);
    expect(routesSrc).toContain("h.authed(LINK_BODY_KEYS)");
    expect(routesSrc).toContain("h.requireOwner(identity,");
    expect(routesSrc).toContain("ownerStepUpDenial(identity)");
    // issuer kommer alltid fra konfigurasjonen, aldri fra kroppen
    expect(routesSrc).not.toMatch(/issuer:\s*(body|text)\(/);
    expect(routesSrc).toContain("issuer: deps.issuer, subject");
  });
});
