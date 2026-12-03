# WP-MC3: org-sesjoner, org-switch og IdP-degradert regel (HF3 MC-3)

**Status (2026-12-03): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES - IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.** Alt er `DORMANT` bak flagget `JARVIS_MC_ORG_SESSIONS` (eksakt `true`); **flagg AV = main** (differensialtester som låser de eksakte SQL-setningene og responsformene).
Branch `claude/wp-mc3-org-sessions` (base `origin/main` etter MC-1a, MC-2, MC-5a og MC-8a). Migrasjon **162** (expand-only); 163-169 er ubrukt. `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen leverandør, ingen connector, ingen SDK, ingen ny pakke (D-64: org-sesjonen er `JARVIS_CANONICAL`; en IdP er kun kilden til beviset, og kommer inn bak en port).
Beslutninger: org ≡ tenant (D-21/PC-3) og lead-beslutningene D-497; forslag til nye D-/Q-/ledger-oppføringer står i sluttrapporten (denne grenen rører ikke de delte dokumentene).
Statusord: LUKKET HER / PARTIAL / DEFERRED / NOT VERIFIED.
**Fiks-runde 1 (to uavhengige reviews, 2026-12-03) er innarbeidet og testet mot embedded Postgres:** testhull lukket (`wpmc3-fix1-*`), tidsgrense på porter som leses i en åpen transaksjon (§5, §10), tak på `policy_version`, tenant-id-form for måltenanten, tilfeldig `switch_ref` i revisjonen (§9), medlemskapslisten (nåværende først, synlig avkorting, per-person TTL-cache; kostnaden er fortsatt **PARTIAL**, §12), observe-revisjon i switch og konsistenssjekk av forespørselen. Øvrige funn er **DEFERRED** med begrunnelse i §12.

## 1. Oversikt

| Krav | Status | Kode | Test |
|---|---|---|---|
| K1 D-64-port (org-sesjon = `JARVIS_CANONICAL`, ingen leverandør) | LUKKET HER | dette dokumentet, §2 | - |
| K2 skjema (expand): `session_grants.membership_epoch` og `policy_version` (nullable); «én aktiv sesjon pr person» analysert | LUKKET HER (indeksen er allerede pr organisasjon; ingen endring) | `modules/core/src/db/migrations/162_session_grant_org_binding.sql` | `wpmc3-migration` (core) |
| K3 additive kontrakter (`.strict()` bevart), tre nye avslagsgrunner med klientsikker mapping | LUKKET HER | `packages/contracts/src/{org-session,identity,session-grant,voice-authority}.ts` | `wpmc3-org-session` (contracts), `wpmc1a-identity-provider` (contracts) |
| K4 utstedelse og verifisering (epoke i samme transaksjon, ett SQL-oppslag, fail closed) | LUKKET HER (ingen radlås, se §10) | `modules/core/src/services/session-grant-service.ts` | `wpmc3-grant-binding` (core) |
| K5 `POST /session/switch-org` (step-up, nytt grant, revisjon på begge sider, streng rate limit) | LUKKET HER, DORMANT | `modules/core/src/services/org-session-service.ts`, `apps/api/src/org-session-routes.ts`, `apps/api/src/server.ts` | `wpmc3-org-switch` (core), `wpmc3-org-session-routes` (api) |
| K6 kontekstsegmentering (nytt segment, ingen historikk følger med, jobb beholder org) | LUKKET HER; **vedlegg/artefakter PARTIAL** (ingen opplastingslager finnes å revalidere, §12) | `modules/core/src/services/session-service.ts` (`startSegmentOn`) | `wpmc3-org-switch` C, `wpmc3-org-session-routes` D |
| K7 `GET /me/memberships` (kun brukbare medlemskap, klientsikre felt) | LUKKET HER, DORMANT | `modules/core/src/services/org-session-service.ts`, `apps/api/src/org-session-routes.ts` | `wpmc3-org-switch` D, `wpmc3-org-session-routes` C |
| K8 IdP-degradert regel (§14.2) som port + ren funksjon, håndhevet ved NYE sesjoner | **PARTIAL:** porten, reglene og utstedelsesportene er LUKKET HER; **wiring mot en ekte IdP-helsekilde er DEFERRED** og taket er ikke koblet til handlinger (MC-7) | `packages/contracts/src/org-session.ts`, `session-grant-service.ts`, `device-authority.ts` | `wpmc3-org-session` D/E, `wpmc3-grant-binding`, `wpmc3-org-switch` B |
| K9 flagg og oppstart (`api` og `worker` nekter ugyldig konfigurasjon), compose | LUKKET HER | `apps/api/src/org-sessions-wiring.ts`, `main.ts`, `worker-main.ts`, `infra/local/service-env.mjs` | `wpmc3-startup-wiring` (api), `wpmc3-org-session` B |
| K10 revisjon (`session.org_grant_issued`, `session.org_switch`, `session.org_switch_denied`) | LUKKET HER (MC-13a-kroker er kun markert, §9) | `session-grant-service.ts`, `org-session-service.ts` | `wpmc3-grant-binding`, `wpmc3-org-switch` |
| K11 programindeks og K7e/K7f | LUKKET HER (ingen nye (fil, tabell)-par; ingen nye funn mot main) | `config/program/components/core.{identity,contracts,db-foundation}.json` | `wpsec2-sink-guard`, `wpsec2-fix1-raw-slice-guard`, `program-index` (contracts) |
| K12 runbook (dette dokumentet) | LUKKET HER | `docs/runbooks/WPMC3_ORG_SESSIONS.md` | `wpmc3-runbook` (core) |
| Mutanter (krav: minst 40) | LUKKET HER: 105 av 105 drept i byggerunden (fire testhull i første kjøring rettet), og i fiks-runde 1 kjørt på nytt mot reviewernes lister og nye egne (§11) | - | - |
| Fiks-runde 1: testhull (flere medlemmer i samme tenant, ms-grenser, `member_started`, `expires_cap_ms`, detaljkoder, segmentfakta, wiring, no-store, bearer-lengde, kostnadstak) | LUKKET HER | `modules/core/src/services/session-grant-service.ts`, `session-service.ts`, `org-session-service.ts`, `apps/api/src/org-session-routes.ts` | `wpmc3-fix1-grant`, `wpmc3-fix1-switch` (core), `wpmc3-fix1-contracts` (contracts), `wpmc3-fix1-http`, `wpmc3-fix1-wiring` (api) |
| Fiks-runde 1: tidsgrense på IdP-/policyporten, `policy_version` 1..(2^31-1), tenant-id-form (kontrolltegn/NUL avvises som 400), `switch_ref`, observe-revisjon, konsistenssjekk, egen avslagskode for policykilden | LUKKET HER | `packages/contracts/src/{org-session,identity}.ts`, `modules/core/src/services/{session-grant-service,org-session-service}.ts`, `apps/api/src/org-session-routes.ts` | `wpmc3-fix1-ports` (core og contracts), `wpmc3-fix1-switch-audit` (core), `wpmc3-fix1-http` (api) |
| Fiks-runde 1: `GET /me/memberships` (nåværende først, synlig avkorting, per-person TTL-cache) | LUKKET HER; **kostnaden er PARTIAL** (skanningen av katalogen er O(antall tenants) når cachen er kald, §12) | `modules/core/src/services/org-session-service.ts` | `wpmc3-fix1-memberships` (core) |

## 2. Modellen: en org-sesjon er et grant for ÉN tenant

I Jarvis er en organisasjon en **tenant** (D-21/PC-3), og en **org-sesjon er et `SessionGrant` for nøyaktig én tenant**: `session_grants` er utvidet (migrasjon 162), det finnes INGEN `org_sessions`-tabell og INGEN ny `org_id`.
Grantet er allerede kortlevd (15 minutter, `SESSION_GRANT_TTL_MS`), server-utstedt etter enhetsbevis og bundet til person, tenant, enhet, sesjon, memory space, kanal, autentiseringsstyrke og enhetsnøkkelens avtrykk. MC-3 legger til to bindinger (begge **nullable**):

- **`membership_epoch`** (bigint): MC-2s EGEN teller (`person_tenants.membership_epoch`; en databasevakt øker den ved hver reell endring av status, roller, grenser eller vindu, og den kan aldri skrives av runtime). Grantet bærer epoken som GJALDT da medlemskapet ble vurdert ved utstedelsen. Det opprettes **ingen ny epoke**.
  `verify` sammenligner med nåværende epoke: avvik, et medlemskap som ikke lenger er brukbart (status/vindu: et utløp skjer uten at epoken endres) eller en rad som er borte = `grant_membership_changed`; en organisasjon som ikke tar imot sesjoner (`archived`, `delete_pending`, `deleted`, ukjent tilstand) = `grant_org_not_active`.
  `suspended` og `offboarding` gir fortsatt sesjon (kun lesing; MC-2-skriveporten gjelder uendret). Praktisk følge: en endring av roller eller grenser (ikke bare status) gjør at brukerens utestående grants i den organisasjonen dør og at brukeren må bevise enheten på nytt.
- **`policy_version`** (integer): versjonen av authority-policyen grantet ble utstedt under. **MC-7 fyller den; MC-3 lagrer og sammenligner den KUN når den er satt** (i dag er den alltid `NULL`: ingen policykilde er koblet). Bærer et grant en versjon, MÅ nåværende versjon være kjent og lik, ellers `grant_policy_version_changed` (fail closed).
- **Grants uten epoke** (utstedt før migrasjonen eller med flagget AV) **valideres som før**: ingen epoke-sjekk, ingen endring. De dør av seg selv etter høyst 15 minutter.

**Switch = et NYTT grant.** En org-switch muterer aldri tenanten på et eksisterende grant: serveren utsteder et nytt grant for måltenanten (ny sesjonsrad/segment, ny `session_id`), kilde-grantet revokeres IKKE (brukeren kan ha begge åpne), og tenant/person/enhet kommer ALLTID fra det verifiserte kilde-grantet - aldri fra header, URL, slug eller kropp (SE2).

## 3. Sekvenser

```
UTSTEDELSE  (device-authority.ts -> SessionGrantService.issueOn, flagg PÅ; alt i ÉN tenant-transaksjon)
  klient --enhetsbevis--> autorisasjonskjernen
     1. nøkkel låses og sammenlignes med beviset (D-131b, uendret)
     2. IdP-regel: IdpHealthSource.current() MED TIDSGRENSE (250 ms) -> healthy | degraded_short | degraded_long (kaster/ukjent/ingen svar = degraded_long)
        nytt `signed`-grant under degradert IdP  -> nektes (`idp_degraded`) FØR noe skrives
     3. ETT oppslag: person_tenants (status, vindu på databasens klokke, epoke) + organizations (tilstand)
        ikke brukbart / org tar ikke imot sesjoner -> nektes (`unknown_membership`) FØR noe skrives
     4. policy_version fra PolicyVersionSource MED TIDSGRENSE (ingen kilde = NULL; kilde som feiler eller ikke svarer = nektet `policy_version_unavailable`;
        versjon utenfor 1..(2^31-1) = nektet `policy_version_invalid`; begge FØR noe skrives)
     5. INSERT session_grants (... membership_epoch = epoken fra punkt 3, policy_version)
     6. revisjon: session_grant.issued (uendret rad) + session.org_grant_issued
  <-- grant_token (vises kun her; databasen holder kun SHA-256)

VERIFY  (SessionGrantService.verify, flagg PÅ; kjører ved HVER forespørsel, resolveFromGrant)
  ett SQL-oppslag: grantet + enhetsnøkkel + medlemskap (status, vindu, epoke) + organisasjonens tilstand
     revokert / utløpt / nøkkel rotert / kanal ikke tillatt (som før)
     så, KUN hvis grantet bærer epoke: org tar imot sesjoner? -> ellers grant_org_not_active
                                      medlemskapet finnes og er brukbart? epoke lik? -> ellers grant_membership_changed
     så, KUN hvis grantet bærer policy_version: lik nåværende (kilden leses med tidsgrense; ingen svar = utilgjengelig)? -> ellers grant_policy_version_changed
  avslag: session_grant.denied (fast detalj i payload); klienten får `identity_denied` + `reauthorization_required` (aldri hvorfor)

SWITCH  (POST /session/switch-org, flagg PÅ; alt i ÉN transaksjon i MÅLTENANTEN)
  klient --{ grant_token, target_tenant_id }--> api  (andre felt, URL-parametre og identitetsfelt = 400; en måltenant som ikke har tenant-id-formen, eller et token med kontrolltegn/NUL/ugyldig Unicode = 400 FØR noe verifiseres)
     a. resolveFromGrant: kilde-grantet må være gyldig NÅ (verify over); identiteten kommer herfra, og identitet og kilde-grant må være det samme beviset (ellers kastes `OrgSwitchRequestInconsistent` FØR noe leses)
     b. kilde-grantet er ikke utløpt (avgjøres FØRST), målet er en gyldig tenant-id og er ikke nåværende tenant
     c. målets medlemskap (status active, innenfor vinduet) og organisasjon (tar imot sesjoner)
     d. step-up-regelen (switchRequiresStepUp, §4); kravet oppfylles av signert økt fra en eier-kanal
     e. SAMME enhetsnøkkel er innrullert (og ikke tilbakekalt) for personen i måltenanten; avtrykket låses og sammenlignes på nytt; kanalbindingen mot enhetstypen: `enforce` nekter, `observe` (standard) skriver `identity.channel_binding_would_deny` i målet (som `/session/authorize`)
     f. fast standard-memory space for måltenanten (aldri overført); kanonisk person/tenant/enhet/space-sjekk (medlemskap v2)
     g. NYTT samtalesegment i måltenanten (forrige aktive sesjon der lukkes; ingen historikk følger med)
     h. issueOn (IdP-regel + epokebinding, som over), utløp = min(nå + 15 min, kildens utløp)
     i. revisjon session.org_switch i MÅLET og i KILDEN, samme transaksjon (alt-eller-ingenting), med ÉN tilfeldig, delt switch_ref
  avslag: alt rulles tilbake; session.org_switch_denied skrives KUN i kilde-tenanten med fast kode og en tilfeldig switch_ref (aldri noe avledet av den oppgitte måltenanten)
  <-- { ok, grant, session_id, identity }  (samme form som /session/authorize; aldri epoke eller hvorfor et avslag kom)
```

## 4. Step-up-tabellen (`switchRequiresStepUp`)

Ren funksjon i `packages/contracts/src/org-session.ts`, tabelltestet rad for rad (`wpmc3-org-session` F). Step-up er **oppfylt** når kilde-økten er `signed` og kanalen er en eier-kanal (`ownerStepUpDenial` i Tool Gateway: samme regel som resten av plattformen). Kravet røpes aldri for klienten utover `step_up_required`.

| Betingelse (første som treffer, ellers neste rad) | Step-up påkrevd? |
|---|---|
| `JARVIS_MC_SWITCH_STEPUP=always` | ja, for HVER switch (også til egne organisasjoner) |
| medlemskapet i måltenanten er ukjent | ja (regelen kan ikke vurderes) |
| kilde-grantets styrke er `passive` eller ukjent (alt under `active`) | ja |
| måltenanten har ingen organisasjonsprofil (personlig tenant / fra før MC-2) | **nei** (regnes som eierens egen) |
| relasjonen er `external`, eller ukjent (alt utenom `owner_controlled`) | ja |
| organisasjonen har `security_tier` (satt til noe som helst) | ja |
| eierens egen `owner_controlled`-organisasjon uten tier, kilde `active` eller `signed` | **nei** (suveren eier-flyt: ingen kunstig sperre, D-41/D-497) |

`GET /me/memberships` viser samme beregning som `requires_step_up` per organisasjon. Tier-vokabularet er ikke definert ennå (`security_tier` har ingen verdier): enhver verdi krever step-up inntil en D-beslutning sier noe annet.

## 5. IdP-degradert regel (HF3 §14.2) og porten

`IdpHealthSource` er en port (`healthy` | `degraded_short` | `degraded_long`; standard `healthy`; ingen IdP-import). En kilde som kaster, gir en ukjent verdi ELLER ikke svarer innen **250 ms** regnes som `degraded_long` (fail closed; fristen kan injiseres, er kappet til 5 s, og tidtakeren ryddes alltid: `resolveIdpHealthState`, `readPortWithTimeout`). Porten leses inne i utstedelsens transaksjon (enhetens radlås, den rådgivende sesjonslåsen og en pool-forbindelse), så uten en frist kunne en hengende kilde holdt alt dette åpent; med fristen er holdet bundet. IdP-tilstanden leses fortsatt INNE i transaksjonen (å lese den før den åpnes ville krevd endringer i `device-authority.ts`, et av hotspot-ene); kun fristen er lagt til. `orgSessionCapabilities(grant, idpState)` er en ren funksjon som gir TAKET; en ukjent IdP-tilstand ELLER ukjent styrke på sesjonen gir `degraded_long` med `fail_closed: true`. Tabellen er testet rad for rad (`wpmc3-org-session` D):

| Rad i §14.2 | `healthy` | `degraded_short` (IdP kort nede) | `degraded_long` (IdP lengre nede) |
|---|---|---|---|
| eksisterende gyldig org-sesjon | A-D etter policy | fortsetter, tak **A og B** | fortsetter, tak **kun A** (lesing) |
| nye høyrisiko-sesjoner (`signed`) | tillatt | **forbudt** | **forbudt** |
| nye lavrisiko-sesjoner (`passive`, `active`) | tillatt | tillatt (taket over gjelder) | tillatt (taket over gjelder) |
| nye brukere/medlemskap | tillatt | **forbudt** | **forbudt** |
| recovery | tillatt | **forbudt** | **forbudt** |
| klasse C og D | etter policy | nektes (tolkning: tillatt-listen er A og B) | nektes |
| finans, nye connections, rolleendringer, passkey-innrullering | tillatt | nektes | nektes |

**Hva som er håndhevet i dag (PARTIAL):** `newSessionDecision` nekter NYE `signed`-sesjoner (og alt med ukjent styrke) under en degradert IdP i `issueOn` og dermed i `/session/authorize` (`idp_degraded` i autorisasjonsgrunnene) og `/session/switch-org` (klienten får `idp_degraded`). Taket (`class_ceiling` og de «forbudt»-feltene) er **eksponert som ren funksjon, ikke koblet til handlinger**: MC-7 kobler det til authority/Policy Gateway (`modules/policy` er uendret). Klasse C under degradert IdP er en tolkning (se §12 og Q-forslagene i sluttrapporten).
**Wiring mot en ekte helsekilde er DEFERRED:** MC-1a gir ingen helsetilstand, kun et per-kall-utfall `idp_unavailable` (30 sekunders negativ hurtigbuffer, `stale-if-error`). En passiv utledning av «degradert» fra enkeltfeil ville gitt permanent falsk degradering (selv-DoS). `startOrgSessions` tar derfor imot en injisert `IdpHealthSource` (logger `idp_health_port: injected | default_healthy`), men `main.ts` gir ingen: i dag er tilstanden alltid `healthy`, og regelen er bevist kun mot injiserte kilder i test. En ekte kilde (MC-13a / en helse-probe) kobles på senere.
**DEFERRED / krever en D-beslutning FØR helsekilden kobles på (eier-unntak under degradert IdP):** alle sesjoner som utstedes etter et enhetsbevis er `signed` (`channel-session-authority.ts`, `voice-session-authority.ts`), og «ingen nye høyrisiko-sesjoner under degradert IdP» treffer dermed ALLE nye enhetsbeviste sesjoner, også eierens egne. Strengeste regel gjelder inntil en D bestemmer et eier-unntak (D-41: eieren skal ikke ha en kunstig sperre, mot at planen sier at høyrisiko-sesjoner ikke utstedes under degradert modus). I dag er det uten virkning (tilstanden er alltid `healthy`), men blir en utestengelse av eieren i det øyeblikket en ekte kilde gir `degraded_*`. Q-forslag står i sluttrapporten.

## 6. Flagg og oppstart

- **`JARVIS_MC_ORG_SESSIONS`**: kun den **eksakte** verdien `true` slår på (ingen trim, ingen store bokstaver; `TRUE`, ` true`, `1`, `on` er AV). Leses ett sted per prosess (`orgSessionsEnabled`, `apps/api/src/org-sessions-wiring.ts`; api og worker).
- **`JARVIS_MC_SWITCH_STEPUP`** (valgfri skjerping): `always` = step-up for HVER switch. Tom/`default`/usatt = tabellen i §4. Enhver annen verdi er en **ugyldig konfigurasjon** når flagget er PÅ (en feilskrevet skjerping ville ellers i stillhet gitt den løsere standarden).
- **PÅ krever medlemskap v2 PÅ** (flagget `JARVIS_MC_MEMBERSHIP_V2`, eksakt `true`; epoken og livssyklusen sesjonene bindes til finnes bare da). `api` og `worker` **nekter å starte** (exit 1, `mc_org_sessions_config_invalid_refusing_to_start`, kun problemkoder, aldri verdier) ved ugyldig konfigurasjon. `api` sjekker i tillegg at kolonnene fra 162 finnes (ellers `mc_org_sessions_startup_failed_refusing_to_start`: kjør `migrate`).
  Loggen ved vellykket oppstart er `mc_org_sessions_enabled` (med `switch_stepup` og `idp_health_port`).
- Compose videresender begge variablene til api og worker (`infra/local/service-env.mjs`, generert compose).

**AV betyr:** ingen databaselesing ved oppstart, to tomme objekter spredt inn i `SessionGrantService` og `ApiDeps` (prosessen er identisk med main), `issueOn` og `verify` kjører NØYAKTIG de gamle setningene (ordrett SQL i differensialtestene), `/session/switch-org` og `/me/memberships` er en vanlig 404 (identisk med main, også for rate limit: ingen av dem er i den strenge grensen), og ingen identitet har de nye nøklene.
**PÅ betyr:** nye grants er epoke-bundne, `verify` sammenligner, og de to rutene finnes. Begge har den strenge per-IP-grensen (30 per minutt pr sti, som `AUTH_ROUTES`) i tillegg til den vanlige per-IP- og per-enhet-grensen (medlemskapslisten koster én kort transaksjon pr tenant, så kostnaden begrenses).

## 7. Utrulling AV -> PÅ (steg for steg) og eierhandlinger

Rekkefølgen er bevisst: først er alt AV og identisk med main. Alt under er **eierhandlinger mot NAS-en** og er IKKE utført (NOT VERIFIED).

1. **Oppdater** (som alltid, `NAS_UPDATE_HF1_HF2.md`): `git pull`, `sudo docker compose --env-file .env -f infra/local/docker-compose.yml up -d --build`. `migrate` anvender 162 (navnebasert) og avsluttes med kode 0. Flagget er fortsatt AV: **atferden er uendret**.
2. **Kontroller kolonnene** (read-only): `SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'session_grants' AND column_name IN ('membership_epoch','policy_version');` skal gi to rader, begge `YES`.
3. **Forutsetning: medlemskap v2 er PÅ og kontrollert** (`WPMC2_ORG_SCHEMA.md` §7; `mc_membership_v2_enabled` i loggen).
4. **Innrulle SAMME enhet i hver organisasjon som skal kunne byttes til.** En switch finner nøkkelen som ble bevist i kilden blant personens enheter i måltenanten (avtrykk av nøkkelen, ikke enhets-id). Nettleserklienten gjenbruker én nøkkel for alle organisasjoner, så `ops/nas/enroll-device.sh <adresse> dashboard <tenant-id>` fra SAMME nettleser gir riktig enhet i måltenanten. Mangler enheten gir switchen `switch_denied` (revisjon: `target_device_not_enrolled`).
5. **Sett `JARVIS_MC_ORG_SESSIONS=true`** i `.env` (anbefalt første kjøring: også `JARVIS_MC_SWITCH_STEPUP=always`) og `up -d api worker`. Forventet i loggen: `mc_org_sessions_enabled`. Eksisterende grants (uten epoke) virker som før til de utløper; nye grants er epoke-bundne.
6. **Verifiser på en TEST-tenant** (ikke produksjon): (a) `GET /me/memberships` med `Authorization: Bearer <grant>` lister kun organisasjoner med brukbart medlemskap; (b) `POST /session/switch-org` gir et nytt grant og en ny `session_id`; (c) suspender medlemskapet med eier-CLI-en (`ops/nas/org-admin.sh member-status ... --to suspended`) og bekreft at det gamle grantet nektes (`identity_denied` med `reauthorization_required`) og at `audit_events` har `session_grant.denied` med detalj `membership_suspended`; (d) åpne medlemskapet igjen og bekreft at et NYTT grant virker.
7. **Observer**: `SELECT type, decision, reason, payload FROM audit_events WHERE type IN ('session.org_grant_issued','session.org_switch','session.org_switch_denied','session_grant.denied') ORDER BY occurred_at DESC LIMIT 50;`

**EIERHANDLING - ikke slå flagget PÅ for EKSTERNE organisasjoner i produksjon før MC-7/MC-9 er levert:** step-up for en ekstern organisasjon er på plass (§4), men authority, roller og per-organisasjon-isolasjon (MC-7/MC-9) er ikke det (se begrensningene i §13 i `docs/runbooks/WPMC2_ORG_SCHEMA.md`).

## 8. Rollback

Alt er **forover-only og expand-only**: migrasjon 162 har kun to `ADD COLUMN` (nullable, ingen standardverdi) og to `CHECK` (en test låser det), ingen `DROP`, `RENAME`, `UPDATE`, trigger, funksjon eller rettighet.

- **Umiddelbar tilbakerulling = flagget AV:** sett `JARVIS_MC_ORG_SESSIONS` til tomt/usatt (eller fjern linjen), `up -d api worker`. Ingen data endres og ingen migrasjon rulles tilbake; prosessene er tilbake til main-atferd. Kolonnene er nullable og ignoreres av eldre kode: dette er en ren slutt-på-bruk.
  **ADVARSEL:** med flagget AV sammenlignes ikke epoken lenger: et grant som ble utstedt MED epoke og som er under 15 minutter gammelt virker da som før MC-3 (kun re-sjekken av medlemskap per forespørsel gjelder), og org-switch-rutene finnes ikke (404). Grants dør uansett av seg selv etter høyst 15 minutter.
- **Ingen down-migrasjon:** kolonnene blir stående (uten effekt). En «contract»-fase (fjerne dem) er en egen, bevisst pakke.
- **Lås under migrasjonen:** `ADD CONSTRAINT ... CHECK` (de to CHECK-ene) tar en kort `ACCESS EXCLUSIVE`-lås på `session_grants` mens tabellen skannes for å validere eksisterende rader. Tabellen er liten (kortlevde grants, retensjon), så det varer sekunder; det er ingen omskriving av tabellen (kontrollert: `relfilenode` er uendret, eksisterende rader er urørt med `NULL` i de nye kolonnene). Kjør `migrate` i et rolig øyeblikk (som alle migrasjoner), ikke midt i innlogging.
- **Feil data:** `session_grants`-rader er kortlevde og kan ikke rettes: en feil epoke gir bare et grant som `verify` nekter (fail-safe). Medlemskap rettes med eier-CLI-en (MC-2).
- **Sviktet oppstart:** `mc_org_sessions_config_invalid_refusing_to_start` = flagget PÅ uten medlemskap v2 PÅ, eller en ukjent `JARVIS_MC_SWITCH_STEPUP`; `mc_org_sessions_startup_failed_refusing_to_start` = 162 er ikke kjørt (`SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 5`). Kjør `migrate`, rett konfigurasjonen, eller sett flagget AV.

## 9. Revisjon og MC-13a-kroker

Alle tre nye revisjonstyper har faste koder og felt: **aldri token, `grant_id`, nøkkelavtrykk, e-post eller annen PII**. Den eneste referansen en switch-rad bærer er **`switch_ref`: ÉN tilfeldig referanse (16 hex fra `crypto.randomBytes`, generert pr switch) som deles av begge radene i en bestått switch (og står i avslagsraden)**, så radene kan korreleres uten at noen rad inneholder noe avledet av motpartens tenant-id. (Tidligere var `target_ref`/`counterpart_ref` en usaltet SHA-256 av tenant-id: tenant-id-er fra provisjoneringen er lette å gjette, så enhver med lesetilgang til én av organisasjonenes revisjon kunne bekrefte «denne personen byttet til/fra org X» ved å prøve navn. Det er fjernet: K10/fiks-runde 1.)

| Type | Hvor | Innhold |
|---|---|---|
| `session.org_grant_issued` | tenanten grantet utstedes i (i tillegg til den uendrede `session_grant.issued`) | `channel`, `memory_space`, `expires_at_ms`, `membership_epoch`, `policy_version`, `idp_state`, `origin` (`device_proof` / `org_switch`) |
| `session.org_switch` (ALLOW) | BEGGE sider i samme transaksjon | `direction` (`in` i målet, `out` i kilden), `switch_ref`, `channel`, `memory_space`, `expires_at_ms`, `step_up_required`, `new_segment` |
| `session.org_switch_denied` (DENY) | KUN kilde-tenanten (en utenforstående kan aldri fylle en annen organisasjons revisjon) | `reason` = én av ti faste koder (`same_tenant`, `target_membership_missing`, `target_membership_unusable`, `target_org_not_active`, `step_up_required`, `idp_degraded`, `target_device_not_enrolled`, `target_authorization_failed`, `source_grant_expired`, `policy_version_unavailable`), `payload.switch_ref` og en fast `payload.detail` der den finnes (for policykilden `policy_version_unavailable` eller `policy_version_invalid`; for IdP-regelen også `idp_state` og `fail_closed`) |
| `identity.channel_binding_would_deny` (ALLOW, observe) | måltenanten (som i `/session/authorize`) | `mode`, `device_kind`, `channel`: enhetstypen tillater ikke kanalen, men ingenting nektes før `enforce` (kun `enforce` nekter) |
| `session_grant.denied` | tenanten grantet tilhører | `reason` = `grant_membership_changed` / `grant_org_not_active` / `grant_policy_version_changed`, `payload.detail` = fast kode (`epoch_mismatch`, `membership_suspended`, `membership_expired`, `org_not_session_capable`, `policy_version_mismatch`, ...) |
| `identity.denied` | tenanten autorisasjonen gjaldt | `reason` = `unknown_membership` eller `idp_degraded` med fast detalj (`payload.detail`: bl.a. `policy_version_unavailable`, `policy_version_invalid`, `source_grant_expired`, `idp_degraded_new_high_risk_session`), når en NY utstedelse nektes. Før fiks-runde 1 manglet detaljen for policykilden (årsaken havnet ingen steder) |
| `session.created` | måltenanten | `segment: "org_switch"`, `closed_previous` |

**MC-13a (Security Event Plane) kobler hooks her senere - INGEN MC-13a-kode finnes i denne pakken:** (1) `session_grant.denied` med `grant_membership_changed` (mulig bruk av gammel grant etter medlemskapsendring), (2) `session.org_switch_denied` med `step_up_required` (forsøk uten bevis), (3) gjentatte `session.org_switch_denied` fra samme enhet (opptelling/skanning av organisasjoner), (4) `identity.denied` med `idp_degraded` (IdP-nedetid), (5) `session.org_switch` ALLOW mot en `external` organisasjon.

## 10. Sikkerhetsegenskaper (hva som er bevist)

- **Tenant utledes aldri fra klienten (SE2):** `resolveFromGrant` er eneste kilde; kroppen til switch har kun `grant_token` og `target_tenant_id`, og et identitetsfelt i kropp, en spørringsparameter eller en ukjent nøkkel gir 400 FØR noe annet. En `x-tenant-id`-header er uten virkning. Et grant for organisasjon A brukt mot B gir RLS-/identitetsavslag (tester).
- **Ingen orakel:** `target_membership_missing`, `target_membership_unusable`, `target_org_not_active`, `target_device_not_enrolled`, `target_authorization_failed`, `same_tenant` og `source_grant_expired` gir ALLE `switch_denied` til klienten; kun `step_up_required` og `idp_degraded` er handlingsbare. De tre nye grant-årsakene gir alle `reauthorization_required`. Medlemskapsstatus, vindu, epoke, organisasjonens tilstand og policyversjon lekker aldri.
- **Replay:** et gammelt grant etter at medlemskapet er endret gir `grant_membership_changed` (også kilde-grantet og avledede grants); et avledet grant lever aldri lenger enn kilden (en kjede A -> B -> A -> B kan ikke forlenge det første beviset).
- **Samtidighet (fail-safe):** epoken som lagres er den fra ÉN setning i SAMME transaksjon som INSERT-en. **Ingen radlås:** `SELECT ... FOR SHARE` krever UPDATE-rettighet, og runtime-rollen har bevisst kun `SELECT`/`INSERT` på `person_tenants` (MC-2; MC-3 gir ingen ny rettighet). Konsekvensen er trygg: en endring som committer mellom lesingen og commit gir et grant bundet til den GAMLE epoken, som `verify` nekter umiddelbart (aldri et grant bundet til en nyere epoke enn den som ble validert). Testet (uncommittet endring blir ikke sett; committet endring før utstedelsen gir ny epoke; endring midt i to samtidige `verify`).
- **Minste privilegium:** INGEN ny rettighet, ingen ny trigger, funksjon eller `SECURITY DEFINER` (WP-SHADOW1-vakten er ikke berørt), ingen ny tabell (MC-8a-klassifiseringen og baselinen er uendret), ingen endring av RLS. `person_tenants.membership_epoch` kan fortsatt ikke skrives av runtime (test).
- **Én aktiv sesjon pr person er allerede pr organisasjon:** `sessions_one_active_per_person_idx` (063) er `UNIQUE (tenant_id, person_id) WHERE status = 'active'`. En switch gir personen en EGEN sesjonsrad i måltenanten (forrige aktive der lukkes), og kildeorganisasjonens sesjon berøres aldri: INGEN indeksendring (som heller ikke kunne gjøres uten å endre atferd med flagget AV).
- **Kontekstskille (D-MC-19):** nytt segment i måltenanten, ingen historikk følger med; `messages`, `sessions` og `ContextBuilder` ser kun måltenantens data under det nye grantet (RLS). En pågående jobb beholder sin organisasjon (`JobContract.tenant_id`) og røres ikke av en switch; en jobb kan ikke startes under en annen tenant enn grantets.
- **Fritekst:** MC-3 lagrer ingen fritekst (ingen `switch_reason`); revisjonsrader har kun faste koder, tall og den tilfeldige `switch_ref`. K7e/K7f-vaktene er grønne uten nye (fil, tabell)-par; `PROCESSING_INVENTORY` og `d395` er uberørt (de to nye kolonnene er tall uten personreferanse).
- **Bundet hold på porter (fiks-runde 1):** IdP-helsen og policyversjonen leses med en tidsgrense (standard 250 ms, kappet til 5 s) både ved utstedelse og (policyversjonen) i `verify`. En hengende kilde kan derfor aldri holde en transaksjon, enhetens radlås eller en pool-forbindelse åpen (testet med 12 påfølgende tidsavbrudd > pool-størrelsen og ingen `idle in transaction`). Fail closed: IdP uten svar = `degraded_long`; policykilde uten svar = nektet utstedelse / `grant_policy_version_changed`.
- **`policy_version` har taket til int4-kolonnen (1..(2^31-1), `POLICY_VERSION_MAX`):** en versjon utenfor taket (0, negativ, brøk, `NaN`, over taket) nektes rent FØR noe skrives (`policy_version_invalid`), aldri som en rå databasefeil (22003) som ellers ville gitt 500 for alle autorisasjoner i tenanten. Samme tak i `IdentityContext` og i `evaluatePolicyVersionBinding`.
- **Ubetrodd inndata fra kroppen:** `target_tenant_id` må ha tenant-id-formen (`[a-z0-9][a-z0-9_-]{1,63}`, samme som eier-konfigurasjonen og provisjoneringen; en drift-test låser likheten), og verken den eller `grant_token` (eller Bearer-tokenet) kan inneholde kontrolltegn, NUL eller ugyldig Unicode: alt slikt er 400 (eller 401 for Bearer) FØR grantet verifiseres og FØR tjenesten kalles. Tjenesten avviser også selv (`target_membership_missing`, aldri et unntak). En NUL i en streng mot Postgres ga før en 500 (`22021`).
- **Forespørselen til `switchOrg` er selvkonsistent:** identiteten og kilde-grantet må være samme bevis (tenant, person, enhet, sesjon, kanal, styrke); ellers kastes `OrgSwitchRequestInconsistent` (kun feltnavnet) FØR noe leses eller skrives. I dag bygger kun ruten forespørselen (fra ett verifisert grant), så dette er en vakt for fremtidige kallere (MC-4a, MC-7).
- **Ingen personnavn, selskapsnavn eller kontaktdata** i kode, tester, fixtures eller dokumenter (generiske betegnelser og oppdiktede id-er).

## 11. Mutanter

**105 mutanter, 105 drepet, 0 overlevende** (krav: minst 40; 99 opprinnelige + 6 lagt til etter første kjøring; alle kjørt mot treet slik det står). Hver mutant er én endring av produksjonskode eller migrasjons-SQL (fjernet vakt, snudd sammenligning, fail-open, feil verdi i en tabellrad, fjernet revisjon, lekkasje av klartekst, flagg som slår på ved tvil ...) som anvendes alene i arbeidstreet, kjøres mot de målrettede testene (`--bail=1`; DB-tester som OS-bruker `postgres`) og rulles tilbake uansett utfall;
«drept» = minst én test feiler. Basislinjen (uendret kode) er grønn for alle testfilene som brukes. Driveren og katalogen ligger bevisst utenfor repoet (en driver som skriver til kildefiler skal aldri kunne kjøres ved en feil); tabellen under beskriver hver mutantgruppe slik at den kan gjenskapes (fil, hva som endres, testen som dreper den). Driveren lagrer originalen før hver mutant og skriver den tilbake selv (aldri `git checkout`).

| Område | Mutanter | Hva de angriper | Drept av |
|---|---|---|---|
| contracts (`org-session.ts`, `identity.ts`) C01-C30 | 30 | flagget (alt som er satt = PÅ), konfigurasjonskontrollen (kjører også ved AV; medlemskap v2 kun `!== undefined`; `always` ugyldig), IdP-porten (ukjent verdi og kastet kilde = `healthy`), taket (kort/lang byttet, nye høyrisiko-sesjoner tillatt, frisk IdP med tak, ukjent styrke ignorert), `newSessionDecision` (kort nedetid tillater `signed`), `isHighRiskAuthStrength`, HVER rad i step-up-tabellen (`always`, ukjent medlemskap, svak kilde, ingen profil, ukjent relasjon, tier), epokebindingen (NULL-gren, tenant uten profil, `<` i stedet for `!=`, manglende rad), policyversjon ikke sammenlignet, klientsikre mappinger (to), avledet utløp (`max` i stedet for `min`), standard-space, identitetsfeltene, epoke 0 på `IdentityContext` | `wpmc3-org-session` (håndskrevne tabeller) |
| grant-tjeneste S01-S20 | 20 | org-grenen i `issueOn` borte, flagg AV = PÅ som standard, IdP-regelen borte, utløpstaket borte (to), epoken lagres ikke, ikke-brukbart medlemskap utstedes, policykilde som feiler = ingen policy, `verify` uten vindu/utløp (to), binding hoppet over / invertert / avslag ignorert, policyversjon aldri sammenlignet, policykilde som feiler godtas, avtrykket fjernet fra verifisert grant, avslagsdetalj ikke revidert, feil revisjonstype, `grant_id` i revisjonen | `wpmc3-grant-binding` |
| switch, segmentering og medlemskapsliste O01-O31 | 31 | samme tenant godtas, utløpt kilde godtas, ikke-medlem godtas, ubrukbart medlemskap og ikke-aktiv organisasjon godtas, step-up ikke håndhevet / `always` ignorert / alltid oppfylt, enhet uten nøkkelmatch / tilbakekalt enhet / avtrykk ikke sammenlignet på nytt, feil standard-space, utløp ikke kappet til kilden, `resumeOrCreate` i stedet for nytt segment, styrken hevet til `signed`, grant-tjeneste uten binding godtatt, kilde-siden ikke revidert, avslagsrevisjon i feil tenant, klartekst-id i revisjon (to), switchen revokerer kilde-grantet, rådgivende lås borte, forrige segment lukkes ikke, listen uten brukbarhetsfilter / andres medlemskap / ekstern vist som egen / alle «nåværende» / ikke-Day-1-roller / `requires_step_up` konstant eller uten `always`, `OrgSessionIssueDenied` ikke håndtert i autorisasjonskjernen | `wpmc3-org-switch` (O26: `wpmc3-org-session-routes`) |
| api og wiring A01-A20 | 20 | org-felt på identiteten uten api-del, org-grunner lekker til klienten, `/session/switch-org` uten (eller også ved AV med) streng grense, medlemskapslisten uten den strenge grensen, GET-ruten ikke rutet / rutene også ved AV, URL-parametre ikke avvist (to), Bearer-regex løsnet, intern avslagskode lekker, ugyldig måltenant ikke avvist, step-up alltid oppfylt i wiring, konfigurasjon og migrasjonssjekk ikke kontrollert ved oppstart, AV leser databasen, grants-valget uten `orgSessions`, `main.ts` gir ikke grants-valget, worker kontrollerer ikke konfigurasjonen, step-up-valget når ikke api/worker | `wpmc3-org-session-routes`, `wpmc3-startup-wiring` |
| migrasjon 162 M01-M04 | 4 | epoke-CHECK svekket, `NOT NULL DEFAULT` (eksisterende rader endres), feil kolonnetype, ny UPDATE-rettighet på `person_tenants` | `wpmc3-migration` |

Første kjøring (99 mutanter) drepte 95; de fire overlevende var **testhull** (ikke ekvivalente) og er rettet med nye tester (blokk F i `wpmc3-org-switch`), deretter drept: **O02** (et utløpt kilde-grant skal avgjøres FØRST: testene brukte alltid et gyldig mål; rettet også i koden, som nå følger K5-rekkefølgen utløp -> gyldig mål -> samme tenant),
**O09** og **O10** (flere enheter i måltenanten: den med samme nøkkel velges, og en tilbakekalt enhet med samme nøkkel som sorterer først hindrer ikke den aktive) og **O11** (en rotasjon mellom kandidatoppslaget og låsen fanges av den nye sammenligningen av avtrykket; testet med en injisert samtidig rotasjon).
De seks mutantene som ble lagt til etter første kjøring (O27-O31 og A20, den strenge grensen for medlemskapslisten som ble lagt til samtidig) ble drept ved første kjøring bortsett fra **O28** (den rådgivende låsen i `startSegmentOn`: enhetslåsen serialiserer allerede switchene, så låsen er kun synlig mot `resumeOrCreateOn` og i et direkte kall; testhull, rettet med en test av åtte samtidige `startSegmentOn`).
Seks mutanter ble drept av et kastet unntak eller en timeout, ikke av en assertion (S02, O03, O18, O25, A11 som gir et svar som aldri kommer (hook-timeout), og M03 der migrasjonen ikke kan anvendes); de regnes som drept, men er svakere bevis. M01-M03 ble drept av filtesten (kildemønsteret); databasetestene i samme fil (kolonnetyper, nullbarhet, CHECK, rettigheter) kjører mot den ekte migrasjonen.

## 12. Kjente begrensninger, DEFERRED/PARTIAL og NOT VERIFIED

- **NOT VERIFIED:** ikke kjørt mot NAS-ens ekte Postgres/Docker; ingen ende-til-ende-kjøring av api og worker med flagget PÅ mot ekte NAS (oppstartsløpet er dekket av kildevakter og av `startOrgSessions`-testene mot embedded Postgres); ingen ekte IdP (alt IdP-relatert er bevist mot injiserte kilder); ingen lasttest; ingen uavhengig review ennå.
- **DEFERRED: IdP-helse-wiring** (§5). Porten og reglene er bygget; en ekte kilde finnes ikke i MC-1a (ingen helsetilstand), så tilstanden er alltid `healthy` til MC-13a eller en egen helse-probe kobler på. Taket (`class_ceiling`) er ikke koblet til handlinger (MC-7).
- **DEFERRED: IdP-innlogging -> grant** (MC-1a sin `VerifiedLogin` blir ikke et org-grant her; MC-1a-runbooken markerer det som MC-3-oppgave, men byggeordren for MC-3 sier «port kun, ingen IdP-innlogging»). I dag utstedes org-grants kun via enhetsbevis (`/session/authorize`) og switch.
- **DEFERRED: `policy_version`-fylling = MC-7.** Kolonnen og sammenligningen er bygget og testet (med en injisert kilde); `main.ts` kobler ingen kilde, så verdien er alltid `NULL` og ingen grant har policybinding ennå.
- **PARTIAL: vedlegg/artefakter (K6).** Det finnes ingen opplastingslager for vedlegg (DA3 er NOT_BUILT); artefakter er task-bundet og tenant-RLS (en artefakt i kilde-organisasjonen er usynlig under måltenant-identiteten, testet). Det er derfor ingen revaliderings-funksjon å bygge uten en kaller; den hører til pakken som bygger vedleggslageret.
- **Enheten må være innrullert i måltenanten** (samme nøkkel, §7 trinn 4). Hvordan eieren innruller en eksisterende nøkkel i en ny organisasjon uten nettleser-trinnet er en MC-4a/MC-11-flate (ikke bygget her).
- **PARTIAL: `/me/memberships` koster O(antall tenants i systemet) ved en kald cache.** Det finnes INGEN person -> tenants-oppløsning å gjenbruke (undersøkt i fiks-runde 1: alle oppslag av `person_tenants` er tenant-skopet under RLS, og de eneste katalogfunksjonene er `jarvis_list_all_tenant_ids`/`jarvis_list_business_tenant_ids`, som gir alle tenants), og en ny `SECURITY DEFINER`-funksjon krever en egen D. Tiltaket som er bygget: en liten per-person TTL-cache (5 s, høyst 256 personer, kun i prosessens minne) over personens KANDIDAT-tenants (tenantene der personen har en medlemskapsrad); innenfor 5 s revalideres bare disse (typisk 1-5 transaksjoner i stedet for hele katalogen). **Cachen er aldri autorisasjon:** hver kandidat revalideres ferskt ved hvert kall (status, vindu, organisasjonens tilstand), `switch-org` bruker den aldri, og den eneste effekten av en foreldet oppføring er at et NYTT medlemskap vises først etter høyst 5 s (et revokert/utløpt/arkivert skjules alltid umiddelbart). Skanningen (kald cache) leser katalogen (maks 1000) med én kort transaksjon pr tenant, 4 om gangen, og begrenses av den strenge per-IP-grensen (30 per minutt) og per-enhet-grensen. Kostnaden er derfor **PARTIAL**: fint for dagens antall organisasjoner; en smal katalogfunksjon pr person (krever D om ny `SECURITY DEFINER`) er den varige løsningen.
- **Synlig avkorting av `/me/memberships`:** den nåværende organisasjonen står ALLTID først og avkortes aldri bort (den er alltid kandidat, også når katalogen er full). Er katalogen full (1000 id-er; funksjonen gir aldri flere) eller svaret kappet (100), skrives en kode-only advarsel `mc_memberships_truncated` (`reason` = `catalog_full` eller `list_capped`, `limit`; aldri id-er) til loggen. **Kjent begrensning:** over 1000 tenants i systemet kan en annen organisasjon bak katalogtaket (sortert på tenant-id) mangle i listen (den nåværende er likevel alltid med); en eier med så mange organisasjoner trenger den smale katalogfunksjonen over. Eieren bør overvåke advarselen.
- **`membership_epoch` (arvet fra MC-2):** den økes av alle UPDATE-veier og kan ikke skrives av runtime, men den nullstilles til 1 ved DELETE+INSERT av raden (kun admin): et grant bundet til epoke 1 kan da overleve en administrativ sletting og gjeninnsetting. Ingen kode i MC-3 gjør det; det er en MC-2-egenskap (`WPMC2_ORG_SCHEMA.md` §13).
- **Klasse C under degradert IdP** er en tolkning (reglene leses som en tillatt-liste: A og B), ikke en eksplisitt rad for klasse C. Foreslått som Q i sluttrapporten.
- **DEFERRED (fiks-runde 1, besluttet av lead): avslagsflom.** Hvert avslag skriver én revisjonsrad (to transaksjoner) i KILDE-organisasjonens logg, og en medlem (også en ekstern) kan fylle sin egen organisasjons revisjonslogg. Grensen i dag er 30 per minutt pr IP og sti. Dedupe/grense pr person kommer med MC-13a-krokene (§9).
- **DEFERRED (MC-2-arv): `membership_epoch` nullstilles ved DELETE+INSERT** (se over; en administrativ handling). Forslag til ledger-rad i sluttrapporten (epoke fra en aldri-resettende kilde, eller bind også radens opprettelsestid; MC-2/MC-7).
- **DEFERRED: kolonne-UPDATE-herding.** Runtime-rollen har tabell-UPDATE på `session_grants` (053) og arver dermed UPDATE på de nye kolonnene `membership_epoch` og `policy_version` (samme holdning som `expires_at`/`revoked_at`): en kompromittert runtime kan nulle epoken. Å begrense UPDATE til kolonnen `revoked_at` er en egen herdingsmigrasjon (utenfor MC-3).
- **Merknad: andre enheters grants peker på det LUKKEDE segmentet.** `startSegmentOn` lukker personens aktive sesjon i måltenanten også når en annen enhet bruker den (D-MC-19); grants fra andre enheter for samme (tenant, person) peker da på den lukkede sesjonen og virker ut sin levetid (høyst 15 min), til enheten autoriserer på nytt (da gjenopptas det nye segmentet).
- **Merknad til MC-4a:** kandidat-SQL-en i `org-session-service.ts` mot `devices` (filtre på person, revokering og nøkkelavtrykk) dupliserer enhetsfiltre utenfor `DeviceService`. MC-4a (`trust_state`) må endre BEGGE steder; `lockDeviceKeyOn` er den reelle porten, og avtrykket sammenlignes på nytt etter låsen.
- **Kosmetisk (DEFERRED): kontrollsenteret teller «aktive grants» uten å kjenne epoken** (`apps/api/src/control-center/authority.ts`): overtelling etter en medlemskapsendring til grantene utløper.
- **Bevisst uendret: `FORBIDDEN_IDENTITY_BODY_KEYS`** (`http-guard.ts`) nevner ikke `membership_epoch`/`policy_version` (ville endret svaret med flagget AV): en klient som sender dem får `unknown_field` i stedet for `identity_field_forbidden`; begge er 400.
- **Merknad: `display_name`** er `tenants.name` (fritekst, ikke skannet) og vises kun til aktive medlemmer av organisasjonen.
- **Timing-orakel er IKKE statistisk verifisert (DEFERRED):** avslagene er byte-like (minus `request_id`) og med like headere, men responstid pr avslagsklasse er målt med bare 12 prøver og ingen systematikk ble sett; en statistisk test er ikke gjort.
- **`security_tier`-vokabularet** er ikke definert: enhver verdi krever step-up (§4).
- **Switch revokerer ikke kilde-grantet** (bevisst, K5): brukeren kan ha begge organisasjonene åpne; kilde-grantet dør av seg selv etter høyst 15 minutter, og `revokeForDeviceOn` (nøkkelrotasjon) dreper alle.
- **Samtidige pakker:** `IdentityContext`-nøklene er pinnet i `wpmc1a-identity-provider.test.ts` (nå 12 nøkler, de to nye er valgfrie og finnes kun med flagget PÅ); `apps/api/test/wps1-stepup-gate-wiring.test.ts` pinner det eksakte `new SessionGrantService(pool, { channelBindingMode: ..., ...orgSessions.grants })`-uttrykket. Nye oppstartsvakter i `main.ts`/`worker-main.ts` påvirker kildevakter som pinner nærhet (`wpt1-ledger-wiring`): kjør alle `apps/api/test/wpt1-*` og `mc5a-platform-vault-wiring` etter wiring-endringer.

## 13. Referanser

`docs/runbooks/WPMC2_ORG_SCHEMA.md` (medlemskap v2, epoke, livssyklus, skriveport), `docs/runbooks/WPMC1A_OIDC_ADAPTER.md` (IdP-adapteren: kun port her), `docs/runbooks/WPMC8A_SCHEMA_CLASSIFICATION.md` (klassifisering og lint), `docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md` (step-up og kanalbinding), `docs/runbooks/NAS_UPDATE_HF1_HF2.md` (oppdatering),
D-21 (org = tenant), D-41/D-64 (connector-/kjernegrense; ingen ny leverandør her), D-131b (nøkkel låses mellom bevis og utstedelse), D-496/D-497 (byggekrav og lead-beslutninger), HF3 §3.2, §9.4/D-MC-19, §14.2 og §17.1 (planreferanser; planteksten er ikke kopiert inn i repoet).
