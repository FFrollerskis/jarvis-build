#!/usr/bin/env node
// WP-MC1a: MUTANTSETTET for OIDC-adapteren. Hver mutant er én (eller noen få sammenhørende) tekstendring(er) i produksjonskoden som SKAL få minst én MC1a-test til å feile («drept»).
// Kjør fra repo-roten (DB-testene kan ikke kjøre som root): `MC1A_RUN_AS=postgres node apps/api/test/support/wpmc1a-mutants.mjs [id ...]`. `--list` skriver kun settet, `--check` verifiserer at hvert mønster finnes
// nøyaktig én gang (uten å kjøre tester). Vitest-arbeidere: `MC1A_WORKERS` (standard 2). Resultater skrives også til `MC1A_OUT` (JSON) hvis satt.
// Filen gjenopprettes ALLTID etter hver mutant (også ved feil og avbrudd). Et mønster som ikke finnes nøyaktig én gang gir INVALID (kildekoden har endret seg - oppdater mutanten, ikke testen). En mutant som
// ikke lar testene starte (syntaksfeil) telles IKKE som drept (SYNTAX). Drept = minst én assertion feilet (K) eller testfilen kunne ikke lastes pga. mutasjonen (KE: rapporteres separat).
// Overlevende mutanter må enten drepes av en ny test eller begrunnes som ekvivalente (se `equivalent`).
import { spawnSync } from "node:child_process";
import console from "node:console";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const RUN_AS = process.env.MC1A_RUN_AS;
const WORKERS = process.env.MC1A_WORKERS ?? "2";
const OUT = process.env.MC1A_OUT;
const BACKUP_DIR = process.env.MC1A_BACKUP_DIR;
/** Finnes denne fila mellom to mutanter, avbrytes kjøringen rent (filene er da gjenopprettet). `spawnSync` blokkerer signalhåndtering, så en stoppfil er den trygge måten å avbryte på. */
const STOP_FILE = process.env.MC1A_STOP_FILE;

const PA = "packages/provider-adapters/test/";
const AD = [`${PA}wpmc1a-oidc-id-token.test.ts`, `${PA}wpmc1a-oidc-client.test.ts`, `${PA}wpmc1a-oidc-jwks-cache.test.ts`, `${PA}wpmc1a-oidc-conformance.test.ts`, `${PA}wpmc1a-oidc-http.test.ts`];
const CT = ["packages/contracts/test/wpmc1a-identity-provider.test.ts"];
const CORE = "modules/core/test/";
const LINK = [`${CORE}wpmc1a-link-service.test.ts`];
const ATTEMPT = [`${CORE}wpmc1a-attempt-store.test.ts`, `${CORE}wpmc1a-login-service.test.ts`];
const LOGIN = [`${CORE}wpmc1a-login-service.test.ts`, `${CORE}wpmc1a-verified-login.test.ts`];
const VLOGIN = [`${CORE}wpmc1a-verified-login.test.ts`, `${CORE}wpmc1a-login-service.test.ts`];
const MIGRATION = [`${CORE}wpmc1a-migration.test.ts`];
const API = "apps/api/test/";
const ROUTES = [`${API}wpmc1a-oidc-routes.test.ts`];
const WIRING = [`${API}wpmc1a-oidc-wiring.test.ts`];
const DIFF = [`${API}wpmc1a-flag-off-differential.test.ts`, `${API}wpmc1a-oidc-wiring.test.ts`];
const ROUTES_WIRING = [`${API}wpmc1a-oidc-routes.test.ts`, `${API}wpmc1a-oidc-wiring.test.ts`];
/** Alt MC1a-testene: brukes i andre runde for overlevende («bredt sett»). */
export const ALL_TESTS = [...AD, ...CT, ...LINK, ...ATTEMPT, ...LOGIN, ...MIGRATION, ...ROUTES, ...WIRING, `${API}wpmc1a-flag-off-differential.test.ts`, `${API}wpmc1a-oidc-degraded.test.ts`, `${API}wpmc1a-runbook.test.ts`];

const IDT = "packages/provider-adapters/src/oidc/id-token.ts";
const JWS = "packages/provider-adapters/src/oidc/jws.ts";
const JWK = "packages/provider-adapters/src/oidc/jwk.ts";
const JWKS = "packages/provider-adapters/src/oidc/jwks.ts";
const DISC = "packages/provider-adapters/src/oidc/discovery.ts";
const HTTP = "packages/provider-adapters/src/oidc/http.ts";
const CLIENT = "packages/provider-adapters/src/oidc/client.ts";
const AUTHS = "packages/provider-adapters/src/oidc/auth-strength.ts";
const PKCE = "packages/provider-adapters/src/oidc/pkce.ts";
const CONTRACT = "packages/contracts/src/identity-provider.ts";
const ATT = "modules/core/src/services/oidc-attempt-store.ts";
const LNK = "modules/core/src/services/idp-link-service.ts";
const LGN = "modules/core/src/services/oidc-login-service.ts";
const VLG = "modules/core/src/services/verified-login.ts";
const RTE = "apps/api/src/oidc-routes.ts";
const WIR = "apps/api/src/oidc-wiring.ts";
const MAIN = "apps/api/src/main.ts";
const SRV = "apps/api/src/server.ts";
const M170 = "modules/core/src/db/migrations/170_identity_provider_links.sql";
const M171 = "modules/core/src/db/migrations/171_oidc_login_attempts.sql";

/** [id, beskrivelse, fil, endring | [endringer], testfiler, ekvivalent?] der en endring er [gammel tekst, ny tekst]. */
export const MUTANTS = [
  // --- id_token-validering (id-token.ts)
  ["M01", "iss sjekkes ikke", IDT, ['if (claims["iss"] !== ctx.issuer) throw new IdpError("id_token_issuer_mismatch");', 'if (false && claims["iss"] !== ctx.issuer) throw new IdpError("id_token_issuer_mismatch");'], AD],
  ["M02", "aud må ikke inneholde klienten", IDT, ['if (audiences === undefined || !audiences.includes(ctx.clientId)) throw new IdpError("id_token_audience_mismatch");', 'if (audiences === undefined) throw new IdpError("id_token_audience_mismatch");'], AD],
  ["M03", "azp sjekkes ikke", IDT, ['if (azp !== undefined && azp !== ctx.clientId) throw new IdpError("id_token_authorized_party_mismatch");', 'if (false && azp !== undefined && azp !== ctx.clientId) throw new IdpError("id_token_authorized_party_mismatch");'], AD],
  ["M04", "flere aud uten azp godtas", IDT, ['if (audiences.length > 1 && azp === undefined) throw new IdpError("id_token_authorized_party_mismatch");', 'if (false && audiences.length > 1 && azp === undefined) throw new IdpError("id_token_authorized_party_mismatch");'], AD],
  ["M05", "exp sjekkes ikke", IDT, ['if (nowS - skew >= exp) throw new IdpError("id_token_expired");', 'if (false && nowS - skew >= exp) throw new IdpError("id_token_expired");'], AD],
  ["M06", "exp-grensen er ikke-eksklusiv (>= blir >)", IDT, ['if (nowS - skew >= exp) throw new IdpError("id_token_expired");', 'if (nowS - skew > exp) throw new IdpError("id_token_expired");'], AD],
  ["M07", "nbf sjekkes ikke", IDT, ['if (nowS + skew < notBefore) throw new IdpError("id_token_not_yet_valid");', 'if (false && nowS + skew < notBefore) throw new IdpError("id_token_not_yet_valid");'], AD],
  ["M08", "iat i fremtiden godtas", IDT, ['if (iat > nowS + skew) throw new IdpError("id_token_issued_in_future");', 'if (false && iat > nowS + skew) throw new IdpError("id_token_issued_in_future");'], AD],
  ["M09", "exp == iat godtas", IDT, ['if (exp <= iat) throw new IdpError("id_token_claims_invalid");', 'if (exp < iat) throw new IdpError("id_token_claims_invalid");'], AD],
  ["M10", "maks levetid håndheves ikke", IDT, ['if (exp - iat > ctx.maxLifetimeSeconds) throw new IdpError("id_token_lifetime_too_long");', 'if (false && exp - iat > ctx.maxLifetimeSeconds) throw new IdpError("id_token_lifetime_too_long");'], AD],
  ["M11", "maks alder (iat) håndheves ikke", IDT, ['if (nowS - iat > ctx.maxIssuedAgeSeconds + skew) throw new IdpError("id_token_too_old");', 'if (false && nowS - iat > ctx.maxIssuedAgeSeconds + skew) throw new IdpError("id_token_too_old");'], AD],
  ["M12", "token utstedt FØR forsøket startet godtas", IDT, ['if (iat < ctx.attemptCreatedAtMs / 1000 - skew) throw new IdpError("id_token_too_old");', 'if (false && iat < ctx.attemptCreatedAtMs / 1000 - skew) throw new IdpError("id_token_too_old");'], AD],
  ["M13", "nonce sammenlignes ikke", IDT, ['if (typeof nonce !== "string" || !safeEqual(nonce, ctx.nonce)) throw new IdpError("id_token_nonce_mismatch");', 'if (typeof nonce !== "string") throw new IdpError("id_token_nonce_mismatch");'], AD],
  ["M14", "manglende nonce godtas", IDT, ['if (typeof nonce !== "string" || !safeEqual(nonce, ctx.nonce)) throw new IdpError("id_token_nonce_mismatch");', 'if (typeof nonce === "string" && !safeEqual(nonce, ctx.nonce)) throw new IdpError("id_token_nonce_mismatch");'], AD],
  ["M15", "subject med blanke ytterst godtas", IDT, [' || subject !== subject.trim()) throw new IdpError("id_token_subject_invalid");', ') throw new IdpError("id_token_subject_invalid");'], AD],
  ["M16", "tom subject godtas", IDT, ["const SUBJECT_PATTERN = /^[\\x20-\\x7E]{1,255}$/;", "const SUBJECT_PATTERN = /^[\\x20-\\x7E]{0,255}$/;"], AD],
  ["M17", "subject lengre enn 255 godtas", IDT, ["const SUBJECT_PATTERN = /^[\\x20-\\x7E]{1,255}$/;", "const SUBJECT_PATTERN = /^[\\x20-\\x7E]{1,5000}$/;"], AD],
  ["M18", "auth_time-alder (max_age) håndheves ikke", IDT, ['if (nowS - authTime > ctx.maxAuthAgeSeconds + skew) throw new IdpError("id_token_auth_too_old");', 'if (false && nowS - authTime > ctx.maxAuthAgeSeconds + skew) throw new IdpError("id_token_auth_too_old");'], AD],
  ["M19", "manglende auth_time godtas når max_age er bedt om", IDT, ['if (authTime === undefined) throw new IdpError("id_token_auth_time_missing");', 'if (false && authTime === undefined) throw new IdpError("id_token_auth_time_missing");'], AD],
  ["M20", "at_hash sammenlignes ikke", IDT, ['typeof atHash !== "string" || ctx.accessToken === undefined || !safeEqual(atHash, atHashOf(ctx.accessToken))', 'typeof atHash !== "string"'], AD],
  ["M21", "alg-allowlisten sjekkes ikke", IDT, ['if (!(ctx.allowedAlgs as readonly string[]).includes(parsed.alg)) throw new IdpError("id_token_alg_not_allowed");', 'if (false) throw new IdpError("id_token_alg_not_allowed");'], AD],
  ["M22", "kid kreves ikke", IDT, ['if (parsed.kid === undefined) throw new IdpError("id_token_key_missing");', 'if (false && parsed.kid === undefined) throw new IdpError("id_token_key_missing");'], AD],
  ["M23", "signaturen sjekkes ikke", IDT, ['if (!verifySignature(parsed, key)) throw new IdpError("id_token_signature_invalid");', 'if (false && !verifySignature(parsed, key)) throw new IdpError("id_token_signature_invalid");'], AD],
  ["M24", "auth_time i fremtiden (relativt til nå) godtas", IDT, ["value > nowS + skew || value > iat + skew", "value > iat + skew"], AD],
  // --- JWS/JWK (jws.ts, jwk.ts)
  ["M25", "crit avvises ikke", JWS, ['if ("crit" in header) return malformed;', "if (false) return malformed;"], AD],
  ["M26", "størrelsesgrensen for id_token er borte", JWS, ["token.length > MAX_ID_TOKEN_BYTES", "token.length > MAX_ID_TOKEN_BYTES * 1000"], AD],
  ["M27", "algoritme/nøkkeltype-samsvar sjekkes ikke i verifySignature", JWS, ["if (parsed.alg !== key.alg) return false;", ""], AD],
  ["M28", "private nøkkelparametre i JWKS avvises ikke", JWK, ["for (const name of PRIVATE_PARAMS) if (name in jwk) return undefined;", "for (const name of PRIVATE_PARAMS) if (false && name in jwk) return undefined;"], AD],
  ["M29", "RSA-minstestørrelse håndheves ikke (begge sjekker)", JWK, [["bitLength(n) < MIN_RSA_BITS", "bitLength(n) < 512"], ["(key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS", "(key.asymmetricKeyDetails?.modulusLength ?? 0) < 512"]], AD],
  ["M30", "duplikate kid beholdes (siste vinner)", JWK, ["if (keys.has(key.kid) || duplicates.has(key.kid)) {", "if (false) {"], AD],
  ["M31", "use må ikke være sig", JWK, ['if (jwk["use"] !== undefined && jwk["use"] !== "sig") return undefined;', "if (false) return undefined;"], AD],
  ["M32", "deklarert alg i RSA-nøkkel sjekkes ikke", JWK, ['if (declaredAlg !== undefined && declaredAlg !== "RS256") return undefined;', "if (false) return undefined;"], AD],
  // --- JWKS-cache (jwks.ts)
  ["M33", "ingen oppfriskningsgrense (alle ukjente kid henter på nytt)", JWKS, ["return this.lastAttemptAt === undefined || this.deps.now() - this.lastAttemptAt >= this.deps.minRefreshIntervalMs;", "return true;"], AD],
  ["M34", "stale-if-error også etter valideringsfeil", JWKS, ["(this.lastFailure === undefined || isTransient(this.lastFailure))", "true"], AD],
  ["M35", "stale-grensen håndheves ikke", JWKS, ["this.fetchedAt !== undefined && now - this.fetchedAt < this.deps.maxStaleMs && (", "this.fetchedAt !== undefined && ("], AD],
  ["M36", "nytt nøkkelsett erstatter ikke det gamle (fjernet nøkkel gjelder fortsatt)", JWKS, ["this.keys = parsed.keys;", "this.keys = new Map([...this.keys, ...parsed.keys]);"], AD],
  ["M37", "nøkkelens alg må ikke samsvare med tokenets", JWKS, ['if (key === undefined || key.alg !== alg) throw new IdpError("id_token_key_unknown");', 'if (key === undefined) throw new IdpError("id_token_key_unknown");'], AD],
  ["M38", "ingen single-flight (samtidige hentinger slås ikke sammen)", JWKS, ["    if (this.inflight === undefined) {\n      this.lastAttemptAt = this.deps.now();", "    if (true) {\n      this.lastAttemptAt = this.deps.now();"], AD],
  // --- discovery og HTTP (discovery.ts, http.ts)
  ["M39", "discovery-issuer sjekkes ikke", DISC, ['if (json["issuer"] !== this.deps.issuer) throw new IdpError("discovery_issuer_mismatch");', 'if (false) throw new IdpError("discovery_issuer_mismatch");'], AD],
  ["M40", "PKCE S256 kreves ikke i discovery", DISC, ['if (!includes("code_challenge_methods_supported", "S256")) throw new IdpError("pkce_s256_unsupported");', 'if (false) throw new IdpError("pkce_s256_unsupported");'], AD],
  ["M41", "stale discovery også etter valideringsfeil", DISC, ['const transient = err instanceof IdpError && (err.code === "idp_unavailable" || err.code === "idp_timeout" || err.code === "idp_response_too_large");', "const transient = true;"], AD],
  ["M42", "endepunkt i discovery sjekkes ikke mot policy", DISC, ['const url = parseEndpointUrl(raw, this.deps.policy);\n      if (url === undefined) throw new IdpError("endpoint_not_allowed");', "const url = new URL(raw);"], AD],
  ["M43", "omdirigeringer følges", HTTP, ['redirect: "error",', 'redirect: "follow",'], AD],
  ["M44", "størrelsesgrensen for svar håndheves ikke under lesing", HTTP, ["if (total > maxBytes) {", "if (total > maxBytes * 1000000) {"], AD],
  ["M45", "http godtas for endepunkter", HTTP, ["if (!secure && !loopbackHttp) return undefined;", "if (false) return undefined;"], AD],
  ["M46", "vertsallowlisten sjekkes ikke", HTTP, ["if (!policy.allowedHosts.has(hostKey(url))) return undefined;", "if (false) return undefined;"], AD],
  ["M47", "legitimasjon/fragment i endepunkt-URL godtas", HTTP, ['if (url.username !== "" || url.password !== "" || url.hash !== "") return undefined;', "if (false) return undefined;"], AD],
  ["M48", "http-loopback tillates uten testbryteren", HTTP, ['const loopbackHttp = url.protocol === "http:" && policy.allowInsecureLoopback && LOOPBACK_HOSTS.has(url.hostname);', 'const loopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);'], AD],
  // --- klienten (client.ts)
  ["M49", "redirect_uri mot allowlisten sjekkes ikke ved start", CLIENT, ['if (!this.config.redirectUris.includes(input.redirectUri)) throw new IdpError("redirect_uri_not_allowed");', 'if (false) throw new IdpError("redirect_uri_not_allowed");'], AD],
  ["M50", "state sammenlignes ikke", CLIENT, ['if (typeof callback.state !== "string" || !safeEqual(callback.state, attempt.state)) throw new IdpError("state_mismatch");', 'if (typeof callback.state !== "string") throw new IdpError("state_mismatch");'], AD],
  ["M51", "error i callback ignoreres", CLIENT, ['if (callback.error !== undefined) throw new IdpError("callback_error");', ""], AD],
  ["M52", "iss i svaret (RFC 9207) sjekkes ikke", CLIENT, ["if (callback.iss !== undefined ? callback.iss !== this.config.issuer : discovery.issParameterSupported) throw new IdpError(\"callback_issuer_mismatch\");", 'if (false) throw new IdpError("callback_issuer_mismatch");'], AD],
  ["M53", "code_verifier sendes ikke til tokenendepunktet", CLIENT, ["redirect_uri: attempt.redirectUri, code_verifier: attempt.codeVerifier });", "redirect_uri: attempt.redirectUri });"], AD],
  ["M54", "code_challenge_method plain", CLIENT, ['url.searchParams.set("code_challenge_method", PKCE_METHOD);', 'url.searchParams.set("code_challenge_method", "plain");'], AD],
  ["M55", "code_challenge er selve verifieren (plain)", CLIENT, ['url.searchParams.set("code_challenge", codeChallengeS256(attempt.codeVerifier));', 'url.searchParams.set("code_challenge", attempt.codeVerifier);'], AD],
  ["M56", "state sendes ikke til IdP-en", CLIENT, ['url.searchParams.set("state", attempt.state);', ""], AD],
  ["M57", "nonce sendes ikke til IdP-en", CLIENT, ['url.searchParams.set("nonce", attempt.nonce);', ""], AD],
  ["M58", "manglende id_token gir ikke id_token_missing", CLIENT, ['if (typeof idToken !== "string" || idToken.length === 0) throw new IdpError("id_token_missing");', 'if (false) throw new IdpError("id_token_missing");'], AD],
  ["M59", "token_type må ikke være bearer", CLIENT, ['if (tokenType !== undefined && !(typeof tokenType === "string" && tokenType.toLowerCase() === "bearer")) throw new IdpError("idp_response_invalid");', 'if (false) throw new IdpError("idp_response_invalid");'], AD],
  ["M60", "tom klienthemmelighet godtas", CLIENT, ['if (typeof secret !== "string" || secret.length === 0) throw new IdpError("config_invalid");', "if (false) throw new IdpError(\"config_invalid\");"], AD],
  ["M61", "4xx fra tokenendepunktet gir ikke token_exchange_rejected", CLIENT, ['if (response.status >= 400 && response.status < 500 && response.status !== 429) throw new IdpError("token_exchange_rejected");', ""], AD],
  // --- styrke og PKCE (auth-strength.ts, pkce.ts)
  ["M62", "regel uten betingelser treffer alt", AUTHS, ["return rule.acr !== undefined || rule.amr_all !== undefined || rule.amr_any !== undefined;", "return true;"], AD],
  ["M63", "amr_all krever bare ett treff", AUTHS, ["!rule.amr_all.every((value) => amr.includes(value))", "!rule.amr_all.some((value) => amr.includes(value))"], AD],
  ["M64", "acr sammenlignes ikke med regelen", AUTHS, ["(claims.acr === undefined || !rule.acr.includes(claims.acr))", "(claims.acr === undefined)"], AD],
  ["M65", "code_verifier for kort", PKCE, ["random(48)", "random(8)"], AD],
  ["M66", "code_challenge bruker SHA-1", PKCE, ['createHash("sha256").update(verifier, "ascii")', 'createHash("sha1").update(verifier, "ascii")'], AD],
  // --- kontrakten (identity-provider.ts)
  ["M67", "IdentityAssertion er ikke strict (roller/organisasjon slipper gjennom)", CONTRACT, ["  .strict();\nexport type IdentityAssertion = z.infer<typeof IdentityAssertionSchema>;", "  ;\nexport type IdentityAssertion = z.infer<typeof IdentityAssertionSchema>;"], [...CT, ...LOGIN]],
  ["M68", "passive er like sterk som active", CONTRACT, ["{ passive: 0, active: 1 }", "{ passive: 1, active: 1 }"], [...CT, ...LOGIN]],
  ["M69", "standardtabellen for acr/amr er for lemfeldig (pwd alene gir active)", CONTRACT, ['{ amr_all: ["pwd", "otp"] }]', '{ amr_all: ["pwd", "otp"] }, { amr_any: ["pwd"] }]'], [...CT, `${API}wpmc1a-runbook.test.ts`]],
  ["M70", "`signed` kan være en IdP-styrke", CONTRACT, ['z.enum(["passive", "active"])', 'z.enum(["passive", "active", "signed"])'], CT],
  // --- forsøkslageret (oidc-attempt-store.ts)
  ["M71", "binding sammenlignes ikke (innloggings-CSRF)", ATT, ["bindingSecret.length > 256 || !hexEqual(row.binding_hash, sha256(bindingSecret))", "bindingSecret.length > 256"], ATTEMPT],
  ["M72", "utløpt forsøk kan forbrukes", ATT, ['if (row.expired) return { ok: false, reason: "expired" };', ""], ATTEMPT],
  ["M73", "replay: brukt forsøk kan forbrukes igjen", ATT, [['if (row.used) return { ok: false, reason: "already_used" };', ""], ["WHERE attempt_id = $1 AND consumed_at IS NULL\"", "WHERE attempt_id = $1\""]], ATTEMPT],
  ["M74", "taket på åpne forsøk håndheves ikke", ATT, ['if ((pending.rows[0] as { n: number }).n >= this.options.maxPending) return { ok: false, reason: "too_many_pending" };', ""], ATTEMPT],
  ["M75", "TTL-taket (15 min) håndheves ikke i lageret", ATT, ["options.ttlSeconds > OIDC_ATTEMPT_MAX_TTL_SECONDS", "false"], ATTEMPT],
  // --- koblingstjenesten (idp-link-service.ts)
  ["M76", "opprettelse uten signert økt", LNK, ['if (actor.auth_strength !== "signed") {', "if (false) {"], LINK],
  ["M77", "opprettelse uten autorisasjon", LNK, ["if (!(await this.authorized(actor, input.person_id))) {", "if (false) {"], LINK],
  ["M78", "autorisasjon tolkes løst (truthy godtas)", LNK, ["person_id: personId })) === true;", "person_id: personId })) !== false;"], LINK],
  ["M79", "feil i autorisasjon tolkes som ja", LNK, ["person_id: personId })) === true;\n    } catch {\n      return false;", "person_id: personId })) === true;\n    } catch {\n      return true;"], LINK],
  ["M80", "medlemskap kontrolleres ikke før opprettelse", LNK, ['if (!membership.rowCount) return deny("membership_missing");', ""], LINK],
  ["M81", "samme (issuer, subject) kan koples om til en annen person", LNK, ['if (row["person_id"] !== input.person_id) return deny("subject_linked_to_other_person");', ""], LINK],
  ["M82", "konflikt på tvers av tenants gir feil i stedet for avvisning", LNK, ["ON CONFLICT DO NOTHING RETURNING ${COLUMNS}", "RETURNING ${COLUMNS}"], LINK],
  ["M83", "approval_ref kommer fra kalleren", LNK, ["const approvalRef = approvalRefOf(actor);", 'const approvalRef = "client-supplied";'], LINK],
  ["M84", "revokering tillatt for passive økter", LNK, ['if (actor.auth_strength === "passive") {', "if (false) {"], LINK],
  ["M85", "revokering uten autorisasjon", LNK, ['if (!(await this.authorized(actor, personId))) return deny("not_authorized", { target_person_id: personId });', ""], LINK],
  ["M86", "resolve finner også revokerte koblinger", LNK, ["WHERE issuer = $1 AND subject = $2 AND status = 'active'", "WHERE issuer = $1 AND subject = $2"], [...LINK, ...LOGIN]],
  ["M87", "subject_ref uavhengig av issuer", LNK, ['createHash("sha256").update(`${issuer}\\n${subject}`, "utf8")', 'createHash("sha256").update(subject, "utf8")'], [...LINK, `${API}wpmc1a-runbook.test.ts`]],
  ["M88", "liste uten autorisasjon", LNK, ['await this.auditDenial(actor, "list", "not_authorized", { target_person_id: personId });\n      return { ok: false, reason: "not_authorized" };', ""], LINK],
  // --- innloggingstjenesten og VerifiedLogin
  ["M89", "beviset fra adapteren valideres ikke på nytt", LGN, ["const parsed = IdentityAssertionSchema.safeParse(done.assertion);", "const parsed = { success: true as const, data: done.assertion };"], LOGIN],
  ["M90", "bevisets utsteder sjekkes ikke mot adapterens", LGN, ['if (assertion.issuer !== this.deps.adapter.issuer) return this.fail("callback", "assertion_issuer_mismatch", "token_invalid", { attempt_id: attemptId });', ""], LOGIN],
  ["M91", "forsøkets utsteder sjekkes ikke mot adapterens", LGN, ['if (consumed.issuer !== this.deps.adapter.issuer) return this.fail("callback", "attempt_issuer_mismatch", "callback_invalid", { attempt_id: attemptId });', ""], LOGIN],
  ["M92", "styrketaket håndheves ikke", LGN, ["if (!idpAuthStrengthAtLeast(assertion.auth_strength, this.minStrength)) {", "if (false) {"], LOGIN],
  ["M93", "standard minste styrke er passive", LGN, ['this.minStrength = deps.minAuthStrength ?? "active";', 'this.minStrength = deps.minAuthStrength ?? "passive";'], LOGIN],
  ["M94", "medlemskap kontrolleres ikke ved innlogging", LGN, ["if (!membership.rowCount) return false;", ""], LOGIN],
  ["M95", "mislykkede forsøk revideres ikke", LGN, ['await this.auditFailure("oidc_login_failed", stage, code, category, extra);', ""], LOGIN],
  ["M96", "vellykket innlogging revideres under feil type", LGN, ['type: "oidc_login_verified", decision: "ALLOW"', 'type: "oidc_login_ok", decision: "ALLOW"'], LOGIN],
  ["M97", "VerifiedLogin lever 100 ganger for lenge", LGN, ["expires_at_ms: verifiedAtMs + VERIFIED_LOGIN_TTL_MS", "expires_at_ms: verifiedAtMs + 100 * VERIFIED_LOGIN_TTL_MS"], LOGIN],
  ["M98", "ukoblet identitet revideres ikke", LGN, ['await this.auditFailure("oidc_login_unlinked", "callback", "identity_not_linked", "identity_not_linked", { attempt_id: attemptId, issuer: assertion.issuer, subject_ref: ref, auth_strength: assertion.auth_strength });', ""], LOGIN],
  ["M99", "VerifiedLogin kan forbrukes flere ganger", VLG, ['if (entry.consumed) throw new VerifiedLoginError("already_consumed");', ""], VLOGIN],
  ["M100", "VerifiedLogin utløper først ETTER grensen (>= blir >)", VLG, ['if (nowMs >= entry.data.expires_at_ms) throw new VerifiedLoginError("expired");', 'if (nowMs > entry.data.expires_at_ms) throw new VerifiedLoginError("expired");'], VLOGIN],
  ["M101", "VerifiedLogin lekker innholdet i JSON", VLG, ["toJSON: (): { sealed: true } => ({ sealed: true }),", "toJSON: () => ({ sealed: true, ...data }) as never,"], VLOGIN],
  ["M102", "VerifiedLogin er ikke frosset", VLG, ["const sealed = Object.freeze({", "const sealed = Object({"], VLOGIN],
  // --- rutene (oidc-routes.ts)
  ["M103", "redirect_uri mot allowlisten sjekkes ikke i ruten", RTE, ['if (!deps.redirectUris.includes(redirectUri)) return respond(h.res, 400, { error: "malformed_request", reason: "invalid_redirect_uri", request_id: requestId });', ""], ROUTES],
  ["M104", "ukjente start-parametre avvises ikke", RTE, ['if (key !== "redirect_uri") return respond(h.res, 400, { error: "malformed_request", reason: "unknown_parameter", request_id: requestId });', ""], ROUTES],
  ["M105", "cookie uten HttpOnly", RTE, ["; HttpOnly; SameSite=Lax${", "; SameSite=Lax${"], ROUTES],
  ["M106", "cookie med SameSite=None", RTE, ["; HttpOnly; SameSite=Lax${", "; HttpOnly; SameSite=None${"], ROUTES],
  ["M107", "binding-cookien slettes ikke ved mislykket callback", RTE, ['return failureResponse(h.res, result.category, requestId, { "set-cookie": clear });', "return failureResponse(h.res, result.category, requestId);"], ROUTES],
  ["M108", "duplikat binding-cookie godtas (første vinner)", RTE, ["if (values.length !== 1) return undefined;", "if (values.length < 1) return undefined;"], ROUTES_WIRING],
  ["M109", "503 uten retry-after", RTE, ['...(mapped.status === 503 ? { "retry-after": "30" } : {}), ', ""], ROUTES],
  ["M110", "link uten step-up i ruten (kanal)", RTE, ['if (denial !== undefined) return h.json(403, { error: "step_up_required", reason: denial, request_id: requestId });', ""], ROUTES],
  ["M111", "link uten typet bekreftelse", RTE, ['    if (body["confirm"] !== phrase) return h.json(400, { error: "confirmation_required", confirm_phrase: phrase, request_id: requestId });\n    const created', "    const created"], ROUTES],
  ["M112", "revokering uten typet bekreftelse", RTE, ['    const phrase = `REVOKE ${linkId}`;\n    if (body["confirm"] !== phrase) return h.json(400, { error: "confirmation_required", confirm_phrase: phrase, request_id: requestId });\n', "    const phrase = `REVOKE ${linkId}`;\n"], ROUTES],
  ["M113", "issuer kan komme fra kroppen", RTE, [['"reason", "confirm"] as const;', '"reason", "confirm", "issuer"] as const;'], ["issuer: deps.issuer, subject })", 'issuer: (body["issuer"] as string | undefined) ?? deps.issuer, subject })']], ROUTES],
  ["M114", "koblingsruten uten eier-port", RTE, ['if (!(await h.requireOwner(identity, { tool_id: "idp_links", action }))) return;', ""], ROUTES],
  ["M115", "identity_not_linked gir 200", RTE, ['identity_not_linked: { status: 403, error: "identity_not_linked" },', 'identity_not_linked: { status: 200, error: "identity_not_linked" },'], ROUTES],
  ["M116", "callback påstår at en sesjon er utstedt", RTE, ['session: "not_issued"', 'session: "issued"'], ROUTES],
  ["M117", "duplikate callback-parametre godtas", RTE, ["if (all.length > 1 || value.length > max) return null;", "if (value.length > max) return null;"], ROUTES],
  ["M118", "svar uten no-store", RTE, ['"cache-control": "no-store",', '"cache-control": "max-age=60",'], ROUTES],
  // --- wiring, main og server
  ["M119", "flagget er ikke eksakt (ON/blanke godtas)", WIR, ['if (raw !== "on") {', 'if (raw.trim().toLowerCase() !== "on") {'], WIRING],
  ["M120", "blandede redirect-skjemaer godtas", WIR, ["if (!parsed.ok || cookie === undefined) {", "if (!parsed.ok) {"], WIRING],
  ["M121", "standard minste styrke i wiringen er passive", WIR, ['const minRaw = text("JARVIS_OIDC_MIN_AUTH_STRENGTH") ?? "active";', 'const minRaw = text("JARVIS_OIDC_MIN_AUTH_STRENGTH") ?? "passive";'], WIRING],
  ["M122", "test-bryteren allowInsecureLoopback er alltid på", WIR, ["...(options.allowInsecureLoopback === true ? { allowInsecureLoopback: true } : {})", "allowInsecureLoopback: true"], WIRING],
  ["M123", "ugyldig konfigurasjon stopper ikke oppstarten", MAIN, ['if (oidcWiring.state === "invalid_config") process.exit(1);', ""], WIRING],
  ["M124", "oidc settes selv om wiringen er AV", MAIN, ["...(oidcWiring.api !== null ? { oidc: oidcWiring.api } : {})", "oidc: oidcWiring.api as never"], WIRING],
  ["M125", "OIDC-ruter finnes uten deps.oidc", SRV, ['if (deps.oidc && (url.pathname.startsWith("/auth/oidc/") || url.pathname === OIDC_LINKS_PATH)) {', 'if ((url.pathname.startsWith("/auth/oidc/") || url.pathname === OIDC_LINKS_PATH)) {'], DIFF],
  ["M126", "strenge grenser for OIDC-stier også uten flagget", SRV, ["deps?.oidc !== undefined ? new Set(OIDC_STRICT_PATHS) : new Set<string>()", "new Set(OIDC_STRICT_PATHS)"], DIFF],
  ["M127", "OIDC-stier er ikke streng-begrenset med flagget på", SRV, ["commsStrict.has(path) || oidcStrict.has(path)", "commsStrict.has(path)"], ROUTES],
  // --- migrasjoner
  ["M128", "(issuer, subject) er unikt kun per tenant", M170, ["CONSTRAINT identity_provider_links_subject_key UNIQUE (issuer, subject),", "CONSTRAINT identity_provider_links_subject_key UNIQUE (tenant_id, issuer, subject),"], MIGRATION],
  ["M129", "bindingen til en kobling er ikke uforanderlig", M170, ["CREATE TRIGGER identity_provider_links_immutable_binding\n  BEFORE UPDATE ON identity_provider_links\n  FOR EACH ROW EXECUTE FUNCTION identity_provider_links_guard();", ""], MIGRATION],
  ["M130", "ingen komposit-FK mot medlemskap", M170, ["  CONSTRAINT identity_provider_links_membership_fkey FOREIGN KEY (person_id, tenant_id) REFERENCES person_tenants (person_id, tenant_id) ON DELETE CASCADE,\n", ""], MIGRATION],
  ["M131", "forsøk-TTL har ikke øvre grense i skjemaet", M171, ["CONSTRAINT oidc_login_attempts_ttl_ck CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes')", "CONSTRAINT oidc_login_attempts_ttl_ck CHECK (expires_at > created_at)"], MIGRATION],
  ["M132", "state er ikke unik per tenant", M171, ["  CONSTRAINT oidc_login_attempts_state_key UNIQUE (tenant_id, state_hash),\n", ""], MIGRATION],
  ["M133", "RLS er ikke FORCE på koblingstabellen", M170, ["ALTER TABLE identity_provider_links FORCE ROW LEVEL SECURITY;", ""], MIGRATION],
  // --- SEC2 K7e (rettet av lead): revokeringsbegrunnelsen er fritekst og skal skannes før den lagres
  ["M134", "revoke_reason lagres uskannet (SEC2 K7e: skann først, kutt etterpå)", LNK, ["[input.link_id, actor.person_id, clipRedacted(reason, 200)]", "[input.link_id, actor.person_id, reason]"], LINK]
];

const edits = (m) => (Array.isArray(m[3][0]) ? m[3] : [m[3]]);
const count = (text, needle) => (needle === "" ? 0 : text.split(needle).length - 1);

function check(m) {
  const text = readFileSync(resolve(ROOT, m[2]), "utf8");
  return edits(m).every(([oldText]) => count(text, oldText) === 1);
}

function vitest(files) {
  const script = `export HOME=/tmp/pg-home npm_config_manage_package_manager_versions=false PATH=/opt/node22/bin:$PATH NODE_OPTIONS=--max-old-space-size=2048; cd '${ROOT}' && timeout -k 5 900 pnpm exec vitest run --maxWorkers=${WORKERS} ${files.map((f) => `'${f}'`).join(" ")}`;
  const result = RUN_AS
    ? spawnSync("su", [RUN_AS, "-s", "/bin/bash", "-c", script], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
    : spawnSync("bash", ["-c", script], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const failed = /Tests\s+(\d+) failed/.exec(output);
  const passed = /Tests\s+(?:\d+ failed \| )?(\d+) passed/.exec(output);
  const ran = passed !== null || failed !== null;
  const syntax = /SyntaxError|Transform failed|Unexpected token|Expected "/.test(output) && !ran;
  return { exit: result.status ?? 1, failedTests: failed ? Number(failed[1]) : 0, passedTests: passed ? Number(passed[1]) : 0, ran, syntax, output };
}

function runOne(m, wide) {
  const file = resolve(ROOT, m[2]);
  const original = readFileSync(file, "utf8");
  if (BACKUP_DIR) {
    mkdirSync(BACKUP_DIR, { recursive: true });
    copyFileSync(file, resolve(BACKUP_DIR, m[2].replaceAll("/", "__")));
  }
  let mutated = original;
  for (const [oldText, newText] of edits(m)) {
    if (count(mutated, oldText) !== 1) return { id: m[0], status: "INVALID", detail: `mønsteret finnes ${count(mutated, oldText)} ganger` };
    mutated = mutated.replace(oldText, () => newText);
  }
  const restore = () => writeFileSync(file, original);
  const onSignal = () => { restore(); process.exit(130); };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    writeFileSync(file, mutated);
    const files = wide ? ALL_TESTS : m[4];
    const r = vitest(files);
    if (r.syntax) return { id: m[0], status: "SYNTAX", detail: "mutanten gjorde koden ugyldig (ikke talt)" };
    const status = r.exit === 0 ? "SURVIVED" : r.failedTests > 0 ? "KILLED" : "KILLED_BY_ERROR";
    return { id: m[0], status, failed: r.failedTests, passed: r.passedTests, tests: files.length };
  } finally {
    restore();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--list")) {
    for (const m of MUTANTS) console.log(`${m[0]}  ${m[1]}${m[5] ? "  [ekvivalent]" : ""}`);
    console.log(`${MUTANTS.length} mutanter`);
    return;
  }
  const ids = args.filter((a) => !a.startsWith("--"));
  const selected = ids.length > 0 ? MUTANTS.filter((m) => ids.includes(m[0])) : MUTANTS;
  if (args.includes("--check")) {
    let bad = 0;
    for (const m of selected) {
      const ok = check(m);
      if (!ok) { bad += 1; console.log(`INVALID ${m[0]} ${m[1]}`); }
    }
    console.log(`${selected.length - bad}/${selected.length} mønstre finnes nøyaktig én gang`);
    process.exit(bad === 0 ? 0 : 1);
  }
  const results = [];
  for (const m of selected) {
    if (STOP_FILE && existsSync(STOP_FILE)) {
      console.log("STOPPFIL funnet: avbryter mellom to mutanter (alle filer er gjenopprettet)");
      break;
    }
    const started = Date.now();
    let r = runOne(m, false);
    let widened = false;
    if (r.status === "SURVIVED" && args.includes("--wide")) {
      widened = true;
      r = runOne(m, true);
      r.widened = true;
    }
    r.description = m[1];
    r.seconds = Math.round((Date.now() - started) / 1000);
    results.push(r);
    console.log(`${r.status.padEnd(15)} ${m[0]}  ${m[1]}${widened ? "  (bredt sett)" : ""}  [${r.seconds}s${r.failed !== undefined ? `, ${r.failed} feilet` : ""}]`);
    if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 2));
  }
  const tally = (s) => results.filter((r) => r.status === s).length;
  console.log(`\nDREPT ${tally("KILLED")} (+${tally("KILLED_BY_ERROR")} via lastefeil), OVERLEVDE ${tally("SURVIVED")}, UGYLDIGE ${tally("INVALID")}, SYNTAKSFEIL ${tally("SYNTAX")} av ${results.length}`);
  for (const r of results.filter((x) => x.status === "SURVIVED" || x.status === "INVALID" || x.status === "SYNTAX")) console.log(`  ${r.status} ${r.id}: ${r.description}`);
}

await main();
