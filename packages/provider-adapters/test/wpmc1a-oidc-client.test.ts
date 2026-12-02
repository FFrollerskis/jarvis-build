import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OidcConfigError, OidcIdentityProvider, resolveOidcConfig } from "../src/oidc/index.ts";
import { hs256WithPublicKeyAsSecret, signJws, unsignedNoneToken } from "./support/jose-test.ts";
import { startFakeIdp, type FakeIdp } from "./support/fake-idp.ts";
import { clientFor, failureOf, resetIdp, runLogin } from "./support/oidc-harness.ts";

/**
 * WP-MC1a K2/K9: den generiske OIDC-klienten ende-til-ende mot en lokal fake IdP (ekte HTTP). Det som bevises er HELE kjeden - discovery, authorize (S256, state, nonce), tokenutveksling, id_token-validering -
 * og at hver avvikende IdP-oppførsel gir en LUKKET feilkode, aldri en assertion. `IdentityAssertion` er det eneste en vellykket innlogging gir (ingen roller/org/tenant).
 */
let idp: FakeIdp;
beforeAll(async () => {
  idp = await startFakeIdp({ issuerPath: "/realm" });
});
afterAll(async () => {
  await idp.stop();
});
beforeEach(() => resetIdp(idp));

describe("vellykket innlogging (offentlig klient + PKCE S256)", () => {
  it("gir en assertion med utsteder, subject og styrke fra acr/amr; authorize bærer S256, state, nonce og eksakt redirect_uri", async () => {
    const client = clientFor(idp);
    const run = await runLogin(client, idp);
    expect(failureOf(run)).toBe("NO_ERROR");
    expect(run.done?.ok && run.done.assertion).toMatchObject({ issuer: idp.issuer, subject: "fake-user-1", auth_strength: "active", acr: "phr", amr: ["hwk"] });
    const authorize = idp.requestsTo("/authorize")[0]!.query;
    expect(authorize).toMatchObject({ response_type: "code", client_id: idp.clientId, redirect_uri: idp.redirectUris[0], scope: "openid", code_challenge_method: "S256" });
    expect(authorize["code_challenge"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorize["state"]!.length).toBeGreaterThanOrEqual(43);
    expect(authorize["nonce"]!.length).toBeGreaterThanOrEqual(43);
    expect(authorize["state"]).not.toBe(authorize["nonce"]);
    // offentlig klient: ingen hemmelighet, ingen Basic-header, client_id i kroppen, og verifieren (ikke utfordringen) sendes
    const token = idp.requestsTo("/token")[0]!;
    expect(token.hasBasicAuth).toBe(false);
    expect(token.form["client_secret"]).toBeUndefined();
    expect(token.form).toMatchObject({ grant_type: "authorization_code", client_id: idp.clientId, redirect_uri: idp.redirectUris[0] });
    expect(token.form["code_verifier"]).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(token.form["code_verifier"]).not.toBe(authorize["code_challenge"]);
  });

  it("utsteder med sti (`/realm`) fungerer: discovery-adressen bygges fra utstederen og `issuer` i dokumentet er eksakt lik den konfigurerte", async () => {
    const run = await runLogin(clientFor(idp), idp);
    expect(failureOf(run)).toBe("NO_ERROR");
    expect(idp.requestsTo("/.well-known/openid-configuration")).toHaveLength(1);
  });

  it("ES256-signert id_token verifiseres også", async () => {
    const es = await startFakeIdp({ alg: "ES256" });
    try {
      const run = await runLogin(clientFor(es), es);
      expect(failureOf(run)).toBe("NO_ERROR");
    } finally {
      await es.stop();
    }
  });

  it("state, nonce og verifier er nye for hvert forsøk (ingen gjenbruk, ingen forutsigbarhet)", async () => {
    const client = clientFor(idp);
    const a = await client.beginLogin({ redirectUri: idp.redirectUris[0]! });
    const b = await client.beginLogin({ redirectUri: idp.redirectUris[0]! });
    if (!a.ok || !b.ok) throw new Error("begin failed");
    expect(new Set([a.attempt.state, b.attempt.state, a.attempt.nonce, b.attempt.nonce, a.attempt.codeVerifier, b.attempt.codeVerifier]).size).toBe(6);
  });

  it("scopes og acr_values sendes slik de er konfigurert; max_age krever fersk autentisering og auth_time", async () => {
    const client = clientFor(idp, { scopes: ["openid", "email"], acrValues: ["phr"], maxAuthAgeSeconds: 120 });
    const ok = await runLogin(client, idp);
    expect(failureOf(ok)).toBe("NO_ERROR");
    const q = idp.requestsTo("/authorize")[0]!.query;
    expect(q["scope"]).toBe("openid email");
    expect(q["acr_values"]).toBe("phr");
    expect(q["max_age"]).toBe("120");
    resetIdp(idp);
    idp.user = { sub: "fake-user-1", acr: "phr", authAgeSeconds: 3_600 };
    expect(failureOf(await runLogin(clientFor(idp, { maxAuthAgeSeconds: 120 }), idp))).toBe("id_token_auth_too_old");
  });
});

describe("konfidensiell klient: hemmeligheten hentes ved hvert kall og lekker aldri", () => {
  const SECRET = ["s3", "cr3t", "value", "for", "tests"].join("-");
  let confidential: FakeIdp;
  beforeAll(async () => {
    confidential = await startFakeIdp({ clientSecret: SECRET });
  });
  afterAll(async () => {
    await confidential.stop();
  });
  beforeEach(() => resetIdp(confidential));

  it("client_secret_basic: Basic-header (urlencoded), ingen hemmelighet i kroppen", async () => {
    const run = await runLogin(clientFor(confidential, { tokenEndpointAuthMethod: "client_secret_basic", clientSecret: async () => SECRET }), confidential);
    expect(failureOf(run)).toBe("NO_ERROR");
    const token = confidential.requestsTo("/token")[0]!;
    expect(token.hasBasicAuth).toBe(true);
    expect(token.form["client_secret"]).toBeUndefined();
    expect(token.form["client_id"]).toBeUndefined();
  });

  it("client_secret_post: hemmeligheten i kroppen, ingen Basic-header", async () => {
    const run = await runLogin(clientFor(confidential, { tokenEndpointAuthMethod: "client_secret_post", clientSecret: async () => SECRET }), confidential);
    expect(failureOf(run)).toBe("NO_ERROR");
    const token = confidential.requestsTo("/token")[0]!;
    expect(token.hasBasicAuth).toBe(false);
    expect(token.form["client_secret"]).toBe(SECRET);
  });

  it("hemmeligheten leses på nytt ved HVERT tokenkall (rotasjon virker umiddelbart)", async () => {
    const reads = vi.fn(async () => SECRET);
    const client = clientFor(confidential, { tokenEndpointAuthMethod: "client_secret_basic", clientSecret: reads });
    await runLogin(client, confidential);
    await runLogin(client, confidential);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("feil hemmelighet gir token_exchange_rejected - og verken hemmeligheten, koden, verifieren eller tokens finnes noe sted i resultatet eller i konsollen", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    try {
      const client = clientFor(confidential, { tokenEndpointAuthMethod: "client_secret_basic", clientSecret: async () => `${SECRET}-WRONG` });
      const run = await runLogin(client, confidential);
      expect(failureOf(run)).toBe("token_exchange_rejected");
      const everything = JSON.stringify(run) + spies.map((s) => JSON.stringify(s.mock.calls)).join("");
      expect(everything).not.toContain(SECRET);
      expect(everything).not.toContain("WRONG");
      expect(JSON.stringify(run.done)).toBe(JSON.stringify({ ok: false, code: "token_exchange_rejected" }));
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it("en tom/manglende hemmelighet gir config_invalid og INGEN tokenforespørsel (aldri en stille nedgradering til offentlig klient)", async () => {
    for (const secret of [async () => undefined, async () => ""]) {
      resetIdp(confidential);
      const run = await runLogin(clientFor(confidential, { tokenEndpointAuthMethod: "client_secret_post", clientSecret: secret }), confidential);
      expect(failureOf(run)).toBe("config_invalid");
      expect(confidential.tokenCalls).toBe(0);
    }
  });
});

describe("callback-parametre: state, error, code, iss (RFC 9207)", () => {
  it("feil eller manglende state avvises FØR noe nettverkskall; selv en gyldig kode brukes ikke", async () => {
    const wrong = await runLogin(clientFor(idp), idp, { params: (p) => ({ ...p, state: "x".repeat(43) }) });
    expect(failureOf(wrong)).toBe("state_mismatch");
    expect(idp.tokenCalls).toBe(0);
    const missing = await runLogin(clientFor(idp), idp, { params: ({ code }) => (code !== undefined ? { code } : {}) });
    expect(failureOf(missing)).toBe("state_mismatch");
    expect(idp.tokenCalls).toBe(0);
  });

  it("state fra et ANNET forsøk (innloggings-CSRF/forsøksbytte) avvises", async () => {
    const client = clientFor(idp);
    const other = await client.beginLogin({ redirectUri: idp.redirectUris[0]! });
    if (!other.ok) throw new Error("begin failed");
    const run = await runLogin(client, idp, { params: (p) => ({ ...p, state: other.attempt.state }) });
    expect(failureOf(run)).toBe("state_mismatch");
    expect(idp.tokenCalls).toBe(0);
  });

  it("error fra IdP-en (bruker avslo) gir callback_error uten tokenkall; code uten state eller tom/for lang/blank kode gir feil", async () => {
    const denied = await runLogin(clientFor(idp), idp, { params: (p) => ({ state: p.state as string, error: "access_denied" }) });
    expect(failureOf(denied)).toBe("callback_error");
    expect(idp.tokenCalls).toBe(0);
    for (const code of ["", "a".repeat(2049), "a b", "a\nb", undefined]) {
      const run = await runLogin(clientFor(idp), idp, { params: (p) => ({ state: p.state as string, ...(code !== undefined ? { code } : {}) }) });
      expect(failureOf(run), JSON.stringify(code)?.slice(0, 20)).toBe("callback_params_invalid");
    }
    expect(idp.tokenCalls).toBe(0);
  });

  it("iss i svaret: feil verdi avvises selv om IdP-en ikke annonserer den; annonsert iss MÅ være med", async () => {
    expect(failureOf(await runLogin(clientFor(idp), idp, { params: (p) => ({ ...p, iss: "https://evil.example.test" }) }))).toBe("callback_issuer_mismatch");
    expect(idp.tokenCalls).toBe(0);
    expect(failureOf(await runLogin(clientFor(idp), idp, { params: (p) => ({ ...p, iss: idp.issuer }) }))).toBe("NO_ERROR");
    const strict = await startFakeIdp({ issParameter: true });
    try {
      expect(failureOf(await runLogin(clientFor(strict), strict))).toBe("NO_ERROR");
      expect(failureOf(await runLogin(clientFor(strict), strict, { params: ({ iss: _omit, ...rest }) => { void _omit; return rest; } }))).toBe("callback_issuer_mismatch");
      expect(failureOf(await runLogin(clientFor(strict), strict, { params: (p) => ({ ...p, iss: `${strict.issuer}/` }) }))).toBe("callback_issuer_mismatch");
    } finally {
      await strict.stop();
    }
  });
});

describe("PKCE, kodegjenbruk og redirect_uri", () => {
  it("feil code_verifier (PKCE-mismatch) avvises av IdP-en og gir token_exchange_rejected", async () => {
    const run = await runLogin(clientFor(idp), idp, { attempt: (a) => ({ ...a, codeVerifier: "v".repeat(64) }) });
    expect(failureOf(run)).toBe("token_exchange_rejected");
  });

  it("samme kode to ganger: andre bruk avvises (kodegjenbruk)", async () => {
    const client = clientFor(idp);
    const first = await runLogin(client, idp);
    expect(failureOf(first)).toBe("NO_ERROR");
    const replay = await client.completeLogin({ attempt: first.attempt!, callback: first.params! });
    expect(replay).toEqual({ ok: false, code: "token_exchange_rejected" });
  });

  it("redirect_uri som ikke er i klientens allowlist avvises FØR noe nettverkskall (begin) - og kan ikke smugles inn via forsøket (complete)", async () => {
    const client = clientFor(idp);
    for (const uri of ["http://127.0.0.1:3010/auth/oidc/callback/", "http://127.0.0.1:3010/auth/oidc/callback?x=1", "http://127.0.0.1:3010/other", "https://evil.example.test/cb", "", "HTTP://127.0.0.1:3010/auth/oidc/callback"]) {
      expect(await client.beginLogin({ redirectUri: uri }), uri).toEqual({ ok: false, code: "redirect_uri_not_allowed" });
    }
    expect(idp.requests).toHaveLength(0);
    const run = await runLogin(client, idp, { attempt: (a) => ({ ...a, redirectUri: "https://evil.example.test/cb" }) });
    expect(failureOf(run)).toBe("redirect_uri_not_allowed");
    expect(idp.tokenCalls).toBe(0);
  });

  it("en redirect_uri som IdP-en kjenner men klienten ikke har i allowlisten kan aldri sendes", async () => {
    const wide = await startFakeIdp({ redirectUris: ["http://127.0.0.1:3010/auth/oidc/callback", "http://127.0.0.1:3010/another"] });
    try {
      const client = clientFor(wide, { redirectUris: ["http://127.0.0.1:3010/auth/oidc/callback"] });
      expect(await client.beginLogin({ redirectUri: "http://127.0.0.1:3010/another" })).toEqual({ ok: false, code: "redirect_uri_not_allowed" });
    } finally {
      await wide.stop();
    }
  });
});

describe("id_token fra en fiendtlig eller feilkonfigurert IdP", () => {
  const cases: Array<[string, (idp: FakeIdp) => void, string]> = [
    ["feil utsteder", (i) => { i.claims = (c) => ({ ...c, iss: "https://evil.example.test" }); }, "id_token_issuer_mismatch"],
    ["feil audience (token-substitusjon: id_token for en annen klient)", (i) => { i.claims = (c) => ({ ...c, aud: "some-other-client" }); }, "id_token_audience_mismatch"],
    ["feil nonce", (i) => { i.claims = (c) => ({ ...c, nonce: "n".repeat(43) }); }, "id_token_nonce_mismatch"],
    ["utløpt", (i) => { i.claims = (c) => ({ ...c, iat: (c["iat"] as number) - 4_000, exp: (c["iat"] as number) - 3_000 }); }, "id_token_expired"],
    ["ikke gyldig ennå (nbf)", (i) => { i.claims = (c) => ({ ...c, nbf: (c["iat"] as number) + 600 }); }, "id_token_not_yet_valid"],
    ["alg=none", (i) => { i.sign = (c, k) => unsignedNoneToken(c, k.kid); }, "id_token_alg_not_allowed"],
    ["HS256 med offentlig nøkkel som hemmelighet", (i) => { i.sign = (c, k) => hs256WithPublicKeyAsSecret(k, c); }, "id_token_alg_not_allowed"],
    ["manglende kid", (i) => { i.header = { kid: undefined }; }, "id_token_key_missing"],
    ["ukjent kid", (i) => { i.header = { kid: "no-such-key" }; }, "id_token_key_unknown"],
    ["mangler id_token i svaret", (i) => { i.override.tokenBody = (b) => { const { id_token: _drop, ...rest } = b; void _drop; return { json: rest }; }; }, "id_token_missing"],
    ["id_token som ikke er en JWS", (i) => { i.override.tokenBody = (b) => ({ json: { ...b, id_token: "not-a-jws" } }); }, "id_token_malformed"],
    ["feil at_hash", (i) => { i.claims = (c) => ({ ...c, at_hash: "A".repeat(22) }); }, "id_token_at_hash_mismatch"],
    ["token_type som ikke er Bearer", (i) => { i.override.tokenBody = (b) => ({ json: { ...b, token_type: "DPoP" } }); }, "idp_response_invalid"]
  ];
  for (const [name, setup, code] of cases) {
    it(`${name} -> ${code}`, async () => {
      setup(idp);
      expect(failureOf(await runLogin(clientFor(idp), idp))).toBe(code);
    });
  }

  it("claims-manipulasjon: roller, grupper, organisasjon, tenant og admin-påstander gir NØYAKTIG samme assertion som uten (D-MC-26)", async () => {
    const plain = await runLogin(clientFor(idp), idp);
    resetIdp(idp);
    idp.user = { sub: "fake-user-1", acr: "phr", amr: ["hwk"], extraClaims: { roles: ["owner", "admin"], groups: ["everyone"], org_id: "org-1", "urn:zitadel:iam:org:id": "1", tenant_id: "t-owner", person_id: "p-owner", is_admin: true, memberships: [{ org: "x", role: "owner" }] } };
    const tampered = await runLogin(clientFor(idp), idp);
    expect(plain.done?.ok && tampered.done?.ok).toBe(true);
    const strip = (r: typeof plain): Record<string, unknown> => { const a = (r.done as { assertion: Record<string, unknown> }).assertion; const { issued_at: _i, expires_at: _e, auth_time: _a, ...rest } = a; void _i; void _e; void _a; return rest; };
    expect(strip(tampered)).toEqual(strip(plain));
    expect(Object.keys((tampered.done as { assertion: object }).assertion).some((k) => /role|group|org|tenant|person|admin|member/i.test(k))).toBe(false);
  });

  it("subject-kollisjon på tvers av utstedere: samme `sub` hos to IdP-er gir to forskjellige (issuer, subject)-par - og et gyldig token fra den ANDRE utstederen aksepteres aldri", async () => {
    const other = await startFakeIdp();
    try {
      idp.user = { sub: "same-subject", acr: "phr" };
      other.user = { sub: "same-subject", acr: "phr" };
      let foreignToken = "";
      other.override.tokenBody = (body) => { foreignToken = body["id_token"] as string; return undefined; };
      const a = await runLogin(clientFor(idp), idp);
      const b = await runLogin(clientFor(other), other);
      if (!a.done?.ok || !b.done?.ok) throw new Error("login failed");
      expect(a.done.assertion.subject).toBe(b.done.assertion.subject);
      expect(a.done.assertion.issuer).not.toBe(b.done.assertion.issuer);
      expect(foreignToken.split(".")).toHaveLength(3);
      // begge IdP-ene bruker `kid` «fake-key-1», men ulike nøkler og ulik `iss`: tokenet fra den andre feiler på signaturen (nøkkelen finnes under samme kid)
      idp.override.tokenBody = (body) => ({ json: { ...body, id_token: foreignToken } });
      expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("id_token_signature_invalid");
    } finally {
      await other.stop();
    }
  });

  it("e-post fra IdP-en er kun visning: en assertion med e-post tilsvarende en kjent bruker gir ingen annen oppførsel (ingen e-post-nøkkel i kontrakten)", async () => {
    idp.user = { sub: "fake-user-1", acr: "phr", email: "owner@example.test", email_verified: true };
    const run = await runLogin(clientFor(idp), idp);
    expect(run.done?.ok && run.done.assertion.email).toBe("owner@example.test");
    expect(run.done?.ok && Object.keys(run.done.assertion).filter((k) => k !== "email" && k !== "email_verified").some((k) => /mail/.test(k))).toBe(false);
  });

  it("styrken kan aldri bli sterkere enn active: ingen acr/amr-kombinasjon (inkl. `signed`) gir noe annet enn passive|active", async () => {
    for (const user of [{ sub: "u", acr: "signed", amr: ["signed"] }, { sub: "u", acr: "phrh", amr: ["hwk", "mfa", "signed"] }, { sub: "u" }]) {
      resetIdp(idp);
      idp.user = user;
      const run = await runLogin(clientFor(idp), idp);
      expect(["passive", "active"]).toContain(run.done?.ok ? run.done.assertion.auth_strength : "FAILED");
    }
  });
});

describe("nøkkelrotasjon og JWKS-regler", () => {
  it("rotasjon mellom to innlogginger: den nye nøkkelen hentes ved ukjent kid (én henting); en nøkkel som fjernes hos IdP-en slutter å gjelde ved neste henting", async () => {
    const rot = await startFakeIdp();
    try {
      const client = clientFor(rot);
      expect(failureOf(await runLogin(client, rot))).toBe("NO_ERROR");
      expect(client.jwksRefreshes).toBe(1);
      const old = rot.currentKey;
      rot.rotate();
      expect(failureOf(await runLogin(client, rot))).toBe("NO_ERROR");
      expect(client.jwksRefreshes).toBe(2);
      // IdP-en trekker den gamle nøkkelen tilbake. Cachen vet ikke det før neste henting - en ukjent kid utløser den (nytt sett erstatter det gamle i sin helhet).
      rot.retireKey(old.kid);
      rot.header = { kid: "fake-key-9" };
      expect(failureOf(await runLogin(client, rot))).toBe("id_token_key_unknown");
      expect(client.jwksRefreshes).toBe(3);
      // nå avvises et token signert med den tilbaketrukne nøkkelen (kid ukjent etter oppdatert sett)
      rot.header = {};
      rot.sign = (claims) => signJws(old, claims);
      expect(failureOf(await runLogin(client, rot))).toBe("id_token_key_unknown");
    } finally {
      await rot.stop();
    }
  });

  it("ukjent kid utløser maks én henting per intervall: etter en rotasjon innenfor intervallet feiler innloggingen lukket (ingen henting), og tilfeldige kid-er hamrer ikke IdP-en", async () => {
    const rot = await startFakeIdp();
    try {
      const client = clientFor(rot, { jwks: { minRefreshIntervalMs: 60_000 } });
      expect(failureOf(await runLogin(client, rot))).toBe("NO_ERROR");
      rot.rotate();
      expect(failureOf(await runLogin(client, rot))).toBe("id_token_key_unknown");
      for (let i = 0; i < 5; i += 1) {
        rot.header = { kid: `random-${i}` };
        expect(failureOf(await runLogin(client, rot))).toBe("id_token_key_unknown");
      }
      expect(rot.requestsTo("/jwks")).toHaveLength(1);
      expect(client.jwksRefreshes).toBe(1);
    } finally {
      await rot.stop();
    }
  });

  it("et JWKS med en privat nøkkel/ubrukelige nøkler: de hoppes over, de gode virker; et JWKS uten en eneste gyldig nøkkel gir idp_response_invalid", async () => {
    const mixed = await startFakeIdp();
    try {
      mixed.override.jwks = (jwks) => ({ json: { keys: [{ kty: "oct", kid: "sym", k: "AAAA" }, { ...(jwks.keys[0] as object), d: "AAAA", kid: "leaky" }, ...jwks.keys] } });
      expect(failureOf(await runLogin(clientFor(mixed), mixed))).toBe("NO_ERROR");
      mixed.override.jwks = () => ({ json: { keys: [{ kty: "oct", kid: "sym", k: "AAAA" }] } });
      expect(failureOf(await runLogin(clientFor(mixed), mixed))).toBe("idp_response_invalid");
      mixed.override.jwks = () => ({ json: { nokeys: true } });
      expect(failureOf(await runLogin(clientFor(mixed), mixed))).toBe("idp_response_invalid");
    } finally {
      await mixed.stop();
    }
  });

  it("samtidige innlogginger slår sammen JWKS-hentingen (single-flight): to parallelle utvekslinger gir én henting", async () => {
    const parallel = await startFakeIdp();
    try {
      parallel.override.jwks = (jwks) => ({ json: jwks, delayMs: 150 });
      const client = clientFor(parallel);
      const [a, b] = await Promise.all([runLogin(client, parallel), runLogin(client, parallel)]);
      expect([failureOf(a), failureOf(b)]).toEqual(["NO_ERROR", "NO_ERROR"]);
      expect(parallel.requestsTo("/jwks")).toHaveLength(1);
    } finally {
      await parallel.stop();
    }
  });
});

describe("discovery-regler", () => {
  it("issuer i dokumentet må være EKSAKT lik den konfigurerte (også avsluttende skråstrek)", async () => {
    idp.override.discovery = (doc) => ({ json: { ...doc, issuer: `${idp.issuer}/` } });
    expect(await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! })).toEqual({ ok: false, code: "discovery_issuer_mismatch" });
    idp.override.discovery = (doc) => ({ json: { ...doc, issuer: "https://evil.example.test/realm" } });
    expect(await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! })).toEqual({ ok: false, code: "discovery_issuer_mismatch" });
  });

  it("PKCE S256 må annonseres: `plain` alene, tom liste og manglende felt gir pkce_s256_unsupported (aldri nedgradering)", async () => {
    for (const methods of [["plain"], [], undefined, "S256"]) {
      resetIdp(idp);
      idp.override.discovery = (doc) => { const { code_challenge_methods_supported: _drop, ...rest } = doc; void _drop; return { json: methods === undefined ? rest : { ...rest, code_challenge_methods_supported: methods } }; };
      expect(await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! }), JSON.stringify(methods)).toEqual({ ok: false, code: "pkce_s256_unsupported" });
    }
    const advertised = await startFakeIdp({ pkceMethods: ["plain", "S256"] });
    try {
      expect(failureOf(await runLogin(clientFor(advertised), advertised))).toBe("NO_ERROR");
      expect(advertised.requestsTo("/authorize")[0]!.query["code_challenge_method"]).toBe("S256");
    } finally {
      await advertised.stop();
    }
  });

  it("endepunkter på en annen vert enn utstederen (og ikke i allowlisten) avvises: token-/jwks-/authorize-adresse kan ikke omdirigere hemmeligheter", async () => {
    for (const field of ["token_endpoint", "jwks_uri", "authorization_endpoint"]) {
      resetIdp(idp);
      idp.override.discovery = (doc) => ({ json: { ...doc, [field]: "http://127.0.0.2:9/x" } });
      expect(await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! }), field).toEqual({ ok: false, code: "endpoint_not_allowed" });
    }
    resetIdp(idp);
    idp.override.discovery = (doc) => ({ json: { ...doc, token_endpoint: "https://evil.example.test/token" } });
    expect(await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! })).toEqual({ ok: false, code: "endpoint_not_allowed" });
    // eksplisitt allowlist for en annen vert gjør den tillatt (men https kreves uten testmodus)
    resetIdp(idp);
    idp.override.discovery = (doc) => ({ json: { ...doc, token_endpoint: "http://localhost:9/x" } });
    expect(await clientFor(idp, { endpointHosts: ["localhost:9"] }).beginLogin({ redirectUri: idp.redirectUris[0]! })).toMatchObject({ ok: true });
  });

  it("endepunkt med innlogging i URL-en, fragment, ikke-http(s)-skjema eller ikke-streng avvises", async () => {
    for (const bad of [`http://user:pw@127.0.0.1:${new URL(idp.origin).port}/token`, `${idp.origin}/token#frag`, "ftp://127.0.0.1/token", "javascript:alert(1)", 7, null]) {
      resetIdp(idp);
      idp.override.discovery = (doc) => ({ json: { ...doc, token_endpoint: bad } });
      const result = await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! });
      expect(result.ok, String(bad)).toBe(false);
    }
  });

  it("response_types/grant_types uten `code`/`authorization_code` og signaturalgoritmer uten overlapp gir config_invalid", async () => {
    for (const patch of [{ response_types_supported: ["token"] }, { grant_types_supported: ["implicit"] }, { id_token_signing_alg_values_supported: ["PS512"] }]) {
      resetIdp(idp);
      idp.override.discovery = (doc) => ({ json: { ...doc, ...patch } });
      expect(await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! }), JSON.stringify(patch)).toEqual({ ok: false, code: "config_invalid" });
    }
  });

  it("discovery caches: to forsøk gir én nettverkshenting", async () => {
    const client = clientFor(idp);
    await client.beginLogin({ redirectUri: idp.redirectUris[0]! });
    await client.beginLogin({ redirectUri: idp.redirectUris[0]! });
    expect(idp.requestsTo("/.well-known/openid-configuration")).toHaveLength(1);
  });

  it("A-LOW-3 / B-L2 (standardverdiene, uten noen overstyring): 20 beginLogin mot en DØD IdP gir NØYAKTIG én utgående forespørsel per 30 s-intervall - uautentiserte /auth/oidc/start-kall kan ikke hamre IdP-en", async () => {
    let clock = 5_000_000;
    let outbound = 0;
    const dead = (async () => { outbound += 1; throw new TypeError("connection refused"); }) as unknown as typeof fetch;
    const provider = new OidcIdentityProvider({ issuer: "https://idp.example.test", clientId: "c", redirectUris: ["https://jarvis.example.test/auth/oidc/callback"], now: () => clock, fetch: dead });
    const begin = (): Promise<unknown> => provider.beginLogin({ redirectUri: "https://jarvis.example.test/auth/oidc/callback" });
    for (let i = 0; i < 20; i += 1) expect(await begin(), `begin ${i}`).toEqual({ ok: false, code: "idp_unavailable" });
    expect(outbound).toBe(1);
    clock += 29_999;
    for (let i = 0; i < 20; i += 1) await begin();
    expect(outbound).toBe(1);
    clock += 1; // 30 s etter forrige forsøk
    for (let i = 0; i < 20; i += 1) expect(await begin()).toEqual({ ok: false, code: "idp_unavailable" });
    expect(outbound).toBe(2);
  });

  it("A-LOW-3: etter intervallet virker innloggingen igjen uten omstart når IdP-en er tilbake (og under intervallet er svaret fortsatt lukket, ikke en stille suksess)", async () => {
    let clock = 1_000_000;
    const flaky = await startFakeIdp();
    try {
      const provider = clientFor(flaky, { now: () => clock, discovery: { minRefreshIntervalMs: 30_000 } });
      await flaky.stop();
      expect(await provider.beginLogin({ redirectUri: flaky.redirectUris[0]! })).toEqual({ ok: false, code: "idp_unavailable" });
      await flaky.start();
      expect(await provider.beginLogin({ redirectUri: flaky.redirectUris[0]! }), "innenfor intervallet").toEqual({ ok: false, code: "idp_unavailable" });
      clock += 30_000;
      expect((await provider.beginLogin({ redirectUri: flaky.redirectUris[0]! })).ok).toBe(true);
    } finally {
      await flaky.stop();
    }
  });
});

describe("nettverksgrenser: tidsavbrudd, størrelse, omdirigering, innholdstype, status", () => {
  it("tidsavbrudd på discovery, JWKS og token gir idp_timeout (ikke hengende innlogging)", async () => {
    idp.override.discovery = () => ({ hang: true });
    expect(await clientFor(idp, { timeoutMs: 300 }).beginLogin({ redirectUri: idp.redirectUris[0]! })).toEqual({ ok: false, code: "idp_timeout" });
    resetIdp(idp);
    idp.override.jwks = () => ({ hang: true });
    expect(failureOf(await runLogin(clientFor(idp, { timeoutMs: 300 }), idp))).toBe("idp_timeout");
    resetIdp(idp);
    idp.override.token = () => ({ hang: true });
    expect(failureOf(await runLogin(clientFor(idp, { timeoutMs: 300 }), idp))).toBe("idp_timeout");
  });

  it("for stor respons (discovery, JWKS, token) avbrytes og gir idp_response_too_large", async () => {
    idp.override.discovery = () => ({ oversizeBytes: 300_000 });
    expect(await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! })).toEqual({ ok: false, code: "idp_response_too_large" });
    resetIdp(idp);
    idp.override.jwks = () => ({ oversizeBytes: 300_000 });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_response_too_large");
    resetIdp(idp);
    idp.override.token = () => ({ oversizeBytes: 300_000 });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_response_too_large");
    // grensen gjelder også uten Content-Length (chunked): den håndheves under lesingen, og lesingen avbrytes
    resetIdp(idp);
    idp.override.token = () => ({ oversizeBytes: 600_000, chunked: true });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_response_too_large");
    resetIdp(idp);
    idp.override.jwks = () => ({ oversizeBytes: 600_000, chunked: true });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_response_too_large");
    // grensen er konfigurerbar: en liten grense avviser et vanlig svar
    resetIdp(idp);
    idp.override.token = (ctx) => ({ json: { access_token: "a", token_type: "Bearer", id_token: "x".repeat(2000), padding: ctx.form["code"]?.length } });
    expect(failureOf(await runLogin(clientFor(idp, { maxResponseBytes: 1024 }), idp))).toBe("idp_response_too_large");
  });

  it("omdirigering fra IdP-endepunkt følges ALDRI (redirect: error): målet kontaktes ikke og tokenforespørselen lekker ikke", async () => {
    const hits: string[] = [];
    const sink: Server = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    const sinkOrigin = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;
    try {
      idp.override.token = () => ({ status: 307, headers: { location: `${sinkOrigin}/steal` }, raw: "" });
      expect(failureOf(await runLogin(clientFor(idp, { endpointHosts: [new URL(sinkOrigin).host] }), idp))).toBe("idp_unavailable");
      resetIdp(idp);
      idp.override.discovery = () => ({ status: 302, headers: { location: `${sinkOrigin}/steal` }, raw: "" });
      expect(await clientFor(idp, { endpointHosts: [new URL(sinkOrigin).host] }).beginLogin({ redirectUri: idp.redirectUris[0]! })).toEqual({ ok: false, code: "idp_unavailable" });
      expect(hits).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    }
  });

  it("svar som ikke er JSON (feil innholdstype, ugyldig JSON, 5xx, 404) gir en lukket kode - aldri en assertion", async () => {
    idp.override.token = () => ({ status: 200, raw: "<html>login</html>", contentType: "text/html" });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_response_invalid");
    resetIdp(idp);
    idp.override.token = () => ({ status: 200, raw: "{not json" });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_response_invalid");
    resetIdp(idp);
    idp.override.token = () => ({ status: 503, json: { error: "temporarily_unavailable" } });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_unavailable");
    resetIdp(idp);
    idp.override.token = () => ({ status: 429, json: { error: "slow_down" } });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_unavailable");
    resetIdp(idp);
    idp.override.discovery = () => ({ status: 404, json: {} });
    expect(await clientFor(idp).beginLogin({ redirectUri: idp.redirectUris[0]! })).toEqual({ ok: false, code: "idp_unavailable" });
    resetIdp(idp);
    idp.override.jwks = () => ({ status: 500, json: {} });
    expect(failureOf(await runLogin(clientFor(idp), idp))).toBe("idp_unavailable");
  });

  it("IdP som er stoppet gir idp_unavailable (fail closed) og virker igjen når den kommer tilbake på samme adresse", async () => {
    const flaky = await startFakeIdp();
    try {
      const client = clientFor(flaky, { discovery: { maxAgeMs: 1, maxStaleMs: 1, minRefreshIntervalMs: 0 }, jwks: { maxAgeMs: 1, maxStaleMs: 1, minRefreshIntervalMs: 0 } });
      expect(failureOf(await runLogin(client, flaky))).toBe("NO_ERROR");
      await new Promise((resolve) => setTimeout(resolve, 20));
      await flaky.stop();
      const down = await client.beginLogin({ redirectUri: flaky.redirectUris[0]! });
      expect(down).toEqual({ ok: false, code: "idp_unavailable" });
      await flaky.start();
      expect(failureOf(await runLogin(client, flaky))).toBe("NO_ERROR");
    } finally {
      await flaky.stop();
    }
  });

  it("stale-if-error: discovery og JWKS brukes fra cache innenfor stale-grensen når IdP-en er nede, og ikke lenger enn grensen", async () => {
    const stale = await startFakeIdp();
    try {
      let clock = 1_000_000;
      const client = clientFor(stale, { now: () => clock, discovery: { maxAgeMs: 1_000, maxStaleMs: 10_000, minRefreshIntervalMs: 0 }, jwks: { maxAgeMs: 1_000, maxStaleMs: 10_000, minRefreshIntervalMs: 0 } });
      // begin/complete bruker den injiserte klokken for iat-/exp-sjekken: lag tokens med samme klokke
      stale.claims = (c) => ({ ...c, iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 300, auth_time: Math.floor(clock / 1000) - 5 });
      expect(failureOf(await runLogin(client, stale))).toBe("NO_ERROR");
      // IdP-ens nettverk dør, men en allerede startet flyt kan fullføres med cachet nøkkel og discovery
      const begun = await client.beginLogin({ redirectUri: stale.redirectUris[0]! });
      if (!begun.ok) throw new Error("begin failed");
      const { location } = await stale.browse(begun.authorizationUrl);
      const params = new URL(location!).searchParams;
      clock += 5_000; // utløpt cache, men innenfor stale
      stale.override.discovery = () => ({ status: 503, json: {} });
      stale.override.jwks = () => ({ status: 503, json: {} });
      stale.claims = (c) => ({ ...c, iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 300, auth_time: Math.floor(clock / 1000) - 5 });
      const done = await client.completeLogin({ attempt: begun.attempt, callback: { code: params.get("code")!, state: params.get("state")! } });
      expect(done.ok).toBe(true);
      clock += 20_000; // forbi stale-grensen
      expect(await client.beginLogin({ redirectUri: stale.redirectUris[0]! })).toEqual({ ok: false, code: "idp_unavailable" });
    } finally {
      await stale.stop();
    }
  });
});

describe("konfigurasjon (resolveOidcConfig): fail closed og statiske årsaker", () => {
  const base = { issuer: "https://idp.example.test", clientId: "c", redirectUris: ["https://jarvis.example.test/auth/oidc/callback"] };
  const reasons = (over: object): string[] => { try { resolveOidcConfig({ ...base, ...over }); return []; } catch (e) { return e instanceof OidcConfigError ? [...e.reasons] : ["THREW_OTHER"]; } };

  it("gyldig minimal konfigurasjon (offentlig klient) aksepteres og får trygge standarder", () => {
    const resolved = resolveOidcConfig(base);
    expect(resolved).toMatchObject({ scopes: ["openid"], allowedAlgs: ["RS256", "ES256"], clockSkewSeconds: 30, method: "none", maxAuthAgeSeconds: undefined });
    expect(resolved.policy.allowedHosts.has("idp.example.test")).toBe(true);
    expect(resolved.policy.allowInsecureLoopback).toBe(false);
  });

  it("utsteder og redirect-URI: http utenfor loopback, query/fragment, innlogging i URL, jokertegn, duplikat og tom liste avvises", () => {
    expect(reasons({ issuer: "http://idp.example.test" })).toContain("issuer_not_https");
    expect(reasons({ issuer: "https://idp.example.test/?a=1" })).toContain("issuer_has_query_or_credentials");
    expect(reasons({ issuer: "https://user:pw@idp.example.test" })).toContain("issuer_has_query_or_credentials");
    expect(reasons({ issuer: "not a url" })).toContain("issuer_invalid");
    expect(reasons({ issuer: "http://127.0.0.1:9" })).toContain("issuer_not_https");
    expect(reasons({ redirectUris: [] })).toContain("redirect_uris_invalid");
    expect(reasons({ redirectUris: ["https://a.example.test/cb", "https://a.example.test/cb"] })).toContain("redirect_uris_invalid");
    for (const uri of ["http://jarvis.example.test/cb", "https://jarvis.example.test/cb#frag", "https://*.example.test/cb", "https://u:p@jarvis.example.test/cb", "ftp://x/cb"]) expect(reasons({ redirectUris: [uri] }), uri).toContain("redirect_uri_not_allowed_form");
    expect(reasons({ redirectUris: ["not a url"] })).toContain("redirect_uri_invalid");
    expect(reasons({ redirectUris: ["http://127.0.0.1:3010/cb", "http://localhost:3010/cb", "http://[::1]:3010/cb"] })).toEqual([]);
  });

  it("loopback-http for IdP-endepunkt krever eksplisitt testmodus", () => {
    expect(reasons({ issuer: "http://127.0.0.1:9", allowInsecureLoopback: true })).toEqual([]);
    expect(reasons({ issuer: "http://idp.example.test", allowInsecureLoopback: true })).toContain("issuer_not_https");
  });

  it("scopes, algoritmer, toleranser, grenser og acr_values valideres (ingen verdier i feilmeldingen)", () => {
    expect(reasons({ scopes: ["email"] })).toContain("scopes_invalid");
    expect(reasons({ scopes: ["openid", "bad scope"] })).toContain("scopes_invalid");
    expect(reasons({ allowedAlgs: [] })).toContain("algs_invalid");
    expect(reasons({ allowedAlgs: ["HS256"] })).toContain("algs_invalid");
    expect(reasons({ allowedAlgs: ["none"] })).toContain("algs_invalid");
    expect(reasons({ clockSkewSeconds: 121 })).toContain("clock_skew_invalid");
    expect(reasons({ clockSkewSeconds: -1 })).toContain("clock_skew_invalid");
    expect(reasons({ clockSkewSeconds: 1.5 })).toContain("clock_skew_invalid");
    expect(reasons({ maxLifetimeSeconds: 10 })).toContain("max_lifetime_invalid");
    expect(reasons({ maxIssuedAgeSeconds: 5 })).toContain("max_issued_age_invalid");
    expect(reasons({ maxAuthAgeSeconds: 0 })).toContain("max_auth_age_invalid");
    expect(reasons({ timeoutMs: 10 })).toContain("timeout_invalid");
    expect(reasons({ maxResponseBytes: 10 })).toContain("max_response_invalid");
    expect(reasons({ acrValues: ["a b"] })).toContain("acr_values_invalid");
    expect(reasons({ authStrength: { active: [{}] } })).toContain("auth_strength_policy_invalid");
    expect(reasons({ endpointHosts: ["bad host"] })).toContain("endpoint_host_invalid");
    expect(() => resolveOidcConfig({ ...base, clientId: "" })).toThrow(OidcConfigError);
  });

  it("klienttype og hemmelighet henger sammen: offentlig klient med hemmelighet og konfidensiell uten hemmelighet avvises", () => {
    expect(reasons({ clientSecret: async () => "x" })).toContain("secret_without_confidential_method");
    expect(reasons({ tokenEndpointAuthMethod: "client_secret_basic" })).toContain("confidential_method_without_secret");
    expect(reasons({ tokenEndpointAuthMethod: "client_secret_post", clientSecret: async () => "x" })).toEqual([]);
    expect(reasons({ tokenEndpointAuthMethod: "private_key_jwt" })).toContain("auth_method_invalid");
  });

  it("OidcConfigError.message nevner kun årsaksnavn - aldri konfigurasjonsverdier (utsteder, klient-id, hemmelighet)", () => {
    try {
      resolveOidcConfig({ ...base, issuer: "http://very-secret-host.example.test", clientId: "client-id-with-secret-ish-content", clientSecret: async () => "hunter2" });
      throw new Error("should have thrown");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).not.toMatch(/very-secret-host|client-id-with|hunter2/);
      expect(message).toMatch(/^oidc_config_invalid: /);
    }
  });
});
