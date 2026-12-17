# WP-JX0: fullføringsrevisjon og baseline (HF5 JX-0): kravmatrise, single-owner-vakt, aktiveringsvakt og NAS-baseline

**Status: `BUILT_UNWIRED` og `DORMANT`, `NOT VERIFIED`.** Kun data, tester og to verktøy. Ingen kjøretidskode, ingen migrasjon, ingen flagg, ingen ny pakke eller modul, ingen endring av delte dokumenter og ingen endring av `packages/contracts/src/program/*` eller `config/program/manifest.json`.
Ingen leverandør, SaaS eller rammeverk er valgt (`CORE_DEPENDENCY_DECISION_REQUIRED=false`; ingen ny avhengighet, heller ikke zod i `modules/core`). Statusord: `WIRED` / `DORMANT` / `BUILT_UNWIRED` / `PARTIAL` / `DEFERRED` / `BLOCKED_EXTERNAL` / `NOT_BUILT`. Ingenting er `VERIFIED`: NAS-baselinen er ikke kjørt (§6).
Beslutningsforslag (D-tekster for PC-1/2/3/5/6/7/8/9, Q-forslag og ledger-linjer) står i byggerens sluttrapport; denne pakken rører ikke `DECISIONS_AND_ASSUMPTIONS.md`, `OPEN_QUESTIONS.md`, `FINDINGS_LEDGER.md`, `PROJECT_STATUS.md`, `CLOSURE_MATRIX_HF1_HF2.md`, `OWNER_ACTIONS_HF1_HF2.md`, `CLAUDE.md` eller `CANONICAL_SPEC.md`.

## 1. Hva som er bygget

| Krav | Status | Kode | Test |
|---|---|---|---|
| K1 kravmatrise som data (11 filer, 102 krav) | `DORMANT` | `config/continuity/jx-matrix/{G,NTB,JX0..JX8}.json` | `modules/core/test/wpjx0-matrix.test.ts` |
| K2 re-verifisering mot `main` og rapport | `BUILT_UNWIRED` | `ops/acceptance/jx-matrix-report.mjs` | `ops/acceptance/test/jx-matrix-report.test.mjs` |
| K3 matrisevakter a-f med selvtester | `DORMANT` (kjører i vanlig vitest-kjøring) | `modules/core/test/fixtures/wpjx0-matrix-lib.ts` | `wpjx0-matrix.test.ts` |
| K4 single-owner-vakt og NTB-01..05 som negative tester | `DORMANT` | `config/continuity/single-owner.json`, `fixtures/wpjx0-owner-lib.ts` | `modules/core/test/wpjx0-single-owner.test.ts` |
| K5 programindeks: `jx.resilience`, `jx.continuity-audit`, `pending_work` | `BUILT_UNWIRED` | `config/program/components/jx.*.json` | `packages/contracts/test/program-index-*.test.ts` (uendret), `wpjx0-single-owner.test.ts` |
| K6 aktiveringsvakt og `jxActivationVerdict` | `DORMANT` | `config/continuity/activation.json`, `ops/acceptance/jx-activation.mjs`, `fixtures/wpjx0-activation-lib.ts` | `modules/core/test/wpjx0-activation-guard.test.ts` |
| K7/K8 NAS-baseline J00-J10 | `BUILT_UNWIRED`, `NOT VERIFIED` | `ops/acceptance/nas-jx-baseline.sh` | `ops/acceptance/test/nas-jx-baseline.test.mjs` |
| K9 runbook | dette dokumentet | | |

## 2. Regelen: hver JX-pakke oppdaterer SIN matrisefil og SIN skjerv i SAMME PR

Matrisen er delt i én fil per fase nettopp for at parallelle pakker ikke skal flette i samme JSON. En pakke som bygger noe en rad kaller `NOT_BUILT` eller `GATED_BY_PLAN` feller **fraværsvakten** (f) til raden er oppdatert, så slik gjør du:

1. Finn radene pakken dekker i `config/continuity/jx-matrix/<fase>.json` (kolonnen `wp`). Sett riktig `status` (`PARTIAL` eller `BUILT_*`), legg inn `evidence` (kode og minst én teststi som finnes) og fjern `absence_terms` som nå er bygget. `BUILT_WIRED` krever en importør utenfor modulen.
2. Oppdater pakkens skjerv i `config/program/components/` (tabeller, migrasjoner, kodestier, kontraktfiler, `pending_work`) og kjør `fingerprint <id> --write --bump minor` hvis en kontraktfil er endret.
3. Nye JX-flagg: alle AV som standard. Legg flagget i raden (`flags`) og i fasen i `config/continuity/activation.json`; aktiveringsvakten feller en PÅ-standardverdi i compose, `service-env.mjs` og `.env.example`.
4. En jx.*-skjerv eier aldri tabell, tjeneste, kodesti, kontraktfil eller hendelse som en eierkomponent (`single-owner.json`). Utvidelser ligger i eierens egne stier og eies av eieren; JX-skjervens egen kode ligger i nye moduler.
5. Kjør vaktene (§7). Rør ikke andre fasers matrisefiler.

Matrisefilene står i skjervens `state_store.files`, ikke i `contract.files`: bare `single-owner.json` er kontraktfil, så en endret matrise aldri gjør skjerven til en flettekonflikt.

## 3. Matrisevaktene (K3)

Strengt skjema (ukjent eller manglende felt feller; Zod er ikke en avhengighet i `modules/core`, så strengheten er en eksplisitt nøkkelsjekk i testbiblioteket). Hver vakt er en ren funksjon, kjørt mot de ekte dataene og mot en syntetisk, gyldig matrise som ødelegges med vilje (selvtest: en vakt som aldri feller noe er vakuøs).

| Vakt | Sjekker |
|---|---|
| (a) pinning | de 102 ID-ene og tallene per fase (5, 5, 7, 10, 11, 11, 11, 15, 11, 10, 6) er pinnet: fjernet, dublett og ukjent rad feller |
| (b) ærlighet | `PARTIAL` og `BUILT_*` har eksisterende evidens-stier og en eksisterende teststi, som må være en FIL med `.test.` eller `.spec.` i navnet (en katalog eller en fixtur teller ikke); `BUILT_WIRED` krever en importør utenfor modulen på FIL-nivå (filen finnes, og en kildefil utenfor modulen importerer et symbol filen eksporterer, via pakkens inngang eller en relativ sti; å importere pakken for et annet symbol kobler ikke filen); ordet `VERIFIED` er forbudt; `absence_terms` er forbudt på `BUILT_*` og påkrevd (1-4) på `NOT_BUILT` og `GATED_BY_PLAN` |
| (c) eier | `owner_component` finnes i programindeksen (JSON lest direkte; også for `jx.*`), eller raden har `owner_gap`; hver `jx.*`-skjerv avhenger av sin basis (`jx_bases`, aldri en tom liste: JX utvider) |
| (d) struktur | `wp` finnes i den kjente WP-lista (18); `GATED_BY_PLAN` og `EXTERNAL` har porter eller eksterne steg; `NOT_TO_BUILD` er nøyaktig de fem NTB-radene, peker på en regel i `single-owner.json` og har verken `wp` eller porter |
| (e) personvern | repoet er offentlig: ingen e-post, telefon (også 3-2-3-gruppering), konto/IBAN, organisasjonsnummer, adresse, URL, IP, slektskapsord, selskapsform etter et navn (AS, Ltd), kontroll- eller retningstegn eller hemmeligheter (felles skanner `scanForSecrets`). Stor forbokstav: kun tekniske termer (`CAPITAL_ALLOW`) og forkortelser; FØRSTE ord i en tekst eller setning er ikke unntatt, men må stå på den lukkede, sorterte listen `SENTENCE_START_LIST`; `absence_terms` er små bokstaver med understrek (eller et STORE_BOKSTAVER-flagg); evidens-stier har ingen bokstavdel med stor forbokstav. Planmarkører feller: sitattegn, paragraf, sidetall, kapittel-/kolonne-/overskriftsord, to eller flere av dekningsordene, etikett over 16 ord eller med over seks ledd (vakten leser aldri plantekst; ordrett sammenligning mot planene gjøres utenfor repoet av den som har dem) |
| (f) fravær | ingen `absence_terms` finnes i kildefiler (`ts/tsx/mts/cts/js/mjs/cjs/sql/sh/yml/yaml/html/json/py`) under `apps`, `modules`, `packages`, `ops` og `infra` (utenom test-mapper og `.test.`/`.spec.`-filer; kataloger kalt `config`, `var` og `out` inne i en kildemappe skannes). Sammenligningen er uavhengig av store/små bokstaver, understrek og bindestrek (`call_session` = `callSession` = `CALL-SESSION`) |

Meta-vakt (L11): testfilene som bærer JX-0 (`wpjx0-matrix`, `wpjx0-single-owner`, `wpjx0-activation-guard`, `wpjx0-nas-sql`, `nas-jx-baseline`, `jx-matrix-report`, `skip-guard`; listen `GUARDED_TEST_FILES` er pinnet i `skip-guard.test.mjs`) vokter hverandre mot `describe.skip`, `it.skip`, `test.skip`, `.todo`, `.only`, `skipIf`/`runIf`, `xit`/`xdescribe`/`fit`, beregnet tilgang og alias (syntakstre-søk, ikke tekstsøk: `ops/acceptance/test/skip-guard.mjs`). En fil kan ikke vokte seg selv alene: kjør alltid alle.

Grenser (ærlig): (e) er et mønsterfilter, ikke en garanti; et navn med små bokstaver midt i en tekst, og et navn skrevet som en lovlig forkortelse, fanges ikke, så en gjennomgang av teksten før commit gjelder fortsatt. (f) matcher identifikatorer som tekst (også i kommentarer), så et term må velges særegent (generiske ord som `recurrence` og `heartbeat` er byttet ut mot sammensatte navn). Rotens `config/` skannes ikke (der står skjervene med planlagte tabellnavn og matrisen selv). Statusene beskriver hva koden og testene faktisk dekker, ikke om noe kjører på NAS.

## 4. Single-owner-porten (K4)

`config/continuity/single-owner.json` knytter 13 «ett av hvert»-funksjoner til nøyaktig én eierkomponent: policy og autoritet, connections, tenantmodell, minne, kunnskap, situasjonsmotor, Voice Gateway, Comms Hub, admin-kontrollsenter, selvmodell (EV-1), målhierarki (EV-15), ekspertregime og hendelsestransport. Planen kaller minne og kunnskap ett lag, men repoet har to eiere (`core.memory` og `ua.knowledge`); vakten fører dem som to funksjoner (forslag til beslutning i rapporten). **Eierhull:** målhierarkiet (EV-15) har ingen skjerv; `owner_gap` og forslaget `ev.goal-hierarchy` står i fila (ingen annen plans skjerv er opprettet), og vakten feller når forslaget dukker opp i indeksen uten at hullet er lukket.

Reglene, alle testet med fabrikkerte skjerver som MÅ feile: ingen overlapp mellom `jx.*` og en eier (tabeller, planlagte tabeller, runtime-tabeller, tjenester, kodestier (lik eller nøstet), kontraktfiler, autoritative filer, hendelser); ingen `jx.*`-tabell navngitt som en parallell kjerne: `(authority|policy|tenant|credential|connection|memory|voice|dashboard|self_model|goal|capability)` etterfulgt av `registry`, `store` eller `engine`, også i flertall og uten understrek (`authority_engines`, `selfmodel_store`, `policies_registry`; mønstrene står i `single-owner.json` og hver variant er testet); ingen `jx.*` av typen `app` eller `service` og ingen compose-tjeneste (NTB-02); handlingsklasse B-D krever aktiveringsporter for skjervens JX-fase; NTB-01..05 har hvert sitt tabellmønster med eksempler som må stemme. Skannerens `*_multi_owner`-regler kjøres kun for eierne og `jx.*` (hele skanneren er ikke strammet).

## 5. Aktiveringsvakten (K6)

Alle JX-flagg matrisen deklarerer (`flags`) står AV til eieren har navngitt en D (PC-1, PC-2). Vakten feller en PÅ-standardverdi i compose (alle `docker-compose*.yml`/`compose*.yml` under `infra/`), `infra/local/service-env.mjs` og `.env.example` (også kommentert eksempel, fordi fila kopieres til `.env`). AV er tom, `off`, `false`, `0`, `no` eller `disabled`; `yes`, `enabled`, `enforce`, `ON` og alt annet regnes som PÅ (strengere enn ordren).

Ingen YAML-parser er en deklarert avhengighet i repoet (en finnes kun transitivt), så skanneren er en **konservativ tokenizer som feller ved tvil**: hver forekomst av flaggnavnet (uavhengig av store/små bokstaver, utenfor kommentarer) må kunne leses som en AV-verdi, et rent navn uten verdi (`- FLAGG`, navnelister) eller en referanse uten standardverdi (`${FLAGG}`, `${FLAGG:+x}`, `${FLAGG:?x}`). Alt annet er «ukjent form» og feller: flow-stil (`environment: { F: "true" }`, `["F=true"]`), verdi på neste linje, blokk-skalarer, anker/alias/tagg, en verdi som peker på en annen variabel eller er sammensatt, backtick-strenger med uttrykk, beregnede nøkler, sammenligningen `!== "false"` (PÅ som standard), ternær og standard via en konstant. Linjeskift (CRLF, CR, U+2028/2029) normaliseres først, og kommentarer er prosa (også etter en verdi), men anførselstegn følges på tvers av linjer så en flerlinjet streng aldri skjuler et flagg. Rest: `env_file` og NASens ekte `.env` følges ikke.

`jxActivationVerdict(fase, portstatus, activation)` (`ops/acceptance/jx-activation.mjs`; ren hjelper, ikke runtime) svarer ALLTID `activation_decision: false`. Selv med alle porter PASS er svaret «klar for eierens D-beslutning (ingenting er aktivert)». En port uten kjent status, med `OPEN`, `FAIL` eller `PASS` med svak evidens står i `missing`. `activation.json` er et FORSLAG: porter per fase (G01-G17, ORL og HF1-DoD-punkter fra D-170) som eieren kan godta eller endre. HF1-DoD-punktene har ingen maskinlesbar status i indeksen og kan derfor aldri bli oppfylt av indeksen alene.

## 6. NAS-baselinen (K7/K8): `ops/acceptance/nas-jx-baseline.sh`

Kjør den ETTER HF1/HF2-porten (`nas-hf1-hf2-gate.sh`), fra repoets rot på NAS, som en bruker med docker-tilgang (for eksempel med `sudo`), og via evidens-opptakeren slik at utdataene blir en evidensfil som kan lenkes til:

```
node ops/acceptance/record-evidence.mjs jx-0-baseline -- ops/acceptance/nas-jx-baseline.sh
JARVIS_ACCEPTANCE_DRY_RUN=1 ops/acceptance/nas-jx-baseline.sh      # kun sjekklisten, ingen docker
```

`JARVIS_ACCEPTANCE_DRY_RUN` er streng: kun `1` (tørrkjøring) og `0` eller tom (ekte kjøring) godtas; `true`, `yes` og alt annet gir exit 2 uten å kjøre noe (og verdien vises ikke), så ingen kan tro de tørrkjører når de kjører live.

Evidensen havner i `docs/evidence/<dato>-jx-0-baseline.md` (opptakeren) og i `ops/acceptance/out/nas-jx-baseline-<tid>[-<n>].md` (git-ignorert; modus 600). Utfila skrives trygt: `umask 077`, noclobber, en forhåndslagt symlink eller eksisterende fil på navnet overskrives eller følges aldri, og første ledige navn brukes (en kjøring i samme sekund overskriver ikke en annen); er ingen navn ledige eller mappen ikke skrivbar, sier scriptet det ærlig. Les evidensfilen før den committes: opptakeren legger vertsnavnet (`Vert:`) i `docs/evidence`-filen, og repoet er offentlig, så fjern eller bytt vertsnavnet før en evidensfil committes. Kjør aldri scriptet med `bash -x` (det nekter selv, exit 2). Ingenting startes, stoppes eller skrives mot stacken: kun `docker inspect`, `docker compose ps/logs`, `SELECT` i databasen (psql kjører skrivebeskyttet: `default_transaction_read_only=on`) og to `GET` fra api-containeren; `.env` leses aldri, og hver verdi renses mot en lukket liste før den vises (kun antall, tilstandskoder, tall og tjenestenavn fra compose-fila). **Fri tekst vises aldri**: ingen gren, bruker, gruppe, absolutte stier eller filnavn utenfor repoet (filer i repoet vises som repo-relative stier, andre som «utenfor repoet» med kort hash), og stderr fra docker og psql forkastes.

| Rad | Måler | Status |
|---|---|---|
| J00 | kodeversjon (kort sha og om arbeidstreet er rent; ingen gren) | INFO; WARN ved lokale endringer; UNKNOWN uten git |
| J01 | oppetid, omstarter, helse og restart-policy per compose-tjeneste (ettskuddstjenestene telles ikke) | PASS/WARN/FAIL; UNKNOWN uten svar |
| J02 | `/live` og `/ready`: N=20, p50/p95, kun GET, fra api-containeren | INFO; WARN ved feilede kall; FAIL uten ett eneste svar fra `/live` |
| J03 | modell-, verktøy- og jobbvinduer siste 24 t og 7 d (som `slo-source.ts`) | INFO; UNKNOWN ved tom eller ufullstendig måling |
| J04 | kost siste 7 og 30 døgn, øre per formål | INFO; UNKNOWN |
| J05 | påminnelseslignende: oppfølginger (åpne, forfalte, fullførte, avlyste), åpne løkker, møteforpliktelser, V2-push per status | INFO; UNKNOWN. Tabell-sjekken har tre utfall (finnes, finnes ikke, feilet): bare et svar «f» fra databasen gir «tabellen finnes ikke»; et tomt, uleselig eller feilet svar (for eksempel databasen som faller midt i kjøringen) er UNKNOWN. Grunnlaget forpliktelsesmotoren måles mot |
| J06 | CRM-omfang: antall per `business_*`-tabell og endringslogg siste 30 d | INFO; UNKNOWN (samme tre utfall som J05) |
| J07 | voice-gateway og om en benchmark-evidens med minst 100 prøver finnes | PASS kun med slik evidens OG en voice-gateway som kjører og er sunn (eller uten helsesjekk); manglende gateway-container, starter eller ukjent helse gir WARN selv med evidens; WARN under 100 prøver; ellers UNKNOWN; FAIL når gatewayen ikke kjører eller er usunn |
| J08 | pgvector, sporing (langfuse), off-site og backup: faktisk RPO-tall (alder på siste sett) og RTO-tall (varighet på restore-verifisering). **Ingen målverdi påstås** (eieren velger RPO/RTO, PC-8) | INFO; WARN/FAIL ved tilstandskoder; UNKNOWN |
| J09 | siste HF1/HF2-gate-evidens (repo-relativ sti og kort hash) | PASS ved høyst 7 døgn OG en bestått kjøring (opptakerens fil sier `- **Exit:** 0`; gatens egen fil har «Sammendrag» med `FAIL=0` og minst én PASS); en fersk fil uten bestått kjøring og alt eldre enn 7 døgn gir WARN; UNKNOWN ved ulesbar alder |
| J10 | hemmeligheter i loggene (siste 5000 linjer, api og worker; opptakerens `--scan`) | PASS/FAIL med antall per mønster; aldri verdien |

Exit: 0 = ingen FAIL, minst én PASS og ikke flere UNKNOWN enn PASS; 1 = minst én FAIL; 2 = kan ikke kjøre (docker/compose utilgjengelig, ugyldig `JARVIS_ACCEPTANCE_DRY_RUN`, eller kjørt med sporing); 3 = ingen FAIL, men ingen PASS eller flere UNKNOWN enn PASS (kjøringen kan ikke brukes som baseline). Koden er sannheten, og hver gren er testet (`nas-jx-baseline.test.mjs`): 0 krever minst én PASS og UNKNOWN ≤ PASS, så like mange UNKNOWN som PASS er fortsatt exit 0. `INFO` er måleverdier, ikke vurderinger. `WARN` og `UNKNOWN` er IKKE bestått: les radene før noe kalles verifisert. Utgangsverdiene her er det JX-1..JX-8 senere måles mot; de er målinger akkurat nå, ikke mål.

SQL-en i skriptet er i tillegg kjørt mot et ekte migrert schema (`modules/core/test/wpjx0-nas-sql.test.ts`, embedded Postgres, krever en OS-bruker som kan starte Postgres): setningene leses ut av skriptet selv (ingen kopi som kan gå ut på dato), kjøres i en skrivebeskyttet økt med skriptets egne PGOPTIONS, og tallene sjekkes mot innlagte rader (inkludert at en push-type som bare ligner telles ikke). Det beviser at setningene er gyldige mot schemaet i repoet og at skrivebeskyttelsen virker, ikke noe om NAS-ens egne data eller om docker-kallene (NOT VERIFIED der). Grense: skriptet leser som containerens admin-bruker (`POSTGRES_USER`, omgår radnivå-sikkerhet); en vanlig app-rolle ser 0 rader i alle `business_*`-tabeller uten feil (bevist i samme test), så en målt «0» er bare troverdig når admin-brukeren er den som leser, og skriptet kan ikke selv se forskjellen.

## 7. Verifisering

```
pnpm exec vitest run --maxWorkers=1 modules/core/test/wpjx0-matrix.test.ts modules/core/test/wpjx0-single-owner.test.ts modules/core/test/wpjx0-activation-guard.test.ts modules/core/test/wpjx0-nas-sql.test.ts
pnpm exec vitest run --maxWorkers=1 ops/acceptance/test/nas-jx-baseline.test.mjs ops/acceptance/test/jx-matrix-report.test.mjs ops/acceptance/test/skip-guard.test.mjs ops/acceptance/test/nas-hf1-hf2-gate.test.mjs ops/acceptance/test/nas-ua0-gate.test.mjs ops/acceptance/test/record-evidence.test.mjs ops/acceptance/test/record-gate-evidence.test.mjs
PROGRAM_INDEX_MODE=enforce pnpm exec vitest run --maxWorkers=1 packages/contracts/test/program-index-repo.test.ts
node --experimental-transform-types packages/contracts/scripts/program-index.ts report        # ingen NYE funn mot main
node --experimental-transform-types packages/contracts/scripts/program-index.ts fingerprint jx.continuity-audit
node ops/acceptance/jx-matrix-report.mjs [--json]                                              # tellinger per fase, status og WP, og låst scope
```

Rapporten skriver ikke delta-prosenter eller tidsanslag (lead setter dem, JX0-05); den viser tallene effort kan re-estimeres fra. Den rapporterer aldri en ufullstendig matrise: en manglende fasefil eller et annet antall rader enn det pinnede (11 filer, 102 rader, samme tall som vakten) gir exit 2 og en feilmelding, og et kall via en symlink skriver rapporten som et direkte kall.

## 8. Re-verifisering mot `main` (K2): statusendringer siden gap-fila (skrevet mot `f47d0883`)

Hver av de 102 radene er sjekket mot `main` (`cecf0304`: OPS2a, V2, S1, MC8a, AUTH2a, PGA, EV0, SEC2, T1, MCE0, HARD1, DX1a, EX0ac, MC1a, MC2, MC5a og SHADOW1 er merget). Seks statuser er endret:

| Rad | Før | Nå | Hvorfor |
|---|---|---|---|
| JX0-03 | `PARTIAL` | `BUILT_DORMANT` | matrisen finnes, er pinnet og vaktet (denne pakken) |
| JX0-04 | `NOT_BUILT` | `BUILT_DORMANT` | single-owner-porten finnes (denne pakken) |
| JX2-04 | `GATED_BY_PLAN` | `PARTIAL` | MC1a (OIDC-adapter), MC2 (organisasjon, medlemskap, livssyklus, eier-CLI) og MC5a er merget; passkey, avtale, egne credentials og røyktest mangler |
| JX7-02 | `GATED_BY_PLAN` | `PARTIAL` | EX0ac: pakkeskjema og ekspertruter finnes som rent bibliotek (`modules/expertise`); registeret (lagring) mangler |
| JX7-04 | `GATED_BY_PLAN` | `PARTIAL` | EX0ac: finansieringsvalidator finnes; jobbstart og kostregime-kobling mangler |
| JX7-08 | `GATED_BY_PLAN` | `PARTIAL` | EX0ac: ferskhet, tilbakekall og rettigheter finnes som biblioteksfunksjoner; ingen importør, ingen aktive påstander |

Raden endrer ikke status, men grunnlaget har endret seg: JX1-01 (OPS2a: vakthund over alle tenanter og varig heartbeat; worker mangler fortsatt helsesjekk, HA står ikke i compose), JX1-05 og JX1-10 (OPS2a: selvdiagnosens `watchdog`-leser; strøm- og oppstartsrunbook og degradert-matrise mangler fortsatt), JX2-03 (MC1a: PKCE-flyt finnes for IdP-innlogging, ikke for connector-samtykke), JX5-10 og JX5-13 (V2: frister og failover; telefon-failover og overføring mangler), G-05 (MC2: organisasjon = tenant, ingen `org_id`-kolonne; PC-9), JX6-01 (EV0 er ikke signert; kapabilitetsgraf, inventar og tillatelseskart mangler fortsatt), JX3-05/JX3-10 (T1 og S1 endrer ikke tilstandsmaskinen: `snoozed` og påminnelsesledger finnes ikke).

**Tillegg (docs bølge 9, 2026-12-17):** tabellen over er et øyeblikksbilde mot `main` `cecf0304` og er ikke ført om for senere pakker; matrisefilene i `config/continuity/jx-matrix/` er sannheten. WP-JX4a (D-548; PR #81) har siden ført JX4-02 (inventar) fra `NOT_BUILT`, JX4-04 (rapportmal) fra `GATED_BY_PLAN` og JX4-08 (importgate) fra `NOT_BUILT` til `PARTIAL`. JX4-01 (kun lesetilgang til mappen) står uendret `EXTERNAL`. Verktøyene (`ops/crm/`) er kjørt hermetisk på syntetiske mapper og aldri mot den virkelige mappen (`BLOCKED_EXTERNAL`), og ingenting er `VERIFIED`.

## 9. NOT VERIFIED, DEFERRED og BLOCKED_EXTERNAL

- **`NOT VERIFIED`:** hele NAS-baselinen (J00-J10 er kun testet mot en falsk `docker`, en ekte lokal HTTP-tjener og den ekte backup-eksporten); matrisens påstander om `BUILT_*` er et statusbilde av kode og tester, ikke et kjørebevis.
- **`BLOCKED_EXTERNAL` (eier):** å kjøre baselinen på NAS (JX0-05, JX0-06); å navngi en D for aktivering per fase (PC-1, PC-2); å velge RPO/RTO (PC-8); å avgjøre commitment-lagring (PC-3).
- **`DEFERRED`:** navnene på de seks nye `JARVIS_CONTROL_CENTER_*`-flaggene i WP-JX2a (pakken velger dem); en skjerv for EV-15 (hører til HF2); benchmark-evidens for tale (D-30 er ikke kjørt, J07 forblir UNKNOWN); migrasjonsnumre for JX-pakkene (lead tildeler 220-249).
- **Åtte rader forblir låst til NAS-kjøringen:** G-01, G-02, G-04, JX0-01, JX0-02, JX0-05, JX0-06 og JX0-07 har `wp: WP-JX0`, men pakken har ingen kode igjen å levere for dem. De kan først lukkes av eierens baseline-kjøring og avklaringene i denne runbooken (EV-15-hullet hører til HF2). Merget kode gjør dem ikke grønne.
- **Beskyttede stier (til lead):** `config/continuity/` står ikke blant selvmodifikasjonens beskyttede stier, selv om `activation.json` og `single-owner.json` virker som porter. Selvendring er frosset, så det finnes ingen utnyttelse nå; om mappen skal beskyttes avgjør lead (EV0-filene er ikke rørt).
- **Navnekonflikt (til lead):** flagget `JARVIS_PC_WORKER` (JX1-02, planens navn) bruker «PC worker», mens noden etter PC-7 heter `gpu-node`. Flagget er bare data nå; omdøping avgjøres før JX1b bygger det.
- **Indekshull funnet, ikke rettet** (`report`: 42 funn, nøyaktig de samme som på `main`; pakken legger til ingen nye): `modules/empire` og `modules/expertise` mangler kodestier i en skjerv, 7 tabeller og 10 migrasjoner (MC2, MC1a, MC5a, T1, S1, SHADOW1) har ingen eier, 10 kontraktfingeravtrykk er foreldet og 5 kontraktfiler er uten eier. Disse er andre pakkers skjerver.

## 10. Rollback

Ren sletting, ingen datamigrering: fjern `config/continuity/`, de to nye skjervene (`config/program/components/jx.resilience.json` og `jx.continuity-audit.json`), `pending_work`/`notes`-tilleggene i de fem eksisterende `jx.*`-skjervene, `modules/core/test/wpjx0-*.test.ts`, `modules/core/test/fixtures/wpjx0-*.ts`, `ops/acceptance/{jx-activation,jx-matrix-report}.{mjs,d.mts}`, `ops/acceptance/nas-jx-baseline.sh`, de tre testfilene og meta-vakt-hjelperen (`skip-guard.mjs`/`.d.mts`) under `ops/acceptance/test/` og dette dokumentet. Ingenting annet leser disse filene.

## 11. Begreper i matrisen (korte forklaringer, egne ord)

- **`PC-n` (`pc_refs`):** en uavklart motstrid («program conflict») mellom planen og repoets beslutninger, som lead eller eier avgjør. PC-1: planens «kun dokumentasjon før HF1-DoD» mot sovende kode med flagg AV (foreslått: bygg sovende, aktiver aldri uten navngitt D). PC-2: aktivering per fase må knyttes til navngitte HF1-DoD-punkter og porter. PC-3: forpliktelsesmotoren eier tilstanden og de eksisterende oppfølgings-, løkke- og møtekildene blir projeksjoner. PC-4: kontrollsentrene er kun for eier og feiler lukket, så flerbrukerflater venter på organisasjonsautoritet (HF3). PC-5: opptak og transkripsjon av tredjepart bygges sovende og aktiveres først etter jurist-porten (UA-7 §5). PC-6: versjonsbro mellom plan-versjoner (en nyere versjon overstyrer; ett kontrollsenter har ulikt navn). PC-7: ordet «PC worker» kolliderer med arkitekt-løkken i `ops/claude-worker`; JX-1-noden heter `gpu-node`. PC-8: RPO/RTO-mål er uavklart og velges av eier; JX-0 måler bare. PC-9: planens `org_id` leses som `tenant_id`/`memory_space_id` (org er tenant).
- **`D-JX-nn` (`plan_ref`):** planens egne beslutnings-ID-er (nr. 01-18 i HF5-planen), ikke poster i `DECISIONS_AND_ASSUMPTIONS.md` (der er `D-nn` repoets egne). Matrisen bruker dem kun som peker, uten sidetall; planteksten ligger utenfor repoet. Temaene radene bruker dem for: 01 aktivering etter HF1-DoD; 02 ett av hvert og JX utvider; 03 døgndrift og gjenopptak; 04 forpliktelser og påminnelser; 05 CRM-uttrekk uten blind import; 06 telefoni uavhengig av leverandør; 07 identitet, profil og tilstedeværelse; 08 målforslag; 09 merking av tenant og organisasjon; 10 portefølje; 11 arbeidsområde og filer; 12 kunnskapshull og ekspertregime; 13 effekt og attribusjon; 14 eiermodus kan ikke oppheve rettigheter; 15 ingen fase ferdig uten bevis; 16 selvmodell er EV-1; 17 målhierarki er EV-15; 18 ekspertregime er EX og EV.
- **`Q-JX-n`:** åpne eierspørsmål foreslått av byggerens rapport (lead fører dem i `OPEN_QUESTIONS.md`). Matrisen peker kun på `Q-JX-5` (JX6-02): hva identitets- og oppdragsprofilen skal inneholde, som eieren skriver selv.
- **`G-nn`, `NTB-nn`, `JXn-nn`:** radene i matrisen. `G` er styringsregler, `NTB` («ikke bygg») er forbud som vaktene håndhever, og `JX0`..`JX8` er kravene per fase. `WP-JX0`..`WP-JX8` er pakkene som eier radene.
