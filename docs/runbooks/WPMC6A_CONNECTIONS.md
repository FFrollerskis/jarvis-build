# WP-MC6a: tilkoblingsregister per organisasjon (`service_connections`, org-scopet frys og tilbakekalling i Tool Gateway, delegerte tilkoblinger, invalidering, provider-verifisering, EV-17-status, eier-CLI) (HF3 MC-6 del a)

**Status (2026-12-11): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES - IKKE KJØRT MOT NAS-en. INGENTING ER `VERIFIED`. DORMANT: bryteren `JARVIS_MC_CONNECTIONS` er AV.**
Branch `claude/wp-mc6a-connections` (base `main` ved byggestart; flettet med `origin/main` før rapporten). Beslutninger føres av lead/arkitekt (forslag i §16); denne grenen rører ikke `DECISIONS_AND_ASSUMPTIONS.md`, `OPEN_QUESTIONS.md`, `FINDINGS_LEDGER.md` eller andre delte dokumenter.
`CORE_DEPENDENCY_DECISION_REQUIRED=false` (D-64-porten er kjørt: tilkoblingsregisteret, livssyklusen, tilgangsregelen, provider-verifiseringen og revisjonen er Jarvis-eide (`JARVIS_CANONICAL`); leverandørene er kilder og adaptere bak de eksisterende connector-grensene; ingen ny leverandør, ingen SDK og ingen ny avhengighet i en `package.json`). **Migrasjon: 175 og 176 (expand-only). Flagg: `JARVIS_MC_CONNECTIONS` (`off`/`observe`/`enforce`; AV).**
Statusord: WIRED / DORMANT / BUILT_UNWIRED / PARTIAL / DEFERRED / BLOCKED_EXTERNAL / NOT_BUILT / NOT VERIFIED (kun testbevis mot embedded Postgres; ingenting er kjørt mot NAS-en eller en ekte leverandør).

## 1. Oversikt

Hver organisasjon (tenant) får et **register over sine tilkoblinger til eksterne tjenester** (`service_connections`: en rad per miljø, connector og konto) med en livssyklus, og Tool Gateway spør registeret før hvert verktøykall. Det gir org-scopet frys og tilbakekalling (suspender eller tilbakekall én tilkobling i én organisasjon uten å røre den globale fryseren eller andre organisasjoner), delegerte tilkoblinger som følger medlemmet og organisasjonen, provider-verifisering for AI-leverandører og delegert persondata, og en tilkoblingsstatus i EV-17.

**Prinsipp (D-41 / regel 11):** kun **REGISTRERTE** tilkoblinger styres. Eierens eksisterende connectors er uregistrerte og går den eldre stien **UENDRET for alltid**; ingenting bakfylles. Registeret er en ekstra, org-scopet sperre og et revisjonsspor, aldri et tak på eierens leverandørkapabilitet: risikoklassene A-D styrer HVORDAN en handling utføres, ikke OM eieren har kapabiliteten, og det finnes ingen kunstig godkjenningssperre for eieren. `degraded` (rotasjon, verifisering) er en **måling** og nekter aldri.

| Del | Status |
|---|---|
| Register, livssyklus og tjenestene (`ConnectionRegistry`, migrasjon 175 og 176) | WIRED (CLI-en virker uavhengig av flagget), ikke kjørt mot NAS-en |
| Gate i Tool Gateway (`observe`/`enforce`) | WIRED, DORMANT bak flagget |
| Delegerte tilkoblinger (medlem og organisasjon per kall; sveip) | WIRED, DORMANT bak flagget; sveipet er en admin-handling (§6) |
| Tilbakekalling: bekreftelser utløper, jobber telles, cacher invalideres | WIRED; PARTIAL (cacher: forsinkelse = pollintervall; leverandørens eget token tilbakekalles ikke, §5) |
| Provider-verifisering (`provider_verifications`) | WIRED (i gaten og CLI-en); seeding fra org-opprettelsen (MC2): BUILT_UNWIRED |
| EV-17-tilkoblingsstatus | WIRED, DORMANT bak flagget; ingen rotator (§8) |
| Eier-CLI `ops/nas/connections.sh` | WIRED, ikke kjørt mot NAS-en |
| Oppstart i api og worker (`apps/api/src/connections-wiring.ts`) | WIRED; AV = frosset no-op uten databaselesing |
| OAuth-callback per organisasjon; kortlevd arbeideridentitet per tilkobling | DEFERRED (kilden til identiteter er BLOCKED_EXTERNAL/MC9) |
| Connectors uten oppføring i connector-registeret (`googleads`, `metaads`, `docker`, `gce`) | DEFERRED (kan ikke registreres: `connector_unknown`) |
| MC13a-kroker (varsling) | NOT_BUILT (anbefalt i §14) |

## 2. Modellen

`service_connections` (migrasjon 175): `connection_id` (`conn_` + 26 tegn base32, tilfeldig og ugjennomsiktig; aldri utledet av tenant, connector eller etikett), `tenant_id`, `environment` (`dev`/`staging`/`prod`/`recovery`; samme vokabular som hvelvet), `mode`, `connector_id` (en connector i connector-registeret), `account_label` (kort etikett, a-z/0-9/`_`/`-`, aldri e-post, telefonnummer eller verdi), `secret_ref_id` (PEKER til `secret_refs`, MC5b; aldri en verdi), `scopes` (høyst 32), `data_class`, `delegated_person_id`, `status`, `verification_status`, `verified_at`, `verification_expires_at`, `created_by`, `created_at`, `status_changed_at`. **Ingen kolonne bærer en verdi eller leverandørtekst.**

**Modus:** `organization_owned`, `delegated_user`, `restricted_finance` og `ai_provider`. En finans-connector er alltid `restricted_finance` og omvendt (`connector_mode_mismatch`); `restricted_finance` er alltid `SECRET_RESTRICTED` (finansdata). `delegated_user` har ALLTID en person (som må være et brukbart medlem i samme tenant) og persondata-nivå; ingen annen modus har en person. **Datakasse:** `data_class` bruker det eksisterende `DataSensitivity`-vokabularet (ikke et nytt); persondata-nivå er alt unntatt `PUBLIC_OR_LOW_SENSITIVITY` (antakelse, strengeste lesning).

**Statuser og lovlige overganger** (låst mot `CONNECTION_TRANSITIONS`; `retired` er terminal, `revoked` kan kun avvikles):

| Fra | Til |
|---|---|
| pending | active, suspended, revoked, retired |
| active | degraded, suspended, revoked, retired |
| degraded | active, suspended, revoked, retired |
| suspended | pending, active, revoked, retired |
| revoked | retired |
| retired | - |

`resume` går tilbake til det tilkoblingen var før suspenderingen (`active`, eller `pending` hvis den aldri var aktivert). `activate` krever et knyttet `secret_ref` (unntatt `ai_provider`) og en verifisert tilkobling; eieren kan aktivere en uverifisert tilkobling uttrykkelig (`--allow-unverified`, årsak `owner_decision`; D-41).

**Hendelser og årsakskoder** (append-only `service_connection_events`; lukket liste, aldri fritekst; låst mot `CONNECTION_EVENT_REASONS`, og databasen binder paret `type:årsak`):

| Hendelse | Tillatte årsaker |
|---|---|
| registered | registered |
| activated | verified, owner_decision |
| recovered | recovered |
| degraded | rotation_required, rotation_overdue, secret_ref_revoked, verification_failed, verification_expired |
| suspended | owner_decision, incident_suspected, permission_change, tenant_change, org_suspended, member_unusable |
| resumed | owner_decision, recovered |
| revoked | owner_decision, leak, incident_suspected, permission_change, offboarding, owner_change, tenant_change, org_offboarding, org_not_active, member_unusable |
| retired | owner_decision, superseded, no_longer_needed |
| linked | secret_ref_linked, secret_ref_replaced |
| verified | verified |
| verification_failed | verification_failed |
| verification_expired | verification_expired |

**Databasevakter (gjelder alltid, uavhengig av flagget):** `service_connections_insert_guard` (en tilkobling registreres ALLTID som `pending` og `unverified`; tidsstemplene settes av databasen; en delegert person må være et brukbart medlem; et `secret_ref` kontrolleres: finnes i samme tenant, er levende, samme miljø og samme connector) og `service_connections_update_guard` (registreringens identitet er uforanderlig, en endring krever admin-rollen, kun lovlige statuspar, en avviklet rad endres aldri og en tilbakekalt kan kun avvikles, `secret_ref` kan settes og byttes men aldri fjernes, verifiseringstidene er databasens; en allerede ugyldig `verification_expires_at` kan rettes uten å slå av vakten), den **utsatte** constraint-triggeren `service_connections_requires_event_trg` (hvert statusskifte, hver lenking og hver verifisering KREVER en hendelse i SAMME transaksjon), `service_connections_no_delete` og `service_connections_no_truncate` samt `service_connection_events_append_only`, `service_connection_events_no_truncate` og `service_connection_events_insert_guard`. De fire append-only/no-delete/no-truncate-triggerne per tabellpar er `ENABLE ALWAYS` (de gjelder også under `session_replication_role = replica`). Tilsvarende for `provider_verifications` og `provider_verification_events` (migrasjon 176). Ingen `SECURITY DEFINER`; hver funksjon har sitt eget `SET search_path = pg_catalog, public, pg_temp`.

**Rettigheter og isolasjon:** RLS `ENABLE` og `FORCE` med `WITH CHECK` (`service_connections_tenant`, `service_connection_events_tenant`, `provider_verifications_tenant`, `provider_verification_events_tenant`); runtime-rollen (`jarvis_app`; api og worker) har KUN `SELECT`. Registrering, statusskifte, lenking, verifisering og avvikling er en admin-handling (`migrate`-tjenesten via `ops/nas/connections.sh`), så en kompromittert runtime hverken kan registrere, endre status på eller slette en tilkobling. **Unikhet:** høyst én levende rad per (tenant, miljø, connector, etikett) og per (tenant, miljø, connector, person); en avviklet rad frigir etiketten og personen.

**Klassifisering og drift:** begge par er `ORG_OWNED` (`modules/erasure/test/d395-erasure-coverage.test.ts`), står i `TIER1_TABLES` i `modules/watchdog/src/backup.ts` (restore: §11) og i `docs/security/PROCESSING_INVENTORY.md`. **Ingen bakfylling:** migrasjonen oppretter ingen rader.

**Tolerant lesing:** en nullbar tid (`verified_at`, `verification_expires_at`) som ikke lar seg tolke leses som ukjent (`verified_at`) eller som utløpt (`verification_expires_at` blir 1970-01-01: fail closed), og meldes (`mc_connections_row_invalid`, høyst én logglinje per rad og time). En rad der `created_at` eller `status_changed_at` ikke lar seg tolke (kun etter at databasevaktene er omgått) er en rad som **ikke lar seg tolke**: se §12.

## 3. Gate i Tool Gateway

**Plassering (`modules/tool-gateway/src/gateway.ts`, `ToolGatewayOptions.connections`):** etter eier-bindingen, `credential_ref_resolver`, den GLOBALE fryseren og tilbakekallingen (`isFrozenDurable`/`isRevokedDurable`, uendret og sjekket først: ingen vei der en org-revoke omgår den globale, og omvendt) og FØR hemmelighetsoppløsningen og godkjenningens nonce (en nektet tilkobling leser aldri en hemmelighet og brenner aldri en godkjenning). For klasse C (pipeline) og klasse D (styrt kjede) sjekkes registeret **på nytt** rett før leverandørkallet (en tilbakekalling skal gjelde helt frem til kallet); da frigis reservasjonen uten leverandørkall (årsak `recheck_connection_unavailable`). Det betyr to registerlesninger for disse klassene. Sikkerhetsbryterne og selvgjenopprettingen er unntatt (samme unntak som for `orgWriteGate`). Uten porten (flagg AV) kjører ingen ekstra kode og ingen ny spørring; endringen i `gateway.ts` og `tool-failure.ts` er kun tillagte linjer (vakt: `modules/tool-gateway/test/wpmc6a-main-diff.test.ts`).

**Hvilke tilkoblinger treffer et kall (A1):** `connectorIdsForCall` over katalogen (`apps/api/src/connections-catalog.ts`, bygget av `CONNECTOR_REGISTRY`; ingen ny liste): (1) connectorer som har den LØSTE credential-referansen; (2) deler flere den (kalender og disk deler Google-tokenet) skilles de på verktøyet; (3) en ref uten connector faller tilbake på connectorer som påstår verktøyet; den interne markøren for forretningsdomenet treffer aldri. Finansverktøyene styres via den LØSTE refen (`credential_ref_resolver` velger leverandørens ref per kall). Dekningen er låst av `apps/api/test/wpmc6a-connections-catalog.test.ts`: hvert førstebølge-verktøy med en leverandør-ref treffer nøyaktig én connector; unntakene er de interne markørene og de fire verktøyene uten connector-oppføring (§1, DEFERRED).

**Avgjørelsen (ren funksjon `decideConnectionAccess` i `packages/contracts/src/connections.ts`):**
- ingen anvendbar rad: `legacy` (uregistrert = den eldre stien UENDRET); en delegert rad er kun anvendbar for sin egen person;
- en rad er tilgjengelig når statusen er `active` eller `degraded`, eller `pending` kun for klasse A (ren lesing: proben som verifiserer tilkoblingen); `suspended`, `revoked` og `retired` er aldri tilgjengelige;
- `delegated_user`: personens medlemskap må være brukbart og organisasjonen `active` (eller ikke org-styrt), leses ved HVERT kall (§4);
- `ai_provider` og `delegated_user` med persondata: provider-verifiseringen må ikke sperre funksjonen (§7);
- er NOEN anvendbar rad tilgjengelig: `allow`; ellers `deny` med den mest alvorlige koden (revoked, retired, suspended, org_not_active, member_unusable, provider_verification_blocked, pending_write, row_invalid, gate_unavailable). En avviklet tilkobling blir stående i registeret og sperrer connectoren til en ny, tilgjengelig rad finnes (A10).

**Klientkode:** ÉN fast kode, `connection_unavailable` (ingen orakel for om det var status, delegasjon eller verifisering; også `retry: never`, melding til eieren). De interne kodene står kun i revisjonen: `connection_revoked`, `connection_retired`, `connection_suspended`, `member_unusable`, `org_not_active`, `provider_verification_blocked`, `connection_pending_write`, `row_invalid` og `gate_unavailable`. `enforce` reviderer `connection.denied`; `observe` reviderer `connection.would_deny` (+ signal) men kallet går alltid den eldre stien. En intern feil (databasen, et kast, en tidsgrense) er `deny` i `enforce` og `legacy` i `observe`: porten kaster aldri. Revisjon og signaler er best effort og kan aldri endre en avgjørelse; nyttelasten har kun faste koder, id-er og tellinger.

**Tidsgrenser og tak:** registeroppslaget har et tak på 5 s (`DEFAULT_CONNECTION_GATE_TIMEOUT_MS`: et hengt oppslag er `deny` i `enforce`, `legacy` i `observe`). Kandidatlesingen er avgrenset til **50 levende rader** per kall (`CONNECTION_CANDIDATES_MAX`; over taket er kallet utilgjengelig, fail closed); avsluttede rader (`revoked`/`retired`) leses som ÉN representant per status, så en connector med lang historikk aldri låser seg selv. Provider-radene leses kun når en kandidat er en AI-provider- eller delegert tilkobling med persondata.

## 4. Delegerte tilkoblinger

En `delegated_user`-tilkobling tilhører NØYAKTIG én person (som må være et brukbart medlem i tenanten ved registrering). Ved HVERT kall leses personens medlemskap (`person_tenants`: status `active`, innenfor gyldighetsvinduet) og organisasjonens livssyklus (`organizations.lifecycle_state`); en delegert rad er bare anvendbar for sin egen person, og tilgangen nektes (`member_unusable` eller `org_not_active`) når medlemskapet ikke er brukbart eller organisasjonen ikke er `active`. En delegert tilkobling er alltid knyttet til persondata, så den er alltid underlagt provider-verifiseringen for sin connector (`delegated_person_data`, §7). `resume` og `activate` av en delegert tilkobling krever at medlemmet og organisasjonen er brukbare nå. Eierens egne tilkoblinger påvirkes aldri av andres medlemskap.

## 5. Tilbakekalling og invalidering

En begrensende endring (`suspended`, `revoked`, `retired`) gjør i SAMME transaksjon som statusendringen (registeret, `modules/core/src/connections/registry.ts`): (1) skriver hendelsen og revisjonen (`connection.suspended`/`connection.revoked`/`connection.retired`, med tellinger, aldri verdi); (2) **utløper ventende og godkjente-men-ikke-utførte bekreftelser** (`action_confirmations`) for connectorens verktøy; (3) **teller levende delegerte jobber** (`tasks` i `created`/`running`/`paused` hvis kontrakt tillater connectorens verktøy): jobbene endres IKKE, men nektes ved neste gatewaykall (ingen stille fortsettelse). For en delegert tilkobling gjelder (2) og (3) kun den ene personens bekreftelser og jobber; for en organisasjonseid tilkobling hele tenantens. Når connectoren ikke har kjente verktøy-id-er i katalogen kan ingen kobling gjøres, og rapporten sier det (`tools_mapped: false`). Etter commit sendes et signal (`suspended`/`revoked`/`retired`).

**Håndhevelsen er UMIDDELBAR** (gatewayen leser registeret ved hvert kall). **Cacher** (identitetstoken for hvelvet, OAuth-tokencachene, connector-helsecachen og GitHub-installasjonstokenet) lever i api- og worker-prosessene, ikke i CLI-prosessen i `migrate`. Derfor er invalideringen en IDEMPOTENT **hendelseskø**: pollerne i api og worker (`ConnectionInvalidationPoller`, runtime-rollen, kun lesing) leser nye begrensende rader i `service_connection_events` og kjører sinkene `identity_cache`, `oauth_token_cache`, `connector_health_cache` og `github_token_cache` (`apps/api/src/connections-sinks.ts`; hver sink finnes kun når prosessen har cachen). Forsinkelsen er **pollintervallet (standard 10 s)**; en omstart har tomme cacher. Hver sink har en tidsgrense på 2 s (`DEFAULT_INVALIDATION_SINK_TIMEOUT_MS`); en sink som feiler eller ikke svarer gjør invalideringen SYNLIG delvis (`connection.invalidation_partial` i revisjonen og signalet `invalidation_partial`), aldri et stille «ok», og prøves på nytt (høyst 3 forsøk, ett pollintervall mellom). Pollerne bruker et overlappende vindu (60 s: en transaksjon som commiter sent mistes ikke), nøkkelsidering (side på 100 hendelser, høyst 100 sider per tenant per runde, `MAX_POLL_PAGES_PER_TENANT`; `backlog` i utfallet når taket nås) og et vindu som følger klokken (en feilende tenant lar vinduet bli stående høyst 10 minutter bak, `POLL_FAILURE_LAG_CAP_MS`). Høyst 200 tenanter leses per runde.

**Hva dette IKKE dekker (PARTIAL/DEFERRED):** leverandørens eget token tilbakekalles ikke (kall tilbake nøkkelen hos leverandøren og i hvelvet med `vault-refs revoke`; CLI-en sier det ved suspender og tilbakekall); en CLI-prosess har ingen cacher; en kortlevd arbeideridentitet per tilkobling finnes ikke ennå (DEFERRED: BLOCKED_EXTERNAL/MC9); `ConnectionSignalSink` har kun en loggmottaker (`connection_signal`-linjer; MC13a: §14).

## 6. Sveipet (periodisk gjennomgang)

`ops/nas/connections.sh sweep` er en **admin-handling** (runtime-rollen kan ikke skrive til registeret, og det kjører ingenting automatisk). Sveipet STRAMMER KUN INN, aldri løsner (en gjenopptakelse er alltid eierens handling): en delegert tilkobling hvis person ikke lenger har et brukbart medlem blir `suspended` (medlemskapet er `suspended`/utløpt) eller `revoked` (tilbakekalt medlemskap); er organisasjonen `suspended` blir tilkoblingen `suspended`, og er den `offboarding` eller ikke `active` blir den `revoked`. En verifisering som er utløpt får `verification_expired`; en tilkobling med rotasjon som er forfalt, et tilbakekalt `secret_ref` eller en mislykket/utløpt verifisering speiles som `degraded` (en MÅLING, aldri en sperre) og går tilbake til `active` når grunnen er borte. Provider-verifiseringer med utløpt frist får `expired` (utløpt = sperrer igjen). Sveipet er idempotent, avgrenset (standard 200 tilkoblinger per tenant, `--limit`; når taket nås står det TAK NÅDD og kommandoen gir exit 3), og hver endring er sin egen transaksjon (en feil på én rad stopper aldri de andre; `feilet` telles). Aktøren i hendelsene er `system:connection_sweep`; oppsummeringen revideres som `connection.swept`. **Håndhevelsen er umiddelbar uavhengig av sveipet** (§3): et suspendert medlem nektes ved neste kall selv om ingen har kjørt sveipet; sveipet gir status, hendelser, revisjon og invalidering. Å kjøre det daglig er en eierhandling (planlegging via vertens egen cron er ikke bygget: §13).

## 7. Provider-verifisering

`provider_verifications` (migrasjon 176) har to rader per (tenant, provider): en **juridisk** (`legal`) og en **teknisk** (`technical`), med status `not_started`, `pending`, `passed`, `failed`, `expired` eller `waived`, en ugjennomsiktig evidensreferanse (id til et dokument eller en sak; aldri innholdet) og en valgfri frist. En verifisering sperrer KUN det raden oppgir i `blocks`: `ai_data_egress` (persondata sendes til en AI-provider) og `delegated_person_data` (en persons data leses gjennom en delegert tilkobling). Alt annet (finans, kalender for eierens egne tenanter, ...) berøres ikke. **Reglene:** uten NOEN rad for provideren er funksjonen sperret (fail closed: ukjent er ikke godkjent); alle relevante rader må være `passed` eller `waived`, og en `passed`/`waived` med passert frist teller som `expired`; en rad som ikke lar seg tolke er en SPERRENDE syntetisk rad (aldri fail open). **Eierens fritak:** `waived` krever en evidensreferanse til selve beslutningen og kan ha en frist (D-41: ingen kunstig sperre for en suveren eier, men heller ingen skjult). `rerun` (årsak `provider_changed`, `region_changed`, `data_class_changed`, `terms_changed` eller `owner_decision`) sender godkjente, feilede, utløpte og fritatte rader tilbake til `pending`, nullstiller evidens og frist, og sperrer igjen til de er godkjent på nytt. En `ai_provider`- eller delegert registrering med persondata seeder radene for sin provider automatisk (idempotent); `ProviderVerificationService.seedForOrganization` er laget for at org-opprettelsen (MC2) kan starte verifiseringen, men er **BUILT_UNWIRED**: den er ikke koblet inn i MC2-koden her. Ingen leverandørkall gjøres; en verifisering er et REGISTRERT resultat.

## 8. EV-17-koblingen (tilkoblingsstatus)

EV-17 («Nøkler og tilkoblinger») vedlikeholder SAMME register som Connections Center (`service_connections`): **ingen egen rotator og ingen rotasjonsutførelse**. Kilden (`PgConnectionStatusSource`, `modules/core/src/connections/ev17.ts`) måler de registrerte radene (ikke avviklet) i prosessens miljø: finnes det ingen rad i bruk og minst én er `revoked` (og ingen `suspended`: en bevisst suspendert tilkobling er eierens eget valg), er målingen `revoked_without_replacement`; ellers den VERSTE av radene i bruk: `verification_expired`, `verification_failed`, `degraded`; ellers INGEN måling. Målingen legges oppå tilstanden `assessCredential` forstår (`applyConnectionStatus` i `modules/self-modification/src/evolution/credentials.ts`; additivt, de eksisterende funksjonene er uendret). **Uten kilde (flagg AV), uten rader eller uten måling er EV-17-seksjonen BYTE-FOR-BYTE lik main** (differensialtest mot en baseline tatt opp fra den uendrede main-funksjonen: `apps/api/test/wpmc6a-evolution-connection-status.test.ts`). Et svar som kaster eller har feil form gir aldri en fabrikkert status: seksjonen sier at tilkoblingsstatus ikke kunne måles (`ATTENTION`). Kilden spørres kun om connector-id-er, leser høyst 2000 rader (`EV17_CONNECTION_MAX_ROWS`; overskridelsen er en feil, ikke en avkorting) og returnerer aldri en verdi.

## 9. CLI-er (`ops/nas/connections.sh`, kjører i `migrate`-tjenesten)

Kun `migrate`-tjenesten har admin-databasetilgangen (api og worker har den bevisst IKKE): samme argument som `ops/nas/vault-refs.sh` og `ops/nas/device-trust.sh` (D-131: en eksplisitt eier-handling på din egen maskin; ingen ny credential, ingen rute, ingenting kjører automatisk). Skriptet avviser kontrolltegn og ukjente kommandoer FØR docker kjøres (exit 2) og sender hvert argument videre som ÉN streng. Prosess-inngangen er `apps/api/src/connections-main.ts`; logikken er `apps/api/src/connections-cli.ts`. **Ingen kommando leser, skriver eller viser en hemmelighetsverdi, og ingen kommando kaller en leverandør.**

| Kommando | Skriver | `--confirm` |
|---|---|---|
| `status` | nei | - |
| `list` | nei | - |
| `show` | nei | - |
| `register` | ja | tenant-id |
| `link` | ja | tilkoblings-id |
| `verify` | ja | tilkoblings-id |
| `activate` | ja | tilkoblings-id |
| `suspend` | ja | tilkoblings-id |
| `resume` | ja | tilkoblings-id |
| `revoke` | ja | tilkoblings-id |
| `retire` | ja | tilkoblings-id |
| `suspend-all` | ja | tenant-id |
| `revoke-all` | ja | tenant-id |
| `sweep` | ja | tenant-id, eller `all` med `--all` |
| `provider-list` | nei | - |
| `provider-seed` | ja | tenant-id |
| `provider-set` | ja | verifiserings-id |
| `provider-rerun` | ja | tenant-id |

**Sikkerhet:** ALLE skrivende kommandoer er en **DRY-RUN** uten `--confirm`: selve operasjonen kjøres i en transaksjon som RULLES TILBAKE etter `SET CONSTRAINTS ALL IMMEDIATE`, så reglene og databasevaktene (også de utsatte) er de faktiske, og ingenting blir værende (ingen rad, hendelse, revisjon eller signal). **Planen skrives FØRST etter at dry-run er godkjent av reglene**, så en avvist verdi gjengis aldri. `--confirm` må være NØYAKTIG det kommandoen oppgir (typet bekreftelse; feil verdi er exit 2). Tallene i dry-run er de samme som ved utførelse (nødbrems og sveip). Ukjente flagg, duplikater og verdier utenfor de strenge mønstrene avvises FØR databasen (exit 2; verdien gjentas aldri). **All utskrift** går gjennom `terminalSafe` (styre- og retningstegn vises som `\u{hex}`), og en databasefeil går gjennom den ene loggredaksjonen (`redactForLog`: skann først, kutt etterpå).

**Exit-koder:** 0 = ok eller dry-run; 2 = bruksfeil, ugyldig verdi eller feil bekreftelse (databasen er ikke rørt); 3 = avvist av reglene eller databasen (kun den faste koden og en forklaring skrives, aldri teksten du ga), eller kjøringen nådde ikke alle (rader som ikke lar seg tolke, `feilet`, TAK NÅDD). **`status`** viser modusen til `JARVIS_MC_CONNECTIONS` og konfigurasjonskontrollen (`connections_mode_invalid`, `connections_environment_missing`, `connections_environment_invalid`); den leser KUN variabler som `migrate`-tjenesten faktisk får (`JARVIS_MC_CONNECTIONS` og `JARVIS_ENV`; `SERVICE_ENV.migrate`), og med `--tenant` teller den tilkoblinger per status, modus og miljø og provider-verifiseringene. **`show`** viser raden, hendelsene og hva gatewayen avgjør NÅ for klasse A og B (de samme reglene og den samme provider-evalueringen som gatewayen; for en delegert tilkobling sier den at tilgangen avhenger av medlemskap og organisasjon). Utlistinger er avgrenset til 200 rader (bruk filtrene `--environment`, `--status`, `--connector`, `--mode`). Hver kommando som leser via listen sier fra om rader som ikke lar seg tolke (**ADVARSEL** med antall og id-er); nødbrems (`suspend-all`/`revoke-all`) og `sweep` gir da **exit 3** og teksten **KJØRINGEN HAR IKKE NÅDD ALLE** (se §12).

## 10. Utrulling: AV -> observe -> enforce

0. **Forutsetninger:** migrasjon 175 og 176 er kjørt (`migrate`-tjenesten); `JARVIS_ENV` er nøyaktig `dev`, `staging`, `prod` eller `recovery` (ikke `production`) i NAS-ens `.env`. Flagget `JARVIS_MC_CONNECTIONS` er i api, worker og migrate og aldri i voice eller browser; compose-manifestet genereres (`node ops/security/generate-compose-env.mjs --write`).
1. **AV (standard):** ingenting skjer; ingen databaselesing, ingen poller, ingen EV-17-kilde. Du kan likevel forberede registeret med CLI-en (`register`, `verify`, `activate`).
2. **`observe`:** gaten beregner alt og reviderer `connection.would_deny` (+ signal) men kallet går alltid den eldre stien. Pollerne kjører (en tilbakekalling du gjør via CLI-en invaliderer cacher uansett modus). Sjekk startloggen (`mc_connections_enabled` med modus, miljø, prosess og antall connectorer; `mc_connections_caches_attached` med sinkene) og revisjonen: `connection.would_deny` viser hva `enforce` ville nektet.
3. **`enforce`:** et kall som treffer en REGISTRERT tilkobling som ikke er tilgjengelig nektes med `connection_unavailable` (`connection.denied`); uregistrerte tilkoblinger er den eldre stien uendret.

**Oppstart (K9):** flagget leses ÉN gang per prosess. En ukjent verdi (`Enforce`, `true`, en skrivefeil) eller manglende/ukjent `JARVIS_ENV` med `observe`/`enforce` gjør at api OG worker nekter å starte (kode 1; meldingen `mc_connections_config_invalid_refusing_to_start` bærer kun problemkodene, aldri verdien). Manglende migrasjoner eller en databasefeil gir `mc_connections_startup_failed_refusing_to_start` (feilteksten går gjennom `redactForLog`). En tom streng er `off`. **Revisjonskoder** (eierens spor): `connection.registered`, `connection.linked`, `connection.verified`, `connection.activated`, `connection.degraded`, `connection.recovered`, `connection.suspended`, `connection.resumed`, `connection.revoked`, `connection.retired`, `connection.denied`, `connection.would_deny`, `connection.invalidation_done`, `connection.invalidation_partial`, `connection.swept`, `provider_verification.seeded` og `provider_verification.changed`. **Signaler:** `would_deny`, `denied`, `suspended`, `revoked`, `retired`, `degraded`, `verification_expired`, `invalidation_partial` og `swept`.

## 11. Rollback og gjenoppretting

**Rollback:** sett `JARVIS_MC_CONNECTIONS` tilbake til `off` (eller fjern den) og start api og worker på nytt. Registeret blir liggende (forover-only migrasjoner: det finnes ingen ned-migrasjoner; eldre kode ignorerer tabellene), og uregistrerte tilkoblinger har aldri vært berørt. Å fjerne flagget fjerner gaten og pollerne, men en tilbakekalling du allerede har gjort ligger i registeret.

**Gjenoppretting av databasen:** `pg_dump --data-only --disable-triggers` slår av triggerne under lasting, og `ENABLE ALWAYS` (`tgenabled = 'A'`) kan gå tapt. Etter en restore: kontroller og sett dem på igjen (som tabelleier/admin). Kontrollspørringen skal vise `A` for de åtte `ENABLE ALWAYS`-triggerne og `O` for de øvrige:

```sql
-- connections: kontroll-tgenabled
SELECT c.relname AS tabell, t.tgname AS trigger, t.tgenabled
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
 WHERE c.relname IN ('service_connections', 'service_connection_events', 'provider_verifications', 'provider_verification_events') AND NOT t.tgisinternal
 ORDER BY c.relname, t.tgname;
```

```sql
-- connections: enable-always
ALTER TABLE service_connection_events ENABLE ALWAYS TRIGGER service_connection_events_append_only;
ALTER TABLE service_connection_events ENABLE ALWAYS TRIGGER service_connection_events_no_truncate;
ALTER TABLE service_connections ENABLE ALWAYS TRIGGER service_connections_no_delete;
ALTER TABLE service_connections ENABLE ALWAYS TRIGGER service_connections_no_truncate;
ALTER TABLE provider_verification_events ENABLE ALWAYS TRIGGER provider_verification_events_append_only;
ALTER TABLE provider_verification_events ENABLE ALWAYS TRIGGER provider_verification_events_no_truncate;
ALTER TABLE provider_verifications ENABLE ALWAYS TRIGGER provider_verifications_no_delete;
ALTER TABLE provider_verifications ENABLE ALWAYS TRIGGER provider_verifications_no_truncate;
```

Tabellene er med i `BackupService.backup` (`TIER1_TABLES`). En restore uten registeret er en stille «uregistrert» (den eldre stien): ta backup av registeret sammen med resten, og kjør `status --tenant` etter en restore.

## 12. Rad som ikke lar seg tolke

En rad der `created_at` eller `status_changed_at` ikke er en tid klienten kan lese (kun etter at databasevaktene er omgått, f.eks. `infinity`) hoppes over av lister, `status`, `sweep` og nødbremsen, og er **utilgjengelig** i gaten (`row_invalid`: ukjent er aldri `legacy`). CLI-en skriver da en **ADVARSEL** med antallet og id-ene (aldri en verdi); `show` og statusendringer av raden gir `row_invalid` (exit 3), og nødbrems og sveip gir **exit 3** og teksten **KJØRINGEN HAR IKKE NÅDD ALLE**. En verifiseringsrad som ikke lar seg tolke er en SPERRENDE syntetisk rad for sin provider (aldri fail open) og meldes av `provider-list` og `status`. Raden kan ikke repareres via CLI-en: reparasjonen er **eierens DDL-handling** (som tabelleier/admin, etter backup): blokken slår av og på KUN update-vakten for én rad, setter tidene til første og siste hendelse (eller `now()`), og rører aldri status, kolonner med verdier eller de `ENABLE ALWAYS`-triggerne.

```sql
-- connections: reparer-rad
BEGIN;
ALTER TABLE service_connections DISABLE TRIGGER service_connections_update_guard;
UPDATE service_connections
   SET created_at = COALESCE((SELECT min(e.occurred_at) FROM service_connection_events e WHERE e.tenant_id = service_connections.tenant_id AND e.connection_id = service_connections.connection_id), now()),
       status_changed_at = COALESCE((SELECT max(e.occurred_at) FROM service_connection_events e WHERE e.tenant_id = service_connections.tenant_id AND e.connection_id = service_connections.connection_id), now())
 WHERE tenant_id = '<tenant-id>' AND connection_id = '<connection-id>'
   AND (created_at IN ('infinity', '-infinity') OR status_changed_at IN ('infinity', '-infinity'));
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE service_connections ENABLE TRIGGER service_connections_update_guard;
COMMIT;
```

```sql
-- connections: reparer-provider-rad
BEGIN;
ALTER TABLE provider_verifications DISABLE TRIGGER provider_verifications_update_guard;
UPDATE provider_verifications
   SET created_at = COALESCE((SELECT min(e.occurred_at) FROM provider_verification_events e WHERE e.tenant_id = provider_verifications.tenant_id AND e.verification_id = provider_verifications.verification_id), now()),
       status_changed_at = COALESCE((SELECT max(e.occurred_at) FROM provider_verification_events e WHERE e.tenant_id = provider_verifications.tenant_id AND e.verification_id = provider_verifications.verification_id), now())
 WHERE tenant_id = '<tenant-id>' AND verification_id = '<verification-id>'
   AND (created_at IN ('infinity', '-infinity') OR status_changed_at IN ('infinity', '-infinity'));
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE provider_verifications ENABLE TRIGGER provider_verifications_update_guard;
COMMIT;
```

`SET CONSTRAINTS ALL IMMEDIATE` står FØR `ENABLE TRIGGER` med vilje: PostgreSQL avviser `ALTER TABLE` på en tabell med ventende utsatte trigger-hendelser (den utsatte hendelseskontrollen), så kontrollen kjøres først (den krever ingen hendelse for en ren tidsreparasjon). Blokken er én transaksjon: feiler noe, rulles også `DISABLE TRIGGER` tilbake, og vakten står på. Erstatt `<tenant-id>`, `<connection-id>` og `<verification-id>` (id-ene står i ADVARSELEN). Etter reparasjonen viser `list` raden uten advarsel og alle kommandoer virker på den. **DEFERRED på vaktnivå:** en egen reparasjonsvei i databasevakten (en funksjon eieren kan kalle uten å slå av en trigger) er ikke bygget; reparasjonen over er en DDL-handling med admin-rollen.

## 13. NOT VERIFIED, BLOCKED_EXTERNAL og DEFERRED (samlet)

**NOT VERIFIED (alt er kun kjørt mot embedded Postgres og lokale fakes):** migrasjon 175 og 176 på NAS-databasen (`migrate`-tjenesten); oppstarten i compose med flagget PÅ; CLI-en via `docker compose run migrate`; at pollerne i en kjørende api- og worker-prosess invaliderer de ekte cachene (testene bruker sinkene og en ekte database); gaten mot ekte leverandørkall; ytelsen under last (registeroppslaget er ett til to indekserte oppslag per evaluering, men er ikke målt på NAS-en).

**BLOCKED_EXTERNAL (eierhandlinger):**
1. Sett `JARVIS_ENV=prod` (ikke `production`) i NAS-ens `.env` FØR flagget slås på.
2. Kjør migrasjon 175 og 176 (`migrate`-tjenesten) og verifiser at tabellene finnes før `observe`.
3. Registrer tilkoblingene du vil ha styrt (CLI-en), og lenk dem til `secret_ref` (MC5b); uregistrerte tilkoblinger er den eldre stien uendret.
4. Provider-verifiseringen (juridisk og teknisk) for AI-leverandører og delegert persondata er EIERENS vurdering og evidens (`provider-set --evidence <ref>`); ingenting godkjennes automatisk.
5. Kilden til kortlevde maskinidentiteter per organisasjon (MC9) og OAuth-callback per organisasjon.

**DEFERRED/PARTIAL:** invalidering av cacher via poller (forsinkelse = pollintervall; CLI-prosessen har ingen cacher); tilbakekalling av leverandørens eget token (kun hvelvet og leverandøren selv); `seedForOrganization` er ikke koblet til org-opprettelsen (MC2); sveip-planlegging (kun manuell eller vertens cron; ingenting kjører automatisk); connectors uten oppføring i connector-registeret (`googleads`, `metaads`, `docker`, `gce`: kan ikke registreres før de får en oppføring i en egen pakke); en egen reparasjonsvei i databasevakten (§12); MC13a-kroker (§14); UI (MC11); delegerte tilkoblinger for flere organisasjoner per person (en rad er alltid i én tenant).

## 14. Anbefalte MC13a-kroker (ikke bygget)

`ConnectionSignalSink` har i dag kun en loggmottaker (`connection_signal`). Når hook-pakken bygges anbefales: `would_deny` og `denied` (gaten, med tenant, miljø, connector og intern kode) som varsel for gjentatte avslag på samme tilkobling; `suspended`/`revoked`/`retired` som sikkerhetshendelse (spesielt `leak` og `incident_suspected`); `degraded` og `verification_expired` som påminnelse til eieren; `invalidation_partial` som driftsvarsel (en cache ble ikke tømt); `swept` som kvittering. Hooken må binde tenanten og kan aldri endre en avgjørelse. En egen vurdering: `modules/executive/src/value/follow-up-push.ts` klassifiserer ukjente avslag som «ukjent» (reservasjonen beholdes), og `connection_unavailable` står ikke i listen over bevist «ikke sendt» (§15); å legge den til er en liten, egen endring i en annen pakke.

## 15. Begrensninger (ærlige forbehold)

- Kun REGISTRERTE tilkoblinger styres (regel 11/D-41): `enforce` beskytter derfor kun det eieren har registrert; uregistrerte connectors går den eldre stien for alltid. En connector uten oppføring i connector-registeret (`googleads`, `metaads`, `docker`, `gce`) kan ikke registreres.
- Invalideringen av cacher har en forsinkelse lik pollintervallet (10 s), men håndhevelsen i gaten er umiddelbar; en CLI-prosess har ingen cacher; leverandørens eget token tilbakekalles ikke.
- Klasse C og D leser registeret to ganger per kall (første sjekk og re-sjekk rett før leverandørkallet); en hengende database gir `connection_unavailable` etter høyst 5 s per oppslag i `enforce`, og `legacy` i `observe`.
- Kandidatlesingen er avgrenset til 50 levende rader per kall (fail closed over taket); en connector kan ha høyst 50 levende tilkoblinger i samme tenant og miljø. Pollerne leser høyst 200 tenanter per runde.
- `modules/executive/src/value/follow-up-push.ts`: et påminnelsesvarsel som nektes med `connection_unavailable` regnes som «ukjent» (reservasjonen beholdes), ikke «bevist ikke sendt»: en tapt påminnelse i stedet for en duplikat (konservativt; ikke endret her).
- Sveipet og alle skrivinger er en admin-handling via CLI-en; ingenting kjører automatisk. Registeret kan ikke se leverandørens egen tilstand (kun verifiserings- og statusfeltene du registrerer).
- En rad som ikke lar seg tolke kan ikke endres via CLI-en (§12); en provider-verifiseringsrad som ikke lar seg tolke sperrer provideren til den er reparert.
- Observe-modus skriver en `connection.would_deny`-rad per kall som ville blitt nektet (kan bli mange for en hyppig tilkobling).
- `degraded` er en måling og nekter aldri; EV-17 måler registerets verifiserings- og statusfelt, ikke leverandøren.

## 16. Forslag til beslutninger, spørsmål og matriselinjer (føres av lead/arkitekt; skrevet IKKE i delte dokumenter)

**Beslutninger (D-forslag):**
- **D-1 (D-64-porten):** `CORE_DEPENDENCY_DECISION_REQUIRED=false`; tilkoblingsregisteret og livssyklusen er `JARVIS_CANONICAL`; leverandørene er `EXTERNAL_CANONICAL` kilder og adaptere bak de eksisterende connector-grensene.
- **D-2 (kun registrerte styres):** uregistrerte connectors er den eldre stien uendret for alltid (regel 11/D-41); registeret er en ekstra sperre og et revisjonsspor, ikke et tak på eierens kapabilitet.
- **D-3 (én klientkode):** `connection_unavailable` er den ene klientsikre koden; de interne kodene står kun i revisjonen.
- **D-4 (pending er kun klasse A):** en `pending` tilkobling slipper kun gjennom ren lesing (proben som verifiserer den); skriving krever `active`/`degraded`. `degraded` er en måling.
- **D-5 (delegert per kall):** medlemskap og organisasjon leses ved hvert kall; en delegert rad krever persondata-nivå og er alltid underlagt provider-verifiseringen.
- **D-6 (invalidering via hendelseskø):** cacher invalideres av pollere i api og worker over `service_connection_events` (ingen ny autentisert admin-flate mot api); håndhevelsen er umiddelbar, invalideringen har pollintervallets forsinkelse.
- **D-7 (eier kan frita):** `waived` provider-verifisering (D-41), med evidensreferanse og valgfri frist; en `waived` eller `passed` verifisering sperrer ikke.
- **D-8 (datakasse):** `data_class` er det eksisterende `DataSensitivity`-vokabularet; persondata-nivå er alt unntatt `PUBLIC_OR_LOW_SENSITIVITY` (strengeste lesning).
- **D-9 (flaggets tomme streng):** en tom streng er `off`; kun eksakt `off`/`observe`/`enforce` er gyldige; alt annet stopper api og worker.
- **D-10 (navn):** funksjonen heter `providerVerificationBlocks` (ikke `blocksCapability`) og funksjonskodene `ai_data_egress`/`delegated_person_data`, fordi navnestammen `capabilit` er reservert av EV-18-vakten.

**Spørsmål (Q-forslag):** Q-A: skal org-opprettelsen (MC2) kalle `seedForOrganization` for de leverandørene organisasjonen skal bruke? Q-B: skal sveipet planlegges (vertens cron) eller kjøres av eieren? Q-C: skal `connection_unavailable` legges til i listen over bevist «ikke sendt» i `follow-up-push` (egen pakke)? Q-D: skal `googleads`, `metaads`, `docker` og `gce` få en oppføring i connector-registeret slik at de kan registreres? Q-E: skal et mer finkornet tak enn 50 levende rader per connector vurderes? Q-F: skal `observe` samle `would_deny` per tilkobling og time i stedet for per kall?

**Matrise-/ledger-linjer (forslag):** MC-6a (tilkoblingsregister og livssyklus per organisasjon): bygget, DORMANT, NOT VERIFIED mot NAS. Org-scopet frys og tilbakekalling i gaten: bygget (`observe`/`enforce`), NOT VERIFIED. Delegerte tilkoblinger: bygget (per-kall-sjekk og sveip). Provider-verifisering: bygget; seeding fra MC2 BUILT_UNWIRED. EV-17-tilkoblingsstatus: bygget (byte-lik uten rader). Cache-invalidering: PARTIAL (poller). OAuth-callback per organisasjon og kortlevd arbeideridentitet: DEFERRED.
