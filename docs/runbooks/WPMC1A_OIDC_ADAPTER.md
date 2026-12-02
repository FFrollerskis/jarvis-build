# WP-MC1a (HF3 MC-1 del a): IdentityProviderAdapter og generisk OIDC-klient (runbook)

**Status: `DORMANT`** (flagget `JARVIS_OIDC` er AV som standard og slår KUN på ved den eksakte verdien `on`; flagg AV er atferdslikt main, bevist av en differensialtest mot et opptak av main) **og `NOT_VERIFIED`** (ingenting er kjørt mot en ekte identitetsleverandør (IdP), en ekte NAS eller en ekte nettleser; alt er bevist mot en fake IdP på loopback, ekte embedded Postgres og ekte HTTP-ruter lokalt).

Ordforråd (kun disse brukes): `WIRED`, `DORMANT`, `BUILT_UNWIRED`, `PARTIAL`, `DEFERRED`, `BLOCKED_EXTERNAL`, `NOT_BUILT`, `NOT_VERIFIED`. Ingenting her er `VERIFIED`: det krever et kjørt artefakt fra eierens egen drift (§11).

## 0. Hva er bygget

| Krav | Hva | Status | Hvor |
|---|---|---|---|
| K1 | Porten `IdentityProviderAdapter` og beviset `IdentityAssertion` (kun bevis, ingen roller/grupper/organisasjon) | `DORMANT` | `packages/contracts/src/identity-provider.ts` |
| K2 | Generisk OIDC-klient: authorization code + PKCE S256, discovery, JWKS med cache, id_token-validering med `node:crypto` (ingen ny avhengighet) | `DORMANT` | `packages/provider-adapters/src/oidc/*` |
| K3 | Fake IdP på loopback + konformitetssuite (kjøres også mot en ekte IdP når `JARVIS_OIDC_CONFORMANCE_*` er satt) | testhjelper; ekte-IdP-delen `NOT_VERIFIED` | `packages/provider-adapters/test/support/*`, `wpmc1a-oidc-conformance.test.ts` |
| K4 | Kobling (issuer, subject) -> person: tabell `identity_provider_links` (migrasjon 170) og `IdentityProviderLinkService` | `WIRED` (tabellen finnes alltid, tom og ubrukt uten flagget); tjenesten `DORMANT` | `modules/core/src/services/idp-link-service.ts` |
| K5 | Innloggingsforsøk (tabell `oidc_login_attempts`, migrasjon 171, `OidcAttemptStore`) og `OidcLoginService` | `WIRED` (tabellen) / `DORMANT` (tjenestene) | `modules/core/src/services/oidc-attempt-store.ts`, `oidc-login-service.ts` |
| K6 | `VerifiedLogin`: forseglet, kortlevd (60 s), enkeltbruk, aldri serialisert; kontrakten mot MC3 | `DORMANT` | `modules/core/src/services/verified-login.ts` |
| K7 | Degradert modus: IdP-avbrudd berører ikke grants og feiler OIDC-rutene lukket; «ingen nye koblinger ved IdP-brudd» er `PARTIAL` (ikke håndhevet, §7) | `DORMANT` (bevist lokalt) / `PARTIAL` | `apps/api/test/wpmc1a-oidc-degraded.test.ts` |
| K8 | Revisjon og anti-misbruk (strenge per-IP-grenser, tak på åpne forsøk, nøytrale feilsvar) | `DORMANT` | `apps/api/src/oidc-routes.ts` |
| K9 | Ruter og wiring bak `JARVIS_OIDC` | `DORMANT` | `apps/api/src/oidc-routes.ts`, `oidc-wiring.ts`, `main.ts`, `server.ts` |
| K10 | Konfigurasjon (`JARVIS_OIDC_*`), compose, `.env.example` | `WIRED` (tomme standardverdier) | `infra/local/service-env.mjs`, `.env.example` |

Ikke bygget (bevisst, byggeordren): utstedelse av økt/grant/cookie etter innlogging og org-bytte (`DEFERRED`: MC3), passkey/WebAuthn (`DEFERRED`: MC1b; passkey-legitimasjonen lagres hos IdP-en, aldri i Jarvis), ny hendelsesplan (`DEFERRED`: MC13a; revisjon bruker eksisterende `audit_events`), endringer i klasse D/step-up/Policy Gateway (`DEFERRED`: MC7), en egen IdP som compose-tjeneste eller leverandør-SDK (`NOT_BUILT`; ingen leverandør er valgt).

## 1. Ansvarsdeling (D-64-porten)

`CORE_DEPENDENCY_DECISION_REQUIRED=false` for DENNE pakken (ingen leverandør er valgt; D-64-porten kjøres PÅ NYTT når eieren velger et konkret produkt, se §12): IdP-en er en identitetsKILDE bak en adapter, ikke Jarvis' domenekjerne. System-of-record er `HYBRID_WITH_CLEAR_AUTHORITY`:

- **IdP-en beviser HVEM** som logget inn (`issuer` + `subject`, signert id_token).
- **Jarvis' egen Postgres avgjør hva personen KAN**: medlemskap, eier/delegat, limits, klasse D og godkjenninger. Koblingen mellom en IdP-identitet og en person er en Jarvis-eid rad som kun den suverene eieren kan opprette.
- Det IdP-en aldri får bestemme: roller, grupper og organisasjons-claims leses ikke (beviset er `.strict()` og avviser dem); e-post er kun visningstekst og brukes aldri til å finne eller koble en person; styrken kan aldri bli `signed`; ingenting kobles automatisk.
- Å bytte IdP er en konfigurasjonsendring pluss nye koblinger per person. Jarvis-eide data går ikke tapt (koblinger, medlemskap, authority og revisjon er Jarvis' egne), men IdP-ens EGEN legitimasjon (passord, passkey, MFA-enheter) kan ikke flyttes mellom IdP-er: hver bruker må registrere ny legitimasjon hos den nye IdP-en.

## 2. Konfigurasjon (api-containeren; alt ikke-hemmelig)

Alle variablene står kommentert i `.env.example`, er videreført KUN til api-containeren (`SERVICE_ENV.api`, compose) og leses kun av `apps/api/src/oidc-wiring.ts`. Tabellen er låst mot koden av `wpmc1a-runbook.test.ts`.

| Variabel | Standard | Grenser | Betydning |
|---|---|---|---|
| `JARVIS_OIDC` | AV | kun eksakt `on` slår på; `off`/tom/ikke satt = AV; annen ikke-tom verdi = AV og meldes (`oidc_flag_value_ignored`) | hovedbryter |
| `JARVIS_OIDC_ISSUER` | (påkrevd) | https; eksakt utsteder-streng uten spørring/legitimasjon | IdP-ens utsteder (discovery hentes fra `<utsteder>/.well-known/openid-configuration`) |
| `JARVIS_OIDC_CLIENT_ID` | (påkrevd) | 1-256 synlige ASCII-tegn | klient-id registrert hos IdP-en |
| `JARVIS_OIDC_CLIENT_SECRET_REF` | tom = offentlig klient + PKCE | NAVN på en vault-hemmelighet | konfidensiell klient (`client_secret_basic`); hemmeligheten leses ved HVERT tokenkall og finnes aldri i konfigurasjonen eller loggen |
| `JARVIS_OIDC_REDIRECT_URIS` | (påkrevd) | 1-8, eksakt allowlist; alle https, eller alle loopback-http (utvikling); ingen jokertegn/fragment | tillatte callback-adresser (første er standard) |
| `JARVIS_OIDC_SCOPES` | `openid` | må inneholde `openid`; maks 8 | forespurte scopes (roller/profil trengs ikke) |
| `JARVIS_OIDC_ALGS` | `RS256,ES256` | delmengde av `RS256,ES256` | tillatte signaturalgoritmer (aldri `none`/`HS*`) |
| `JARVIS_OIDC_CLOCK_SKEW_SECONDS` | `30` | 0..120 | tillatt klokkeavvik på `exp`/`nbf`/`iat` |
| `JARVIS_OIDC_MAX_TOKEN_LIFETIME_SECONDS` | `86400` | 60..604800 | største tillatte `exp - iat` |
| `JARVIS_OIDC_MAX_AUTH_AGE_SECONDS` | tom = av | 1..31536000 | ber IdP-en om fersk autentisering (`max_age`) og krever `auth_time` |
| `JARVIS_OIDC_ACR_VALUES` | tom | mellomromsseparert | ber IdP-en om autentiseringsnivå (`acr_values`) |
| `JARVIS_OIDC_AUTH_STRENGTH_MAP` | standardtabellen (§4) | JSON, se §4 | hva som gir styrken `active` |
| `JARVIS_OIDC_MIN_AUTH_STRENGTH` | `active` | `active` eller `passive` | laveste styrke en innlogging må ha |
| `JARVIS_OIDC_ATTEMPT_TTL_SECONDS` | `300` | 30..900 | levetid for ett innloggingsforsøk (enkeltbruk) |
| `JARVIS_OIDC_MAX_PENDING_ATTEMPTS` | `200` | 1..100000 | tak på åpne forsøk |
| `JARVIS_OIDC_ENDPOINT_HOSTS` | tom = kun utsteder-verten | `host[:port]`-liste | ekstra tillatte verter for IdP-endepunktene |
| `JARVIS_OIDC_AUDIT_TENANT_ID` | eierens tenant | tenant-id | eier forsøkene og mottar revisjon av mislykkede innlogginger |

Ugyldig konfigurasjon med `JARVIS_OIDC=on` STOPPER api-oppstarten (`oidc_config_invalid`, kun årsaksnavn, aldri verdier): en halvferdig identitetskonfigurasjon blir aldri stående. IdP-en kontaktes ALDRI ved oppstart (discovery og JWKS hentes ved første bruk).

## 3. Innloggingsforløpet og sikkerhetsegenskapene

1. `GET /auth/oidc/start` (uautentisert): oppretter et forsøk (`state`, `nonce`, `code_verifier` genereres her og lagres server-side), setter binding-cookien og svarer 302 til IdP-ens autorisasjonsendepunkt. Kun `redirect_uri` godtas som parameter, og kun hvis den er EKSAKT lik en oppføring i allowlisten.
2. Brukeren logger inn hos IdP-en (passord, passkey eller hva IdP-en tilbyr; Jarvis ser aldri legitimasjonen).
3. `GET /auth/oidc/callback` (uautentisert): forbruker forsøket (atomisk, FØR tokenutvekslingen), veksler `code` mot tokens, validerer id_token, finner koblingen i Jarvis' tabell og reviderer utfallet. Svaret er nøytralt: `{ ok, status: "verified", session: "not_issued" }` eller en grov feilkategori. Binding-cookien slettes ved HVER callback.
4. Det interne resultatet er en forseglet `VerifiedLogin` (60 s, enkeltbruk). **Ingen sesjon, grant, cookie med autoritet eller token utstedes** (`DEFERRED`: MC3). En OIDC-innlogging kan aldri tilfredsstille step-up eller klasse D.

| Angrep | Forsvar | Låst av |
|---|---|---|
| Kodeavlytting/-replay | PKCE `S256` obligatorisk (aldri `plain`); discovery MÅ annonsere S256; kode og forsøk er enkeltbruk | `wpmc1a-oidc-client.test.ts`, `wpmc1a-attempt-store.test.ts` |
| Innloggings-CSRF (angriperen gir offeret sin callback-URL) | `state` + binding-cookie (`__Host-jarvis_oidc_bind` ved https, `jarvis_oidc_bind` begrenset til `/auth/oidc` ved loopback-http), `HttpOnly`, `SameSite=Lax`; feil binding avvises UTEN å brenne offerets forsøk | `wpmc1a-oidc-routes.test.ts` |
| Åpen omdirigering | `redirect_uri` EKSAKT mot allowlisten; ingen `return_to`/`next`; ukjente parametre avvises | `wpmc1a-oidc-routes.test.ts` |
| Mix-up / feil utsteder | `iss` i id_token og i svaret (RFC 9207) må være eksakt utstederen; discovery-`issuer` må være eksakt lik | `wpmc1a-oidc-client.test.ts` |
| Forfalsket/endret id_token | signatur mot JWKS (algoritme bundet til nøkkeltype, `none`/`HS*` avvist, `crit` avvist, innebygde `jwk`/`jku`/`x5u` ignorert, `kid` påkrevd), `aud`/`azp`/`exp`/`nbf`/`iat`, `nonce` (konstant tid), `at_hash` | `wpmc1a-oidc-id-token.test.ts` |
| Nøkkelrotasjon / JWKS-flom | cache med levetid, stale-if-error kun for nettverksfeil, begrenset oppfriskning (også ved ukjent `kid`), single-flight | `wpmc1a-oidc-jwks-cache.test.ts` |
| SSRF via discovery | endepunkter må være https og i vertsallowlisten (standard: utsteder-verten); ingen omdirigering; tidsavbrudd og størrelsesgrense | `wpmc1a-oidc-client.test.ts` |
| Rolle-/gruppe-/e-post-eskalering | beviset har ingen slike felt; `.strict()` avviser dem; e-post brukes aldri til kobling | `wpmc1a-login-service.test.ts` |
| Brute force / flom mot uautentiserte ruter | strenge per-IP-grenser på `start` og `callback` (kun med flagget på); tak på åpne forsøk; opprydding | `wpmc1a-oidc-routes.test.ts` |
| Informasjonslekkasje | feilsvar bærer kun en grov kategori; den konkrete årsaken står kun i revisjonen; ingen tokens/koder/verifier/rå subject i svar, logg eller revisjon | `wpmc1a-oidc-routes.test.ts`, `wpmc1a-login-service.test.ts` |

**Restrisiko: tilgjengelighet for innloggingsstart (fiks-runde 1, A-LOW-4 og B-L4).** Taket på åpne forsøk (`JARVIS_OIDC_MAX_PENDING_ATTEMPTS`, standard 200) er HARDT: telling og innsetting serialiseres per tenant av en advisory lock (`pg_advisory_xact_lock`), så samtidige kall aldri overskrider det (testet: 60 parallelle kall mot tak 5 gir nøyaktig 5 rader). Restrisikoen er tilgjengelighet, ikke sikkerhet: noen få IP-adresser som hver holder seg under den strenge per-IP-grensen kan sammen fylle taket, og legitime innlogginger får da 503 `too_many_attempts` til forsøkene utløper (standard 300 s). Mottiltak i dag: senk `JARVIS_OIDC_ATTEMPT_TTL_SECONDS` (30..900) og følg spørringen «åpne og totale forsøk» (§6). `DEFERRED`: en egen, lavere TTL for forsøk som ikke er fullført, og en per-IP-kvote på åpne forsøk (kilden-IP er ikke lagret i forsøket); begge hører til en senere økt-/DoS-bølge sammen med MC3.

## 4. Autentiseringsstyrke (acr/amr -> `passive`/`active`)

`auth_strength` kommer fra en konfigurerbar tabell over `acr`/`amr` i id_token og er aldri sterkere enn `active`. `signed` finnes ikke som mulig verdi: `signed` betyr «bevist med enhetens Ed25519-signatur» og er den ENESTE styrken step-up og klasse D godtar. En regel treffer når ALLE oppgitte betingelser er oppfylt (`acr`: en av verdiene; `amr_all`: alle finnes; `amr_any`: minst én finnes); treffer en regel er styrken `active`, ellers `passive`.

Standardtabellen er konservativ og leverandørnøytral (RFC 8176 `amr`, OpenID EAP ACR-verdier), og er `NOT_VERIFIED` mot en konkret IdP:

| Regel | Betingelse |
|---|---|
| 1 | `acr` er `phr` eller `phrh` |
| 2 | `amr` inneholder `hwk` eller `mfa` |
| 3 | `amr` inneholder både `pwd` og `otp` |

Uten treff er styrken `passive`, og med standardinnstillingen `JARVIS_OIDC_MIN_AUTH_STRENGTH=active` avvises innloggingen (`auth_strength_insufficient`). Eieren setter tabellen ut fra IdP-ens EGEN dokumentasjon (`JARVIS_OIDC_AUTH_STRENGTH_MAP`), f.eks. `{"active":[{"acr":["phr"]},{"amr_any":["hwk","mfa"]}]}`. Gjett aldri: en feil tabell gir enten for mange avviste innlogginger eller for høy styrke.

## 5. Kobling: slik kobler eieren en IdP-identitet til en person

Rute: `POST /owner/identity-links` (grant i kroppen som for øvrige eierflater; kun den suverene eieren; delegater og andre personer får `owner_required`). Handlinger: `preview`, `link`, `revoke`, `list`. `issuer` kommer ALLTID fra konfigurasjonen, aldri fra kroppen; identitetsfelt i kroppen avvises (personen heter `target_person`).

```
POST /owner/identity-links  { "grant_token": "<grant>", "action": "preview", "target_person": "<person-id>", "subject": "<IdP-subject>" }
POST /owner/identity-links  { "grant_token": "<grant>", "action": "link",    "target_person": "<person-id>", "subject": "<IdP-subject>", "confirm": "LINK <person-id> <subject_ref>" }
POST /owner/identity-links  { "grant_token": "<grant>", "action": "revoke",  "link_id": "<link-id>", "reason": "<kort årsak>", "confirm": "REVOKE <link-id>" }
POST /owner/identity-links  { "grant_token": "<grant>", "action": "list",    "target_person": "<person-id>" }
```

Regler (alle testet):

- `link` krever en enhetssignert økt fra en eier-kanal (step-up: `signed`, kanal `web`/`desktop`/`api`/`mobile`) OG den typede bekreftelsen `LINK <person-id> <subject_ref>` (nøyaktig; `subject_ref` er hashen fra `preview`, så bekreftelsen binder både personen og subject: en bytte av subject mellom `preview` og `link` gir en annen frase og avvises med 400). `preview` skriver aldri og viser `subject_ref` og frasen; 400-svaret på en feilet `link`-bekreftelse ekkoer ALDRI frasen (den finnes kun i `preview`).
- Aldri automatisk: en innlogging oppretter aldri en kobling, en person eller et medlemskap. Personen må ha medlemskap i eierens tenant fra før. Koblingen gir ingen rettigheter.
- `(issuer, subject)` er globalt unikt. Samme person + aktiv = uendret (idempotent); samme person + revokert = reaktivert; en ANNEN person for samme subject avvises (`subject_linked_to_other_person`), også mot en revokert rad. Dette gjelder KUN så lenge koblingsraden finnes: den fjernes sammen med medlemskapet (eller tenanten) (`ON DELETE CASCADE`), og da forsvinner også tombstonen, så subject kan senere kobles til en annen person (B-I1; kun en administrator/sletting kan fjerne et medlemskap).
- `revoke` er en tombstone (ingen sletting) og krever minst en `active`-økt og `REVOKE <link-id>`: risikoreduserende handlinger skal kunne gjøres raskt. Revokert kobling gir `identity_not_linked` ved neste innlogging.
- Slik finner du riktig subject: be personen logge inn én gang (svaret er 403 `identity_not_linked`, og revisjonsraden `oidc_login_unlinked` bærer `subject_ref`); hent personens `sub` fra IdP-ens brukeradministrasjon; kjør `preview`; **`subject_ref` i svaret må være lik raden i revisjonen FØR du kobler.** Jarvis lagrer og viser aldri e-post eller rå subject i revisjonen.

## 6. Revisjon og personvern

Alle hendelser går til eksisterende `audit_events` (append-only). Typene er låst mot koden:

| Type | Beslutning | Når | Tenant |
|---|---|---|---|
| `oidc_login_verified` | `ALLOW` | vellykket innlogging | koblingens tenant (personen) |
| `oidc_login_failed` | `DENY` | mislykket start/callback (lukket årsakskode i `reason`) | login-/revisjonstenanten (`system`) |
| `oidc_login_unlinked` | `DENY` | ukoblet identitet eller manglende medlemskap | login-/revisjonstenanten (`system`) |
| `idp_link_created` | `ALLOW` | ny kobling | eierens tenant |
| `idp_link_reactivated` | `ALLOW` | revokert kobling koblet på nytt | eierens tenant |
| `idp_link_unchanged` | `ALLOW` | samme kobling bekreftet på nytt | eierens tenant |
| `idp_link_revoked` | `ALLOW` | kobling revokert | eierens tenant |
| `idp_link_denied` | `DENY` | avvist opprettelse/revokering/liste (årsak i `reason`); også en forespørsel (også forhåndsvisning) med kontrolltegn i fritekstfeltene (`invalid_input`, nyttelasten har kun handlingen, aldri teksten) | eierens tenant |

`subject_ref` er de første 32 heksadesimale tegnene av SHA-256 over `issuer`, linjeskift og `subject`: nok til å korrelere rader, ikke til å gjenfinne en høy-entropi subject. Hashen er USALTET (B-I2): en lav-entropi `sub` (løpenummer, brukernavn) kan gjettes av den som leser revisjonen (eieren, som uansett kjenner subject). Revisjonen inneholder aldri tokens, `code`, `code_verifier`, `state`, binding-cookie, svarkropper fra IdP-en, rå subject eller e-post. Personvern: tabellene og retensjonen står i `docs/security/PROCESSING_INVENTORY.md`; IdP-leverandørens region, databehandleravtale og retensjon er IKKE VERIFISERT og er en eierhandling (§11).

Innloggingsforsøk (`oidc_login_attempts`): `state` og binding-hemmeligheten lagres KUN som SHA-256; `nonce` og `code_verifier` lagres derimot rått, fordi de trengs ved callback (nonce sammenlignes med id_token, verifieren sendes til tokenendepunktet). De hører til ETT forsøk, har TTL på høyst 15 minutter (`JARVIS_OIDC_ATTEMPT_TTL_SECONDS`, standard 300 s) og brukes én gang. **Retensjon (fiks-runde 1, A-LOW-2 og B-L6c; nøyaktig):** idet forsøket forbrukes overskrives `nonce` og `code_verifier` i raden med en fast plassholder (`repeat('x', n)`), så en forbrukt rad bærer aldri en ekte verdi. Et forsøk som aldri fullføres (uforbrukt, også utløpt) beholder de ekte verdiene i raden til den slettes, og sletting skjer KUN opportunistisk ved NESTE opprettelse av et forsøk (rader utløpt i mer enn en time, høyst 200 per kall): det finnes ingen tidsstyrt opprydding, så uten en ny innloggingsstart kan en rad bli liggende. En rad er verdiløs uten `code` fra IdP-en og riktig binding-cookie i samme nettleser. Tabellen inneholder ingen persondata og ingen tokens.

Spørringer til drift (kjøres som databaseadministrator; tabellen er låst av en test som kjører dem mot en ekte, migrert database):

```sql
-- koblinger for en person (nyeste først)
SELECT link_id, issuer, status, linked_at, linked_by, approval_ref FROM identity_provider_links WHERE person_id = 'p-owner' ORDER BY linked_at DESC;
```

```sql
-- siste OIDC- og koblingshendelser
SELECT at, type, decision, reason, person_id, tenant_id FROM audit_events WHERE type LIKE 'oidc_login%' OR type LIKE 'idp_link%' ORDER BY audit_id DESC LIMIT 50;
```

```sql
-- mislykkede innlogginger siste time per årsak (brute force / feilkonfigurasjon)
SELECT reason, count(*) AS antall FROM audit_events WHERE type = 'oidc_login_failed' AND at > now() - interval '1 hour' GROUP BY reason ORDER BY antall DESC;
```

```sql
-- åpne og totale forsøk per tenant (flom-indikator)
SELECT tenant_id, count(*) FILTER (WHERE consumed_at IS NULL AND expires_at > now()) AS apne, count(*) AS totalt FROM oidc_login_attempts GROUP BY tenant_id;
```

## 7. Degradert modus (IdP nede)

| Situasjon | Oppførsel |
|---|---|
| IdP er nede ved api-oppstart | api starter normalt (IdP-en kontaktes ikke ved oppstart) |
| Eksisterende grant-sesjoner | upåvirket: grants verifiseres lokalt (grant-rad, enhetsnøkkel, medlemskap) og bruker aldri IdP-en |
| Nye enhetssignerte sesjoner (`/devices/challenge` + `/session/authorize`) | upåvirket: veien går via enhetsnøkkelen |
| Eierens koblingsrute (`preview`, `link`, `revoke`, `list`) | upåvirket (`PARTIAL`, se under): ruten har ingen IdP-avhengighet og kontakter aldri IdP-en, så også `link` virker mens IdP-en er nede |
| `GET /auth/oidc/start` uten cache | 503 `idp_unavailable` med `retry-after: 30`, ingen cookie, revidert (`oidc_login_failed`) |
| `GET /auth/oidc/callback` under tokenutvekslingen | 503 `idp_unavailable`; forsøket er brukt (brukeren starter på nytt) |
| Discovery/JWKS i cache | brukes til `maxAge` (1 time); ved nettverksfeil brukes siste gode kopi til 24 timer (stale-if-error) - aldri for et dokument som feilet validering |
| Mange innloggingsforsøk mens IdP-en er nede (A-LOW-3 / B-L2) | høyst ÉN utgående discovery-forespørsel per 30 sekunder, uansett antall `/auth/oidc/start`-kall: de øvrige svares 503 `idp_unavailable` uten å nå nettverket (samme lukkede kode som feilen som utløste dempingen) |
| IdP tilbake | normal drift uten omstart; et negativt utfall dempes i høyst 30 sekunder, så første innlogging etter at IdP-en er tilbake kan gi 503 i opptil 30 sekunder |

**`PARTIAL` (fiks-runde 1, B-M1; lead-avgjørelse): «ingen nye koblinger ved IdP-brudd» er IKKE håndhevet.** Byggeordren K7 ba om at IdP-avbrudd ikke gir nye koblinger; det er bevisst ikke gjort: `link` blokkeres ikke på IdP-helse. Begrunnelse: en kobling er en Jarvis-intern, eier-autorisert handling (signert enhetsøkt + step-up + typet bekreftelse) som ikke bruker IdP-en, den er virkningsløs mens IdP-en er nede (ingen innlogging kan fullføres), og ingen sesjon utstedes før MC3; `revoke` (risikoreduserende), `list` og `preview` (lesing) MÅ uansett virke under et avbrudd, og en helse-sjekk i `link` ville gi en ny avhengighet og en ny feilvei for eieren. Det som gjelder i dag er derfor: ingen nye koblinger ved IdP-brudd er ikke en garanti, og en kobling opprettet under et avbrudd tar først effekt når IdP-en er tilbake. Atferden er pinnet av `wpmc1a-oidc-degraded.test.ts` (hele koblingsflyten virker med IdP-en stoppet, og `/auth/oidc/start` gir 503). MÅ vurderes på nytt når MC3 utsteder sesjoner (forslag til D-beslutning og ledger-rad `ID6`: `PARTIAL`, i rapporten).

## 8. Utrulling steg for steg (eierhandlinger; rekkefølgen er bindende)

**Forutsetning (WP-S1, fiks-runde 1, B-M2): `JARVIS_OIDC=on` har INGEN effekt uten `JARVIS_STEPUP_CHANNEL_BINDING=enforce`.** Flagget er bundet til step-up-kanalbindingen på samme måte som de fire eldre høyrisiko-familiene (gruppen `oidc_identity_links`; `docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md` §3): uten `enforce` fjernes `JARVIS_OIDC` fra den effektive miljø-kopien FØR wiringen leser den, så rutene `/auth/oidc/*` og `/owner/identity-links` finnes ikke (404, som med flagget AV), og årsaken `stepup_binding_not_enforced` står i oppstartsloggen (`stepup_channel_binding`), i `POST /infra/status` (`stepup_binding.blocked`) og i Telegram-`/status` (`stepup:`). Api starter likevel normalt (ingen krasj; samme oppførsel som for de eldre flaggene), og konfigurasjonen valideres først når bindingen er slått på. Grunnen: opprettelse av en IdP-kobling autoriseres av step-up (en enhetssignert økt fra en eier-kanal), og uten `enforce` kan en enhet av en lavtillits-type (f.eks. en klokke) PÅSTÅ kanalen `web` og få en slik økt (`observe` skriver bare revisjonsraden `identity.channel_binding_would_deny`). Det gamle forbeholdet om at kanalen var klient-påstått er lukket av WP-S1 først når `enforce` er på, og derfor står `enforce` før alt annet under. Status: `DORMANT` og NOT VERIFIED på NAS (kun bevist lokalt).

0. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØRST, og gjennomgå enhetslisten (Autoritet-senteret og `legacy_label_step_up_devices` i `/infra/status`: 0, eller en eksplisitt akseptert liste; `docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md` §7) FØR du setter `JARVIS_OIDC=on` i pkt 3. Kontroller etter omstart at `stepup_binding.mode` er `enforce` og at `JARVIS_OIDC` ikke står i `blocked`.
1. Registrer en klient hos IdP-en: offentlig klient med authorization code + PKCE, `redirect_uri` = `https://<din-origin>/auth/oidc/callback` (eksakt), scope `openid`. Roller/grupper/profil trengs ikke. Noter utsteder-strengen EKSAKT slik IdP-en oppgir den.
2. Avgjør `acr`/`amr`-mappingen ut fra IdP-ens egen dokumentasjon (§4). Uten treff gir alle innlogginger `passive` og avvises.
3. Sett variablene i `.env` (linjene i `.env.example`). Ikke legg en klienthemmelighet i klartekst: bruk `JARVIS_OIDC_CLIENT_SECRET_REF` mot vaulten, og kun hvis IdP-en krever konfidensiell klient. Sett `JARVIS_OIDC=on` SIST.
4. Start api på nytt og les loggen: `oidc_enabled` (ok) eller `oidc_config_invalid` (api startet ikke; årsaksnavnene viser hva som må rettes).
5. Koble: kjør `preview`, sammenlign `subject_ref` med et ukoblet forsøk (§5), kjør `link` fra en signert økt og skriv bekreftelsen.
6. Test innloggingen i nettleser: `https://<din-origin>/auth/oidc/start` skal gi 200 `status: "verified"` etter IdP-innloggingen, og `oidc_login_verified` skal stå i revisjonen (§6). Husk: ingen sesjon utstedes i denne versjonen.
7. Angre: sett `JARVIS_OIDC=off` (eller fjern linjen) og start api på nytt: rutene forsvinner (404) og alt er som før; koblingene består. Enkeltkoblinger kan revokeres uten omstart (§5).

## 9. Feilsøking: koder i revisjonen (`reason`) og hva nettleseren ser

Nettleseren ser kun en grov kategori: 400 `login_failed` (ugyldig callback), 401 `login_failed` (ugyldig bevis), 403 `identity_not_linked` / `auth_strength_insufficient`, 503 `idp_unavailable` / `login_unavailable` / `too_many_attempts` (med `retry-after`). Detaljene står kun i `audit_events.reason`:

| Kode | Betydning | Tiltak |
|---|---|---|
| `config_invalid` | discovery-dokumentet eller konfigurasjonen er ikke brukbar (f.eks. IdP-en støtter ikke `code`) | rett IdP-/Jarvis-konfigurasjonen |
| `redirect_uri_not_allowed` | `redirect_uri` er ikke eksakt i allowlisten | sjekk `JARVIS_OIDC_REDIRECT_URIS` og IdP-ens registrering |
| `idp_unavailable` | nettverksfeil eller ikke-200 fra IdP-en | sjekk IdP-en; prøv igjen (§7) |
| `idp_timeout` | IdP-en svarte ikke innen 5 sekunder | som over |
| `idp_response_invalid` | IdP-svaret var ikke gyldig JSON/format | sjekk IdP-en |
| `idp_response_too_large` | IdP-svaret oversteg størrelsesgrensen | sjekk IdP-en |
| `endpoint_not_allowed` | et endepunkt er ikke https eller ikke i vertsallowlisten | sjekk `JARVIS_OIDC_ENDPOINT_HOSTS` |
| `discovery_issuer_mismatch` | `issuer` i discovery er ikke eksakt konfigurert utsteder | sjekk `JARVIS_OIDC_ISSUER` (ingen skråstrek-toleranse) |
| `pkce_s256_unsupported` | IdP-en annonserer ikke PKCE `S256` | aktiver PKCE hos IdP-en (Jarvis starter aldri et forsøk uten) |
| `callback_error` | IdP-en sendte `error=` (bruker avbrøt/avslått) | normalt; ingen tiltak |
| `callback_params_invalid` | `code`/`state` mangler, er duplisert eller for lang | normalt for ugyldige kall |
| `callback_issuer_mismatch` | `iss` i svaret (RFC 9207) er ikke utstederen | mulig mix-up-forsøk; undersøk |
| `state_mismatch` | `state` stemmer ikke med forsøket | normalt for ugyldige kall |
| `token_exchange_rejected` | IdP-en avviste kodeutvekslingen | sjekk klient-id/hemmelighet/redirect hos IdP-en |
| `id_token_missing` | tokensvaret hadde ingen id_token | sjekk scope `openid` |
| `id_token_malformed` | id_token er ikke en gyldig kompakt JWS | undersøk |
| `id_token_alg_not_allowed` | algoritmen er ikke tillatt (`none`, `HS*`, uventet) | sjekk `JARVIS_OIDC_ALGS` |
| `id_token_key_missing` | id_token har ingen `kid` | sjekk IdP-en |
| `id_token_key_unknown` | `kid` finnes ikke i JWKS (etter begrenset oppfriskning) | vent og prøv igjen; sjekk rotasjon |
| `id_token_signature_invalid` | signaturen stemmer ikke | alvorlig: undersøk |
| `id_token_issuer_mismatch` | `iss` i id_token er ikke utstederen | sjekk `JARVIS_OIDC_ISSUER` |
| `id_token_audience_mismatch` | `aud` inneholder ikke klient-id | sjekk `JARVIS_OIDC_CLIENT_ID` |
| `id_token_authorized_party_mismatch` | `azp` er ikke klient-id | sjekk IdP-registreringen |
| `id_token_expired` | `exp` er passert | sjekk klokkene (NTP) og `JARVIS_OIDC_CLOCK_SKEW_SECONDS` |
| `id_token_not_yet_valid` | `nbf` er i fremtiden | sjekk klokkene |
| `id_token_issued_in_future` | `iat` er i fremtiden | sjekk klokkene |
| `id_token_too_old` | id_token ble utstedt for lenge siden eller før forsøket startet | normalt for gamle/gjenbrukte kall |
| `id_token_lifetime_too_long` | `exp - iat` over `JARVIS_OIDC_MAX_TOKEN_LIFETIME_SECONDS` | juster grensen hvis IdP-en er troverdig |
| `id_token_nonce_mismatch` | `nonce` stemmer ikke med forsøket | alvorlig: mulig replay; undersøk |
| `id_token_at_hash_mismatch` | `at_hash` stemmer ikke med access token | undersøk |
| `id_token_subject_invalid` | `sub` er tom, for lang eller har ugyldige tegn | sjekk IdP-en |
| `id_token_auth_time_missing` | `auth_time` mangler mens `JARVIS_OIDC_MAX_AUTH_AGE_SECONDS` er satt | fjern kravet eller konfigurer IdP-en |
| `id_token_auth_too_old` | brukeren autentiserte for lenge siden | brukeren må logge inn på nytt |
| `id_token_claims_invalid` | claims har ugyldig type eller form | sjekk IdP-en |
| `attempt_unknown_state` | ukjent `state` (aldri startet, eller opprydding) | normalt for ugyldige kall |
| `attempt_binding_mismatch` | binding-cookien mangler eller er feil (innloggings-CSRF eller blokkert cookie) | sjekk at nettleseren godtar cookien og at redirect-URI-ens vert er lik innloggingssidens |
| `attempt_already_used` | forsøket er allerede brukt (replay eller dobbeltklikk) | start på nytt |
| `attempt_expired` | forsøket gikk ut (`JARVIS_OIDC_ATTEMPT_TTL_SECONDS`) | start på nytt |
| `attempt_issuer_mismatch` | forsøket tilhører en annen utsteder (konfigurasjonen endret midt i) | start på nytt |
| `assertion_invalid` | beviset fra adapteren hadde ukjente felt eller feil form | alvorlig: undersøk adapteren |
| `assertion_issuer_mismatch` | beviset bar en annen utsteder enn adapterens | alvorlig: undersøk |
| `auth_strength_insufficient` | styrken er lavere enn `JARVIS_OIDC_MIN_AUTH_STRENGTH` | sjekk mappingen (§4) og IdP-ens MFA-oppsett |
| `identity_not_linked` | ingen aktiv kobling for (issuer, subject) | koble via §5 hvis personen skal ha tilgang |
| `membership_missing` | ved innlogging: koblingen peker på en person som ikke lenger er medlem (revisjonstype `oidc_login_unlinked`); ved kobling: personen er ikke medlem i eierens tenant | rett medlemskapet eller revoker koblingen |
| `too_many_pending` | taket på åpne forsøk er nådd | vent; sjekk for flom (§6); juster taket |

Avvisninger fra koblingsruten (`audit_events.type = 'idp_link_denied'`, `reason`; HTTP 400/403/404/409 med `error: "link_denied"`):

| Kode | Betydning | Tiltak |
|---|---|---|
| `invalid_input` | person-id, utsteder, subject, link-id eller begrunnelse er ugyldig (tegn, lengde, blanke i begge ender, og kontrolltegn som NUL, tab og linjeskift). Ruten svarer 400 `malformed_request` med `reason: "invalid_characters"` for kontrolltegn (aldri 500, og teksten ekkoes aldri) | rett inndataene |
| `step_up_required` | opprettelse krever en enhetssignert økt; revokering krever minst `active` | bruk en signert økt fra en eier-kanal |
| `not_authorized` | aktøren er ikke den suverene eieren, eller autorisasjonen feilet (fail closed) | bruk eierens egen økt |
| `subject_linked_to_other_person` | (issuer, subject) er allerede koblet til en annen person, også en revokert rad | en subject koples ikke om så lenge koblingsraden finnes (også en revokert); undersøk hvorfor (raden forsvinner med medlemskapet, §11) |
| `subject_linked_elsewhere` | (issuer, subject) er koblet i en annen tenant | undersøk; ingen overstyring finnes |
| `not_found` | koblingen finnes ikke eller er allerede revokert | sjekk `link_id` med `list` |

## 10. Sikkerhetsflater (hvor koden ligger)

| Flate | Fil |
|---|---|
| id_token-validering | `packages/provider-adapters/src/oidc/id-token.ts`, `jws.ts`, `jwk.ts` |
| PKCE, state, nonce | `packages/provider-adapters/src/oidc/pkce.ts`, `client.ts` |
| JWKS-cache | `packages/provider-adapters/src/oidc/jwks.ts` |
| HTTP/SSRF-grenser | `packages/provider-adapters/src/oidc/http.ts`, `discovery.ts` |
| Forsøk (enkeltbruk, binding) | `modules/core/src/services/oidc-attempt-store.ts`, migrasjon 171 |
| Kobling | `modules/core/src/services/idp-link-service.ts`, migrasjon 170 |
| Innloggingsorkestrering | `modules/core/src/services/oidc-login-service.ts`, `verified-login.ts` |
| Ruter og cookie | `apps/api/src/oidc-routes.ts` |
| Flagg og konfigurasjon | `apps/api/src/oidc-wiring.ts`, `apps/api/src/main.ts`, `apps/api/src/server.ts` |

## 11. Kjente begrensninger, `DEFERRED` og eierhandlinger

- `NOT_VERIFIED` mot en ekte IdP: konformitetssuiten kan kjøres mot en ekte utsteder (miljøvariablene `JARVIS_OIDC_CONFORMANCE_ISSUER`, `JARVIS_OIDC_CONFORMANCE_CLIENT_ID` og `JARVIS_OIDC_CONFORMANCE_REDIRECT_URI`), men er ikke kjørt. Standardtabellen for `acr`/`amr` er ikke verifisert mot noen konkret IdP.
- `PARTIAL` (B-M1, lead-avgjørelse): «ingen nye koblinger ved IdP-brudd» (K7) er IKKE håndhevet. `link` blokkeres ikke på IdP-helse (se §7): koblingen er Jarvis-intern og eier-autorisert, virkningsløs mens IdP-en er nede, og ingen sesjon utstedes før MC3. Atferden er pinnet av `wpmc1a-oidc-degraded.test.ts`; vurderes på nytt i MC3.
- `DEFERRED`: sesjonsutstedelse og org-bytte (MC3), passkey/WebAuthn (MC1b), hendelsesplanen (MC13a), `end_session`/utlogging mot IdP-en, en egen IdP som compose-profil, innlogging-via-kobling (kobling skjer kun fra en signert eier-økt).
- Oppslag av kobling uten tenant-kontekst går via tenant-katalogen (en RLS-skopet spørring per tenant i én transaksjon, tak 1000 tenanter), fordi skjemaklassifiseringen (MC8a) fryser listen over SECURITY DEFINER-tilgang. En plattform-rolle (MC-5a) kan erstatte den.
- En revokert kobling beholdes som tombstone så lenge medlemskapet finnes; fjernes medlemskapet (eller tenanten), fjernes koblingen med det (`ON DELETE CASCADE`). Hvordan en personsletting (erasure) skal behandle IdP-koblinger utover dette er et åpent spørsmål.
- Eierhandlinger (ingen kan gjøres av koden): registrer klienten hos IdP-en (§8 pkt 1), bestem mappingen (§4), sett variablene og slå på flagget, koble første person (§5), avklar IdP-leverandørens region, databehandleravtale og retensjon, og kjør konformitetssuiten mot den ekte utstederen.
- Testen av hele flyten er lokal: fake IdP på loopback, ekte embedded Postgres, ekte HTTP-ruter. Ingenting er kjørt på NAS.
- D-41 (eier-tilkoblet kapabilitet, fiks-runde 1 B-L6f): bygget er innlogging (lese-bevis) og kobling `preview`/`link`/`revoke`/`list` (les, skriv og tilgangsstyring av koblingene, som er Jarvis-eide). `NOT_BUILT`/`DEFERRED`: leverandør-admin (opprette, endre eller slette brukere og klienter hos IdP-en), brukerprovisjonering (SCIM eller tilsvarende), `end_session`/utlogging mot IdP-en, og scope utover `openid`. Begrunnelse: IdP-en er kun BEVIS på hvem, Jarvis eier medlemskap og authority (D-64), og ingen leverandør er valgt, så en leverandørspesifikk admin-kapabilitet kan ikke kartlegges mot offisiell dokumentasjon ennå.

Reviewer-funn som er dokumentert, ikke endret (fiks-runde 1, INFO; alle `PARTIAL`/`DEFERRED` eller aksepterte begrensninger):

- Ferskhet (A-I7): `JARVIS_OIDC_MAX_AUTH_AGE_SECONDS` er tom som standard, så det finnes INGEN krav til hvor fersk IdP-autentiseringen er (`auth_time` er valgfri): en gammel IdP-SSO-økt kan gi `active`. Sett den (og vurder `JARVIS_OIDC_ACR_VALUES`) FØR MC3 utsteder sesjoner.
- `azp` (A-I1): kravet er STRENGERE enn OIDC-spesifikasjonen: `azp` må være klient-id når det finnes, og er PÅKREVD når `aud` har flere verdier (spesifikasjonen sier SHOULD). Det kan avvise en ekte IdP (interoperabilitet; feiler lukket med `id_token_authorized_party_mismatch`).
- Utsteder-vert (A-I4): en utsteder som er en IP-adresse, en privat adresse eller en metadata-adresse godtas av konfigurasjonen. Beskyttelsen er vertsallowlisten (kun utsteder-verten og `JARVIS_OIDC_ENDPOINT_HOSTS`, satt av eieren) og kravet om https, ikke en IP-klassesperre; DNS-rebinding av selve utsteder-verten forhindres ikke. Sett aldri en intern adresse uten å mene det.
- Loopback-cookie (A-I8): i utviklingsmodus (alle redirect-URI-er er loopback-http) brukes en cookie uten `__Host-` og `Secure`; cookies er ikke port-isolert, så en annen lokal port kan overskrive den. Kun utvikling; i drift brukes `__Host-`-cookien over https, og MC1a utsteder ingen sesjon.
- Avbrutt innlogging og revisjonsflom (A-I9, A-I10, B-I10): binding-cookien slettes ved ENHVER callback, så en tredjepart kan avbryte en pågående innlogging med en ugyldig callback-lenke (en plage, ikke en omgåelse), og hver mislykket start/callback skriver en `oidc_login_failed`-rad (kun den strenge per-IP-grensen på 30 per minutt per rute bremser; ingen global demping). Følg spørringen «mislykkede innlogginger» (§6).
- Koblingsruten er ikke klasse D (B-I11): `link` er en bærer-grant (`grant_token`) + step-up + typet bekreftelse bundet til `subject_ref`, ikke en signert godkjenning per handling. Forsvarlig for en `DORMANT` pakke uten sesjonsutstedelse; MÅ vurderes på nytt (en per-handling signert godkjenning bundet til `subject_ref`) FØR MC3 utsteder sesjoner.
- Oppstartskontroll av revisjonstenanten (B-I3, `DEFERRED`): `JARVIS_OIDC_AUDIT_TENANT_ID` valideres ikke mot `tenants` ved oppstart (oppstarten rører ikke databasen når flagget er AV, og en ny startfeil hører til MC3). En ukjent tenant gir 500 ved første `/auth/oidc/start` og en feilet revisjon: kontroller at tenanten finnes FØR du slår på flagget.
- Tenanttaket i oppslaget (B-I9): `resolve` skanner høyst 1000 tenanter; en tenant nr. 1001 eller senere kan ikke logge inn via OIDC, og det vises kun som en logglinje (`idp_link_resolve_tenant_cap_reached`). En plattform-rolle (MC-5a) kan fjerne taket.
- Tombstonen (B-I1) og `subject_ref` (B-I2): se §5 og §6 (tombstonen forsvinner med medlemskapet; hashen er usaltet).

## 12. Administrert eller selvhostet IdP, selvhosting-gate og IdP-exit (K11)

Adapteren er leverandørnøytral: den snakker standard OIDC mot en utsteder (`JARVIS_OIDC_ISSUER`) og vet ikke om IdP-en er en administrert tjeneste eller selvhostet. Ingen leverandør er valgt og ingen IdP-tjeneste ligger i compose (`NOT_BUILT`). For DENNE pakken er `CORE_DEPENDENCY_DECISION_REQUIRED=false`: IdP-en er en identitetskilde bak en adapter, og koblingene og authority er Jarvis-eide, så en IdP kan byttes uten tap av Jarvis-eide data. Dette forhåndsklarerer IKKE noe leverandørvalg: D-64-porten (Core-vs-Adapter, CLAUDE.md regel 12) kjøres PÅ NYTT når eieren velger et konkret produkt (administrert eller selvhostet). Gjør valget leverandøren til en kjerneavhengighet (f.eks. dens brukeradministrasjon eller rollemodell som autoritet over hvem som kan hva), skal `CORE_DEPENDENCY_DECISION_REQUIRED=true` meldes til Tobias FØR noe velges.

| Alternativ | Passer når | Eierens ansvar |
|---|---|---|
| Administrert IdP | du vil slippe å drifte en identitetstjeneste | databehandleravtale, region, tilgjengelighet og kostnad; et IdP-avbrudd rammer kun NYE innlogginger (§7) |
| Selvhostet IdP | du krever full kontroll og dataplassering | hele selvhosting-gaten under: IdP-en er da en kritisk driftsavhengighet |

Selvhosting-gate (alle punkter MÅ være oppfylt og dokumentert FØR en selvhostet IdP tas i bruk; `NOT_VERIFIED`):

1. Backup og restore: daglig sikkerhetskopi av IdP-ens database og konfigurasjon, og en restore som er PRØVD på et tomt miljø (ikke bare antatt).
2. Masternøkkel: IdP-ens hovednøkkel er sikkerhetskopiert atskilt fra databasen og kan gjenopprettes uten IdP-en selv (en tapt nøkkel gir tapte legitimasjoner).
3. Monitorering: tilgjengelighet (helsesjekk mot discovery-adressen), sertifikatutløp, diskplass og feilrate, med varsling til eieren.
4. Patching: kjent oppdateringsrytme for IdP-en og avhengighetene, med testet tilbakerulling; imaget festes til en digest (aldri `latest`).
5. Kapasitet: dimensjonert for innloggingstoppen; Jarvis henter høyst én JWKS per 30 sekunder (§3), og discovery høyst én gang per 30 sekunder (en frisk kopi gjelder i 1 time; etter en feil dempes nye forsøk i 30 sekunder uten nytt kall).
6. Isolasjon: IdP-en når kun de nødvendige portene mot Jarvis' kontrollplan (brannmurregler), og kontrollplanen når IdP-en kun over https mot den konfigurerte verten.

`ID4` (image-digest for en IdP-tjeneste i compose) er `DEFERRED`: det finnes ingen verifiserbar digest uten nettverk og uten et valgt produkt, og adapteren er leverandørnøytral. Digest-festing og compose-profil hører til en egen byggeordre etter at eieren har valgt produkt.

IdP-exit (bytte IdP; ingen Jarvis-eide data går tapt fordi koblingene er Jarvis-eide, men brukernes IdP-legitimasjon (passord, passkey, MFA-enheter) kan ikke flyttes og må registreres på nytt hos den nye IdP-en):

1. Registrer en ny klient hos den nye IdP-en (§8 pkt 1) og avgjør ny `acr`/`amr`-mapping (§4).
2. Bytt `JARVIS_OIDC_ISSUER` og `JARVIS_OIDC_CLIENT_ID` (og eventuelt redirect-URI-er) i `.env` og start api på nytt. De gamle koblingene ligger fortsatt i databasen, men gir aldri innlogging mot den nye utstederen: en kobling gjelder kun sin egen `issuer`.
3. Koble hver person på nytt mot den nye utstederen (§5): `preview` (sammenlign `subject_ref`), deretter `link`. Samme person kan ha koblinger mot flere utstedere samtidig.
4. Verifiser innloggingen per person (§8 pkt 6), og revoker de gamle koblingene (`revoke`) når overgangen er ferdig.
5. Rollback: sett tilbake de gamle verdiene i `.env` og start api på nytt; ingenting i Jarvis er slettet.
